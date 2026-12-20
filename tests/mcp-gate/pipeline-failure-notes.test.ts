/**
 * @fileoverview A local-model failure note (`# Note` / `[resolver_*]` / `[distill_*]`) describes one call only:
 * it is returned to that call, recorded in its ledger row, and never written to the exact or semantic cache,
 * so a brief Ollama outage cannot be replayed on every later hit. A resolver failure alone still caches the
 * distilled text; a distillation failure still caches nothing.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.unstable_mockModule('../../src/config.js', () => ({
  CONFIG: {
    LEDGER_PATH: ':memory:',
    LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '', LANGFUSE_ENVIRONMENT: 'test',
    OLLAMA_HOST: 'http://fake',
    PROMPT_VERSION: 'failure-notes',
    DISTILL_MIN_TOKENS: 0, DISTILL_MAX_TOKENS: 2000, DISTILL_SKILLS: false,
    DISTILL_PRESERVE_MODE: 'extend', DISTILL_PRESERVE_PATH: null, TLS_ADAPTER: false,
    ELISION_RETENTION_DAYS: 180, ELISION_MAX_MB: 10,
    RESOLVER_PROMPT_TOKENS: 3000, REPO_INDEX: false, SEMCACHE: true, CONVERSATION_MEMORY: false,
    SLM_BRAIN_MODEL: 'brain', SLM_GATE_MODEL: 'gate', SLM_TIMEOUT_MS: 5000,
  },
}));
const resolveAmbiguities = jest.fn(async () => ({ autoApplied: [], askUser: [], dependencies: [], staleDecisions: [] }));
jest.unstable_mockModule('../../src/resolver/index.js', () => ({
  resolveAmbiguities,
  prepareSkillContext: (text: string) => ({ text, tokEst: 10, originalTokEst: 10, trimmed: false }),
}));
jest.unstable_mockModule('../../src/mcp-gate/ground.js', () => ({ scan: async () => '' }));
const setSemanticCache = jest.fn(async (_params: { text: string; response: unknown; rootPath?: string }) => undefined);
jest.unstable_mockModule('../../src/cache/index.js', () => ({ checkSemanticCache: async () => null, setSemanticCache }));
jest.unstable_mockModule('../../src/models/slm.js', () => ({ SLM: class { withSignal() { return this; } } }));
// Distillation is the only stage whose failure must be forced here; the rest of the module is not used.
const distillToolResultWithStats = jest.fn(async (params: { text: string }) => ({ text: params.text, fidelity: null }));
jest.unstable_mockModule('../../src/utils/elision.js', () => ({
  CHARS_PER_TOKEN: 4,
  estimateTokens: (text: string) => Math.ceil(text.length / 4),
  distillToolResultWithStats,
}));

const { conditionPrompt } = await import('../../src/mcp-gate/pipeline.js');
const { getDb } = await import('../../src/ledger/index.js');

let n = 0;
const skill = () => `# Skill ${++n}\nDo the thing.`;
const cachedValues = () => getDb().prepare("SELECT value FROM cache WHERE key LIKE 'condition_%'").pluck().all() as string[];
const lastMeta = () => JSON.parse((getDb().prepare("SELECT meta FROM events WHERE route='condition' ORDER BY rowid DESC LIMIT 1").get() as { meta: string }).meta);

beforeEach(() => {
  getDb().prepare('DELETE FROM cache').run();
  resolveAmbiguities.mockClear();
  setSemanticCache.mockClear();
  distillToolResultWithStats.mockClear();
});

describe('a resolver failure', () => {
  it('is reported to this call only: cached text carries no note, and the next identical call is a clean exact hit', async () => {
    resolveAmbiguities.mockRejectedValueOnce(new Error('fetch failed'));
    const text = skill();

    const first = await conditionPrompt({ text, task: 'task', toolName: 'get_skill' });
    expect(first).toContain('\n\n# Note\n[resolver_transport]');
    expect(lastMeta().resolver_error).toBe('transport');

    // Still cached (a resolver failure alone never blocks caching), but without the note.
    expect(cachedValues()).toEqual([text]);
    expect(setSemanticCache).toHaveBeenCalledTimes(1);
    expect(setSemanticCache.mock.calls[0][0].response).toBe(text);

    const second = await conditionPrompt({ text, task: 'task', toolName: 'get_skill' });
    expect(resolveAmbiguities).toHaveBeenCalledTimes(1);
    expect(lastMeta().cache_hit).toBe('exact');
    expect(second).toBe(text);
    expect(second).not.toContain('# Note');
  });
});

describe('a distillation failure', () => {
  it('caches nothing and reports the note to this call', async () => {
    distillToolResultWithStats.mockRejectedValueOnce(new Error('fetch failed'));

    const out = await conditionPrompt({ text: skill(), task: 'task', toolName: 'get_skill' });
    expect(out).toContain('\n\n# Note\n[distill_transport]');
    expect(lastMeta().distill_error).toBe('transport');
    expect(cachedValues()).toEqual([]);
    expect(setSemanticCache).not.toHaveBeenCalled();
  });
});
