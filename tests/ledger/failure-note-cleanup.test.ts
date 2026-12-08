/**
 * @fileoverview Opening the ledger removes conditioning-cache and semantic-cache rows that an earlier build
 * stored with a per-call local-model failure note (`# Note` / `[resolver_*]` / `[distill_*]`), so an install
 * that cached one during an outage stops replaying it. Only the exact header the pipeline wrote matches;
 * opening again removes nothing more.
 */
import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'note-cleanup-'));
jest.unstable_mockModule('../../src/config.js', () => ({
  CONFIG: {
    LEDGER_PATH: path.join(dir, 'ledger.sqlite'),
    LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '', LANGFUSE_HOST: '', LANGFUSE_ENVIRONMENT: 'test',
    ELISION_RETENTION_DAYS: 180, ELISION_MAX_MB: 10,
    SEMCACHE: true, SEMCACHE_THRESHOLD: 0.95,
  },
}));
jest.unstable_mockModule('../../src/utils/embedding.js', () => ({ embedText: async () => [1], cosineSimilarity: () => 0 }));

const { closeDb, getDb } = await import('../../src/ledger/index.js');
const { initCacheDb } = await import('../../src/cache/index.js');

const now = new Date().toISOString();
const resolverNote = '\n\n# Note\n[resolver_transport] The local model could not be reached. Check that Ollama is running at OLLAMA_HOST.';
const distillNote = '\n\n# Note\n[distill_timeout] The local model exceeded SLM_TIMEOUT_MS. Raise the budget or use a smaller model.';
// A skill may carry its own "# Note" heading; that is content, not a failure note.
const ownNote = '# Skill\n\n# Note\nKeep the tests green.';

const keys = (sql: string) => getDb().prepare(sql).pluck().all() as string[];
const stderr = jest.spyOn(console, 'error').mockImplementation(() => undefined);

beforeAll(() => {
  const db = getDb();
  initCacheDb();
  const cache = db.prepare('INSERT INTO cache (key, value, ts) VALUES (?, ?, ?)');
  const dep = db.prepare('INSERT INTO condition_deps (key, path, mtime, expires_at) VALUES (?, ?, ?, NULL)');
  const sem = db.prepare('INSERT INTO semcache (id, embedding_blob, response, file_hashes, ts) VALUES (?, NULL, ?, ?, ?)');
  cache.run('condition_poisoned', '# Skill' + resolverNote, now);
  dep.run('condition_poisoned', 'index:/repo', 1);
  cache.run('condition_distill', '# Skill' + distillNote, now);
  cache.run('condition_clean', ownNote, now);
  dep.run('condition_clean', 'index:/repo', 1);
  // The semantic cache stores the response JSON-encoded, as setSemanticCache does.
  sem.run('sem_poisoned', JSON.stringify('# Skill' + resolverNote), '{}', now);
  sem.run('sem_clean', JSON.stringify(ownNote), '{}', now);
  // Reopen: the cleanup runs when the ledger is opened.
  closeDb();
  stderr.mockClear();
});

afterEach(() => { stderr.mockClear(); });

describe('opening the ledger', () => {
  it('removes cached rows that carry a failure note, with their dependencies, and keeps the rest', () => {
    getDb();
    expect(keys('SELECT key FROM cache ORDER BY key')).toEqual(['condition_clean']);
    expect(keys('SELECT key FROM condition_deps ORDER BY key')).toEqual(['condition_clean']);
    expect(keys('SELECT id FROM semcache ORDER BY id')).toEqual(['sem_clean']);
    expect(stderr.mock.calls.map(c => String(c[0])).filter(line => line.includes('failure note'))).toHaveLength(1);
  });

  it('removes nothing more when opened again, and says nothing', () => {
    closeDb();
    getDb();
    expect(keys('SELECT key FROM cache')).toEqual(['condition_clean']);
    expect(keys('SELECT id FROM semcache')).toEqual(['sem_clean']);
    expect(stderr.mock.calls.map(c => String(c[0])).filter(line => line.includes('failure note'))).toHaveLength(0);
  });
});
