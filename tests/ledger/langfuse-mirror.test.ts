/**
 * @fileoverview What writeEvent hands the Langfuse mirror. Nothing at all when Langfuse is not set up: nothing would
 * ever ship the queue, so it grew for ever (`ledger:sync` sends the history from the events table later). And counts,
 * never tool text, from a condition row's meta.fidelity: `lost` quotes sentences, protected blocks and paths from the
 * tool output, and `errors` holds local-model error messages. The ledger row itself keeps both lists.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const CONFIG = {
  LEDGER_PATH: ':memory:',
  LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '', LANGFUSE_ENVIRONMENT: 'test',
  PROVIDER: undefined,
  ELISION_RETENTION_DAYS: 180,
};
jest.unstable_mockModule('../../src/config.js', () => ({ CONFIG }));

const { formatEventForLangfuse, getDb, LangfuseSink, writeEvent } = await import('../../src/ledger/index.js');
type LedgerEvent = Parameters<typeof writeEvent>[0];

const LOST_SENTENCE = 'Never deploy on a Friday afternoon without a rollback plan.';
const LOST_BLOCK = 'protected_block: ```bash\nexport DATABASE_URL=postgres://internal-host/app';
const LOST_PATH = 'src/billing/invoices.ts';
const MODEL_ERROR = 'compress_failed: the model answered "Sure! Here is the shortened text: rollback plan"';

const conditionEvent = (requestId: string): LedgerEvent => ({
  ts: '2026-12-20T10:00:00.000Z',
  layer: 'mcp',
  request_id: requestId,
  route: 'condition',
  is_local_call: 1,
  slm_model: 'qwen3.5:2b',
  in_tok: 1200,
  out_tok: 300,
  api_in_tok: 0,
  api_out_tok: 0,
  cost_usd: 0,
  slm_latency_s: 1.5,
  api_latency_s: 0,
  slm_gate: 'on',
  meta: JSON.stringify({
    fidelity: {
      mode: 'summarize', deterministic: 0, recall: 0.5, runs: 3, runsChecked: 2, runsKept: 2, runsSkippedBudget: 0,
      learnedProtected: 1, learnedNew: 1, elapsedMs: 900,
      lost: [LOST_SENTENCE, LOST_BLOCK, LOST_PATH],
      errors: [MODEL_ERROR],
    },
  }),
});

const queuedPayloads = () => (getDb().prepare('SELECT payload FROM langfuse_queue ORDER BY id').all() as { payload: string }[]).map(row => row.payload);
const setLangfuse = (on: boolean) => Object.assign(CONFIG, on
  ? { LANGFUSE_PUBLIC_KEY: 'pk-test', LANGFUSE_SECRET_KEY: 'sk-test', LANGFUSE_HOST: 'http://langfuse.invalid' }
  : { LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '' });

beforeEach(() => {
  getDb().exec('DELETE FROM events; DELETE FROM langfuse_queue;');
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  setLangfuse(false);
  jest.restoreAllMocks();
});

describe('writeEvent with Langfuse not set up (blank keys)', () => {
  it('writes the event row and leaves langfuse_queue empty', () => {
    writeEvent(conditionEvent('cond_no_langfuse'));

    expect(getDb().prepare('SELECT request_id FROM events').all()).toEqual([{ request_id: 'cond_no_langfuse' }]);
    expect(queuedPayloads()).toEqual([]);
  });
});

describe('the Langfuse copy of a condition row', () => {
  it('carries how many sentences were lost and how many model errors there were, never their text', () => {
    setLangfuse(true);
    const event = conditionEvent('cond_fidelity');

    writeEvent(event);

    const queued = queuedPayloads();
    expect(queued).toHaveLength(1);
    for (const text of [LOST_SENTENCE, LOST_BLOCK.slice(0, 30), 'protected_block', LOST_PATH, MODEL_ERROR.slice(0, 30), 'compress_failed']) {
      expect({ text, found: queued[0].includes(text) }).toEqual({ text, found: false });
    }
    const fidelity = JSON.parse(queued[0]).trace.metadata.fidelity;
    expect(fidelity).toEqual({
      mode: 'summarize', deterministic: 0, recall: 0.5, runs: 3, runsChecked: 2, runsKept: 2, runsSkippedBudget: 0,
      learnedProtected: 1, learnedNew: 1, elapsedMs: 900,
      lost_count: 3, error_count: 1,
    });
  });

  it('leaves the ledger row exactly as written, lists and all', () => {
    setLangfuse(true);
    const event = conditionEvent('cond_ledger_row');

    writeEvent(event);

    const row = getDb().prepare('SELECT meta FROM events WHERE request_id = ?').get('cond_ledger_row') as { meta: string };
    expect(row.meta).toBe(event.meta);
  });

  it('is the same for ledger:sync, which formats history from the events table with the same function', () => {
    const payload = JSON.stringify(formatEventForLangfuse(conditionEvent('cond_sync')));

    expect(payload).not.toContain(LOST_SENTENCE);
    expect(payload).not.toContain(MODEL_ERROR);
    expect(JSON.parse(payload).trace.metadata.fidelity).toMatchObject({ lost_count: 3, error_count: 1 });
  });

  it('adds no counts to a fidelity record that has no lists (a cache hit)', () => {
    const payload = formatEventForLangfuse({ ...conditionEvent('cond_cache_hit'), meta: JSON.stringify({ fidelity: { mode: 'cache_hit' } }) });

    expect(payload.trace.metadata?.fidelity).toEqual({ mode: 'cache_hit' });
  });
});

describe('LangfuseSink with Langfuse not set up', () => {
  it('queues nothing when called directly either', () => {
    LangfuseSink.mirrorEvent(conditionEvent('cond_direct'));

    expect(queuedPayloads()).toEqual([]);
  });
});
