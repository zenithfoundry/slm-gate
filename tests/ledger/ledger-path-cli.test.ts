/**
 * @fileoverview The commands that need the ledger refuse a relative LEDGER_PATH the way the gates do: they exit
 * non-zero with the problem (why, where it was set, the fix) and never create, read or delete a file it names in the
 * folder they were started from. Each runs as its own process, as `slm-gate <command>` runs it.
 */
import { afterAll, describe, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));
// By file URL: the commands run in a folder of their own, where `--import tsx` would not resolve.
const tsx = pathToFileURL(path.join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-ledger-path-cli-'));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

/** A project folder the command is started from, as a coding tool or a terminal would. */
function workspace(): string {
  return fs.mkdtempSync(path.join(home, 'project-'));
}

function run(params: { script: string; args?: string[]; cwd: string }) {
  return spawnSync(process.execPath, ['--import', tsx, path.join(repo, params.script), ...(params.args ?? [])], {
    cwd: params.cwd,
    encoding: 'utf8',
    env: { ...process.env, SLM_GATE_HOME: home, LEDGER_PATH: 'ledger.sqlite', LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '' },
  });
}

describe('a command that needs the ledger, with a relative LEDGER_PATH', () => {
  it('ledger:reset --yes exits 1 with the problem and deletes nothing in the folder it runs in', () => {
    const cwd = workspace();
    fs.writeFileSync(path.join(cwd, 'ledger.sqlite'), 'a file of the project');

    const result = run({ script: 'src/ledger/reset.ts', args: ['--yes'], cwd });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('LEDGER_PATH is not a full path');
    expect(result.stderr).toContain('the environment slm-gate was started with');
    expect(fs.readFileSync(path.join(cwd, 'ledger.sqlite'), 'utf8')).toBe('a file of the project');
  });

  it('metrics exits 1 with the problem and creates nothing', () => {
    const cwd = workspace();

    const result = run({ script: 'src/metrics.ts', cwd });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('LEDGER_PATH is not a full path');
    expect(fs.readdirSync(cwd)).toEqual([]);
  }, 20_000);

  it('ledger:report exits 1 with the problem rather than read a ledger-named file of the project', () => {
    const cwd = workspace();
    const stray = new Database(path.join(cwd, 'ledger.sqlite'));
    stray.exec('CREATE TABLE events (ts TEXT, request_id TEXT)');
    stray.close();

    const result = run({ script: 'src/ledger/report.ts', cwd });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('LEDGER_PATH is not a full path');
    expect(result.stdout).not.toContain('tokens saved');
  }, 20_000);
});
