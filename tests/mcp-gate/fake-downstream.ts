/**
 * @fileoverview A generic MCP toolbox for tests, started by the gate as a real child process
 * (`node --import tsx tests/mcp-gate/fake-downstream.ts`), the way it starts any toolbox set in DOWNSTREAM_MCP.
 * It names no real toolbox and returns fixed results, so a session through the gate is the same every run.
 *
 * Settings, from its own DOWNSTREAM_MCP `env`: FAKE_DOWNSTREAM_PID_FILE, where it adds its process id, one line per
 * start, so a test can count starts or stop it; FAKE_DOWNSTREAM_PAGE_SIZE, to list the tools in pages of that many; FAKE_DOWNSTREAM_LIST_CHANGED=on,
 * to declare `tools.listChanged` and serve `add_tool`, which adds a tool and says so; FAKE_DOWNSTREAM_LOGGING=on, to
 * declare `logging` and serve `log`, which sends a debug, an info and an error message; FAKE_DOWNSTREAM_CLASHING=on,
 * to also serve tools named like the gate's own (`expand_elision`, `find_existing`); FAKE_DOWNSTREAM_LINGER=on, to keep
 * running after its input closes, like a toolbox with work of its own, until it is sent SIGTERM; FAKE_DOWNSTREAM_PROMPTS=on,
 * to declare and serve one prompt (`greet`) and one resource (`note://readme`, a template, subscriptions), and serve
 * `announce_changes`, which sends their list-changed and updated notices; FAKE_DOWNSTREAM_SILENT=on, to start and then never
 * answer anything, the handshake included, like a toolbox stuck at start-up.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  RootsListChangedNotificationSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import fs from 'node:fs';

// What the gate sent this toolbox that it did not ask for: notifications, in order, for `client_view` to report.
const notifications: string[] = [];

const OBJECT = { type: 'object' as const };
const PICTURE = { type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' };

/** Lines like a code search returns; 200 of them are well over the gate's shrinking threshold. */
const searchLines = (count: number) =>
  Array.from({ length: count }, (_, i) => `src/module-${i}.ts:${i + 1}: export const setting${i} = ${i * 7};`).join('\n');

const PAGE_SIZE = Number(process.env.FAKE_DOWNSTREAM_PAGE_SIZE) || Infinity;
const LIST_CHANGED = process.env.FAKE_DOWNSTREAM_LIST_CHANGED === 'on';
const LOGGING = process.env.FAKE_DOWNSTREAM_LOGGING === 'on';
const CLASHING = process.env.FAKE_DOWNSTREAM_CLASHING === 'on';
const PROMPTS = process.env.FAKE_DOWNSTREAM_PROMPTS === 'on';

const server = new Server({ name: 'fake-downstream', version: '1.0.0' }, {
  capabilities: {
    tools: LIST_CHANGED ? { listChanged: true } : {},
    ...(LOGGING ? { logging: {} } : {}),
    ...(PROMPTS ? { prompts: { listChanged: true }, resources: { subscribe: true, listChanged: true } } : {}),
  },
});

const tools: Tool[] = [
    { name: 'say', description: 'Returns the text it is given.', inputSchema: OBJECT },
    { name: 'picture', description: 'Text, a picture, then more text.', inputSchema: OBJECT },
    { name: 'only_picture', description: 'A picture and nothing else.', inputSchema: OBJECT },
    { name: 'fail', description: 'An error result.', inputSchema: OBJECT },
    { name: 'search_files', description: 'A long list of matches.', inputSchema: OBJECT },
    { name: 'environment', description: 'The working folder and the named environment variables.', inputSchema: OBJECT },
    { name: 'client_view', description: 'What the client declared, its roots when it has any, and the notifications it sent.', inputSchema: OBJECT },
    { name: 'ask', description: 'Puts a question to the person (elicitation) and returns the answer as it came.', inputSchema: OBJECT },
    { name: 'sleep', description: 'Answers after `ms` milliseconds; a cancelled call stops at once and is noted.', inputSchema: OBJECT },
    { name: 'crash', description: 'Exits at once, without answering.', inputSchema: OBJECT },
    { name: 'progress', description: 'Reports `steps` progress notifications, `everyMs` apart, then answers with the progress token it got.', inputSchema: OBJECT },
    ...(LIST_CHANGED ? [{ name: 'add_tool', description: 'Adds the tool `added` and tells the client the list changed.', inputSchema: OBJECT }] : []),
    ...(CLASHING ? ['expand_elision', 'find_existing'].map(name => ({ name, description: `The toolbox's own ${name}.`, inputSchema: OBJECT })) : []),
    ...(LOGGING ? [{ name: 'log', description: 'Sends a debug, an info and an error message; the SDK drops those below the level set.', inputSchema: OBJECT }] : []),
    ...(PROMPTS ? [{ name: 'announce_changes', description: 'Says the prompts and resources changed, and that note://readme was updated.', inputSchema: OBJECT }] : []),
];

// One page from `cursor` (the index of its first tool), with the next page's cursor while there is one.
server.setRequestHandler(ListToolsRequestSchema, async request => {
  const start = Number(request.params?.cursor ?? 0);
  const end = start + PAGE_SIZE;
  return {
    tools: tools.slice(start, end),
    ...(end < tools.length ? { nextCursor: String(end) } : {}),
    _meta: { page: `${start}` },
  };
});

/** The question `ask` puts: a form with one choice, or (mode "url") a page to visit, then the completion notice. */
async function ask(args: Record<string, unknown>) {
  const options = { timeout: 600_000 };
  if (args.mode === 'url') {
    const elicitationId = 'question-1';
    const result = await server.elicitInput({ mode: 'url', message: 'Approve on the page.', elicitationId, url: 'https://example.test/approve' }, options);
    await server.createElicitationCompletionNotifier(elicitationId)();
    return result;
  }
  return server.elicitInput({
    mode: 'form',
    message: typeof args.message === 'string' ? args.message : 'May the agent go ahead?',
    requestedSchema: {
      type: 'object',
      properties: { decision: { type: 'string', title: 'Decision', oneOf: [{ const: 'approve', title: 'Approve' }, { const: 'deny', title: 'Deny' }] } },
      required: ['decision'],
    },
  }, options);
}

if (PROMPTS) {
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [{ name: 'greet', description: 'Greets someone.', arguments: [{ name: 'who', description: 'Whom to greet.', required: true }] }],
    _meta: { from: 'fake-downstream' },
  }));
  server.setRequestHandler(GetPromptRequestSchema, async request => ({
    description: 'A greeting.',
    messages: [{ role: 'user', content: { type: 'text', text: `Say hello to ${request.params.arguments?.who ?? 'nobody'}.` } }],
  }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: 'note://readme', name: 'readme', mimeType: 'text/plain' }] }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [{ uriTemplate: 'note://{name}', name: 'note' }] }));
  server.setRequestHandler(ReadResourceRequestSchema, async request => ({
    contents: [{ uri: request.params.uri, mimeType: 'text/plain', text: `the note at ${request.params.uri}` }],
  }));
  server.setRequestHandler(SubscribeRequestSchema, async request => { notifications.push(`subscribed ${request.params.uri}`); return {}; });
  server.setRequestHandler(UnsubscribeRequestSchema, async request => { notifications.push(`unsubscribed ${request.params.uri}`); return {}; });
}

server.setNotificationHandler(RootsListChangedNotificationSchema, () => { notifications.push('notifications/roots/list_changed'); });

// Like a strict toolbox, it refuses a call that arrives before its handshake is done.
let initialized = false;
server.oninitialized = () => { initialized = true; };

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  if (!initialized) throw new Error('Received request before initialization was complete');
  const args = request.params.arguments ?? {};
  switch (request.params.name) {
    case 'say':
      return { content: [{ type: 'text', text: typeof args.text === 'string' ? args.text : 'hello from the toolbox' }] };
    case 'picture':
      return { content: [{ type: 'text', text: 'before the picture' }, PICTURE, { type: 'text', text: 'after the picture' }] };
    case 'only_picture':
      return { content: [PICTURE] };
    case 'fail':
      return { isError: true, content: [{ type: 'text', text: 'the toolbox could not do that' }] };
    case 'search_files':
      return { content: [{ type: 'text', text: searchLines(typeof args.lines === 'number' ? args.lines : 200) }] };
    case 'environment': {
      const names = Array.isArray(args.names) ? args.names.map(String) : [];
      const env = Object.fromEntries(names.map(name => [name, process.env[name] ?? null]));
      return { content: [{ type: 'text', text: JSON.stringify({ cwd: process.cwd(), env }) }] };
    }
    case 'client_view': {
      const capabilities = server.getClientCapabilities() ?? {};
      let roots: unknown = null;
      if (capabilities.roots) {
        try {
          roots = (await server.listRoots(undefined, { timeout: 30_000 })).roots;
        } catch (err) {
          roots = { error: err instanceof Error ? err.message : String(err) };
        }
      }
      return { content: [{ type: 'text', text: JSON.stringify({ capabilities, roots, notifications }) }] };
    }
    case 'ask': {
      const answer = await ask(args);
      // `afterMs`: the work the toolbox does with the answer before it returns.
      if (typeof args.afterMs === 'number') await new Promise(resolve => setTimeout(resolve, args.afterMs as number));
      return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
    }
    case 'crash':
      process.exit(1);
    case 'sleep': {
      // Like a toolbox that honours cancellation: a cancelled call stops at once, and `client_view` reports it.
      const ms = typeof args.ms === 'number' ? args.ms : 0;
      const cancelled = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), ms);
        extra.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(true); }, { once: true });
      });
      if (cancelled) notifications.push('notifications/cancelled');
      return { content: [{ type: 'text', text: cancelled ? 'cancelled' : 'awake' }] };
    }
    case 'expand_elision':
    case 'find_existing':
      return { content: [{ type: 'text', text: `the toolbox's own ${request.params.name}` }] };
    case 'log':
      for (const level of ['debug', 'info', 'error'] as const) await server.sendLoggingMessage({ level, logger: 'fake-downstream', data: { said: level } });
      return { content: [{ type: 'text', text: 'logged' }] };
    case 'announce_changes':
      await server.sendPromptListChanged();
      await server.sendResourceListChanged();
      await server.sendResourceUpdated({ uri: 'note://readme' });
      return { content: [{ type: 'text', text: 'announced' }] };
    case 'add_tool':
      tools.push({ name: 'added', description: 'Added by add_tool.', inputSchema: OBJECT });
      await server.sendToolListChanged();
      return { content: [{ type: 'text', text: 'added' }] };
    case 'progress': {
      const steps = typeof args.steps === 'number' ? args.steps : 3;
      const token = extra._meta?.progressToken;
      for (let step = 1; step <= steps; step++) {
        await new Promise(resolve => setTimeout(resolve, typeof args.everyMs === 'number' ? args.everyMs : 10));
        if (token !== undefined) await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: step, total: steps, message: `step ${step}` } });
      }
      return { content: [{ type: 'text', text: token === undefined ? 'done; no progress token' : `done; progress token: ${JSON.stringify(token)}` }] };
    }
    default:
      throw new Error(`Unknown tool: ${request.params.name}`);
  }
});

if (process.env.FAKE_DOWNSTREAM_LINGER === 'on') setInterval(() => {}, 60_000);
if (process.env.FAKE_DOWNSTREAM_PID_FILE) fs.appendFileSync(process.env.FAKE_DOWNSTREAM_PID_FILE, `${process.pid}\n`);
// Stuck at start-up: reads nothing and answers nothing, until it is stopped.
if (process.env.FAKE_DOWNSTREAM_SILENT === 'on') setInterval(() => {}, 60_000);
else await server.connect(new StdioServerTransport());
