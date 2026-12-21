/**
 * @fileoverview A toolbox reached over HTTP gets its DOWNSTREAM_MCP `headers` (an access token, say) with every
 * request. End to end: the real gate as a child process, a generic toolbox served over Streamable HTTP that answers
 * 401 without the token.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startGateSession, type GateSession } from './gate-session.js';

const TOKEN = 'Bearer token-for-this-test';

let http: HttpServer;
let toolbox: Server;
let session: GateSession;
// The authorization header of every request the toolbox received.
const seen: (string | undefined)[] = [];

beforeAll(async () => {
  toolbox = new Server({ name: 'http-toolbox', version: '1.0.0' }, { capabilities: { tools: {} } });
  toolbox.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'whoami', inputSchema: { type: 'object' } }] }));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await toolbox.connect(transport);
  http = createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization !== TOKEN) {
      res.writeHead(401).end();
      return;
    }
    void transport.handleRequest(req, res);
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  session = await startGateSession({ env: { DOWNSTREAM_MCP: JSON.stringify({ url, headers: { authorization: TOKEN } }) } });
}, 60_000);

afterAll(async () => {
  await session?.close();
  await toolbox?.close();
  await new Promise(resolve => http?.close(resolve));
});

describe('a toolbox reached over HTTP', () => {
  it('gets its headers with every request', async () => {
    const { tools } = await session.client.listTools();
    expect(tools.map(tool => tool.name)).toContain('whoami');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(header => header === TOKEN)).toBe(true);
  }, 30_000);
});
