/**
 * @fileoverview A toolbox reached over HTTP that forgets the gate's session (it restarted, or ended the session)
 * answers 404: the call that met it fails, and the next call starts a new session. End to end: the real gate as a
 * child process, and a generic toolbox served over Streamable HTTP, one server per session.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startGateSession, type GateSession } from './gate-session.js';

let http: HttpServer;
let session: GateSession;
// The toolbox's open sessions; clearing it is the toolbox forgetting them, as after a restart.
const sessions = new Map<string, StreamableHTTPServerTransport>();
const textOf = (result: Record<string, unknown>) => (result.content as { type: string; text: string }[])[0]?.text;

beforeAll(async () => {
  http = createServer((req, res) => {
    const id = req.headers['mcp-session-id'];
    if (typeof id === 'string') {
      const known = sessions.get(id);
      if (known) void known.handleRequest(req, res);
      else res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }));
      return;
    }
    const toolbox = new Server({ name: 'http-toolbox', version: '1.0.0' }, { capabilities: { tools: {} } });
    toolbox.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'which_session', inputSchema: { type: 'object' } }] }));
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: sessionId => { sessions.set(sessionId, transport); },
    });
    toolbox.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: transport.sessionId ?? 'none' }] }));
    void toolbox.connect(transport).then(() => transport.handleRequest(req, res));
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  session = await startGateSession({ env: { DOWNSTREAM_MCP: JSON.stringify({ url }) } });
}, 60_000);

afterAll(async () => {
  await session?.close();
  for (const transport of sessions.values()) await transport.close();
  http?.closeAllConnections();
  await new Promise(resolve => http?.close(resolve));
});

describe('a toolbox reached over HTTP that forgets the gate\'s session', () => {
  it('fails the call that met the 404, then serves the next call in a new session', async () => {
    const first = textOf(await session.client.callTool({ name: 'which_session', arguments: {} }));
    sessions.clear();
    await expect(session.client.callTool({ name: 'which_session', arguments: {} })).rejects.toThrow();
    const second = textOf(await session.client.callTool({ name: 'which_session', arguments: {} }));
    expect(second).not.toBe(first);
    expect(sessions.has(second)).toBe(true);
  }, 30_000);
});
