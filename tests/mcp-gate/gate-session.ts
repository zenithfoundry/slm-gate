/**
 * @fileoverview Starts the real MCP gate as a child process, the way a coding tool starts it, with the generic fake
 * toolbox (fake-downstream.ts) behind it and a fake Ollama, and connects a test "editor" to it.
 *
 * Nothing real is touched: a throwaway SLM_GATE_HOME (its own ledger, no settings file), no Langfuse, no model
 * gate launch. The gate gets only the variables listed here, never the developer's environment.
 */
import { Client, type ClientOptions } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeOllama, type FakeOllama } from '../llm-gate/fake-ollama.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(here, '..', '..');
export const FAKE_DOWNSTREAM = path.join(here, 'fake-downstream.ts');
export const LOCAL_MODEL = 'test-model';

export interface GateSession {
  client: Client;
  ollama: FakeOllama;
  /** The gate's SLM_GATE_HOME; its ledger is output/ledger.sqlite. */
  home: string;
  close(): Promise<void>;
}

/**
 * @param params.env Extra variables for the gate (settings under test), on top of the isolation ones
 * @param params.downstreamEnv The toolbox's own DOWNSTREAM_MCP `env`
 * @param params.editor What the test editor declares (capabilities) when it connects
 * @param params.cwd The gate's working folder (default: the repository)
 * @param params.envFile Lines for the gate's own .env in its SLM_GATE_HOME (default: no .env)
 * @param params.onStderr Receives the gate's error output (default: ignored)
 */
export async function startGateSession(params: {
  env?: Record<string, string>;
  downstreamEnv?: Record<string, string>;
  editor?: ClientOptions;
  cwd?: string;
  envFile?: string;
  onStderr?: (text: string) => void;
} = {}): Promise<GateSession> {
  const ollama = await startFakeOllama();
  ollama.state.models = [LOCAL_MODEL];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-session-'));
  if (params.envFile !== undefined) fs.writeFileSync(path.join(home, '.env'), params.envFile, { mode: 0o600 });
  // tsx is resolved from the repository, whatever the working folder the gate and the toolbox run in.
  const tsx = import.meta.resolve('tsx');
  const downstream = { command: process.execPath, args: ['--import', tsx, FAKE_DOWNSTREAM], ...(params.downstreamEnv && { env: params.downstreamEnv }) };
  const env: Record<string, string> = {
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
    LANGFUSE_ENVIRONMENT: 'test',
    MCP_GATE_TRANSPORT: 'stdio',
    DOWNSTREAM_MCP: JSON.stringify(downstream),
    ...params.env,
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', tsx, path.join(REPO, 'src', 'mcp-gate', 'index.ts')],
    env,
    cwd: params.cwd ?? REPO,
    stderr: params.onStderr ? 'pipe' : 'ignore',
  });
  if (params.onStderr) {
    const onStderr = params.onStderr;
    transport.stderr?.on('data', (chunk: Buffer) => onStderr(chunk.toString()));
  }
  const client = new Client({ name: 'test-editor', version: '1.0.0' }, params.editor);
  try {
    await client.connect(transport);
  } catch (err) {
    // A gate that could not start leaves nothing behind.
    await client.close().catch(() => {});
    await ollama.close();
    fs.rmSync(home, { recursive: true, force: true });
    throw err;
  }
  return {
    client,
    ollama,
    home,
    close: async () => {
      await client.close();
      await ollama.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}
