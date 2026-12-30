import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import * as fc from 'fast-check';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * Requests that name their upstream (x-llm-upstream), sent to the real gate in front of one local stub that stands
 * in for all five providers (each under its own path prefix). Config is read once at import, so the stub listens
 * and the env is set before the gate modules load. Every key and token here is a fake; the tests check which one
 * reaches which upstream, and that none of them appears anywhere else.
 */

const KEYS = {
  UPSTREAM_ANTHROPIC_KEY: 'fake-anthropic-key-5f2c',
  UPSTREAM_OPENAI_KEY: 'fake-openai-key-81ad',
  UPSTREAM_GEMINI_KEY: 'fake-gemini-key-c03e',
  UPSTREAM_MISTRAL_KEY: 'fake-mistral-key-9b47',
};
const CLIENT_TOKEN = 'fake-client-token-2d6e-0123456789abcdef';
const SECRETS = [...Object.values(KEYS), CLIENT_TOKEN];

interface Received {
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** What the stub received, by the x-test-id each test sends. */
const received = new Map<string, Received>();
let nextId = 0;
const logs: string[] = [];

async function stubUpstream(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  received.set(String(req.headers['x-test-id']), { url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
  if (req.headers['x-test-mode'] === 'drop') {
    req.socket.destroy();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true}');
}

function listen(server: http.Server): Promise<number> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

let upstream: http.Server;
let gate: http.Server;
let remoteGate: http.Server;
let gatePort: number;
let remoteGatePort: number;
let getDb: typeof import('../../src/ledger/index.js').getDb;

beforeAll(async () => {
  upstream = http.createServer((req, res) => void stubUpstream(req, res));
  const base = `http://127.0.0.1:${await listen(upstream)}`;
  process.env.UPSTREAM_ANTHROPIC_URL = `${base}/anthropic`;
  process.env.UPSTREAM_OPENAI_URL = `${base}/openai/v1`;
  process.env.UPSTREAM_CHATGPT_URL = `${base}/chatgpt/codex`;
  process.env.UPSTREAM_GEMINI_OPENAI_URL = `${base}/google/v1beta/openai`;
  process.env.UPSTREAM_MISTRAL_URL = `${base}/mistral/v1`;
  // UPSTREAM_OLLAMA_URL stays unset: it comes from OLLAMA_HOST.
  process.env.OLLAMA_HOST = `${base}/ollama`;
  process.env.CONVERSATION_MEMORY = 'off';
  Object.assign(process.env, KEYS);
  process.env.LLM_GATE_CLIENT_TOKEN = CLIENT_TOKEN;

  jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  ({ getDb } = await import('../../src/ledger/index.js'));
  const { requestListener } = await import('../../src/llm-gate/server.js');
  gate = http.createServer(requestListener);
  gatePort = await listen(gate);
  // The same gate, but every connection reports a peer on another machine (TEST-NET-1), as if it came over the network.
  remoteGate = http.createServer((req, res) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.10', configurable: true });
    requestListener(req, res);
  });
  remoteGatePort = await listen(remoteGate);
});

afterAll(async () => {
  jest.restoreAllMocks();
  for (const server of [gate, remoteGate, upstream]) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

interface Sent {
  status: number;
  body: string;
  requestId: string;
  /** What the stub upstream received for this request, if anything. */
  upstream: Received | undefined;
}

function send(params: { path: string; body: string; headers?: Record<string, string>; port?: number }): Promise<Sent> {
  const testId = String(++nextId);
  const { path, body, headers = {}, port = gatePort } = params;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-type': 'application/json', 'x-test-id': testId, ...headers }, agent: false },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          requestId: String(res.headers['x-correlation-id']),
          upstream: received.get(testId),
        }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** A keyless automated client naming its upstream, with the right client token. */
function sendNamed(params: { name: string; path: string; body: string; headers?: Record<string, string>; port?: number }): Promise<Sent> {
  const { name, headers, ...rest } = params;
  return send({ ...rest, headers: { 'x-llm-upstream': name, 'x-llm-gate-token': CLIENT_TOKEN, ...headers } });
}

function ledgerMeta(requestId: string): Record<string, unknown> | undefined {
  const row = getDb().prepare('SELECT meta FROM events WHERE request_id = ?').get(requestId) as { meta: string } | undefined;
  return row ? JSON.parse(row.meta) : undefined;
}

const CHAT = '{"model":"some-model","messages":[{"role":"user","content":"hi"}]}';
const MESSAGES = '{"model":"claude-sonnet-5","messages":[{"role":"user","content":"hi"}]}';

describe('a request that names its upstream', () => {
  it.each([
    ['anthropic', '/v1/messages', MESSAGES, '/anthropic/v1/messages', { 'x-api-key': KEYS.UPSTREAM_ANTHROPIC_KEY }],
    ['openai', '/v1/chat/completions', CHAT, '/openai/v1/chat/completions', { authorization: `Bearer ${KEYS.UPSTREAM_OPENAI_KEY}` }],
    ['openai', '/v1/responses', '{"model":"gpt-5.6-sol","input":[]}', '/openai/v1/responses', { authorization: `Bearer ${KEYS.UPSTREAM_OPENAI_KEY}` }],
    ['google', '/v1/chat/completions', CHAT, '/google/v1beta/openai/chat/completions', { authorization: `Bearer ${KEYS.UPSTREAM_GEMINI_KEY}` }],
    ['mistral', '/v1/chat/completions', CHAT, '/mistral/v1/chat/completions', { authorization: `Bearer ${KEYS.UPSTREAM_MISTRAL_KEY}` }],
    ['ollama', '/v1/chat/completions', CHAT, '/ollama/v1/chat/completions', {}],
  ])('%s on %s reaches that upstream only, with its own key, and the ledger row names it', async (name, path, body, upstreamPath, auth: Record<string, string>) => {
    const res = await sendNamed({ name, path, body });

    expect(res.status).toBe(200);
    expect(res.upstream?.url).toBe(upstreamPath);
    expect(res.upstream?.body.toString('utf8')).toBe(body);
    expect(res.upstream?.headers.authorization).toBe(auth.authorization);
    expect(res.upstream?.headers['x-api-key']).toBe(auth['x-api-key']);
    // The gate's own headers stay with the gate.
    expect(res.upstream?.headers['x-llm-upstream']).toBeUndefined();
    expect(res.upstream?.headers['x-llm-gate-token']).toBeUndefined();
    const meta = ledgerMeta(res.requestId);
    expect(meta).toMatchObject({ upstream: name, path, status: 200 });
    // Ollama takes no key, so nothing went on the gate's.
    expect(meta?.gate_key).toBe(name === 'ollama' ? undefined : 1);
  });

  it('adds anthropic-version 2023-06-01 with an Anthropic key, and keeps a version the client sent', async () => {
    const without = await sendNamed({ name: 'anthropic', path: '/v1/messages', body: MESSAGES });
    expect(without.upstream?.headers['anthropic-version']).toBe('2023-06-01');

    const own = await sendNamed({ name: 'anthropic', path: '/v1/messages', body: MESSAGES, headers: { 'anthropic-version': '2026-10-21' } });
    expect(own.upstream?.headers['anthropic-version']).toBe('2026-10-21');
  });

  it('adds the key for a Node program using fetch, which sends sec-fetch-mode: cors on every request', async () => {
    const testId = String(++nextId);
    const res = await fetch(`http://127.0.0.1:${gatePort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-id': testId, 'x-llm-upstream': 'mistral', 'x-llm-gate-token': CLIENT_TOKEN },
      body: CHAT,
    });
    await res.arrayBuffer();

    expect(res.status).toBe(200);
    expect(received.get(testId)?.headers.authorization).toBe(`Bearer ${KEYS.UPSTREAM_MISTRAL_KEY}`);
  });

  it.each(['bedrock', 'OpenAI', 'constructor', ''])('refuses the unknown upstream %p with a 400 naming the valid ones, and forwards nothing', async name => {
    const res = await sendNamed({ name, path: '/v1/chat/completions', body: CHAT });

    expect(res.status).toBe(400);
    const error = JSON.parse(res.body).error;
    expect(error.type).toBe('slm_gate_invalid_upstream');
    expect(error.message).toContain('anthropic, openai, google, mistral, ollama');
    expect(res.upstream).toBeUndefined();
  });

  it.each([
    ['anthropic', '/v1/chat/completions'],
    ['mistral', '/v1/messages'],
    ['google', '/v1beta/models/gemini-3:generateContent'],
    ['openai', '/v1/embeddings'],
  ])('refuses %s on %s, a wire format it does not accept, with a 400, and forwards nothing', async (name, path) => {
    const res = await sendNamed({ name, path, body: CHAT });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.message).toContain(`not ${path}`);
    expect(res.upstream).toBeUndefined();
    expect(ledgerMeta(res.requestId)).toMatchObject({ status: 400, path, upstream: null });
  });
});

describe('a request that names no upstream', () => {
  it('goes where its path says with the coding tool\'s own login, exactly as before', async () => {
    const res = await send({
      path: '/v1/messages?beta=true',
      body: MESSAGES,
      headers: { authorization: 'Bearer sk-ant-oat01-own-login', 'anthropic-version': '2023-06-01' },
    });

    expect(res.status).toBe(200);
    expect(res.upstream?.url).toBe('/anthropic/v1/messages?beta=true');
    expect(res.upstream?.body.toString('utf8')).toBe(MESSAGES);
    expect(res.upstream?.headers.authorization).toBe('Bearer sk-ant-oat01-own-login');
    expect(res.upstream?.headers['x-api-key']).toBeUndefined();
    expect(ledgerMeta(res.requestId)).toMatchObject({ upstream: 'anthropic', format: 'anthropic' });
    expect(ledgerMeta(res.requestId)?.gate_key).toBeUndefined();
  });

  it('never gets a key, even keyless and with the client token; the token itself is not forwarded', async () => {
    const res = await send({ path: '/v1/chat/completions', body: CHAT, headers: { 'x-llm-gate-token': CLIENT_TOKEN } });

    expect(res.upstream?.url).toBe('/openai/v1/chat/completions');
    expect(res.upstream?.headers.authorization).toBeUndefined();
    expect(res.upstream?.headers['x-llm-gate-token']).toBeUndefined();
  });
});

describe('the gate adds no key', () => {
  it.each([
    ['authorization', 'Bearer callers-own-key'],
    ['x-api-key', 'callers-own-key'],
    ['x-goog-api-key', 'callers-own-key'],
  ])('when the request carries its own %s: that one goes upstream instead', async (header, value) => {
    const res = await sendNamed({ name: 'google', path: '/v1/chat/completions', body: CHAT, headers: { [header]: value } });

    expect(res.status).toBe(200);
    expect(res.upstream?.headers[header]).toBe(value);
    expect(JSON.stringify(res.upstream?.headers)).not.toContain(KEYS.UPSTREAM_GEMINI_KEY);
  });

  it('when the connection does not come from a loopback address', async () => {
    const res = await sendNamed({ name: 'mistral', path: '/v1/chat/completions', body: CHAT, port: remoteGatePort });

    expect(res.upstream?.url).toBe('/mistral/v1/chat/completions');
    expect(res.upstream?.headers.authorization).toBeUndefined();
  });

  it.each([
    ['no x-llm-gate-token', {}],
    ['the wrong x-llm-gate-token', { 'x-llm-gate-token': 'not-the-token' }],
  ])('with %s while LLM_GATE_CLIENT_TOKEN is set', async (_label, token: Record<string, string>) => {
    const res = await send({ path: '/v1/chat/completions', body: CHAT, headers: { 'x-llm-upstream': 'mistral', ...token } });

    expect(res.upstream?.url).toBe('/mistral/v1/chat/completions');
    expect(res.upstream?.headers.authorization).toBeUndefined();
    expect(res.upstream?.headers['x-llm-gate-token']).toBeUndefined();
  });

  it.each([
    ['origin', 'http://localhost:3000'],
    ['sec-fetch-site', 'same-site'],
    ['sec-fetch-dest', 'empty'],
  ])('when a web page sends the request (it carries %s), even one served from this computer', async (header, value) => {
    const res = await sendNamed({ name: 'mistral', path: '/v1/chat/completions', body: CHAT, headers: { [header]: value } });

    expect(res.upstream?.url).toBe('/mistral/v1/chat/completions');
    expect(res.upstream?.headers.authorization).toBeUndefined();
  });

  it('while slm-gate\'s settings file can be read by other user accounts, and uses it again once it is chmod 600', async () => {
    const { CONFIG } = await import('../../src/config.js');
    const settingsFile = `${CONFIG.HOME_DIR}/.env`;
    fs.writeFileSync(settingsFile, 'UPSTREAM_MISTRAL_KEY=in-the-file\n');
    try {
      fs.chmodSync(settingsFile, 0o644);
      const loose = await sendNamed({ name: 'mistral', path: '/v1/chat/completions', body: CHAT });
      expect(loose.status).toBe(503);
      expect(JSON.parse(loose.body).error.message).toContain(`can be read or changed by other user accounts (run: chmod 600 ${settingsFile})`);
      expect(loose.upstream).toBeUndefined();

      // Takes effect at once: no restart.
      fs.chmodSync(settingsFile, 0o600);
      const tight = await sendNamed({ name: 'mistral', path: '/v1/chat/completions', body: CHAT });
      expect(tight.status).toBe(200);
      expect(tight.upstream?.headers.authorization).toBe(`Bearer ${KEYS.UPSTREAM_MISTRAL_KEY}`);
    } finally {
      fs.rmSync(settingsFile, { force: true });
    }
  });

  it('to an upstream address that is plain http on another machine, and refuses instead of sending it there', async () => {
    const { upstreamKeyDecision } = await import('../../src/llm-gate/upstream-key.js');
    const route = (url: string) => ({
      format: 'chat-completions' as const, url: new URL(url), generation: true, upstream: 'mistral' as const,
      named: { key: { setting: 'UPSTREAM_MISTRAL_KEY' as const, scheme: 'bearer' as const }, urlSetting: 'UPSTREAM_MISTRAL_URL' },
    });
    const decide = (url: string) => upstreamKeyDecision({ route: route(url), headers: { 'x-llm-gate-token': CLIENT_TOKEN }, remoteAddress: '127.0.0.1' });

    const plain = decide('http://gateway.example.test/v1/chat/completions');
    expect(plain).toEqual({ action: 'refuse', problem: expect.stringContaining('UPSTREAM_MISTRAL_URL is not https') });
    // https anywhere, or plain http to this computer, is fine.
    expect(decide('https://api.mistral.ai/v1/chat/completions').action).toBe('add');
    expect(decide('http://[::1]:9000/v1/chat/completions').action).toBe('add');
  });
});

describe('resolveNamedUpstream', () => {
  it('never routes anywhere but the named upstream\'s own address, whatever target a client sends', async () => {
    const { resolveNamedUpstream } = await import('../../src/llm-gate/forward.js');
    const bases: Record<string, string> = {
      anthropic: process.env.UPSTREAM_ANTHROPIC_URL!, openai: process.env.UPSTREAM_OPENAI_URL!,
      google: process.env.UPSTREAM_GEMINI_OPENAI_URL!, mistral: process.env.UPSTREAM_MISTRAL_URL!, ollama: `${process.env.OLLAMA_HOST}/v1`,
    };
    // Pieces URL parsing treats specially, so random joins probe traversal, encoding and authority tricks.
    const piece = fc.constantFrom('/', '//', '\\', '.', '..', '%2e', '%2f', '%5c', '@', ':', '?', '#', 'evil.test', 'v1', 'chat', 'completions', 'messages');
    const tail = fc.array(fc.oneof(piece, fc.string()), { maxLength: 8 }).map(parts => parts.join(''));
    const accepted = fc.constantFrom('/v1/messages', '/v1/messages/count_tokens', '/v1/chat/completions', '/v1/responses');
    const target = fc.oneof(
      tail.map(t => `/${t}`),
      fc.tuple(accepted, tail).map(([p, t]) => p + t),
      fc.tuple(fc.constantFrom('//', 'http://', 'https://'), fc.domain(), accepted).map(([prefix, host, p]) => prefix + host + p),
      fc.webUrl({ withQueryParameters: true, withFragments: true }),
    );

    let routed = 0;
    fc.assert(fc.property(fc.constantFrom(...Object.keys(bases)), target, (name, pathAndQuery) => {
      let resolved: ReturnType<typeof resolveNamedUpstream>;
      try {
        resolved = resolveNamedUpstream({ name, pathAndQuery });
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'ERR_INVALID_URL'; // the server answers 500 and forwards nothing
      }
      if ('problem' in resolved) return true;
      routed++;
      return resolved.route.url.href.startsWith(`${bases[name]}/`);
    }), { numRuns: 2000 });
    // Not a vacuous pass: some generated targets must have been routed.
    expect(routed).toBeGreaterThan(0);
  });
});

describe('the keys and the client token', () => {
  it('appear in no log line, no ledger table and no error body', async () => {
    const errorBodies: string[] = [];
    for (const name of ['anthropic', 'openai', 'google', 'mistral']) {
      const path = name === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';
      const ok = await sendNamed({ name, path, body: name === 'anthropic' ? MESSAGES : CHAT });
      expect(ok.status).toBe(200);
      // The upstream drops the connection after receiving the key: the gate answers 502 itself.
      const dropped = await sendNamed({ name, path, body: name === 'anthropic' ? MESSAGES : CHAT, headers: { 'x-test-mode': 'drop' } });
      expect(dropped.status).toBe(502);
      errorBodies.push(dropped.body);
    }
    errorBodies.push((await sendNamed({ name: 'bedrock', path: '/v1/chat/completions', body: CHAT })).body);
    errorBodies.push((await sendNamed({ name: 'anthropic', path: '/v1/chat/completions', body: CHAT })).body);

    const db = getDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    const ledger = tables.map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
    // Not vacuous: the requests were logged and recorded.
    expect(logs.some(line => line.includes('upstream=mistral') && line.includes('gate_key=true'))).toBe(true);
    expect(ledger).toContain('"upstream\\":\\"mistral\\"');
    for (const secret of SECRETS) {
      expect([secret, logs.some(line => line.includes(secret))]).toEqual([secret, false]);
      expect([secret, ledger.includes(secret)]).toEqual([secret, false]);
      expect([secret, errorBodies.some(body => body.includes(secret))]).toEqual([secret, false]);
    }
  });
});
