/**
 * @fileoverview CLOUD_API_KEY goes as a bearer key to CLOUD_BASE_URL and, with SLM_PROVIDER=openai, to OLLAMA_HOST.
 * Over plain http to another computer anyone on the network could read it, so both gates refuse to start with such a
 * setting: the error says why, which setting, the settings line (or the environment) that set it, and the fix. https,
 * an address on this computer, or no key at all start as before. The key itself is never quoted.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KEY = 'sk-test-not-a-real-key-0123456789';
const SETTINGS = ['SLM_GATE_HOME', 'CLOUD_API_KEY', 'CLOUD_BASE_URL', 'OLLAMA_HOST', 'SLM_PROVIDER', 'LEDGER_PATH'] as const;
const saved = Object.fromEntries(SETTINGS.map(name => [name, process.env[name]]));
const homes: string[] = [];

/**
 * The real configuration and check, loaded afresh from a settings file of the test's own (never anybody's real .env).
 * @param params.envFile The settings file's text
 * @param params.environment What the environment sets, as a coding tool's MCP "env" block would
 */
async function loadWith(params: { envFile: string; environment?: Record<string, string> }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-cloud-key-'));
  homes.push(home);
  fs.writeFileSync(path.join(home, '.env'), params.envFile);
  // dotenv copied the previous settings file into the environment: start from none of them.
  for (const name of SETTINGS) delete process.env[name];
  process.env.SLM_GATE_HOME = home;
  process.env.LEDGER_PATH = saved.LEDGER_PATH as string;
  Object.assign(process.env, params.environment ?? {});
  jest.resetModules();
  const cloudKey = await import('../../src/cloud-key.js');
  return { home, settingsFile: path.join(home, '.env'), ...cloudKey };
}

let stderr: string[] = [];
beforeEach(() => {
  stderr = [];
  jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { stderr.push(parts.map(String).join(' ')); });
});
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
});

describe('CLOUD_API_KEY over plain http to another computer', () => {
  it('is refused, naming CLOUD_BASE_URL and the settings line that set it, with why and the fix', async () => {
    const { cloudKeyProblem, settingsFile } = await loadWith({
      envFile: `SLM_PROVIDER=ollama\nCLOUD_API_KEY=${KEY}\nCLOUD_BASE_URL=http://192.168.1.20:8080/v1\n`,
    });

    const problem = cloudKeyProblem();

    expect(problem?.message).toContain('CLOUD_API_KEY would travel unencrypted');
    expect(problem?.message).toContain('CLOUD_BASE_URL is http://192.168.1.20:8080');
    expect(problem?.message).toContain(`${settingsFile} line 3`);
    expect(problem?.fix).toContain('https://');
    expect(problem?.fix).toContain('localhost');
    expect(problem?.fix).toContain(`remove CLOUD_API_KEY (set in ${settingsFile} line 2)`);
    expect(JSON.stringify(problem)).not.toContain(KEY);
  });

  it('is refused for OLLAMA_HOST when SLM_PROVIDER=openai sends the key there', async () => {
    const { cloudKeyProblem, settingsFile } = await loadWith({
      envFile: `SLM_PROVIDER=openai\nOLLAMA_HOST=http://10.0.0.5:11434\nCLOUD_API_KEY=${KEY}\n`,
    });

    const problem = cloudKeyProblem();

    expect(problem?.message).toContain('OLLAMA_HOST is http://10.0.0.5:11434');
    expect(problem?.message).toContain(`${settingsFile} line 2`);
    expect(problem?.message).toContain('SLM_PROVIDER=openai');
  });

  it('names the environment when the editor\'s MCP settings set the address', async () => {
    const { cloudKeyProblem } = await loadWith({
      envFile: `CLOUD_API_KEY=${KEY}\n`,
      environment: { CLOUD_BASE_URL: 'http://192.168.1.20:8080/v1' },
    });

    expect(cloudKeyProblem()?.message).toContain('the environment slm-gate was started with');
  });

  it('never quotes a password written into the address', async () => {
    const { cloudKeyProblem } = await loadWith({
      envFile: `CLOUD_API_KEY=${KEY}\nCLOUD_BASE_URL=http://user:hunter2@192.168.1.20/v1\n`,
    });

    expect(JSON.stringify(cloudKeyProblem())).not.toContain('hunter2');
  });

  it('stops the process at start-up with the problem on stderr (exitIfCloudKeyUnsafe)', async () => {
    const { exitIfCloudKeyUnsafe } = await loadWith({ envFile: `CLOUD_API_KEY=${KEY}\nCLOUD_BASE_URL=http://192.168.1.20:8080/v1\n` });
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    exitIfCloudKeyUnsafe('mcp-gate');

    expect(exit).toHaveBeenCalledWith(1);
    expect(stderr.find(line => line.startsWith('error [mcp-gate]'))).toContain('CLOUD_BASE_URL is http://192.168.1.20:8080');
  });
});

describe('settings that keep working', () => {
  it.each([
    ['https to a provider, with Ollama on this computer', `SLM_PROVIDER=ollama\nOLLAMA_HOST=http://localhost:11434\nCLOUD_API_KEY=${KEY}\nCLOUD_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/\n`],
    ['plain http to this computer', `CLOUD_API_KEY=${KEY}\nCLOUD_BASE_URL=http://localhost:8080/v1\n`],
    ['plain http to 127.0.0.1 with SLM_PROVIDER=openai', `SLM_PROVIDER=openai\nOLLAMA_HOST=http://127.0.0.1:8000\nCLOUD_API_KEY=${KEY}\n`],
    ['a blank CLOUD_BASE_URL (the provider default, https)', `CLOUD_API_KEY=${KEY}\nCLOUD_BASE_URL=\n`],
    ['no CLOUD_API_KEY at all, whatever the addresses', 'SLM_PROVIDER=openai\nOLLAMA_HOST=http://10.0.0.5:11434\nCLOUD_BASE_URL=http://192.168.1.20:8080/v1\n'],
    ['Ollama on another computer with SLM_PROVIDER=ollama, which never sends the key there', `SLM_PROVIDER=ollama\nOLLAMA_HOST=http://10.0.0.5:11434\nCLOUD_API_KEY=${KEY}\n`],
  ])('%s', async (_name, envFile) => {
    const { cloudKeyProblem, exitIfCloudKeyUnsafe } = await loadWith({ envFile });
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    expect(cloudKeyProblem()).toBeNull();
    exitIfCloudKeyUnsafe('mcp-gate');
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('the gates\' start-up', () => {
  const repo = fileURLToPath(new URL('../..', import.meta.url));
  const tsx = pathToFileURL(path.join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

  it.each(['src/mcp-gate/index.ts', 'src/llm-gate/index.ts'])('%s refuses to start, with the problem on stderr', script => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-cloud-key-gate-'));
    homes.push(home);
    const result = spawnSync(process.execPath, ['--import', tsx, path.join(repo, script)], {
      cwd: home,
      encoding: 'utf8',
      input: '',
      // Should the refusal be missing, a gate must not reach anything real: its own port, no Ollama, no model gate.
      timeout: 15_000,
      env: {
        ...process.env,
        SLM_GATE_HOME: home, LEDGER_PATH: path.join(home, 'ledger.sqlite'),
        CLOUD_API_KEY: KEY, CLOUD_BASE_URL: 'http://192.168.1.20:8080/v1',
        OLLAMA_HOST: 'http://127.0.0.1:9', LLM_GATE_PORT: '0', LLM_GATE_AUTOSTART: 'off', LLM_GATE_DISTILL: 'off', SLM_PIN_MODELS: 'off',
        DOWNSTREAM_MCP: '', MCP_GATE_TRANSPORT: 'stdio',
      },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('CLOUD_API_KEY would travel unencrypted');
    expect(result.stderr).not.toContain(KEY);
    expect(result.stdout).toBe('');
  }, 30_000);
});
