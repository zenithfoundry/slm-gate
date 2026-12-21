/**
 * @fileoverview The ledger holds raw tool output (elision originals, cached text, conversation summaries), so other
 * user accounts must not read it. getDb creates a new ledger's folder 0700 and its file 0600 (SQLite gives the -wal
 * and -shm files the main file's mode), and leaves the mode of a folder or file that already exists as it is.
 * ledgerPermissionProblem names, for `slm-gate doctor`, a ledger other accounts can read, with the chmod that fixes it.
 * Deleted rows (the retention sweep, ledger:reset of a table) are overwritten, not left readable in free pages.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

// Inside this run's own SLM_GATE_HOME (tests/setup-env.ts), never a real ledger.
const dir = fs.mkdtempSync(path.join(process.env.SLM_GATE_HOME as string, 'ledger-permissions-'));
const CONFIG = {
  LEDGER_PATH: path.join(dir, 'unset.sqlite'),
  LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '', LANGFUSE_ENVIRONMENT: 'test',
  ELISION_RETENTION_DAYS: 180,
};
jest.unstable_mockModule('../../src/config.js', () => ({ CONFIG }));

const { closeDb, getDb, ledgerPermissionProblem } = await import('../../src/ledger/db.js');

const modeOf = (file: string) => fs.statSync(file).mode & 0o777;

// The usual umask: without the fix a new folder would be 0755 and a new file 0644.
let previousUmask = 0;
beforeAll(() => { previousUmask = process.umask(0o022); });
afterAll(() => { process.umask(previousUmask); });

let n = 0;
beforeEach(() => { closeDb(); });
afterEach(() => { closeDb(); });

describe('getDb file permissions', () => {
  it('creates a new ledger\'s folder 0700, and its file, -wal and -shm with no access for group or others', () => {
    const folder = path.join(dir, `new-folder-${++n}`);
    CONFIG.LEDGER_PATH = path.join(folder, 'ledger.sqlite');

    getDb();

    expect(modeOf(folder)).toBe(0o700);
    for (const file of [CONFIG.LEDGER_PATH, `${CONFIG.LEDGER_PATH}-wal`, `${CONFIG.LEDGER_PATH}-shm`]) {
      expect({ file, groupOrOther: modeOf(file) & 0o077 }).toEqual({ file, groupOrOther: 0 });
    }
  });

  it('leaves the mode of a ledger file and folder that already exist as they are', () => {
    const folder = path.join(dir, `existing-folder-${++n}`);
    fs.mkdirSync(folder, { mode: 0o755 });
    CONFIG.LEDGER_PATH = path.join(folder, 'ledger.sqlite');
    fs.writeFileSync(CONFIG.LEDGER_PATH, '', { mode: 0o644 });

    getDb();

    expect(modeOf(folder)).toBe(0o755);
    expect(modeOf(CONFIG.LEDGER_PATH)).toBe(0o644);
  });

  it('creates no file for SQLite\'s in-memory ledger (":memory:", which many suites use)', () => {
    const cwd = process.cwd();
    const folder = fs.mkdtempSync(path.join(dir, 'cwd-'));
    process.chdir(folder);
    try {
      CONFIG.LEDGER_PATH = ':memory:';
      getDb();
      expect(fs.readdirSync(folder)).toEqual([]);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe('getDb deleted rows', () => {
  it('opens every ledger with secure_delete on, so a pruned row is overwritten rather than left in a free page', () => {
    CONFIG.LEDGER_PATH = path.join(dir, `secure-delete-${++n}.sqlite`);

    expect(getDb().pragma('secure_delete', { simple: true })).toBe(1);
  });
});

describe('ledgerPermissionProblem (slm-gate doctor)', () => {
  it('names a ledger file, its -wal and -shm and its folder that other accounts can read, with the chmod that fixes them', () => {
    const folder = path.join(dir, `open-ledger-${++n}`);
    fs.mkdirSync(folder, { mode: 0o755 });
    const file = path.join(folder, 'ledger.sqlite');
    for (const each of [file, `${file}-wal`, `${file}-shm`]) fs.writeFileSync(each, '', { mode: 0o644 });

    const result = ledgerPermissionProblem(file);

    expect(result?.problem).toBe(`${file}, ${file}-wal, ${file}-shm, ${folder} can be read or changed by other user accounts`);
    expect(result?.fix).toBe(`chmod 600 "${file}" "${file}-wal" "${file}-shm" && chmod 700 "${folder}"`);
    // Reported, never changed.
    expect(modeOf(file)).toBe(0o644);
    expect(modeOf(folder)).toBe(0o755);
  });

  it('names only what is open: a 0644 ledger file in a 0700 folder, with no -wal or -shm', () => {
    const folder = path.join(dir, `open-file-${++n}`);
    fs.mkdirSync(folder, { mode: 0o700 });
    const file = path.join(folder, 'ledger.sqlite');
    fs.writeFileSync(file, '', { mode: 0o644 });

    expect(ledgerPermissionProblem(file)).toEqual({
      problem: `${file} can be read or changed by other user accounts`,
      fix: `chmod 600 "${file}"`,
    });
  });

  it('finds nothing wrong with a ledger getDb created, or with no ledger in a 0700 folder', () => {
    const folder = path.join(dir, `closed-${++n}`);
    CONFIG.LEDGER_PATH = path.join(folder, 'ledger.sqlite');
    getDb();

    expect(ledgerPermissionProblem(CONFIG.LEDGER_PATH)).toBeNull();
    expect(ledgerPermissionProblem(path.join(folder, 'not-created-yet.sqlite'))).toBeNull();
  });
});
