/**
 * @fileoverview One time budget (MCP_CONDITION_BUDGET_MS) for conditioning one tool result: the distillation and
 * the resolver together. Past it the text goes out as it stands (the distilled text when the distillation
 * finished, else the original) with a note for this call only, nothing is cached, the ledger row says which
 * stage ran out, and the local-model calls still running are aborted. The distillation and the resolver are
 * real; only the local model is faked, answering every call after DELAY_MS unless its signal ends first.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const BUDGET_MS = 1500;
// Must be set before config is imported. One sample per convention guess keeps the slow path short when the
// budget is not enforced; the built-in preserve patterns only, so a developer's pattern file cannot interfere.
process.env.MCP_CONDITION_BUDGET_MS = String(BUDGET_MS);
process.env.SELF_CONSISTENCY_K = '1';
process.env.DISTILL_PRESERVE_PATH = '';

/** How long every fake local-model call takes. */
let delayMs = 1000;
/** Every call the fake model received, and whether its signal ended while it was still running. */
const calls: { abortedWhilePending: boolean }[] = [];
// One structured answer that fits every schema the resolver asks for (only the fields each step reads matter).
const ANSWER = { decisions: [{ id: 'd1', question: 'Which test runner?', kind: 'tool' }], answer: 'jest', options: ['mocha'], risk: 'low', kept: [], answered: false, patterns: [] };

class SlowSlm {
  private signal?: AbortSignal;
  withSignal(signal: AbortSignal): SlowSlm {
    const bound = new SlowSlm();
    bound.signal = signal;
    return bound;
  }
  generateText(): Promise<string> { return this.answer('short'); }
  generateJSON(): Promise<unknown> { return this.answer(ANSWER); }
  /** Resolves after delayMs, or rejects as fetch does once the signal ends. */
  private answer<T>(value: T): Promise<T> {
    const call = { abortedWhilePending: false };
    calls.push(call);
    const signal = this.signal;
    if (signal?.aborted) return Promise.reject(new Error('This operation was aborted'));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => resolve(value), delayMs);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        call.abortedWhilePending = true;
        reject(new Error('This operation was aborted'));
      }, { once: true });
    });
  }
}
jest.unstable_mockModule('../../src/models/slm.js', () => ({ SLM: SlowSlm }));

const { conditionPrompt } = await import('../../src/mcp-gate/pipeline.js');
const { getDb } = await import('../../src/ledger/index.js');

let n = 0;
// A command log over DISTILL_MIN_TOKENS that its fixed rule cuts to the last 50 lines with no model call, so
// the distillation finishes at once and the resolver is what runs out of time.
const commandLog = () => `run ${++n}\n` + Array.from({ length: 300 }, (_, i) => `step ${i} finished cleanly with nothing to report`).join('\n');
// Plain prose over DISTILL_MAX_TOKENS in four sections, so the local model shortens four runs (two at a time)
// and the distillation itself runs out of time.
const paragraph = 'The quick brown fox jumps over the lazy dog while the farmer watches from the porch and the sun sets slowly behind the hills. ';
const longProse = () => `Report ${++n}\n` + [1, 2, 3, 4].map(part => `## Part ${part}\n${paragraph.repeat(20)}`).join('\n');

const conditionRows = () => getDb().prepare("SELECT key FROM cache WHERE key LIKE 'condition_%'").all();
const lastRow = () => {
  const row = getDb().prepare("SELECT meta, slm_latency_s FROM events WHERE route='condition' ORDER BY rowid DESC LIMIT 1").get() as { meta: string; slm_latency_s: number };
  return { meta: JSON.parse(row.meta), latency: row.slm_latency_s };
};

/** Runs one conditioning and measures how long the caller waited for it. */
async function timed(params: { text: string; toolName: string }): Promise<{ out: string; ms: number }> {
  const started = Date.now();
  const out = await conditionPrompt({ text: params.text, task: 'task', toolName: params.toolName });
  return { out, ms: Date.now() - started };
}

beforeEach(() => {
  getDb().prepare('DELETE FROM cache').run();
  calls.length = 0;
  delayMs = 1000;
});

afterEach(async () => {
  // The aborted leftovers fail at once; let them settle before the next test.
  await new Promise(resolve => setTimeout(resolve, 100));
});

describe('the conditioning budget', () => {
  it('returns the distilled text with a note when the resolver runs out of time, caches nothing and aborts the pending model call', async () => {
    const { out, ms } = await timed({ text: commandLog(), toolName: 'run_command' });

    expect(ms).toBeGreaterThanOrEqual(BUDGET_MS - 100);
    expect(ms).toBeLessThan(BUDGET_MS + 1000);
    // The distilled text (the fixed rule's cut), without the resolver's sections.
    expect(out).toContain('lines elided');
    expect(out).not.toContain('# Auto-Resolved Decisions');
    expect(out).not.toContain('# Pending Clarifications');
    expect(out).toContain('\n\n# Note\n[resolver_budget]');
    expect(conditionRows()).toEqual([]);
    const { meta, latency } = lastRow();
    expect(meta.resolver_error).toBe('budget');
    expect(meta.distill_error).toBeUndefined();
    expect(latency).toBeGreaterThanOrEqual((BUDGET_MS - 100) / 1000);
    expect(calls.some(call => call.abortedWhilePending)).toBe(true);
  }, 15_000);

  it('returns the original with a note when the distillation runs out of time, caches nothing and aborts the pending model calls', async () => {
    const text = longProse();
    const { out, ms } = await timed({ text, toolName: 'fetch_report' });

    expect(ms).toBeGreaterThanOrEqual(BUDGET_MS - 100);
    expect(ms).toBeLessThan(BUDGET_MS + 1000);
    expect(out.startsWith(text)).toBe(true);
    expect(out).toContain('\n\n# Note\n[distill_budget]');
    expect(conditionRows()).toEqual([]);
    expect(lastRow().meta.distill_error).toBe('budget');
    expect(calls.some(call => call.abortedWhilePending)).toBe(true);
  }, 15_000);

  it('leaves a conditioning that finishes inside the budget as before: cached, with no note', async () => {
    delayMs = 10;
    const { out } = await timed({ text: commandLog(), toolName: 'run_command' });

    expect(out).not.toContain('# Note');
    expect(conditionRows()).toHaveLength(1);
    expect(calls.some(call => call.abortedWhilePending)).toBe(false);
  });
});
