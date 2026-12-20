/**
 * @fileoverview The metrics baseline: one scripted session through the real MCP gate, started as a child process
 * the way a coding tool starts it, with the generic fake toolbox (fake-downstream.ts) behind it and a fake local
 * model (gate-session.ts). The ledger rows it writes must match the committed fixture
 * (metrics-baseline.fixture.json): the same rows, in the same order, with the same event types, fields and
 * numbers. Only what differs on every run (timestamps, random request ids, measured timings, the elision id) is
 * masked.
 *
 * A change that alters a row breaks this test on purpose: savings, token counts and dashboards are read from
 * these rows, so any difference goes to the owner before the fixture is updated. To see the new rows, run
 * this test with METRICS_BASELINE_WRITE=1; it writes the fixture instead of comparing.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startGateSession, type GateSession } from './gate-session.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'metrics-baseline.fixture.json');

type EventRow = Record<string, unknown> & { request_id: string; route: string; meta: string | null };
type CallResult = Awaited<ReturnType<Client['callTool']>>;

/** The parts of a row that differ on every run, replaced by a stable placeholder. */
function stable(row: EventRow, elisionId: string | null): Record<string, unknown> {
  const meta = row.meta ? JSON.parse(row.meta) as Record<string, unknown> : null;
  if (meta && typeof meta.elision_id === 'string') meta.elision_id = meta.elision_id === elisionId ? '<elision>' : '<other elision>';
  if (meta?.fidelity && typeof meta.fidelity === 'object') (meta.fidelity as Record<string, unknown>).elapsedMs = '<ms>';
  // Expansions and conditioning-cache hits record exactly 0 local-model seconds by design, so that stays compared.
  // (An ask_elision cache hit records its wall-clock time, so it is masked like the rest.)
  const zeroByDesign = row.route === 'feedback' || (row.request_id.startsWith('cond_') && meta?.cache_hit !== undefined);
  return {
    ...row,
    ts: '<ts>',
    request_id: row.request_id.replace(/_[0-9a-f-]{36}$/, '_<uuid>'),
    slm_latency_s: zeroByDesign || typeof row.slm_latency_s !== 'number' ? row.slm_latency_s : '<s>',
    meta,
  };
}

/** A tool call's text blocks, joined. */
const textOf = (result: CallResult) =>
  (result.content as { type: string; text?: string }[]).filter(block => block.type === 'text').map(block => block.text).join('\n');

let session: GateSession;
const results: Record<string, CallResult> = {};
let toolNames: string[] = [];
let elisionId: string | null = null;

beforeAll(async () => {
  session = await startGateSession();
  // One structured answer that fits both structured calls of the session (zod drops the other's keys): the
  // resolver finds no open decisions, and ask_elision's brain finds the answer.
  session.ollama.state.structured = JSON.stringify({ decisions: [], found: true, answer: 'setting150 is 1050.', lines: [0, 0] });
  const { client } = session;

  // The scripted session. Arguments carry `model` and `agent` as a coding tool's do, so attribution is covered.
  const hints = { model: 'claude-sonnet-4-5', agent: 'claude-code' };
  toolNames = (await client.listTools()).tools.map(tool => tool.name);
  results.say = await client.callTool({ name: 'say', arguments: { text: 'a short answer', task: 'baseline', ...hints } }) as CallResult;
  results.picture = await client.callTool({ name: 'picture', arguments: { task: 'baseline', ...hints } }) as CallResult;
  results.onlyPicture = await client.callTool({ name: 'only_picture', arguments: { task: 'baseline', ...hints } }) as CallResult;
  results.fail = await client.callTool({ name: 'fail', arguments: { task: 'baseline', ...hints } }) as CallResult;
  results.search = await client.callTool({ name: 'search_files', arguments: { lines: 200, task: 'baseline', ...hints } }) as CallResult;
  elisionId = textOf(results.search).match(/lines elided \[id: ([0-9a-f]{64})/)?.[1] ?? null;
  if (elisionId) {
    results.expand = await client.callTool({ name: 'expand_elision', arguments: { elisionId, range: { startLine: 50, endLine: 59 }, ...hints } }) as CallResult;
    results.ask = await client.callTool({ name: 'ask_elision', arguments: { elisionId, question: 'What is setting150?', ...hints } }) as CallResult;
    // The same question again: served from the cache, no model call.
    results.askAgain = await client.callTool({ name: 'ask_elision', arguments: { elisionId, question: 'What is setting150?', ...hints } }) as CallResult;
  }
  // The same search again: an exact conditioning-cache hit.
  results.searchAgain = await client.callTool({ name: 'search_files', arguments: { lines: 200, task: 'baseline', ...hints } }) as CallResult;
}, 60_000);

afterAll(async () => {
  await session?.close();
});

/** The ledger rows of the session, oldest first, masked. */
function ledgerRows(): Record<string, unknown>[] {
  const db = new Database(path.join(session.home, 'output', 'ledger.sqlite'), { readonly: true });
  try {
    return (db.prepare('SELECT * FROM events ORDER BY rowid ASC').all() as EventRow[]).map(row => stable(row, elisionId));
  } finally {
    db.close();
  }
}

describe('metrics baseline: one scripted session through the MCP gate', () => {
  it('runs every step of the session', () => {
    expect(toolNames).toEqual(expect.arrayContaining(['say', 'picture', 'fail', 'search_files', 'expand_elision', 'ask_elision']));
    expect(elisionId).not.toBeNull();
    expect(textOf(results.ask)).toContain('setting150 is 1050.');
    expect(results.fail.isError).toBe(true);
    expect(results.onlyPicture.content).toEqual([{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }]);
  });

  it('writes exactly the ledger rows of the fixture', () => {
    const rows = ledgerRows();
    if (process.env.METRICS_BASELINE_WRITE === '1') fs.writeFileSync(FIXTURE, JSON.stringify(rows, null, 2) + '\n');
    expect(rows).toEqual(JSON.parse(fs.readFileSync(FIXTURE, 'utf8')));
  });
});
