/**
 * @fileoverview A toolbox call's time limit is its own setting (DOWNSTREAM_TIMEOUT_MS), not the local model's
 * (SLM_TIMEOUT_MS), and the editor's cancellation reaches the toolbox: the call stops there, and nothing is conditioned
 * or recorded for it. End to end, with the real gate and the generic fake toolbox.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { startGateSession, type GateSession } from './gate-session.js';

let session: GateSession | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

const textOf = (result: Record<string, unknown>) => (result.content as { type: string; text: string }[])[0]?.text;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Event rows in the session's own ledger (none when nothing was written yet). */
function eventRows(home: string): number {
  const ledger = path.join(home, 'output', 'ledger.sqlite');
  if (!fs.existsSync(ledger)) return 0;
  const db = new Database(ledger, { readonly: true });
  try {
    return (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
  } finally {
    db.close();
  }
}

describe('the time limit of a toolbox call', () => {
  it('is DOWNSTREAM_TIMEOUT_MS, whatever SLM_TIMEOUT_MS says', async () => {
    session = await startGateSession({ env: { DOWNSTREAM_TIMEOUT_MS: '1000', SLM_TIMEOUT_MS: '60000' } });
    await expect(session.client.callTool({ name: 'sleep', arguments: { ms: 2500 } })).rejects.toThrow(/timed out/i);
  }, 30_000);

  it('lets a call run past SLM_TIMEOUT_MS when DOWNSTREAM_TIMEOUT_MS allows it', async () => {
    session = await startGateSession({ env: { DOWNSTREAM_TIMEOUT_MS: '60000', SLM_TIMEOUT_MS: '1000' } });
    expect(textOf(await session.client.callTool({ name: 'sleep', arguments: { ms: 2000 } }))).toBe('awake');
  }, 30_000);
});

describe("the editor's cancellation", () => {
  it('reaches the toolbox, and the cancelled call writes no row', async () => {
    session = await startGateSession();
    const controller = new AbortController();
    const call = session.client.callTool({ name: 'sleep', arguments: { ms: 3000 } }, undefined, { signal: controller.signal });
    setTimeout(() => controller.abort('the person stopped it'), 300);
    await expect(call).rejects.toThrow();

    // Past the moment the toolbox would have answered: nothing was conditioned or recorded for the cancelled call.
    await sleep(3500);
    expect(eventRows(session.home)).toBe(0);

    // The toolbox heard of it: its call stopped and it noted the cancellation.
    const view = JSON.parse(textOf(await session.client.callTool({ name: 'client_view', arguments: {} }))) as { notifications: string[] };
    expect(view.notifications).toContain('notifications/cancelled');
  }, 30_000);
});
