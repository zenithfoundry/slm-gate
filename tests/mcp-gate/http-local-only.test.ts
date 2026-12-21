import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import http from 'node:http';
import { AddressInfo } from 'node:net';

// Standalone MCP server in HTTP mode on a free port; no toolbox, no local model. The client token is the model gate's.
const TOKEN = 'a'.repeat(64);
jest.unstable_mockModule('../../src/config.js', () => ({
  withoutSlmGateSettings: (env: NodeJS.ProcessEnv) => env,
  CONFIG: { DOWNSTREAM_MCP: null, MCP_GATE_TRANSPORT: 'http', MCP_GATE_PORT: 0, LLM_GATE_CLIENT_TOKEN: TOKEN, HOME_DIR: '/home/someone/.slm-gate' },
}));
jest.unstable_mockModule('../../src/mcp-gate/pipeline.js', () => ({
  conditionPrompt: jest.fn(async ({ text }: { text: string }) => text),
}));

const { serve } = await import('../../src/mcp-gate/server.js');
const { CONFIG } = await import('../../src/config.js');
const AUTHORIZATION = { authorization: `Bearer ${TOKEN}` };

let servers: http.Server[] = [];
let port: number;

beforeAll(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  servers = (await serve()).listening;
  port = (servers[0].address() as AddressInfo).port;
});

afterAll(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
});

const initialize = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },
});

function post(headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/mcp',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    }, res => {
      resolve(res.statusCode ?? 0);
      res.destroy();
    });
    req.on('error', reject);
    req.end(initialize);
  });
}

describe('the MCP server in HTTP mode serves only programs on this computer', () => {
  it('refuses a request addressed to another name (DNS rebinding)', async () => {
    expect(await post({ host: 'evil.test:8788', ...AUTHORIZATION })).toBe(403);
  });

  it('refuses a request from a web page on another site', async () => {
    expect(await post({ host: 'localhost:8788', origin: 'https://evil.test', ...AUTHORIZATION })).toBe(403);
  });

  it('refuses a program on this computer that does not send the client token', async () => {
    expect(await post({ host: `127.0.0.1:${port}` })).toBe(401);
    expect(await post({ host: `127.0.0.1:${port}`, authorization: `Bearer ${'b'.repeat(64)}` })).toBe(401);
    expect(await post({ host: `127.0.0.1:${port}`, authorization: TOKEN })).toBe(401);
  });

  it('serves an MCP client on this computer that sends the client token', async () => {
    expect(await post({ host: `127.0.0.1:${port}`, ...AUTHORIZATION })).toBe(200);
  });
});

describe('the MCP server in HTTP mode without a client token', () => {
  it('refuses to start, and says which setting to add and how the editor sends it', async () => {
    const config = CONFIG as { LLM_GATE_CLIENT_TOKEN?: string };
    config.LLM_GATE_CLIENT_TOKEN = undefined;
    try {
      await expect(serve()).rejects.toThrow(/LLM_GATE_CLIENT_TOKEN[\s\S]*\/home\/someone\/\.slm-gate\/\.env[\s\S]*Authorization: Bearer/);
    } finally {
      config.LLM_GATE_CLIENT_TOKEN = TOKEN;
    }
  });
});

describe('the MCP server in HTTP mode', () => {
  it('answers a client\'s whole handshake and tool list (the server is created once the initialize arrives)', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    // A second server: the one above already took its only session.
    const served = await serve();
    const address = served.listening[0].address() as AddressInfo;
    const client = new Client({ name: 'http-editor', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), { requestInit: { headers: AUTHORIZATION } }));
      await served.ready;
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['condition_prompt']);
    } finally {
      await client.close();
      await Promise.all(served.listening.map(server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })));
    }
  });
});
