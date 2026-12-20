/**
 * @fileoverview A ledger file that cannot be opened (damaged, or not writable) must not stop a gate at start-up:
 * logLedgerInfo says so on stderr instead of throwing. ledgerFileProblem names such a file for `slm-gate doctor`
 * without creating, migrating or changing it.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

// Inside this run's own SLM_GATE_HOME (tests/setup-env.ts), never a real ledger.
const dir = fs.mkdtempSync(path.join(process.env.SLM_GATE_HOME as string, 'ledger-open-failure-'));
const CONFIG = {
  LEDGER_PATH: path.join(dir, 'unset.sqlite'),
  LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '', LANGFUSE_ENVIRONMENT: 'test',
  ELISION_RETENTION_DAYS: 180,
};
jest.unstable_mockModule('../../src/config.js', () => ({ CONFIG }));

const { closeDb, ledgerFileProblem, logLedgerInfo } = await import('../../src/ledger/db.js');

// Root may write any file, so a permission case proves nothing there.
const asOwner = process.getuid?.() === 0 ? it.skip : it;

let n = 0;
const damagedFile = () => {
  const file = path.join(dir, `damaged-${++n}.sqlite`);
  fs.writeFileSync(file, Buffer.alloc(4096, 'x'));
  return file;
};
const healthyFile = () => {
  const file = path.join(dir, `healthy-${++n}.sqlite`);
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE events (ts TEXT)');
  db.close();
  return file;
};

let stderr: string[] = [];
beforeEach(() => {
  stderr = [];
  jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { stderr.push(parts.map(String).join(' ')); });
  closeDb();
});
afterEach(() => {
  closeDb();
  jest.restoreAllMocks();
});

describe('logLedgerInfo', () => {
  it('does not throw on a damaged ledger file, and says on stderr that it cannot be opened', () => {
    CONFIG.LEDGER_PATH = damagedFile();

    expect(() => logLedgerInfo('mcp-gate')).not.toThrow();
    // The SQLite reason follows as `error=`; not asserted, because under Jest's VM realms SqliteError is not
    // `instanceof Error`, so src/log.ts prints its fields instead of its message.
    expect(stderr.find(line => line.startsWith('warn [mcp-gate]'))).toContain(`Cannot open the ledger at ${CONFIG.LEDGER_PATH}`);
  });

  asOwner('does not throw on a ledger file it may not write', () => {
    CONFIG.LEDGER_PATH = healthyFile();
    fs.chmodSync(CONFIG.LEDGER_PATH, 0o444);
    try {
      expect(() => logLedgerInfo('mcp-gate')).not.toThrow();
      expect(stderr.find(line => line.startsWith('warn [mcp-gate]'))).toContain(`Cannot open the ledger at ${CONFIG.LEDGER_PATH}`);
    } finally {
      fs.chmodSync(CONFIG.LEDGER_PATH, 0o644);
    }
  });

  it('still reports the path and event count of a ledger that opens', () => {
    CONFIG.LEDGER_PATH = path.join(dir, `fresh-${++n}.sqlite`);

    logLedgerInfo('mcp-gate');

    expect(stderr).toContain(`info [mcp-gate] Using database: ${CONFIG.LEDGER_PATH} (0 events)`);
  });
});

describe('ledgerFileProblem (slm-gate doctor)', () => {
  it('finds nothing wrong with a ledger that opens, or one not created yet', () => {
    expect(ledgerFileProblem(healthyFile())).toBeNull();
    expect(ledgerFileProblem(path.join(dir, 'not-created-yet.sqlite'))).toBeNull();
  });

  it('names a damaged file, and leaves it as it was', () => {
    const file = damagedFile();
    const before = fs.readFileSync(file);

    expect(ledgerFileProblem(file)).toContain('file is not a database');
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  asOwner('names a file it may not write', () => {
    const file = healthyFile();
    fs.chmodSync(file, 0o444);
    try {
      expect(ledgerFileProblem(file)).toContain('EACCES');
    } finally {
      fs.chmodSync(file, 0o644);
    }
  });
});
