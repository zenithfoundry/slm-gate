/**
 * @fileoverview Forwards a model request, unchanged, to the provider its wire format belongs to.
 *
 * The gate never translates between formats and never swaps credentials: every client header except
 * hop-by-hop ones and the gate's own (x-llm-upstream, x-llm-gate-token) goes upstream, so the tool keeps its
 * own login (API key, claude.ai login, ChatGPT login). An automated client that holds no key names its
 * provider in x-llm-upstream instead, and the gate may add that provider's key (upstream-key.ts says when).
 * Bytes pass through raw in both directions. That rules out `fetch`, which decompresses a
 * response but keeps its `content-encoding` header — Claude Code's streams arrive gzip-encoded.
 * The only timeout is on the provider starting to answer (UPSTREAM_HEADERS_TIMEOUT_MS); a stream then runs
 * to its end, however long, and there is no retry: every tool retries itself.
 */
import http from 'node:http';
import https from 'node:https';
import { CONFIG } from '../config.js';

/**
 * How long the provider may take to start answering: connecting plus the wait for the response headers.
 * Generous, because a non-streaming reply's headers arrive only once the whole answer is ready.
 */
export const UPSTREAM_HEADERS_TIMEOUT_MS = 10 * 60_000;

export type WireFormat = 'anthropic' | 'chat-completions' | 'responses' | 'gemini';

/** The request header an automated client names its provider with. The gate's own: never forwarded. */
export const UPSTREAM_HEADER = 'x-llm-upstream';
/** The request header carrying LLM_GATE_CLIENT_TOKEN. The gate's own: never forwarded. */
export const CLIENT_TOKEN_HEADER = 'x-llm-gate-token';

/** The provider a request goes to, as the ledger records it. */
export type UpstreamName = 'anthropic' | 'openai' | 'chatgpt' | 'google' | 'mistral' | 'ollama';

/** A named upstream's key: the setting that holds it, and how the provider takes it. */
export interface UpstreamKey {
  setting: 'UPSTREAM_ANTHROPIC_KEY' | 'UPSTREAM_OPENAI_KEY' | 'UPSTREAM_GEMINI_KEY' | 'UPSTREAM_MISTRAL_KEY';
  scheme: 'x-api-key' | 'bearer';
}

export interface UpstreamRoute {
  format: WireFormat;
  url: URL;
  /** True for calls that produce a reply; false for hello pings, model lists and token counts. */
  generation: boolean;
  upstream: UpstreamName;
  /**
   * Set when the client named the upstream (x-llm-upstream): its key (null for one that takes none), and the
   * setting holding its address, which a refusal names.
   */
  named?: { key: UpstreamKey | null; urlSetting: string };
  /** Gemini names the model in the path instead of the body. */
  pathModel?: string;
  /** Gemini streams per path: server-sent events with `?alt=sse`, otherwise a JSON array. */
  geminiStream?: 'sse' | 'json-array';
}

export interface ForwardOutcome {
  status: number;
  durationMs: number;
  bytesOut: number;
  clientAborted: boolean;
  error?: string;
}

/** Listed in the 404 a tool gets for any other path. */
export const SUPPORTED_PATHS = [
  'POST /v1/messages',
  'POST /v1/messages/count_tokens',
  'HEAD /api/hello',
  'GET /v1/models (with an anthropic-version header)',
  'POST /v1/chat/completions',
  'POST /v1/responses',
  'POST /v1beta/models/{model}:generateContent',
  'POST /v1beta/models/{model}:streamGenerateContent',
  'POST /v1beta/models/{model}:countTokens',
];

// Describe this hop, not the request, so they are never forwarded in either direction.
const HOP_BY_HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'proxy-connection', 'upgrade', 'te', 'trailer']);

// countTokens is included because Gemini CLI sends it for prompts that carry media.
const GEMINI_PATH = /^\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent|countTokens)$/;

/**
 * The upstream address for a request: the configured base, with the request's path and query added through
 * URL's own setters. Those can only ever change the path and the query, never the scheme, host or port, so
 * nothing a client sends can point the gate at another address. Joining them as one string would let a path
 * that does not start with `/` (`@other.host/…`) change the host.
 */
function upstreamUrl(params: { base: string; path: string; search: string }): URL {
  const url = new URL(params.base);
  url.pathname = url.pathname.replace(/\/+$/, '') + params.path;
  url.search = params.search;
  return url;
}

/**
 * PROVISIONAL (Slice 0 finding F24, not yet confirmed against a real Codex ChatGPT login): a ChatGPT
 * login sends a ChatGPT access token, which is a JWT, plus a `chatgpt-account-id` header; an API-key
 * login sends an `sk-` key. Only the former may go to the ChatGPT backend.
 */
function isChatgptLogin(headers: http.IncomingHttpHeaders): boolean {
  if (headers['chatgpt-account-id'] !== undefined) return true;
  const token = /^Bearer\s+(.+)$/i.exec(String(headers.authorization ?? ''))?.[1] ?? '';
  return /^eyJ[\w-]*\.[\w-]+\.[\w-]*$/.test(token);
}

/**
 * Picks the upstream for a request from its path (and, where two formats share a path, its headers).
 *
 * @param params.pathAndQuery The request target as received, e.g. `/v1/messages?beta=true`
 * @param params.headers The client's request headers
 * @returns The route, or null when the gate does not handle that path
 */
export function resolveUpstream(params: { pathAndQuery: string; headers: http.IncomingHttpHeaders }): UpstreamRoute | null {
  const { pathAndQuery, headers } = params;
  const { pathname, search } = new URL(pathAndQuery, 'http://gate.local');
  const anthropic = (generation: boolean): UpstreamRoute =>
    ({ format: 'anthropic', url: upstreamUrl({ base: CONFIG.UPSTREAM_ANTHROPIC_URL, path: pathname, search }), generation, upstream: 'anthropic' });

  switch (pathname) {
    case '/v1/messages':
      return anthropic(true);
    case '/v1/messages/count_tokens':
    case '/api/hello':
      return anthropic(false);
    case '/v1/models':
      // OpenAI-format tools list models on the same path; only Anthropic clients send this header.
      return headers['anthropic-version'] === undefined ? null : anthropic(false);
    case '/v1/chat/completions':
      return { format: 'chat-completions', url: upstreamUrl({ base: CONFIG.UPSTREAM_OPENAI_URL, path: '/chat/completions', search }), generation: true, upstream: 'openai' };
    case '/v1/responses': {
      const chatgpt = isChatgptLogin(headers);
      const base = chatgpt ? CONFIG.UPSTREAM_CHATGPT_URL : CONFIG.UPSTREAM_OPENAI_URL;
      return { format: 'responses', url: upstreamUrl({ base, path: '/responses', search }), generation: true, upstream: chatgpt ? 'chatgpt' : 'openai' };
    }
  }

  const gemini = GEMINI_PATH.exec(pathname);
  if (!gemini) return null;
  return {
    format: 'gemini',
    url: upstreamUrl({ base: CONFIG.UPSTREAM_GEMINI_URL, path: pathname, search }),
    generation: gemini[2] !== 'countTokens',
    upstream: 'google',
    pathModel: gemini[1],
    ...(gemini[2] === 'streamGenerateContent'
      ? { geminiStream: new URLSearchParams(search).get('alt') === 'sse' ? 'sse' as const : 'json-array' as const }
      : {}),
  };
}

/** A gate path a named upstream accepts: its wire format and the path under the upstream's address. */
interface NamedPath {
  format: WireFormat;
  path: string;
  generation: boolean;
}

interface NamedUpstreamSpec {
  /** The setting holding its address. */
  base: 'UPSTREAM_ANTHROPIC_URL' | 'UPSTREAM_OPENAI_URL' | 'UPSTREAM_GEMINI_OPENAI_URL' | 'UPSTREAM_MISTRAL_URL' | 'UPSTREAM_OLLAMA_URL';
  paths: Readonly<Record<string, NamedPath>>;
  key: UpstreamKey | null;
}

const CHAT_COMPLETIONS = { '/v1/chat/completions': { format: 'chat-completions', path: '/chat/completions', generation: true } } as const;

/** The upstreams a client can name with x-llm-upstream, and the only gate paths each one accepts. */
const NAMED_UPSTREAMS = {
  anthropic: {
    base: 'UPSTREAM_ANTHROPIC_URL',
    paths: {
      '/v1/messages': { format: 'anthropic', path: '/v1/messages', generation: true },
      '/v1/messages/count_tokens': { format: 'anthropic', path: '/v1/messages/count_tokens', generation: false },
    },
    key: { setting: 'UPSTREAM_ANTHROPIC_KEY', scheme: 'x-api-key' },
  },
  openai: {
    base: 'UPSTREAM_OPENAI_URL',
    paths: { ...CHAT_COMPLETIONS, '/v1/responses': { format: 'responses', path: '/responses', generation: true } },
    key: { setting: 'UPSTREAM_OPENAI_KEY', scheme: 'bearer' },
  },
  google: { base: 'UPSTREAM_GEMINI_OPENAI_URL', paths: CHAT_COMPLETIONS, key: { setting: 'UPSTREAM_GEMINI_KEY', scheme: 'bearer' } },
  mistral: { base: 'UPSTREAM_MISTRAL_URL', paths: CHAT_COMPLETIONS, key: { setting: 'UPSTREAM_MISTRAL_KEY', scheme: 'bearer' } },
  ollama: { base: 'UPSTREAM_OLLAMA_URL', paths: CHAT_COMPLETIONS, key: null },
} satisfies Record<string, NamedUpstreamSpec>;

type NamedUpstream = keyof typeof NAMED_UPSTREAMS;

function isNamedUpstream(name: string): name is NamedUpstream {
  return Object.hasOwn(NAMED_UPSTREAMS, name);
}

/**
 * Picks the upstream a client named with x-llm-upstream. Only that upstream is ever used, and only on a
 * path it accepts: the ChatGPT backend, the native Gemini paths and the auxiliary calls are never reached this way.
 *
 * @param params.name The x-llm-upstream value
 * @param params.pathAndQuery The request target as received
 * @returns The route, or the problem to refuse the request with (an unknown name, or a path that upstream does not accept)
 */
export function resolveNamedUpstream(params: { name: string; pathAndQuery: string }): { route: UpstreamRoute } | { problem: string } {
  const { name, pathAndQuery } = params;
  if (!isNamedUpstream(name)) {
    return { problem: `${UPSTREAM_HEADER} must be one of ${Object.keys(NAMED_UPSTREAMS).join(', ')}` };
  }
  const spec: NamedUpstreamSpec = NAMED_UPSTREAMS[name];
  const { pathname, search } = new URL(pathAndQuery, 'http://gate.local');
  if (!Object.hasOwn(spec.paths, pathname)) {
    return { problem: `${UPSTREAM_HEADER} ${name} accepts ${Object.keys(spec.paths).join(', ')}, not ${pathname}` };
  }
  const target = spec.paths[pathname];
  return {
    route: {
      format: target.format,
      url: upstreamUrl({ base: CONFIG[spec.base], path: target.path, search }),
      generation: target.generation,
      upstream: name,
      named: { key: spec.key, urlSetting: spec.base },
    },
  };
}

function withoutHopByHop(headers: http.IncomingHttpHeaders, keep?: string): http.OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_BY_HOP.has(name) || name === keep));
}

/**
 * Sends the request upstream and pipes the response back as it arrives, without changing either.
 *
 * @param params.req The client request (its method and headers are forwarded)
 * @param params.res The client response; upstream status, headers and body are written to it
 * @param params.body The request body exactly as received
 * @param params.route Where to send it
 * @param params.addHeaders Headers the gate adds: a named upstream's key (upstream-key.ts). Never logged.
 * @param params.headersTimeoutMs Give up (502) when no response headers arrive within this (default UPSTREAM_HEADERS_TIMEOUT_MS)
 * @returns Resolves once the response has ended, failed, or the client has gone away
 */
export function forwardRequest(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  body: Buffer;
  route: UpstreamRoute;
  addHeaders?: Record<string, string>;
  headersTimeoutMs?: number;
}): Promise<ForwardOutcome> {
  const { req, res, body, route, addHeaders = {}, headersTimeoutMs = UPSTREAM_HEADERS_TIMEOUT_MS } = params;
  const started = Date.now();
  const headers = withoutHopByHop(req.headers);
  // For the gate alone, on every request: the client token must never reach a provider.
  delete headers[UPSTREAM_HEADER];
  delete headers[CLIENT_TOKEN_HEADER];
  Object.assign(headers, addHeaders);
  if (body.length > 0) headers['content-length'] = body.length;
  const transport = route.url.protocol === 'https:' ? https : http;

  return new Promise(resolve => {
    let settled = false;
    let status = 0;
    let bytesOut = 0;
    const settle = (outcome: Partial<ForwardOutcome> = {}) => {
      if (settled) return;
      settled = true;
      resolve({ status, durationMs: Date.now() - started, bytesOut, clientAborted: false, ...outcome });
    };

    // When the gate adds its own key, the provider's certificate is always checked, even if
    // NODE_TLS_REJECT_UNAUTHORIZED=0 has switched checking off for this process: an unverified connection could
    // be anyone's, and the key would be theirs. node:http never follows redirects, so the key is never sent on
    // to a second address either.
    const keyed = Object.keys(addHeaders).length > 0;
    const upstreamReq = transport.request(route.url, { method: req.method, headers, ...(keyed ? { rejectUnauthorized: true } : {}) }, upstreamRes => {
      status = upstreamRes.statusCode ?? 502;
      // content-length stays: the bytes pass through unchanged, so it is still correct.
      res.writeHead(status, withoutHopByHop(upstreamRes.headers, 'content-length'));
      upstreamRes.on('data', (chunk: Buffer) => { bytesOut += chunk.length; });
      upstreamRes.pipe(res);
      upstreamRes.on('end', () => settle());
      // The upstream dropped mid-stream, or was destroyed after the client left. pipe() does not
      // pass source errors on, and an unhandled one would crash the gate.
      upstreamRes.on('error', err => {
        settle({ error: err.message });
        res.destroy(err);
      });
    });

    // Only the headers are timed: once they are in, the body streams for as long as the reply takes.
    const headersTimer = setTimeout(() => {
      upstreamReq.destroy(new Error(`no response within ${headersTimeoutMs} ms`));
    }, headersTimeoutMs);
    headersTimer.unref();
    upstreamReq.once('response', () => clearTimeout(headersTimer));
    upstreamReq.once('close', () => clearTimeout(headersTimer));

    upstreamReq.on('error', err => {
      // A dual-stack host refusing every address raises an AggregateError with an empty message.
      const detail = err instanceof AggregateError ? err.errors.map(String).join('; ') : err.message;
      settle({ status: 502, error: detail });
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy(err);
        return;
      }
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        error: { type: 'slm_gate_upstream_unreachable', message: `slm-gate could not reach ${route.url.origin}: ${detail}` },
      }));
    });

    // The tool gave up (Esc, its own timeout): stop the upstream generation too.
    res.on('close', () => {
      if (res.writableFinished) return;
      settle({ clientAborted: true });
      upstreamReq.destroy();
    });

    upstreamReq.end(body);
  });
}
