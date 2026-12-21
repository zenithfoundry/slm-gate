/**
 * @fileoverview A shrink that failed is never cached. The distillation keeps a run verbatim when the local
 * model fails on it and returns normally, with the failure in `fidelity.errors`; caching that text would replay
 * the unshrunk result as an exact hit on every later identical call until PROMPT_VERSION changes. Here the
 * distillation and the resolver are real and only the local model is faked, failing on every call.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

// Only the built-in preserve patterns, so the result does not depend on a developer's pattern file.
process.env.DISTILL_PRESERVE_PATH = '';

const generateText = jest.fn(async () => { throw new Error('model unavailable'); });
const generateJSON = jest.fn(async () => { throw new Error('model unavailable'); });
class FailingSlm {
  generateText = generateText;
  generateJSON = generateJSON;
  withSignal() { return this; }
}
jest.unstable_mockModule('../../src/models/slm.js', () => ({ SLM: FailingSlm }));

const { conditionPrompt } = await import('../../src/mcp-gate/pipeline.js');
const { getDb } = await import('../../src/ledger/index.js');

// Plain prose well over DISTILL_MAX_TOKENS, so the local model is asked to shorten it.
let n = 0;
const prose = () => `Report ${++n}\n` + 'The build ran through the usual stages and printed a long description of what it was doing along the way. '.repeat(100);
const conditionRows = () => getDb().prepare("SELECT key FROM cache WHERE key LIKE 'condition_%'").all();
const lastMeta = () => JSON.parse((getDb().prepare("SELECT meta FROM events WHERE route='condition' ORDER BY rowid DESC LIMIT 1").get() as { meta: string }).meta);

beforeEach(() => {
  getDb().prepare('DELETE FROM cache').run();
  generateText.mockClear();
});

describe('a distillation whose local-model runs failed', () => {
  it('is not cached, so the next identical call tries to shrink again instead of being an exact hit', async () => {
    const text = prose();

    await conditionPrompt({ text, task: 'task', toolName: 'fetch_report' });
    expect(lastMeta().fidelity.errors.length).toBeGreaterThan(0);
    expect(conditionRows()).toEqual([]);

    await conditionPrompt({ text, task: 'task', toolName: 'fetch_report' });
    expect(lastMeta().cache_hit).not.toBe('exact');
    expect(generateText).toHaveBeenCalledTimes(2);
  });
});
