/**
 * @fileoverview The MCP gate in HTTP mode, end to end: the real gate as a child process on a free port, the generic
 * fake toolbox behind it, and test editors connecting over Streamable HTTP with the client token.
 * - Each editor connection gets its own session and toolbox, so a restarted editor (or a second one) connects; at most
 *   four stay open, and the oldest is closed with its toolbox.
 * - A question from the toolbox reaches an editor that never opened the optional standalone stream: it goes on the
 *   stream of the tool call that is open.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startFakeOllama, type FakeOllama } from '../llm-gate/fake-ollama.js';
import { FAKE_DOWNSTREAM, LOCAL_MODEL, REPO } from './gate-session.js';

const TOKEN = 'a'.repeat(64);
let gate: ChildProcess;
let ollama: FakeOllama;
let home: string;
let pidFile: string;
let url: URL;
const editors: Client[] = [];

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise(resolve => probe.close(resolve));
  return port;
}

/** A test editor. `standaloneStream: false`: it never opens the optional GET stream, as some editors do not. */
async function connectEditor(options: { standaloneStream?: boolean; elicitation?: boolean } = {}): Promise<Client> {
  const refuseGet: typeof fetch = async (input, init) =>
    (init?.method ?? 'GET') === 'GET' ? new Response(null, { status: 405 }) : fetch(input, init);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    ...(options.standaloneStream === false ? { fetch: refuseGet } : {}),
  });
  const client = new Client({ name: 'http-editor', version: '1.0.0' }, { capabilities: options.elicitation ? { elicitation: { form: {} } } : {} });
  await client.connect(transport);
  editors.push(client);
  return client;
}

const textOf = (result: Record<string, unknown>) => (result.content as { type: string; text: string }[])[0]?.text;
const toolboxPids = () => fs.readFileSync(pidFile, 'utf8').trim().split('\n').map(Number);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

beforeAll(async () => {
  ollama = await startFakeOllama();
  ollama.state.models = [LOCAL_MODEL];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-http-'));
  pidFile = path.join(home, 'toolbox-pids');
  const port = await freePort();
  url = new URL(`http://127.0.0.1:${port}/mcp`);
  const tsx = import.meta.resolve('tsx');
  gate = spawn(process.execPath, ['--import', tsx, path.join(REPO, 'src', 'mcp-gate', 'index.ts')], {
    cwd: REPO,
    stdio: ['ignore', 'ignore', 'ignore'],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      SLM_GATE_HOME: home,
      OLLAMA_HOST: ollama.url,
      SLM_GATE_MODEL: LOCAL_MODEL,
      SLM_BRAIN_MODEL: LOCAL_MODEL,
      LLM_GATE_AUTOSTART: 'off',
      LANGFUSE_PUBLIC_KEY: '',
      LANGFUSE_SECRET_KEY: '',
      LANGFUSE_HOST: '',
      MCP_GATE_TRANSPORT: 'http',
      MCP_GATE_PORT: String(port),
      LLM_GATE_CLIENT_TOKEN: TOKEN,
      DOWNSTREAM_MCP: JSON.stringify({ command: process.execPath, args: ['--import', tsx, FAKE_DOWNSTREAM], env: { FAKE_DOWNSTREAM_PID_FILE: pidFile } }),
    },
  });
  // Listening once a request gets any HTTP answer.
  for (let tries = 0; ; tries++) {
    try {
      await fetch(url, { method: 'POST' });
      break;
    } catch (err) {
      if (tries > 100) throw err;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
}, 60_000);

afterAll(async () => {
  await Promise.all(editors.map(editor => editor.close().catch(() => {})));
  gate?.kill('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 3000));
  if (fs.existsSync(pidFile)) for (const pid of toolboxPids()) if (alive(pid)) process.kill(pid, 'SIGKILL');
  await ollama?.close();
  fs.rmSync(home, { recursive: true, force: true });
}, 30_000);

describe('the MCP gate in HTTP mode', () => {
  it('serves an editor that restarted (a new session), and a second editor at the same time', async () => {
    const first = await connectEditor();
    expect(textOf(await first.callTool({ name: 'say', arguments: { text: 'one' } }))).toBe('one');
    // A restarted editor: a new connection, the old session never ended.
    const restarted = await connectEditor();
    expect(textOf(await restarted.callTool({ name: 'say', arguments: { text: 'two' } }))).toBe('two');
    expect(textOf(await first.callTool({ name: 'say', arguments: { text: 'still here' } }))).toBe('still here');
  }, 60_000);

  it('keeps at most four sessions: the oldest is closed, with its toolbox', async () => {
    while (editors.length < 5) await connectEditor();
    await new Promise(resolve => setTimeout(resolve, 5000));
    const [oldestToolbox] = toolboxPids();
    expect(alive(oldestToolbox)).toBe(false);
    await expect(editors[0].callTool({ name: 'say', arguments: { text: 'gone' } })).rejects.toThrow();
    expect(textOf(await editors[4].callTool({ name: 'say', arguments: { text: 'newest' } }))).toBe('newest');
  }, 60_000);

  it('puts a toolbox question on the open tool call\'s stream, for an editor with no standalone stream', async () => {
    const editor = await connectEditor({ standaloneStream: false, elicitation: true });
    editor.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'accept', content: { decision: 'deny' } }));
    const result = await editor.callTool({ name: 'ask', arguments: {} }, undefined, { timeout: 15_000 });
    expect(JSON.parse(textOf(result))).toEqual({ action: 'accept', content: { decision: 'deny' } });
  }, 30_000);
});
