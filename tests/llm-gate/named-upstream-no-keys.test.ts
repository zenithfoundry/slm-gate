import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import http from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * A gate with only the Mistral key set and no client token (tests/llm-gate/named-upstream.test.ts covers a gate
 * with every key and the token). A keyless request that names a keyed upstream must be refused with 503, never
 * forwarded keyless: for a key that is not set, and for a key that is set while no token is.
 */
const MISTRAL_KEY = 'fake-mistral-key-only-one-set-77a1';

const received = new Map<string, { url?: string; headers: http.IncomingHttpHeaders }>();
let nextId = 0;

function listen(server: http.Server): Promise<number> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

let upstream: http.Server;
let gate: http.Server;
let gatePort: number;
let getDb: typeof import('../../src/ledger/index.js').getDb;

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      received.set(String(req.headers['x-test-id']), { url: req.url, headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const base = `http://127.0.0.1:${await listen(upstream)}`;
  process.env.UPSTREAM_ANTHROPIC_URL = `${base}/anthropic`;
  process.env.UPSTREAM_OPENAI_URL = `${base}/openai/v1`;
  process.env.UPSTREAM_GEMINI_OPENAI_URL = `${base}/google/v1beta/openai`;
  process.env.UPSTREAM_MISTRAL_URL = `${base}/mistral/v1`;
  process.env.UPSTREAM_OLLAMA_URL = `${base}/ollama-here/v1`;
  process.env.UPSTREAM_MISTRAL_KEY = MISTRAL_KEY;
  process.env.CONVERSATION_MEMORY = 'off';

  jest.spyOn(console, 'error').mockImplementation(() => {});
  ({ getDb } = await import('../../src/ledger/index.js'));
  gate = (await import('../../src/llm-gate/server.js')).server;
  gatePort = await listen(gate);
});

afterAll(async () => {
  jest.restoreAllMocks();
  for (const server of [gate, upstream]) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

function send(params: { path: string; body: string; headers: Record<string, string> }): Promise<{ status: number; body: string; requestId: string; testId: string }> {
  const testId = String(++nextId);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: gatePort, method: 'POST', path: params.path, headers: { 'x-test-id': testId, ...params.headers }, agent: false },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          requestId: String(res.headers['x-correlation-id']),
          testId,
        }));
      },
    );
    req.on('error', reject);
    req.end(params.body);
  });
}

const CHAT = '{"model":"some-model","messages":[]}';

describe('a named upstream the gate cannot use a key for', () => {
  it.each([
    ['anthropic', '/v1/messages', ['UPSTREAM_ANTHROPIC_KEY is not set', 'LLM_GATE_CLIENT_TOKEN is not set']],
    ['openai', '/v1/chat/completions', ['UPSTREAM_OPENAI_KEY is not set', 'LLM_GATE_CLIENT_TOKEN is not set']],
    ['google', '/v1/chat/completions', ['UPSTREAM_GEMINI_KEY is not set', 'LLM_GATE_CLIENT_TOKEN is not set']],
    // The key is set, but with no token any program on this computer could use it: refused all the same.
    ['mistral', '/v1/chat/completions', ['LLM_GATE_CLIENT_TOKEN is not set']],
  ])('%s: answers 503 saying what to fix, forwards nothing, and records the refusal', async (name, path, problems: string[]) => {
    const res = await send({ path, body: CHAT, headers: { 'x-llm-upstream': name } });

    expect(res.status).toBe(503);
    const error = JSON.parse(res.body).error;
    expect(error.type).toBe('slm_gate_upstream_key_missing');
    for (const problem of problems) expect(error.message).toContain(problem);
    expect(res.body).not.toContain(MISTRAL_KEY);
    expect(received.has(res.testId)).toBe(false);
    const row = getDb().prepare('SELECT meta FROM events WHERE request_id = ?').get(res.requestId) as { meta: string };
    expect(JSON.parse(row.meta)).toMatchObject({ status: 503, upstream: name });
  });

  it('is still forwarded when the request brings its own credential', async () => {
    const res = await send({ path: '/v1/chat/completions', body: CHAT, headers: { 'x-llm-upstream': 'mistral', authorization: 'Bearer callers-own-key' } });

    expect(res.status).toBe(200);
    expect(received.get(res.testId)?.headers.authorization).toBe('Bearer callers-own-key');
  });
});

describe('ollama, which takes no key', () => {
  it('is forwarded to UPSTREAM_OLLAMA_URL with no credential, and no token is needed while LLM_GATE_CLIENT_TOKEN is unset', async () => {
    const res = await send({ path: '/v1/chat/completions', body: CHAT, headers: { 'x-llm-upstream': 'ollama' } });

    expect(res.status).toBe(200);
    const got = received.get(res.testId);
    expect(got?.url).toBe('/ollama-here/v1/chat/completions');
    expect(got?.headers.authorization).toBeUndefined();
    expect(got?.headers['x-api-key']).toBeUndefined();
  });
});
