/**
 * @fileoverview stdout is the stdio MCP server's protocol channel: before the editor says anything, the gate writes
 * nothing there, even when the environment asks dotenv for its debug lines (DOTENV_CONFIG_DEBUG=true).
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeOllama, type FakeOllama } from '../llm-gate/fake-ollama.js';
import { LOCAL_MODEL, REPO } from './gate-session.js';

let ollama: FakeOllama;
beforeAll(async () => {
  ollama = await startFakeOllama();
  ollama.state.models = [LOCAL_MODEL];
});
afterAll(async () => {
  await ollama?.close();
});

describe('the gate in stdio mode', () => {
  it('writes nothing to stdout before the editor speaks, with DOTENV_CONFIG_DEBUG=true', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-stdout-'));
    fs.writeFileSync(path.join(home, '.env'), 'LANGFUSE_ENVIRONMENT=test\n', { mode: 0o600 });
    const gate = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), path.join(REPO, 'src', 'mcp-gate', 'index.ts')], {
      cwd: REPO,
      env: {
        PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', SLM_GATE_HOME: home, DOTENV_CONFIG_DEBUG: 'true',
        OLLAMA_HOST: ollama.url, SLM_GATE_MODEL: LOCAL_MODEL, SLM_BRAIN_MODEL: LOCAL_MODEL, LLM_GATE_AUTOSTART: 'off',
        LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '', MCP_GATE_TRANSPORT: 'stdio',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stdout = '';
    gate.stdout.on('data', chunk => { stdout += String(chunk); });
    await new Promise(resolve => setTimeout(resolve, 3000));
    const exited = new Promise(resolve => gate.once('exit', resolve));
    gate.stdin.end();
    await exited;
    expect(stdout).toBe('');
  }, 30_000);
});
