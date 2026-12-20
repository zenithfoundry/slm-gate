/**
 * @fileoverview A ledger that cannot be read or written (locked past the busy wait, read-only, damaged) never
 * costs the coding tool its result: conditionPrompt still returns the conditioned text, and a row it could not
 * write is dropped with one warning on stderr that carries no tool text.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';

// Mutable: the damaged-file case points the ledger at another file.
const CONFIG = {
  LEDGER_PATH: ':memory:',
  LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '', LANGFUSE_ENVIRONMENT: 'test',
  OLLAMA_HOST: 'http://fake',
  PROMPT_VERSION: 'ledger-failure',
  DISTILL_MIN_TOKENS: 0, DISTILL_MAX_TOKENS: 2000, DISTILL_SKILLS: false,
  DISTILL_PRESERVE_MODE: 'extend', DISTILL_PRESERVE_PATH: null, TLS_ADAPTER: false,
  ELISION_RETENTION_DAYS: 180, ELISION_MAX_MB: 10,
  RESOLVER_PROMPT_TOKENS: 3000, REPO_INDEX: false, SEMCACHE: true,
  // On, so a call with a workspace reads the conversation memory from the ledger too.
  CONVERSATION_MEMORY: true, MEMORY_MATCH_WINDOW_MS: 3_600_000,
  SLM_BRAIN_MODEL: 'brain', SLM_GATE_MODEL: 'gate', SLM_TIMEOUT_MS: 5000,
};
jest.unstable_mockModule('../../src/config.js', () => ({ CONFIG }));
const resolveAmbiguities = jest.fn(async () => ({ autoApplied: [], askUser: [], dependencies: [], staleDecisions: [] }));
jest.unstable_mockModule('../../src/resolver/index.js', () => ({
  resolveAmbiguities,
  prepareSkillContext: (text: string) => ({ text, tokEst: 10, originalTokEst: 10, trimmed: false }),
}));
jest.unstable_mockModule('../../src/mcp-gate/ground.js', () => ({ scan: async () => '' }));
const checkSemanticCache = jest.fn(async (_text: string, _rootPath?: string): Promise<string | null> => null);
const setSemanticCache = jest.fn(async (_params: { text: string; response: unknown; rootPath?: string }) => undefined);
jest.unstable_mockModule('../../src/cache/index.js', () => ({ checkSemanticCache, setSemanticCache }));
jest.unstable_mockModule('../../src/models/slm.js', () => ({ SLM: class { withSignal() { return this; } } }));
// The conditioned text differs from the tool's text, so the tests can tell which one came back.
const distilled = (text: string) => `[short] ${text.split('\n')[0]}`;
const distillToolResultWithStats = jest.fn(async (params: { text: string }) => ({ text: distilled(params.text), fidelity: null }));
jest.unstable_mockModule('../../src/utils/elision.js', () => ({
  CHARS_PER_TOKEN: 4,
  estimateTokens: (text: string) => Math.ceil(text.length / 4),
  distillToolResultWithStats,
}));

const { conditionPrompt } = await import('../../src/mcp-gate/pipeline.js');
const { closeDb, getDb } = await import('../../src/ledger/index.js');

const TOOL_TEXT = 'Do the thing the toolbox said.';
let n = 0;
const skill = () => `# Skill ${++n}\n${TOOL_TEXT}`;
const rootUri = 'file:///workspace/ledger-failure';
const conditionRows = () => getDb().prepare("SELECT count(*) FROM events WHERE route = 'condition'").pluck().get() as number;

let stderr: string[] = [];
const warnings = () => stderr.filter(line => line.startsWith('warn '));

beforeEach(() => {
  stderr = [];
  jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { stderr.push(parts.map(String).join(' ')); });
  resolveAmbiguities.mockClear();
  distillToolResultWithStats.mockClear();
  checkSemanticCache.mockClear();
  setSemanticCache.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('a ledger that refuses writes (read-only, or locked past the busy wait)', () => {
  beforeEach(() => { getDb().pragma('query_only = ON'); });
  afterEach(() => { getDb().pragma('query_only = OFF'); });

  it('still returns the conditioned text; the row is dropped with one warning that carries no tool text', async () => {
    const before = conditionRows();
    const text = skill();

    const out = await conditionPrompt({ text, task: 'task', rootUri, toolName: 'search_files' });

    expect(out).toBe(distilled(text));
    expect(conditionRows()).toBe(before);
    expect(warnings().filter(line => line.includes('ledger row dropped'))).toHaveLength(1);
    for (const line of warnings()) expect(line).not.toContain(TOOL_TEXT);
  });

  it('still serves an exact cache hit whose row cannot be written', async () => {
    const text = skill();
    getDb().pragma('query_only = OFF');
    const first = await conditionPrompt({ text, task: 'task', rootUri, toolName: 'search_files' });
    getDb().pragma('query_only = ON');
    stderr = [];

    const second = await conditionPrompt({ text, task: 'task', rootUri, toolName: 'search_files' });

    expect(second).toBe(first);
    expect(distillToolResultWithStats).toHaveBeenCalledTimes(1);
    expect(warnings().filter(line => line.includes('ledger row dropped'))).toHaveLength(1);
  });
});

describe('a semantic cache whose ledger table cannot be read or written', () => {
  it('still returns the conditioned text', async () => {
    checkSemanticCache.mockRejectedValueOnce(new Error('database is locked'));
    setSemanticCache.mockRejectedValueOnce(new Error('database is locked'));
    const text = skill();

    const out = await conditionPrompt({ text, task: 'task', rootUri, toolName: 'search_files' });

    expect(out).toBe(distilled(text));
    expect(checkSemanticCache).toHaveBeenCalledTimes(1);
    expect(setSemanticCache).toHaveBeenCalledTimes(1);
    for (const line of warnings()) expect(line).not.toContain(TOOL_TEXT);
  });
});

describe('a ledger file that cannot be opened (damaged)', () => {
  beforeAll(() => {
    // Inside this run's own SLM_GATE_HOME (tests/setup-env.ts), never a real ledger.
    const dir = fs.mkdtempSync(path.join(process.env.SLM_GATE_HOME as string, 'pipeline-ledger-failure-'));
    const damaged = path.join(dir, 'ledger.sqlite');
    fs.writeFileSync(damaged, Buffer.alloc(4096, 'x'));
    closeDb();
    CONFIG.LEDGER_PATH = damaged;
  });
  afterAll(() => {
    closeDb();
    CONFIG.LEDGER_PATH = ':memory:';
  });

  it('still returns the conditioned text: memory, cache and row are skipped with warnings that carry no tool text', async () => {
    const text = skill();

    const out = await conditionPrompt({ text, task: 'task', rootUri, toolName: 'search_files' });

    expect(out).toBe(distilled(text));
    expect(warnings().filter(line => line.includes('ledger row dropped'))).toHaveLength(1);
    for (const line of warnings()) expect(line).not.toContain(TOOL_TEXT);
  });
});
