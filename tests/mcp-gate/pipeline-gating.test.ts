/**
 * @fileoverview What the conditioning pipeline does besides distilling: grounding and the resolver run only
 * for a result large enough to distil; the repository index is refreshed when a call reads it and is 30 s old or
 * more, never on a timer; a file the brain names as evidence is read only when it is a known project file really inside the
 * workspace (symlinks followed before the check).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

jest.unstable_mockModule('../../src/config.js', () => ({
  CONFIG: {
    LEDGER_PATH: ':memory:',
    LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '', LANGFUSE_ENVIRONMENT: 'test',
    OLLAMA_HOST: 'http://fake',
    PROMPT_VERSION: 'gating',
    DISTILL_MIN_TOKENS: 50, DISTILL_MAX_TOKENS: 2000, DISTILL_SKILLS: false,
    DISTILL_PRESERVE_MODE: 'extend', DISTILL_PRESERVE_PATH: null, TLS_ADAPTER: false,
    ELISION_RETENTION_DAYS: 180, ELISION_MAX_MB: 10,
    RESOLVER_PROMPT_TOKENS: 3000, REPO_INDEX: true, SEMCACHE: false, CONVERSATION_MEMORY: false,
    SLM_BRAIN_MODEL: 'brain', SLM_GATE_MODEL: 'gate', SLM_TIMEOUT_MS: 5000,
  },
}));
const resolveAmbiguities = jest.fn(async () => ({ autoApplied: [], askUser: [], dependencies: [], staleDecisions: [] }));
jest.unstable_mockModule('../../src/resolver/index.js', () => ({
  resolveAmbiguities,
  prepareSkillContext: (text: string) => ({ text, tokEst: 10, originalTokEst: 10, trimmed: false }),
}));
const scan = jest.fn(async () => '');
jest.unstable_mockModule('../../src/mcp-gate/ground.js', () => ({ scan }));
jest.unstable_mockModule('../../src/cache/index.js', () => ({ checkSemanticCache: async () => null, setSemanticCache: async () => undefined }));
jest.unstable_mockModule('../../src/models/slm.js', () => ({ SLM: class { withSignal() { return this; } } }));
const refreshRepoIndex = jest.fn(() => ({ revision: 1, files: 0, changed: 0, removed: 0 }));
const existingCodeSection = jest.fn(() => '');
jest.unstable_mockModule('../../src/index/repo-index.js', () => ({ refreshRepoIndex, existingCodeSection }));

const { conditionPrompt, readWorkspaceLines } = await import('../../src/mcp-gate/pipeline.js');

const ROOT = '/repo/gating';
let n = 0;
const small = () => `# Skill ${++n}\nDo the thing.`;
const large = () => `# Skill ${++n}\n` + 'A line of instructions that carries enough words to be worth conditioning.\n'.repeat(6);

beforeEach(() => {
  resolveAmbiguities.mockClear();
  scan.mockClear();
});

describe('grounding and the resolver', () => {
  it('are skipped for a result under DISTILL_MIN_TOKENS', async () => {
    const text = small();
    const out = await conditionPrompt({ text: text, task: 'task', rootUri: `file://${ROOT}`, toolName: 'get_skill' });
    expect(out).toBe(text);
    expect(scan).not.toHaveBeenCalled();
    expect(resolveAmbiguities).not.toHaveBeenCalled();
  });

  it('run for a result at or over DISTILL_MIN_TOKENS', async () => {
    await conditionPrompt({ text: large(), task: 'task', rootUri: `file://${ROOT}`, toolName: 'get_skill' });
    expect(scan).toHaveBeenCalledTimes(1);
    expect(resolveAmbiguities).toHaveBeenCalledTimes(1);
  });
});

describe('a call that states no task, such as loading a skill', () => {
  it('asks no open questions and names no existing code', async () => {
    existingCodeSection.mockClear();
    await conditionPrompt({ text: large(), rootUri: `file://${ROOT}`, toolName: 'get_skills' });
    expect(resolveAmbiguities).not.toHaveBeenCalled();
    expect(existingCodeSection).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledTimes(1);
  });
});

describe('the repository index', () => {
  it('is refreshed once per workspace, not on every call', async () => {
    const before = refreshRepoIndex.mock.calls.length;
    await conditionPrompt({ text: large(), task: 'task', rootUri: `file://${ROOT}`, toolName: 'get_skill' });
    await conditionPrompt({ text: large(), task: 'task', rootUri: `file://${ROOT}`, toolName: 'get_skill' });
    expect(refreshRepoIndex.mock.calls.length - before).toBeLessThanOrEqual(1);
  });

  describe('with a clock', () => {
    const callsFor = (root: string) => refreshRepoIndex.mock.calls.filter(call => (call as unknown[])[0] === root).length;
    // Each test uses a workspace no other test has used, so its first call is that workspace's first sight.
    const condition = (root: string) => conditionPrompt({ text: small(), task: 'task', rootUri: `file://${root}`, toolName: 'get_skill' });

    beforeEach(() => { jest.useFakeTimers({ now: new Date('2026-12-20T10:00:00Z') }); });
    afterEach(() => { jest.useRealTimers(); });

    it('is not refreshed while the gate is idle', async () => {
      const root = '/repo/gating-idle';
      await condition(root);
      expect(callsFor(root)).toBe(1);
      jest.advanceTimersByTime(5 * 60_000);
      expect(callsFor(root)).toBe(1);
    });

    it('is refreshed once by the first read 30 s or more after the last refresh, and not by one sooner', async () => {
      const root = '/repo/gating-read';
      await condition(root);
      expect(callsFor(root)).toBe(1);
      jest.advanceTimersByTime(10_000);
      await condition(root);
      expect(callsFor(root)).toBe(1);
      jest.advanceTimersByTime(30_000);
      // Due, but nothing has read the index yet.
      expect(callsFor(root)).toBe(1);
      await condition(root);
      await condition(root);
      expect(callsFor(root)).toBe(2);
    });
  });
});

describe('readWorkspaceLines', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
  // Outside the workspace: a plain file and a project file, reached by symlinks from inside it.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-outside-'));
  fs.writeFileSync(path.join(path.dirname(workspace), 'outside.txt'), 'secret\n');
  fs.writeFileSync(path.join(outside, 'package.json'), '{"secret": true}\n');
  fs.writeFileSync(path.join(workspace, 'package.json'), 'line 1\nline 2\n');
  fs.mkdirSync(path.join(workspace, 'packages/app'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'packages/app/package.json'), 'app\n');
  fs.mkdirSync(path.join(workspace, 'src'));
  fs.writeFileSync(path.join(workspace, 'src/a.ts'), 'line 1\nline 2\n');
  fs.writeFileSync(path.join(workspace, '.env'), 'API_KEY=secret\n');
  fs.writeFileSync(path.join(workspace, 'secrets.config.js'), 'module.exports = { key: "secret" };\n');
  fs.mkdirSync(path.join(workspace, 'linked'));
  fs.symlinkSync(path.join(outside, 'package.json'), path.join(workspace, 'linked/package.json'));
  fs.symlinkSync(outside, path.join(workspace, 'outside-dir'));
  fs.mkdirSync(path.join(workspace, 'disguised'));
  fs.symlinkSync(path.join(workspace, '.env'), path.join(workspace, 'disguised/package.json'));

  it('reads a project file inside the workspace, at the root or in a package folder', async () => {
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: 'package.json' })).toEqual(['line 1', 'line 2', '']);
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: 'packages/app/package.json' })).toEqual(['app', '']);
  });

  it('refuses a path that resolves outside the workspace', async () => {
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: '../outside.txt' })).toEqual([]);
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: path.join(path.dirname(workspace), 'outside.txt') })).toEqual([]);
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: `../${path.basename(outside)}/package.json` })).toEqual([]);
  });

  it('refuses a symlink that leads out of the workspace, to a file or through a folder', async () => {
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: 'linked/package.json' })).toEqual([]);
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: 'outside-dir/package.json' })).toEqual([]);
  });

  it('refuses dotfiles, secret-looking names and files that are not project manifests or config', async () => {
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: '.env' })).toEqual([]);
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: 'secrets.config.js' })).toEqual([]);
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: 'src/a.ts' })).toEqual([]);
  });

  it('refuses a project-file name that is a symlink to a refused file inside the workspace', async () => {
    expect(await readWorkspaceLines({ rootPath: workspace, pattern: 'disguised/package.json' })).toEqual([]);
  });
});
