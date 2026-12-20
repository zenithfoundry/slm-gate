/**
 * @fileoverview LEDGER_PATH must be a full path. A relative one is read from whatever folder the coding tool has open,
 * so every project would get a ledger of tool output inside it: it is refused, never created or opened, and the
 * problem names the settings line that set it, why, and the fix. Blank means the default; ':memory:' is accepted.
 * settingSource, shared with the CLOUD_API_KEY check, says where a setting's value came from.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const saved = { SLM_GATE_HOME: process.env.SLM_GATE_HOME, LEDGER_PATH: process.env.LEDGER_PATH };
const homes: string[] = [];

/**
 * The real configuration, loaded afresh from a settings file of the test's own (never anybody's real .env).
 * @param params.envFile The settings file's text
 * @param params.environment What the environment sets, as a coding tool's MCP "env" block would
 */
async function loadWith(params: { envFile: string; environment?: Record<string, string> }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-ledger-path-'));
  homes.push(home);
  fs.writeFileSync(path.join(home, '.env'), params.envFile);
  process.env.SLM_GATE_HOME = home;
  // tests/setup-env.ts sets a full path here, and dotenv copies the previous file's value into the environment.
  delete process.env.LEDGER_PATH;
  Object.assign(process.env, params.environment ?? {});
  jest.resetModules();
  const config = await import('../../src/config.js');
  const db = await import('../../src/ledger/db.js');
  return { home, ...config, ...db };
}

let cwd = '';
let stderr: string[] = [];
beforeEach(() => {
  cwd = process.cwd();
  stderr = [];
  jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { stderr.push(parts.map(String).join(' ')); });
});
afterEach(() => {
  process.chdir(cwd);
  jest.restoreAllMocks();
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
});

describe('a relative LEDGER_PATH', () => {
  it('is refused with why, the settings file and line that set it, and the fix', async () => {
    const { CONFIG, home } = await loadWith({ envFile: '# slm-gate settings\n\nLEDGER_PATH=output/ledger.sqlite\n' });

    const problem = CONFIG.LEDGER_PATH_PROBLEM;
    expect(problem?.message).toContain('LEDGER_PATH is not a full path');
    expect(problem?.message).toContain(`${path.join(home, '.env')} line 3`);
    expect(problem?.message).toContain('whatever project folder your coding tool has open');
    expect(problem?.fix).toContain(path.join(home, 'output', 'ledger.sqlite'));
    expect(problem?.fix).toContain('leave it blank');
  });

  it('names the environment when the editor\'s MCP settings set it, not a file line', async () => {
    const { CONFIG } = await loadWith({ envFile: '# nothing about the ledger here\n', environment: { LEDGER_PATH: 'ledger.sqlite' } });

    expect(CONFIG.LEDGER_PATH_PROBLEM?.message).toContain('the environment slm-gate was started with (for example your editor\'s MCP settings');
  });

  it('creates no file or folder: getDb throws the problem before touching the disk', async () => {
    const { CONFIG, getDb } = await loadWith({ envFile: 'LEDGER_PATH=output/ledger.sqlite\n' });
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-workspace-'));
    homes.push(workspace);
    process.chdir(workspace);

    expect(() => getDb()).toThrow('LEDGER_PATH is not a full path');
    expect(fs.readdirSync(workspace)).toEqual([]);
    expect(CONFIG.LEDGER_PATH_PROBLEM).not.toBeNull();
  });

  it('is said on stderr at a gate\'s start, which goes on without its ledger', async () => {
    const { home, logLedgerInfo } = await loadWith({ envFile: 'LEDGER_PATH=./ledger.sqlite\n' });

    expect(() => logLedgerInfo('mcp-gate')).not.toThrow();

    const warning = stderr.find(line => line.startsWith('warn [mcp-gate]'));
    expect(warning).toContain('LEDGER_PATH is not a full path');
    expect(warning).toContain(`${path.join(home, '.env')} line 1`);
  });
});

describe('the values that keep working', () => {
  it('blank means the default, a full path in the settings folder', async () => {
    const { CONFIG, home } = await loadWith({ envFile: 'LEDGER_PATH=\n' });

    expect(CONFIG.LEDGER_PATH).toBe(path.join(home, 'output', 'ledger.sqlite'));
    expect(CONFIG.LEDGER_PATH_PROBLEM).toBeNull();
  });

  it('a full path is used as it is', async () => {
    const { CONFIG, home } = await loadWith({ envFile: `LEDGER_PATH=${path.join(os.tmpdir(), 'elsewhere', 'ledger.sqlite')}\n` });

    expect(CONFIG.LEDGER_PATH).toBe(path.join(os.tmpdir(), 'elsewhere', 'ledger.sqlite'));
    expect(CONFIG.LEDGER_PATH_PROBLEM).toBeNull();
    expect(home).toBeTruthy();
  });

  it('":memory:", SQLite\'s ledger with no file, is accepted and opens', async () => {
    const { CONFIG, closeDb, getDb } = await loadWith({ envFile: 'LEDGER_PATH=:memory:\n' });

    expect(CONFIG.LEDGER_PATH_PROBLEM).toBeNull();
    expect(() => getDb()).not.toThrow();
    closeDb();
  });
});

describe('settingSource', () => {
  it('names the last line of the settings file that sets it (dotenv keeps the last), `export` lines included', async () => {
    const { home, settingSource } = await loadWith({ envFile: 'EMBED_MODEL=first\n# a comment\nexport EMBED_MODEL=second\n' });

    expect(settingSource('EMBED_MODEL')).toBe(`${path.join(home, '.env')} line 3`);
  });

  it('names the environment for a value it gave, and the built-in default for a value nobody set', async () => {
    const { settingSource } = await loadWith({ envFile: '\n', environment: { LEDGER_PATH: '/from/the/editor.sqlite' } });

    expect(settingSource('LEDGER_PATH')).toMatch(/^the environment slm-gate was started with/);
    expect(settingSource('CLOUD_MODEL')).toBe('slm-gate\'s built-in default');
  });
});
