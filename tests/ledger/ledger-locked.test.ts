/**
 * @fileoverview A ledger another process holds locked never freezes a gate: every ledger call is synchronous, so the
 * gates wait only briefly for the write lock (useGateBusyTimeout), and writeEvent never throws for a lock. The row
 * goes on an in-memory queue that is retried in the background, in order and with each row's own timestamp, until
 * the lock is released or the retry window runs out; then the queued rows are dropped with one warning. The shutdown
 * makes one last, short attempt (flushQueuedEvents). Any other ledger error still reaches the caller, as before.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

// Inside this run's own SLM_GATE_HOME (tests/setup-env.ts), never a real ledger.
const dir = fs.mkdtempSync(path.join(process.env.SLM_GATE_HOME as string, 'ledger-locked-'));
const CONFIG = {
  LEDGER_PATH: path.join(dir, 'ledger.sqlite'),
  LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '', LANGFUSE_ENVIRONMENT: 'test',
  PROVIDER: undefined,
  ELISION_RETENTION_DAYS: 180,
};
jest.unstable_mockModule('../../src/config.js', () => ({ CONFIG }));

const { closeDb, flushQueuedEvents, getDb, GATE_BUSY_TIMEOUT_MS, useGateBusyTimeout, writeEvent } = await import('../../src/ledger/index.js');
type LedgerEvent = Parameters<typeof writeEvent>[0];

let n = 0;
const event = (requestId: string): LedgerEvent => ({
  // A distinct, increasing time per row, so a row written late is seen to keep the time of its call.
  ts: new Date(Date.UTC(2026, 11, 20, 10, 0, ++n)).toISOString(),
  layer: 'mcp',
  request_id: requestId,
  route: 'condition',
  is_local_call: 1,
  in_tok: 100,
  out_tok: 40,
  api_in_tok: 0,
  api_out_tok: 0,
  cost_usd: 0,
  slm_latency_s: 0.2,
  api_latency_s: 0,
  slm_gate: 'on',
});

/** The rows in the order they were inserted (rowid), with their timestamps. */
const rows = () => getDb().prepare('SELECT request_id, ts FROM events ORDER BY rowid').all() as { request_id: string; ts: string }[];

/** Another process holding the ledger's write lock, as `BEGIN IMMEDIATE` does until it commits. */
function lockLedger(): Database.Database {
  const other = new Database(CONFIG.LEDGER_PATH);
  other.exec('BEGIN IMMEDIATE');
  return other;
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
}

let stderr: string[] = [];
beforeAll(() => {
  // Opened before any lock is taken: the schema needs the write lock once, at the first open.
  getDb();
  useGateBusyTimeout();
});
beforeEach(() => {
  getDb().exec('DELETE FROM events');
  stderr = [];
  jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { stderr.push(parts.map(String).join(' ')); });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});
afterAll(() => { closeDb(); });

describe('the gates\' busy wait', () => {
  it('is short, so a locked ledger costs a call about a tenth of a second, not better-sqlite3\'s 5 s', () => {
    expect(GATE_BUSY_TIMEOUT_MS).toBe(100);
    expect(getDb().pragma('busy_timeout', { simple: true })).toBe(GATE_BUSY_TIMEOUT_MS);
  });

  it('still applies after the ledger is closed and opened again', () => {
    closeDb();
    expect(getDb().pragma('busy_timeout', { simple: true })).toBe(GATE_BUSY_TIMEOUT_MS);
  });
});

describe('writeEvent while another process holds the write lock', () => {
  it('returns at once without throwing, and writes the rows in order, each with its own time, once the lock is released', async () => {
    const other = lockLedger();
    const first = event('locked_1');
    const second = event('locked_2');

    const started = Date.now();
    expect(() => writeEvent(first)).not.toThrow();
    // Queued behind the first, without waiting for the lock again.
    expect(() => writeEvent(second)).not.toThrow();
    expect(Date.now() - started).toBeLessThan(300);
    expect(rows()).toEqual([]);

    other.exec('COMMIT');
    other.close();
    await waitFor(() => rows().length === 2, 3_000);

    expect(rows()).toEqual([{ request_id: 'locked_1', ts: first.ts }, { request_id: 'locked_2', ts: second.ts }]);
    expect(stderr.filter(line => line.startsWith('warn') || line.startsWith('error'))).toEqual([]);
  });

  it('drops the queued rows with one warning once the lock outlives the retry window, and writes the next row', () => {
    jest.useFakeTimers();
    const other = lockLedger();

    expect(() => writeEvent(event('expired_1'))).not.toThrow();
    expect(() => writeEvent(event('expired_2'))).not.toThrow();
    jest.advanceTimersByTime(60_000);

    const warnings = stderr.filter(line => line.startsWith('warn') || line.startsWith('error'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^warn \[ledger\] .*2 ledger rows dropped/);
    expect(warnings[0]).toContain('locked');

    other.exec('ROLLBACK');
    other.close();
    expect(() => writeEvent(event('after_drop'))).not.toThrow();
    expect(rows().map(row => row.request_id)).toEqual(['after_drop']);
    // Nothing is left to retry: no further warning, however long it waits.
    jest.advanceTimersByTime(60_000);
    expect(stderr.filter(line => line.startsWith('warn') || line.startsWith('error'))).toHaveLength(1);
  });
});

describe('flushQueuedEvents (the shutdown\'s last attempt)', () => {
  it('writes the queued rows at once when the lock has gone', () => {
    jest.useFakeTimers();
    const other = lockLedger();
    writeEvent(event('shutdown_1'));
    other.exec('COMMIT');
    other.close();

    flushQueuedEvents();

    expect(rows().map(row => row.request_id)).toEqual(['shutdown_1']);
  });

  it('drops them with one warning, after one short wait, when the ledger is still locked', () => {
    jest.useFakeTimers();
    const other = lockLedger();
    writeEvent(event('shutdown_locked'));

    // Real time (hrtime, which fake timers leave alone): one busy wait, then it gives up.
    const started = process.hrtime.bigint();
    flushQueuedEvents();
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(300);

    other.exec('ROLLBACK');
    other.close();
    const warnings = stderr.filter(line => line.startsWith('warn') || line.startsWith('error'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/1 ledger row dropped/);
    // The dropped row's retry timer is gone with it.
    jest.advanceTimersByTime(60_000);
    expect(rows()).toEqual([]);
  });
});

describe('a ledger error that is not a lock', () => {
  it('still reaches the caller, as before (the callers drop the row with a warning of their own)', () => {
    getDb().exec('DROP TABLE events');
    try {
      expect(() => writeEvent(event('no_table'))).toThrow(/no such table: events/);
    } finally {
      // Back to a full schema for any later test.
      closeDb();
      getDb();
    }
  });
});
