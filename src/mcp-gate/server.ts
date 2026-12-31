/**
 * The MCP gate server: sits between a coding tool and its toolbox, passes every tools/call downstream
 * unchanged and conditions the text that comes back (pipeline.ts). Owns the gate's own tools
 * (expand_elision, ask_elision, find_existing), the stdio/HTTP transports and the workspace root capture.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  CallToolResultSchema,
  ClientCapabilitiesSchema,
  ElicitationCompleteNotificationSchema,
  ElicitRequestSchema,
  ElicitResultSchema,
  EmptyResultSchema,
  ErrorCode,
  GetPromptRequestSchema,
  GetPromptResultSchema,
  ListPromptsRequestSchema,
  ListPromptsResultSchema,
  ListResourcesRequestSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesRequestSchema,
  ListResourceTemplatesResultSchema,
  ListRootsRequestSchema,
  LoggingMessageNotificationSchema,
  McpError,
  ProgressNotificationSchema,
  PromptListChangedNotificationSchema,
  ReadResourceRequestSchema,
  ReadResourceResultSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  RootsListChangedNotificationSchema,
  SetLevelRequestSchema,
  SubscribeRequestSchema,
  ToolListChangedNotificationSchema,
  UnsubscribeRequestSchema,
  type ClientCapabilities,
  type JSONRPCMessage,
  type MessageExtraInfo,
  type ProgressNotification,
  type ProgressToken,
  type RequestId,
  type SetLevelRequest,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Server as HttpServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { CONFIG, withoutSlmGateSettings } from '../config.js';
import { log } from '../log.js';
import { asRequest } from '../models/busy.js';
import { isLocalRequest, listenOnThisComputer } from '../utils/local-only.js';
import { conditionPrompt } from './pipeline.js';
import { buildGateInstructions, rewriteToolReferences } from './tool-names.js';

// The gate's own tools' arguments: one definition each, advertised as the tool's JSON schema and parsed at
// the edge, so a bad call gets an MCP error result instead of failing somewhere inside. Passthrough: callers
// may add fields the ledger reads (model, agent).
const EXPAND_ELISION_ARGS = z.object({
  elisionId: z.string().min(1),
  range: z.object({ startLine: z.number(), endLine: z.number() }).optional(),
}).passthrough();
const ASK_ELISION_ARGS = z.object({ elisionId: z.string().min(1), question: z.string().trim().min(1) }).passthrough();
const FIND_EXISTING_ARGS = z.object({ query: z.string().trim().min(1) }).passthrough();
const CONDITION_PROMPT_ARGS = z.object({ text: z.string(), task: z.string() }).passthrough();

/** The JSON schema a tool advertises, from its zod definition. */
function inputSchemaOf(schema: z.ZodObject<z.ZodRawShape, 'passthrough'>): Tool['inputSchema'] {
  const { $schema: _draft, ...json } = zodToJsonSchema(schema, { $refStrategy: 'none' });
  return json as Tool['inputSchema'];
}

/** The MCP error result for arguments that do not fit a tool's schema. */
function invalidArguments(tool: string, error: z.ZodError) {
  const detail = error.issues.map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ');
  return { isError: true as const, content: [{ type: 'text' as const, text: `${tool}: invalid arguments (${detail})` }] };
}

// ask_elision: each part of the original must fit the local context with room for the answer;
// at most this many parts are searched per question; an answer is a few sentences, never a page.
const ASK_CHUNK_TOKENS = 5000;
const ASK_MAX_CHUNKS = 4;
const ASK_MAX_ANSWER_CHARS = 1200;
// When this MCP session started: a conversation memory can only belong to it if that conversation began
// at or after this moment (conversation memory, the MCP gate's match rule).
const MCP_SESSION_STARTED_AT = new Date().toISOString();
// Every downstream request: the SDK's default 60 s timeout failed any toolbox tool that runs longer, and only
// when called through the gate. A tool that reports progress keeps its timer alive.
const DOWNSTREAM_REQUEST_OPTIONS = { timeout: CONFIG.DOWNSTREAM_TIMEOUT_MS, resetTimeoutOnProgress: true };
// How long a toolbox's question for the workspace folders may take, from the moment it asks (the editor may still
// be finishing its handshake) to the editor's answer. An editor answers at once; past this the toolbox gets none.
const ROOTS_TIMEOUT_MS = 10_000;

// HTTP mode: the most editor sessions open at once, each with its own toolbox. Past it the oldest is closed.
const MAX_HTTP_SESSIONS = 4;

/** Milliseconds left until `deadline` (a Date.now() time), at least 1: the SDK reads 0 as no limit at all. */
const timeLeft = (deadline: number) => Math.max(1, deadline - Date.now());

/**
 * Why the gate stops when the toolbox did not start within DOWNSTREAM_CONNECT_TIMEOUT_MS, and what to do. Names the
 * command or the address's origin only: arguments, headers and the rest of a URL can hold access tokens.
 */
function toolboxStartTooSlow(downstream: NonNullable<typeof CONFIG.DOWNSTREAM_MCP>): Error {
  const what = 'command' in downstream ? `the command "${downstream.command}"` : `the address ${new URL(downstream.url).origin}`;
  return new Error(`The toolbox (DOWNSTREAM_MCP, ${what}) did not finish starting within ${CONFIG.DOWNSTREAM_CONNECT_TIMEOUT_MS / 1000} s ` +
    '(DOWNSTREAM_CONNECT_TIMEOUT_MS). Editors give up on a server after about 30 s, so slm-gate stops instead of keeping yours waiting. ' +
    'Fix: start the toolbox once by hand to see why it is slow or stuck (a first `npx` download can take minutes; pin its version so ' +
    `later starts are quick), or raise DOWNSTREAM_CONNECT_TIMEOUT_MS in ${CONFIG.HOME_DIR}/.env.`);
}
// The longest timer Node allows (about 24.8 days): for a wait the gate does not limit itself. A question to the person
// (elicitation) waits as long as the toolbox asking it does; the toolbox's own cancellation ends it.
const LONGEST_TIMER_MS = 2_147_483_647;

/** The gate's own tools in proxy mode. A toolbox tool of the same name is answered by the gate, so it is not listed. */
const gateToolNames = () => ['expand_elision', 'ask_elision', ...(CONFIG.REPO_INDEX ? ['find_existing'] : [])];

/** The names of every tool the toolbox serves, page after page. Stops at a page cursor it has already seen. */
async function allToolNames(client: Client, deadline: number): Promise<string[]> {
  const names: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.request({ method: 'tools/list', params: cursor === undefined ? undefined : { cursor } }, ListToolsResultSchema, { timeout: timeLeft(deadline) });
    names.push(...page.tools.map(tool => tool.name));
    if (cursor !== undefined) seen.add(cursor);
    cursor = page.nextCursor;
  } while (cursor !== undefined && !seen.has(cursor));
  return names;
}

/**
 * What the gate's client declares to the toolbox: the editor's own `roots` and `elicitation` support, exactly as the
 * editor declared them, so the toolbox can ask which folders are open and put questions to the person. Nothing the
 * editor did not declare. A toolbox reached over HTTP gets each only when its setting is on: folder paths and the
 * person's answers are personal data.
 *
 * @param params.editor The editor's capabilities from its initialize message, if any
 * @param params.http Whether the toolbox is reached over HTTP (DOWNSTREAM_MCP `url`)
 * @param params.httpRoots DOWNSTREAM_HTTP_ROOTS
 * @param params.httpElicitation DOWNSTREAM_HTTP_ELICITATION
 */
export function downstreamCapabilities(params: { editor?: ClientCapabilities; http: boolean; httpRoots: boolean; httpElicitation: boolean }): ClientCapabilities {
  const { editor, http, httpRoots, httpElicitation } = params;
  const capabilities: ClientCapabilities = {};
  if (editor?.roots && (!http || httpRoots)) capabilities.roots = { ...editor.roots };
  if (editor?.elicitation && (!http || httpElicitation)) capabilities.elicitation = { ...editor.elicitation };
  return capabilities;
}

/**
 * The time limit of one downstream tool call: `ms` without a sign of life. Progress from the toolbox starts it again
 * (`stillAlive`), and it never runs out while `paused()` says the toolbox is waiting for the person to answer a
 * question: that wait is the person's, and the toolbox limits it itself. Runs out with the same error as the MCP
 * SDK's own request timeout.
 */
function callDeadline(params: { ms: number; paused: () => boolean }): { signal: AbortSignal; stillAlive: () => void; stop: () => void } {
  const { ms, paused } = params;
  const controller = new AbortController();
  let timer: NodeJS.Timeout;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => (paused() ? arm() : controller.abort(new McpError(ErrorCode.RequestTimeout, 'Request timed out', { timeout: ms }))), ms);
  };
  arm();
  return { signal: controller.signal, stillAlive: arm, stop: () => clearTimeout(timer) };
}

/**
 * @param options.notices Set-up problems from the start-up checks, passed to the AI in the instructions
 * @param options.editorCapabilities What the editor declared in its initialize message; the toolbox is told the
 *   parts it may use through the gate (downstreamCapabilities)
 */
export async function createServer(options: { notices?: readonly { message: string; fix: string }[]; rootUri?: string; editorCapabilities?: ClientCapabilities } = {}) {
  // The workspace root, when the editor's initialize message carried one (serve() reads it); tests and embedders
  // may pass it directly.
  let rootUri: string | undefined = options.rootUri;
  let downstreamClient: Client | undefined;
  // The toolbox's client, connected again first if the toolbox stopped (set up below, in proxy mode).
  let connectedToolbox: () => Promise<Client> = async () => { throw new Error('No downstream client'); };
  // Set once shutdown closes the toolbox: it is never started again after that.
  let toolboxClosed = false;
  // What a restarted toolbox must hear again, as it was told before it stopped (set once the server exists, below).
  let toolboxRestarted: () => Promise<void> = async () => {};
  // Tools the connected toolbox serves. Learned at connect time and refreshed on every
  // tools/list, so any toolbox works without toolbox-specific configuration.
  let downstreamToolNames: string[] = [];
  // Standalone mode has no toolbox to describe, but still passes on set-up notices.
  let instructions = buildGateInstructions({ toolNames: [], notices: options.notices });
  // The server, once created below: the toolbox's questions for the editor (roots) are answered through it.
  let server: Server | undefined;
  // The editor accepts requests only after its handshake; a toolbox may ask as soon as it starts.
  let editorInitialized: () => void = () => {};
  const editorReady = new Promise<void>(resolve => { editorInitialized = resolve; });
  // What the gate's client declares to the toolbox (downstreamCapabilities).
  let toolboxCapabilities: ClientCapabilities = {};
  // Questions from the toolbox now waiting for the person's answer; no tool call runs out of time meanwhile, and each
  // call's time limit starts again once a question is answered (callDeadline's stillAlive, one per call in flight).
  let questionsWaiting = 0;
  // Each tool call in flight: its stillAlive, and the editor's request id. In HTTP mode a question from the toolbox is
  // sent on the response stream of a call still open (the latest), which the editor is reading, rather than on the
  // editor's optional standalone stream; the toolbox's question does not say which call asked.
  const callsInFlight = new Map<() => void, RequestId>();
  const openCall = (): RequestId | undefined => [...callsInFlight.values()].at(-1);
  // Tool calls in flight whose editor asked for progress, by the editor's own progress token (which the toolbox gets
  // unchanged): each passes the toolbox's progress on to the editor and keeps its call alive.
  const progressing = new Map<ProgressToken, (notification: ProgressNotification) => void>();
  /** Resolves once the editor's handshake is done; rejects when the toolbox's request is cancelled first. */
  const editorReadyFor = (signal: AbortSignal) => Promise.race([
    editorReady,
    new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  ]);

  if (CONFIG.DOWNSTREAM_MCP) {
    // Proxy mode. Connect to the toolbox BEFORE creating our server: the instructions we
    // hand the editor are fixed at construction and are built from what the toolbox reports.
    toolboxCapabilities = downstreamCapabilities({
      editor: options.editorCapabilities,
      http: 'url' in CONFIG.DOWNSTREAM_MCP,
      httpRoots: CONFIG.DOWNSTREAM_HTTP_ROOTS,
      httpElicitation: CONFIG.DOWNSTREAM_HTTP_ELICITATION,
    });
    const client = new Client(
      { name: "mcp-gate-proxy", version: "1.0.0" },
      { capabilities: toolboxCapabilities }
    );
    downstreamClient = client;
    // The toolbox's progress, under the editor's own token. The gate's handler replaces the SDK's, which would drop
    // the last notice when it arrives together with the result (the SDK forgets a request's progress as soon as its
    // response arrives, before it handles a notice read just before it).
    client.setNotificationHandler(ProgressNotificationSchema, notification => progressing.get(notification.params.progressToken)?.(notification));
    if (toolboxCapabilities.roots) {
      // The toolbox asks which folders the editor has open: the editor answers, unchanged. A slow or failing editor
      // gives an empty list, never a guess.
      client.setRequestHandler(ListRootsRequestSchema, async (request, extra) => {
        try {
          await editorReadyFor(AbortSignal.any([extra.signal, AbortSignal.timeout(ROOTS_TIMEOUT_MS)]));
          if (!server) throw new Error('the gate server is not running');
          // The question gets the SDK's own timeout, not a timeout signal: the SDK never lets go of a signal it is
          // given, and one that fires later would cancel the finished request at the editor.
          return await server.listRoots(request.params, { signal: extra.signal, timeout: ROOTS_TIMEOUT_MS, relatedRequestId: openCall() });
        } catch (err) {
          log.warn('mcp-gate', 'the editor did not list its workspace folders; the toolbox gets none', { error: err });
          return { roots: [] };
        }
      });
    }
    if (toolboxCapabilities.elicitation) {
      // A question from the toolbox for the person in the editor: passed on and answered by the editor, unchanged
      // (accept with the answers, decline or cancel). The gate never answers it and never logs the answers. It waits
      // as long as the toolbox does: the toolbox's cancellation ends it.
      client.setRequestHandler(ElicitRequestSchema, async (request, extra) => {
        questionsWaiting++;
        try {
          await editorReadyFor(extra.signal);
          if (!server) throw new McpError(ErrorCode.InternalError, 'the gate server is not running');
          return await server.request({ method: 'elicitation/create', params: request.params }, ElicitResultSchema, { signal: extra.signal, timeout: LONGEST_TIMER_MS, relatedRequestId: openCall() });
        } finally {
          questionsWaiting--;
          for (const stillAlive of callsInFlight.keys()) stillAlive();
        }
      });
    }

    const downstream = CONFIG.DOWNSTREAM_MCP;
    /** A new connection to the toolbox: a new child process, or a new HTTP session. */
    const newTransport = () => 'command' in downstream
      ? new StdioClientTransport({
        command: downstream.command,
        args: downstream.args || [],
        // The toolbox gets the environment it would have without slm-gate: none of slm-gate's settings (the
        // provider keys, the client token, CLOUD_API_KEY and the Langfuse keys included), and its own
        // DOWNSTREAM_MCP env on top. slm-gate and a toolbox never see each other's settings.
        // process.env's values are typed `string | undefined`; what is set is a string.
        env: { ...withoutSlmGateSettings(process.env), ...(downstream.env || {}) } as Record<string, string>,
      })
      // The toolbox's own headers (DOWNSTREAM_MCP `headers`, an access token for one) go with every request.
      : new StreamableHTTPClientTransport(new URL(downstream.url), { requestInit: { headers: downstream.headers } });

    // A toolbox that stops (it crashed or exited, or sent a message too large to read) is started again on the next
    // request, and requests that arrive meanwhile wait for that one start. A call it was running fails.
    let restarting: Promise<void> | undefined;
    connectedToolbox = async () => {
      if (toolboxClosed) throw new McpError(ErrorCode.ConnectionClosed, 'slm-gate is shutting down');
      // The SDK sets client.transport as soon as connect() starts, before the handshake: a start under way comes first.
      if (!restarting && !client.transport) {
        restarting = client.connect(newTransport(), { timeout: CONFIG.DOWNSTREAM_CONNECT_TIMEOUT_MS })
          .then(() => toolboxRestarted())
          .finally(() => { restarting = undefined; });
      }
      if (restarting) await restarting;
      return client;
    };
    client.onclose = () => log.warn('mcp-gate', 'the toolbox stopped; it is started again on the next request');
    client.onerror = err => {
      // A toolbox reached over HTTP that no longer knows the gate's session (it restarted, or ended the session) answers
      // 404 to every request: the connection is closed, so the next request starts a new session. The call that met
      // the 404 fails, as a call does when a command toolbox stops.
      if (err instanceof StreamableHTTPError && err.code === 404) {
        log.warn('mcp-gate', 'the toolbox no longer knows this session; a new one is started on the next request');
        void client.close().catch(() => {});
        return;
      }
      log.warn('mcp-gate', 'the toolbox connection reported an error', { error: err });
    };

    // The toolbox's handshake and first tool list share one limit: the editor's own handshake waits for both.
    // The gate keeps the limit itself rather than give it to connect(): on its own timeout the SDK closes the toolbox
    // without waiting, and the gate, which then stops, would leave a toolbox that ignores its closed input running.
    const startDeadline = Date.now() + CONFIG.DOWNSTREAM_CONNECT_TIMEOUT_MS;
    const transport = newTransport();
    let startTimer: NodeJS.Timeout | undefined;
    try {
      const connecting = client.connect(transport);
      // Settled below, or (when the limit ran out) by the close that follows.
      connecting.catch(() => {});
      await Promise.race([
        connecting,
        new Promise<never>((_, reject) => { startTimer = setTimeout(() => reject(toolboxStartTooSlow(downstream)), timeLeft(startDeadline)); }),
      ]);
      clearTimeout(startTimer);
      downstreamToolNames = (await allToolNames(client, startDeadline)).filter(name => !gateToolNames().includes(name));
    } catch (err) {
      clearTimeout(startTimer);
      // Stopped for good (input closed, then SIGTERM, then SIGKILL) before the gate gives up.
      await transport.close().catch(() => {});
      throw Date.now() >= startDeadline ? toolboxStartTooSlow(downstream) : err;
    }
    instructions = buildGateInstructions({
      toolNames: downstreamToolNames,
      downstreamInstructions: client.getInstructions(),
      notices: options.notices,
    });
  }

  // What the toolbox serves, from its handshake: the gate offers the editor the same tool list changes and logging, and
  // (DOWNSTREAM_PROMPTS_AND_RESOURCES=on) the same prompts and resources, as declared.
  const toolboxServes = downstreamClient?.getServerCapabilities();
  const passPrompts = CONFIG.DOWNSTREAM_PROMPTS_AND_RESOURCES ? toolboxServes?.prompts : undefined;
  const passResources = CONFIG.DOWNSTREAM_PROMPTS_AND_RESOURCES ? toolboxServes?.resources : undefined;
  server = new Server(
    {
      name: "small-language-model-gate",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: toolboxServes?.tools?.listChanged ? { listChanged: true } : {},
        ...(toolboxServes?.logging ? { logging: {} } : {}),
        ...(passPrompts ? { prompts: { ...passPrompts } } : {}),
        ...(passResources ? { resources: { ...passResources } } : {}),
      },
      instructions,
    }
  );
  // The editor's workspace folder, for find_existing only (REPO_INDEX=on): asked with roots/list once the editor's
  // handshake is done, again when the editor says its folders changed, and again by find_existing while there is none.
  // Conditioning keeps `rootUri`, so what it does and what its rows record stay as they were.
  let editorFolder: Promise<string | undefined> = Promise.resolve(undefined);
  const askEditorFolder = (): Promise<string | undefined> => {
    if (!server || !downstreamClient || !CONFIG.REPO_INDEX || !server.getClientCapabilities()?.roots) return editorFolder;
    editorFolder = server.listRoots(undefined, { timeout: ROOTS_TIMEOUT_MS })
      .then(({ roots }) => roots[0]?.uri)
      .catch((err: unknown) => {
        log.info('mcp-gate', 'the editor did not list its workspace folders; find_existing has none yet', { error: err });
        return undefined;
      });
    return editorFolder;
  };
  server.oninitialized = () => {
    editorInitialized();
    void askEditorFolder();
  };
  // The toolbox's tool list changed: tell the editor, which then lists the tools again (and the gate learns the names).
  if (downstreamClient && toolboxServes?.tools?.listChanged) {
    const editor = server;
    downstreamClient.setNotificationHandler(ToolListChangedNotificationSchema, () =>
      editor.sendToolListChanged().catch(err => log.warn('mcp-gate', 'could not tell the editor the tool list changed', { error: err })));
  }
  // The toolbox's log messages: the editor sets the level and the toolbox sends what passes it, both unchanged. The
  // SDK's own level filter is replaced, so the toolbox alone decides what is sent.
  // The level the editor last set, sent again to a toolbox that restarted (which starts at its own default).
  let editorLogLevel: SetLevelRequest['params'] | undefined;
  if (downstreamClient && toolboxServes?.logging) {
    const toolbox = downstreamClient;
    const editor = server;
    server.setRequestHandler(SetLevelRequestSchema, async request => {
      const result = await (await connectedToolbox()).request({ method: 'logging/setLevel', params: request.params }, EmptyResultSchema, DOWNSTREAM_REQUEST_OPTIONS);
      editorLogLevel = request.params;
      return result;
    });
    toolbox.setNotificationHandler(LoggingMessageNotificationSchema, notification =>
      editor.notification(notification).catch(err => log.warn('mcp-gate', 'could not pass on a toolbox log message', { error: err })));
  }
  // A restarted toolbox is a new process (or HTTP session): it hears the editor's log level again, and the editor, when
  // the gate declared tool list changes, lists the tools again in case they changed. Neither failing fails the restart.
  if (downstreamClient) {
    const toolbox = downstreamClient;
    const editor = server;
    const announceTools = Boolean(toolboxServes?.tools?.listChanged);
    toolboxRestarted = async () => {
      if (editorLogLevel) {
        await toolbox.request({ method: 'logging/setLevel', params: editorLogLevel }, EmptyResultSchema, DOWNSTREAM_REQUEST_OPTIONS)
          .catch(err => log.warn('mcp-gate', 'could not give the restarted toolbox the editor\'s log level', { error: err }));
      }
      if (announceTools) {
        await editor.sendToolListChanged()
          .catch(err => log.warn('mcp-gate', 'could not tell the editor the restarted toolbox\'s tools may have changed', { error: err }));
      }
    };
  }
  // The editor's open folders changed: the gate asks for them again (find_existing), and tells the toolbox, which then
  // asks for them again.
  const toolboxHearsFolderChanges = toolboxCapabilities.roots?.listChanged ? downstreamClient : undefined;
  server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
    void askEditorFolder();
    toolboxHearsFolderChanges?.sendRootsListChanged().catch(err => log.warn('mcp-gate', 'could not tell the toolbox the workspace folders changed', { error: err }));
  });
  // The toolbox's prompts and resources (DOWNSTREAM_PROMPTS_AND_RESOURCES=on): each request passes to the toolbox and
  // its answer comes back exactly as sent, never conditioned and never recorded, with the editor's cancellation; the
  // toolbox's change notices reach the editor. Only what the toolbox declared is offered.
  if (downstreamClient && (passPrompts || passResources)) {
    const toolbox = downstreamClient;
    const editor = server;
    const passOn = (notification: Parameters<Server['notification']>[0]) =>
      editor.notification(notification).catch(err => log.warn('mcp-gate', 'could not pass on a toolbox notice', { method: notification.method, error: err }));
    if (passPrompts) {
      server.setRequestHandler(ListPromptsRequestSchema, async (request, extra) =>
        (await connectedToolbox()).request(request, ListPromptsResultSchema, { ...DOWNSTREAM_REQUEST_OPTIONS, signal: extra.signal }));
      server.setRequestHandler(GetPromptRequestSchema, async (request, extra) =>
        (await connectedToolbox()).request(request, GetPromptResultSchema, { ...DOWNSTREAM_REQUEST_OPTIONS, signal: extra.signal }));
      if (passPrompts.listChanged) toolbox.setNotificationHandler(PromptListChangedNotificationSchema, passOn);
    }
    if (passResources) {
      server.setRequestHandler(ListResourcesRequestSchema, async (request, extra) =>
        (await connectedToolbox()).request(request, ListResourcesResultSchema, { ...DOWNSTREAM_REQUEST_OPTIONS, signal: extra.signal }));
      server.setRequestHandler(ListResourceTemplatesRequestSchema, async (request, extra) =>
        (await connectedToolbox()).request(request, ListResourceTemplatesResultSchema, { ...DOWNSTREAM_REQUEST_OPTIONS, signal: extra.signal }));
      server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) =>
        (await connectedToolbox()).request(request, ReadResourceResultSchema, { ...DOWNSTREAM_REQUEST_OPTIONS, signal: extra.signal }));
      if (passResources.subscribe) {
        server.setRequestHandler(SubscribeRequestSchema, async (request, extra) =>
          (await connectedToolbox()).request(request, EmptyResultSchema, { ...DOWNSTREAM_REQUEST_OPTIONS, signal: extra.signal }));
        server.setRequestHandler(UnsubscribeRequestSchema, async (request, extra) =>
          (await connectedToolbox()).request(request, EmptyResultSchema, { ...DOWNSTREAM_REQUEST_OPTIONS, signal: extra.signal }));
        toolbox.setNotificationHandler(ResourceUpdatedNotificationSchema, passOn);
      }
      if (passResources.listChanged) toolbox.setNotificationHandler(ResourceListChangedNotificationSchema, passOn);
    }
  }
  // A question answered outside the editor (URL mode) is done: the toolbox tells the editor, through the gate.
  if (downstreamClient && toolboxCapabilities.elicitation?.url) {
    const editor = server;
    downstreamClient.setNotificationHandler(ElicitationCompleteNotificationSchema, notification =>
      editor.notification(notification).catch(err => log.warn('mcp-gate', 'could not pass on a finished question to the editor', { error: err })));
  }

  if (CONFIG.DOWNSTREAM_MCP) {
    // The toolbox's list, page by page as the editor asks (its cursor, nextCursor and _meta unchanged), with the gate's
    // own tools added to the first page.
    server.setRequestHandler(ListToolsRequestSchema, async request => {
      if (!downstreamClient) return { tools: [] };
      const page = await (await connectedToolbox()).request({ method: "tools/list", params: request.params }, ListToolsResultSchema, DOWNSTREAM_REQUEST_OPTIONS);
      const own = gateToolNames();
      const tools: Tool[] = page.tools.filter(tool => {
        if (!own.includes(tool.name)) return true;
        log.warn('mcp-gate', "the toolbox serves a tool with the name of one of the gate's own; the gate's own is listed and answers", { tool: tool.name });
        return false;
      });
      const names = tools.map(t => t.name);
      const firstPage = request.params?.cursor === undefined;
      downstreamToolNames = firstPage ? names : [...new Set([...downstreamToolNames, ...names])];
      if (!firstPage) return { ...page, tools };

      // Advertise expand_elision
      tools.push({
        name: "expand_elision",
        description: "Expand a previously elided block of text using its elisionId",
        inputSchema: inputSchemaOf(EXPAND_ELISION_ARGS),
      });
      // Advertise find_existing (the repository index, REPO_INDEX=on): symbols the repository already defines, no model.
      if (CONFIG.REPO_INDEX) {
        tools.push({
          name: "find_existing",
          description: "Before writing something new: the functions, classes and types this repository already defines that match a few words (a symbol index, no model call). Returns path:line per hit.",
          inputSchema: inputSchemaOf(FIND_EXISTING_ARGS),
        });
      }
      // Advertise ask_elision: a local model answers from the stored original.
      tools.push({
        name: "ask_elision",
        description: "Ask a question about elided text; a local model answers from the full original in a few sentences instead of a 2,000-token page. If it is not found, use expand_elision.",
        inputSchema: inputSchemaOf(ASK_ELISION_ARGS),
      });
      return { ...page, tools };
    });

    // Every call is counted as in flight (src/models/busy.ts), so a shutdown lets it finish first.
    server.setRequestHandler(CallToolRequestSchema, (request, extra) => asRequest(async () => {
      const name = request.params.name;
      const args = request.params.arguments;
      // Undefined when the call states none, as a skill load does: the pipeline then asks and suggests nothing.
      const task = typeof args?.task === 'string' && args.task.trim() ? args.task : undefined;

      // find_existing is the gate's only while the repository index is on; otherwise a toolbox tool of that name answers.
      if (name === "find_existing" && CONFIG.REPO_INDEX) {
        const parsedArgs = FIND_EXISTING_ARGS.safeParse(args ?? {});
        if (!parsedArgs.success) return invalidArguments('find_existing', parsedArgs.error);
        const { query } = parsedArgs.data;
        // The editor's folder (roots/list, asked again while there is none), else a root from a legacy initialize.
        const workspace = (await editorFolder) ?? (await askEditorFolder()) ?? rootUri;
        if (!workspace) throw new Error("find_existing needs a workspace folder; the editor listed none");
        const { findExisting, refreshRepoIndex } = await import('../index/repo-index.js');
        const root = workspace.startsWith('file://') ? fileURLToPath(workspace) : workspace;
        refreshRepoIndex(root);
        const hits = findExisting({ root, query, limit: 10 });
        const text = hits.length === 0
          ? `No existing symbol matches "${query}".`
          : hits.map(h => `${h.path}:${h.line}  ${h.kind} ${h.name}  —  ${h.signature}`).join('\n');
        return { content: [{ type: "text", text }] };
      }

      if (name === "ask_elision") {
        const parsedArgs = ASK_ELISION_ARGS.safeParse(args ?? {});
        if (!parsedArgs.success) return invalidArguments('ask_elision', parsedArgs.error);
        const { elisionId, question } = parsedArgs.data;

        const { getElision, writeEvent, cacheGet, cacheSet, matchMemory } = await import('../ledger/index.js');
        const { estimateTokens, splitByHeadings } = await import('../utils/elision.js');
        const { answerFromText } = await import('../models/reasoning.js');
        const { parseSummary, renderSummary } = await import('../llm-gate/memory.js');
        const { SLM } = await import('../models/slm.js');
        const crypto = await import('node:crypto');
        const record = getElision(elisionId);
        if (!record) throw new Error(`Elision ${elisionId} not found in cache. Cannot answer without the original.`);

        const started = Date.now();
        const lineCount = record.original_text.split('\n').length;
        // What an expand_elision page would have cost the cloud model: the baseline this answer saves against.
        const pageTokens = Math.min(estimateTokens(record.original_text), CONFIG.DISTILL_MAX_TOKENS || 2000);
        // Conversation memory: the newest usable summary for this workspace, from a conversation that began
        // after this session did (the MCP gate has no conversation key; see matchMemory). The cache key
        // carries the memory's fold time, or `nomem`, so an answer made with memory is never served without
        // it, and a newer fold gives a fresh answer.
        const root = rootUri ? (rootUri.startsWith('file://') ? fileURLToPath(rootUri) : rootUri) : null;
        const memory = matchMemory({ root, startedAfter: MCP_SESSION_STARTED_AT });
        const memoryText = memory.row ? (() => { const parsed = parseSummary(memory.row.summary); return parsed ? renderSummary(parsed) : null; })() : null;
        const memoryPart = memory.row && memoryText ? `m${memory.row.folded_at}` : 'nomem';
        const cacheKey = `ask_${elisionId}_${crypto.createHash('sha256').update(question).digest('hex').slice(0, 16)}_${CONFIG.PROMPT_VERSION}_${memoryPart}`;
        let text = cacheGet(cacheKey);
        let meta: Record<string, unknown> = { type: 'ask_elision', elision_id: elisionId, cache_hit: 'exact', memory: { match: memoryText ? memory.match : 'none' } };
        if (text === null) {
          // Chunks fit the local context; the first ASK_MAX_CHUNKS are searched in order, stopping at a hit.
          const chunks = splitByHeadings(record.original_text, ASK_CHUNK_TOKENS).slice(0, ASK_MAX_CHUNKS);
          const slm = new SLM();
          let hit: { answer: string; lines: [number, number] | null; startLine: number } | null = null;
          let checked = 0;
          try {
            for (const chunk of chunks) {
              checked++;
              const res = await answerFromText({ slm, question, text: chunk.text, context: memoryText });
              if (res.found && res.answer.trim()) { hit = { answer: res.answer, lines: res.lines, startLine: chunk.startLine }; break; }
            }
          } catch (err) {
            // The local model failed: a tool error that points at the original, as before no row and nothing cached.
            log.warn('mcp-gate', 'ask_elision: the local model could not answer', { error: err });
            const reason = err instanceof Error ? err.message : String(err);
            return { isError: true, content: [{ type: "text", text: `The local model could not answer (${reason}). Use expand_elision with this id and range {"startLine": 0, "endLine": ${lineCount - 1}} to read the original.` }] };
          }
          text = hit
            ? hit.answer.trim().slice(0, ASK_MAX_ANSWER_CHARS) + (hit.lines ? ` (original lines ${hit.startLine + hit.lines[0]}-${hit.startLine + hit.lines[1]})` : '')
            : `Not found in the elided text (${checked} of ${chunks.length} parts checked). Use expand_elision with this id and range {"startLine": 0, "endLine": ${lineCount - 1}} to read it.`;
          meta = { type: 'ask_elision', elision_id: elisionId, found: hit ? 1 : 0, chunks_checked: checked, chunks: chunks.length, memory: { match: memoryText ? memory.match : 'none' } };
          cacheSet(cacheKey, text);
        }

        // A conditioning row: the page the cloud model would have read is the baseline, the answer the output.
        writeEvent({
          ts: new Date().toISOString(),
          layer: 'mcp',
          request_id: `ask_${crypto.randomUUID()}`,
          route: 'condition',
          is_local_call: 1,
          slm_model: CONFIG.SLM_BRAIN_MODEL,
          api_model: args?.model ? String(args.model) : undefined,
          agent: args?.agent ? String(args.agent) : undefined,
          in_tok: pageTokens,
          out_tok: estimateTokens(text),
          api_in_tok: 0,
          api_out_tok: 0,
          cost_usd: 0,
          slm_latency_s: (Date.now() - started) / 1000,
          api_latency_s: 0,
          slm_gate: 'on',
          meta: JSON.stringify(meta)
        } as any);

        return { content: [{ type: "text", text: rewriteToolReferences(text, downstreamToolNames) }] };
      }

      if (name === "expand_elision") {
        const parsedArgs = EXPAND_ELISION_ARGS.safeParse(args ?? {});
        if (!parsedArgs.success) return invalidArguments('expand_elision', parsedArgs.error);
        const { elisionId, range } = parsedArgs.data;

        // Dynamic imports to prevent circular dependencies at boot
        const { getElision, writeEvent } = await import('../ledger/index.js');
        const { estimateTokens, formatElisionMarker, pageLines } = await import('../utils/elision.js');
        const crypto = await import('node:crypto');
        const record = getElision(elisionId);

        if (record) {
          // An expansion used to embed the original text here (adaptive feedback), which asked Ollama for
          // EMBED_MODEL — a third model that evicts one of the pair slm-gate works with and
          // that this gate never requires. Removed: the adaptive feedback table keeps its readers and
          // gains no rows from expansions.

          // A file read (a tool named exactly read_file or view_file) is re-run through the toolbox, so an edited file
          // is expanded from its current text, not the copy stored at distillation time. Only a re-run that succeeded
          // with text replaces it here, and the stored original is never overwritten: earlier markers and ask_elision
          // still point at it, and an error ("no such file") or an empty result would otherwise erase it for good.
          let textToReturn = record.original_text;

          if (downstreamClient && ['read_file', 'view_file'].includes(record.tool_name)) {
            try {
              const result = await (await connectedToolbox()).request({
                method: "tools/call",
                params: { name: record.tool_name, arguments: JSON.parse(record.args) }
              }, CallToolResultSchema, DOWNSTREAM_REQUEST_OPTIONS);
              const textBlock = result.isError ? undefined : result.content.find(block => block.type === 'text');
              if (textBlock?.type === 'text') textToReturn = textBlock.text;
            } catch (err) {
              log.warn('mcp-gate', 'expand_elision: re-reading the file failed; the stored original is used', { tool: record.tool_name, error: err });
            }
          }

          const lines = textToReturn.split('\n');
          const hasRange = range !== undefined;
          // No range means the whole original, from the top.
          const startLine = hasRange ? Math.max(0, range.startLine) : 0;
          const endLine = hasRange ? Math.min(lines.length - 1, range.endLine) : lines.length - 1;

          // The caller asked for these exact lines, so never cut out the middle of them again:
          // that made a large region impossible to retrieve. Return them in order, one
          // budget-sized page at a time, and say exactly which range to ask for next.
          const page = pageLines({ lines, startLine, endLine, maxTokens: CONFIG.DISTILL_MAX_TOKENS || 2000 });
          const expandedText = page.nextStart === undefined
            ? page.text
            : page.text + formatElisionMarker({ elisionId: elisionId, elidedLinesCount: endLine - page.nextStart + 1, startLine: page.nextStart, endLine: endLine });
          const returned = rewriteToolReferences(expandedText, downstreamToolNames);

          // The expansion row, written once the page is final: the cloud model re-reads `returned`
          // (marker and rewrites included), so its size is charged against the savings
          // (perEventTokensSaved). Its own route: a user feedback signal, not a conditioning event.
          writeEvent({
            ts: new Date().toISOString(),
            layer: 'mcp',
            request_id: `fb_${crypto.randomUUID()}`,
            route: 'feedback',
            is_local_call: 0,
            api_model: args?.model ? String(args.model) : undefined,
            agent: args?.agent ? String(args.agent) : undefined,
            api_in_tok: 0,
            api_out_tok: 0,
            in_tok: 0,
            out_tok: estimateTokens(returned),
            cost_usd: 0,
            slm_latency_s: 0,
            api_latency_s: 0,
            slm_gate: 'on',
            meta: JSON.stringify({
              type: 'distill_feedback', elision_id: elisionId, action: 'expand',
              page: { start: startLine, end: endLine, next: page.nextStart ?? null },
            })
          } as any);

          return { content: [{ type: "text", text: returned }] };
        } else {
          // Missing or expired, try to re-run if we have args
          if (!downstreamClient) throw new Error("Elision not found and no downstream client to re-run.");
          // We don't have tool_name/args if it's missing from cache and user only provided elisionId.
          throw new Error(`Elision ${elisionId} not found in cache. Cannot recover without original tool arguments.`);
        }
      }

      if (!downstreamClient) throw new Error("No downstream client");
      
      // Pass request unchanged downstream, the editor's progress token included. The call's own time limit starts again
      // on the toolbox's progress and does not run out while the toolbox waits for the person to answer one of its
      // questions (callDeadline); the SDK's timer is set past it. The editor's cancellation reaches the toolbox too: the
      // SDK sends it on when the request's signal ends.
      const deadline = callDeadline({ ms: CONFIG.DOWNSTREAM_TIMEOUT_MS, paused: () => questionsWaiting > 0 });
      callsInFlight.set(deadline.stillAlive, extra.requestId);
      const editorToken = extra._meta?.progressToken;
      if (editorToken !== undefined) {
        progressing.set(editorToken, notification => {
          deadline.stillAlive();
          extra.sendNotification(notification).catch(err => log.warn('mcp-gate', 'could not pass on the toolbox\'s progress', { error: err }));
        });
      }
      let result;
      try {
        result = await (await connectedToolbox()).request({
          method: "tools/call",
          params: request.params
        }, CallToolResultSchema, { ...DOWNSTREAM_REQUEST_OPTIONS, timeout: LONGEST_TIMER_MS, signal: AbortSignal.any([deadline.signal, extra.signal]) });
      } finally {
        deadline.stop();
        callsInFlight.delete(deadline.stillAlive);
        if (editorToken !== undefined) progressing.delete(editorToken);
      }
      // Cancelled by the editor as the result arrived: nobody reads it, so it is neither conditioned nor recorded.
      if (extra.signal.aborted) return result;

      // Only the text is conditioned, and once per call: conditionPrompt also grounds, resolves and records.
      // Everything else — pictures and other blocks, the error flag, structured data — goes back as the
      // toolbox sent it, so any toolbox works unchanged.
      type Block = (typeof result.content)[number];
      const textBlocks = result.content.filter((block): block is Extract<Block, { type: 'text' }> => block.type === 'text');
      if (textBlocks.length === 0) return result;

      const joined = textBlocks.map(block => block.text).join('\n\n');
      let conditioned;
      try {
        conditioned = await conditionPrompt({ text: joined, task, rootUri, toolName: name, args });
      } catch (err) {
        // Conditioning failed (the local model or the ledger, say): the toolbox's result goes back exactly as it came.
        log.warn('mcp-gate', 'conditioning failed; the toolbox result goes back unchanged', { tool: name, error: err });
        return result;
      }
      // Conditioning changed nothing: every text block stays as the toolbox sent it (its own annotations and _meta
      // included), with only the toolbox's tool names rewritten in each.
      if (conditioned === joined) {
        return { ...result, content: result.content.map((block): Block => block.type === 'text' ? { ...block, text: rewriteToolReferences(block.text, downstreamToolNames) } : block) };
      }
      // The conditioned text takes the first text block's place; later text blocks are part of it.
      const content = result.content.flatMap((block): Block[] => {
        if (block === textBlocks[0]) return [{ ...block, text: rewriteToolReferences(conditioned, downstreamToolNames) }];
        return block.type === 'text' ? [] : [block];
      });
      return { ...result, content };
    }));

  } else {
    // Standalone mode
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: "condition_prompt",
            description: "Condense and condition a prompt using a local SLM",
            inputSchema: inputSchemaOf(CONDITION_PROMPT_ARGS),
          }
        ]
      };
    });

    server.setRequestHandler(CallToolRequestSchema, request => asRequest(async () => {
      if (request.params.name === "condition_prompt") {
        const parsedArgs = CONDITION_PROMPT_ARGS.safeParse(request.params.arguments ?? {});
        if (!parsedArgs.success) return invalidArguments('condition_prompt', parsedArgs.error);
        const { text, task } = parsedArgs.data;
        const conditioned = await conditionPrompt({ text, task, rootUri });
        return {
          content: [{ type: "text", text: conditioned }]
        };
      }
      throw new Error(`Tool not found: ${request.params.name}`);
    }));
  }

  /** Shutdown: closes the toolbox for good, without the "started again on the next request" warning. */
  const closeToolbox = async () => {
    toolboxClosed = true;
    if (!downstreamClient) return;
    downstreamClient.onclose = undefined;
    await downstreamClient.close();
  };

  return { server, closeToolbox };
}

/**
 * The workspace root from a non-standard initialize message: a `roots` array inside `capabilities` (older clients;
 * the MCP SDK now refuses that initialize), or a top-level `rootUri`. Standard editors send neither.
 */
export function legacyRootUri(params: unknown): string | undefined {
  const hello = params as { capabilities?: { roots?: unknown }; rootUri?: unknown } | undefined;
  const rootsCap = hello?.capabilities?.roots;
  if (Array.isArray(rootsCap) && rootsCap.length > 0 && typeof rootsCap[0]?.uri === 'string') return rootsCap[0].uri;
  return typeof hello?.rootUri === 'string' && hello.rootUri ? hello.rootUri : undefined;
}

/**
 * Holds every message the editor sends until its `initialize` has arrived. The toolbox is connected only then, so the
 * gate knows what the editor supports before it connects; `handOver` gives the transport to the server and delivers
 * the held messages in order.
 */
function holdUntilInitialize(transport: Transport): { initialize: Promise<unknown>; handOver: (server: Server) => Promise<void> } {
  const held: { message: JSONRPCMessage; extra?: MessageExtraInfo }[] = [];
  let received: (params: unknown) => void = () => {};
  const initialize = new Promise<unknown>(resolve => { received = resolve; });
  transport.onmessage = (message, extra) => {
    held.push({ message, extra });
    if ('method' in message && message.method === 'initialize') received(message.params);
  };
  return {
    initialize,
    handOver: async server => {
      // Started already, to read the initialize; Server.connect() starts its transport again, which would throw.
      transport.start = async () => {};
      // connect() keeps a previous onmessage and calls it first on every message: drop the holder.
      transport.onmessage = undefined;
      const connected = server.connect(transport);
      // The server's own onmessage, set by connect() before it returns (re-read: TypeScript still sees `undefined`).
      const deliver = (transport as Transport).onmessage;
      for (const { message, extra } of held.splice(0)) deliver?.(message, extra);
      await connected;
    },
  };
}

/**
 * Serves the editor over stdio or HTTP (MCP_GATE_TRANSPORT): waits for the editor's initialize message, then creates
 * the server (connecting the toolbox, if any) and answers it.
 *
 * @param options.notices Set-up problems from the start-up checks, passed to the AI in the instructions
 * @returns `listening`: the HTTP servers (tests close them), none for stdio. `ready`: settles once the editor's
 *   initialize has been handed to the server (in HTTP mode, the first session's); rejects when the server cannot be
 *   created (the toolbox did not start). `closeToolbox`: for shutdown, closes every toolbox started so far (in HTTP
 *   mode, one per editor session).
 */
export async function serve(options: { notices?: readonly { message: string; fix: string }[] } = {}): Promise<{ listening: HttpServer[]; ready: Promise<void>; closeToolbox: () => Promise<void> }> {
  const sinks = ['sqlite'];
  if (CONFIG.LANGFUSE_PUBLIC_KEY && CONFIG.LANGFUSE_SECRET_KEY && CONFIG.LANGFUSE_HOST) {
    sinks.push('langfuse');
  }
  const sinksStr = `sinks: [${sinks.join(', ')}]`;
  /**
   * Waits for the editor's initialize on `transport`, creates the server for it (starting the toolbox) and hands it
   * the held messages. `onCreated` gets the server's toolbox closer as soon as the server exists.
   */
  const answer = async (params: {
    hold: ReturnType<typeof holdUntilInitialize>;
    onCreated: (closeToolbox: () => Promise<void>) => void;
    beforeHandOver?: () => void;
  }) => {
    const initialize = await params.hold.initialize;
    const rootUri = legacyRootUri(initialize);
    log.info('mcp-gate', 'workspace root received', { rootUri: rootUri || 'none' });
    // What the editor supports, as the SDK reads it; an initialize it refuses gets its error from the server.
    const editorCapabilities = ClientCapabilitiesSchema.safeParse((initialize as { capabilities?: unknown } | undefined)?.capabilities).data;
    const created = await createServer({ notices: options.notices, rootUri, editorCapabilities });
    params.onCreated(created.closeToolbox);
    params.beforeHandOver?.();
    await params.hold.handOver(created.server);
  };

  if (CONFIG.MCP_GATE_TRANSPORT === 'stdio') {
    // stdout carries the protocol: anything printed while the server starts goes to stderr instead.
    const originalStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
    log.info('mcp-gate', `Stdio server starting. ${sinksStr}`);
    const transport = new StdioServerTransport();
    const hold = holdUntilInitialize(transport);
    await transport.start();
    // The server's toolbox closer, once the server exists (it is created when the editor's initialize arrives).
    let closeCreated: () => Promise<void> = async () => {};
    await answer({ hold, onCreated: close => { closeCreated = close; }, beforeHandOver: () => { process.stdout.write = originalStdoutWrite; } });
    return { listening: [], ready: Promise.resolve(), closeToolbox: () => closeCreated() };
  }

  // This server's tools can read and patch files. Being on this computer is not enough: any program or account here
  // could take the one session first, so every request carries the client token the model gate uses too.
  const token = CONFIG.LLM_GATE_CLIENT_TOKEN;
  if (!token) {
    throw new Error(`MCP_GATE_TRANSPORT=http needs LLM_GATE_CLIENT_TOKEN: without it, any program on this computer could take over slm-gate and call the toolbox's tools. Add LLM_GATE_CLIENT_TOKEN to ${CONFIG.HOME_DIR}/.env (\`openssl rand -hex 32\` makes one), and have your editor send it as the header "Authorization: Bearer <token>". Or use MCP_GATE_TRANSPORT=stdio, where your editor starts slm-gate itself.`);
  }
  const { tokenMatches } = await import('../llm-gate/upstream-key.js');
  const { randomUUID } = await import('node:crypto');

  // One session per editor connection, each with its own server and toolbox, so a restarted editor (or a second one)
  // starts afresh. An editor that goes away rarely ends its session, so at most MAX_HTTP_SESSIONS stay open: the
  // oldest is closed, with its toolbox, when another starts.
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  // Every session's toolbox closer, including sessions still starting, for shutdown.
  const toolboxClosers = new Set<() => Promise<void>>();
  let settleReady: { resolve: () => void; reject: (err: unknown) => void } | undefined;
  const ready = new Promise<void>((resolve, reject) => { settleReady = { resolve, reject }; });

  const startSession = async (): Promise<StreamableHTTPServerTransport> => {
    let closeSessionToolbox: (() => Promise<void>) | undefined;
    let ended = false;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => {
        sessions.set(id, transport);
        // Map order is start order: the first is the oldest.
        const oldest = sessions.size > MAX_HTTP_SESSIONS ? sessions.values().next().value : undefined;
        if (oldest) {
          log.info('mcp-gate', `more than ${MAX_HTTP_SESSIONS} editor sessions; the oldest is closed`);
          void oldest.close().catch(err => log.warn('mcp-gate', 'could not close an old editor session', { error: err }));
        }
      },
    });
    // Kept by Server.connect, which runs its own onclose after this one.
    transport.onclose = () => {
      ended = true;
      if (transport.sessionId) sessions.delete(transport.sessionId);
      if (closeSessionToolbox) {
        toolboxClosers.delete(closeSessionToolbox);
        void closeSessionToolbox().catch(err => log.warn('mcp-gate', 'could not close a session\'s toolbox', { error: err }));
      }
    };
    const hold = holdUntilInitialize(transport);
    await transport.start();
    const answered = answer({
      hold,
      onCreated: close => {
        closeSessionToolbox = close;
        // A session that ended while its toolbox was starting closes the toolbox at once.
        if (ended) void close().catch(err => log.warn('mcp-gate', 'could not close a session\'s toolbox', { error: err }));
        else toolboxClosers.add(close);
      },
    });
    answered.then(() => settleReady?.resolve(), err => {
      // The first session decides `ready` (the gate exits when it cannot serve at all); a later one only logs.
      if (settleReady) settleReady.reject(err);
      else log.error('mcp-gate', 'an editor session could not start', { error: err });
      void transport.close().catch(() => {});
    }).finally(() => { settleReady = undefined; });
    return transport;
  };
  // Only programs on this computer, and only with the token.
  const listening = await listenOnThisComputer({
    handler: (req, res) => {
      if (!isLocalRequest(req.headers)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'slm-gate only accepts requests from programs on this computer' }, id: null }));
        return;
      }
      const bearer = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '')?.[1];
      if (!tokenMatches(bearer, token)) {
        res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'slm-gate needs its client token: send the header "Authorization: Bearer <LLM_GATE_CLIENT_TOKEN>"' }, id: null }));
        return;
      }
      const sessionId = req.headers['mcp-session-id'];
      if (typeof sessionId === 'string') {
        const session = sessions.get(sessionId);
        if (session) {
          void session.handleRequest(req, res);
        } else {
          // Ended, closed as the oldest, or from before a restart: the editor starts a new session with initialize.
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }));
        }
        return;
      }
      // No session yet: a new one, whose transport answers anything but an initialize with its own error.
      startSession().then(transport => transport.handleRequest(req, res)).catch(err => {
        log.error('mcp-gate', 'could not start an editor session', { error: err });
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'slm-gate could not start a session' }, id: null }));
      });
    },
    port: CONFIG.MCP_GATE_PORT,
    onListening: () => log.info('mcp-gate', `HTTP Streamable server running on port ${CONFIG.MCP_GATE_PORT}, for programs on this computer only. ${sinksStr}`),
  });
  const closeToolbox = async () => { await Promise.all([...toolboxClosers].map(close => close())); };
  return { listening, ready, closeToolbox };
}
