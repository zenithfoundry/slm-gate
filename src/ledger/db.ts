/**
 * Opens the one SQLite ledger file: schema (CREATE IF NOT EXISTS), additive column migrations, the default
 * distill policy rows and the startup retention sweep. Holds the single connection every other ledger
 * module reaches through getDb(), so the file is opened once per process.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { log } from '../log.js';

let db: Database.Database | null = null;

/**
 * How long a gate waits for another process's write lock on the ledger before a statement fails with SQLITE_BUSY.
 * Every ledger call is synchronous, so better-sqlite3's default 5 s wait would freeze the whole gate: every tool call
 * or model stream behind it. A row that still cannot be written is retried in the background (writeEvent).
 */
export const GATE_BUSY_TIMEOUT_MS = 100;

/** The busy wait every open applies after its start-up work; null keeps better-sqlite3's 5 s (CLI commands). */
let busyTimeoutMs: number | null = null;

/**
 * For the two gates, at start-up: wait at most GATE_BUSY_TIMEOUT_MS for the write lock, on the open connection and
 * on any later reopen. Opening still creates the schema and runs the start-up sweep under the default wait, once.
 * Never opens the ledger itself, so a ledger that cannot be opened does not stop a gate.
 */
export function useGateBusyTimeout(): void {
  busyTimeoutMs = GATE_BUSY_TIMEOUT_MS;
  db?.pragma(`busy_timeout = ${busyTimeoutMs}`);
}

/**
 * The exact headers of the per-call failure notes the conditioning pipeline appends (failureNotes in
 * src/mcp-gate/pipeline.ts). Earlier builds cached a note together with the result, so one local-model
 * outage was replayed on every later hit as "the local model could not be reached".
 */
const FAILURE_NOTE_HEADERS = ['\n\n# Note\n[resolver_', '\n\n# Note\n[distill_'];

/**
 * Self-heal: deletes conditioning-cache rows (with their condition_deps) and semantic-cache rows that carry a
 * failure note. Runs once per process, when the ledger is opened; a clean ledger has nothing to match.
 */
function removeCachedFailureNotes(database: Database.Database): void {
  // The semantic cache creates its table lazily (src/cache/index.ts), so it may not exist yet.
  const hasSemcache = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'semcache'").get() !== undefined;
  let cacheRows = 0;
  let semcacheRows = 0;
  database.transaction(() => {
    for (const header of FAILURE_NOTE_HEADERS) {
      // instr, not LIKE: `_` in the header is a LIKE wildcard.
      database.prepare('DELETE FROM condition_deps WHERE key IN (SELECT key FROM cache WHERE instr(value, ?) > 0)').run(header);
      cacheRows += database.prepare('DELETE FROM cache WHERE instr(value, ?) > 0').run(header).changes;
      // setSemanticCache stores the response JSON-encoded, so the header's newlines are escaped there.
      if (hasSemcache) semcacheRows += database.prepare('DELETE FROM semcache WHERE instr(response, ?) > 0').run(JSON.stringify(header).slice(1, -1)).changes;
    }
  })();
  if (cacheRows + semcacheRows > 0) log.info('ledger', 'removed cached results that carried a failure note', { cache: cacheRows, semcache: semcacheRows });
}

/**
 * The ledger file to open: CONFIG.LEDGER_PATH, or an error that says why it cannot be used. A relative path is
 * refused before anything touches the disk: it would be read from the folder the coding tool has open, so every
 * project would get a ledger of tool output inside it. For getDb and every command that opens the ledger itself.
 */
export function usableLedgerPath(): string {
  const problem = CONFIG.LEDGER_PATH_PROBLEM;
  if (problem) throw new Error(`${problem.message} Fix: ${problem.fix}`);
  return CONFIG.LEDGER_PATH;
}

export function getDb(): Database.Database {
  if (!db) {
    // A blank env value is treated as unset and takes the absolute default under OUTPUT_DIR, and a relative value
    // is refused, so there is deliberately no cwd-relative path: MCP hosts spawn this process with a working
    // directory that is the open project, or one that may not exist.
    const ledgerPath = usableLedgerPath();
    const dir = path.dirname(ledgerPath);
    // The ledger holds raw tool output (elision originals, cached text, conversation summaries), so a new
    // folder and file are the owner's alone. SQLite gives -wal and -shm the main file's mode. Flag 'a' creates
    // the file only when it is missing: an existing ledger keeps its mode (doctor reports a loose one).
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    // ':memory:' is SQLite's name for a ledger with no file (the tests use it): there is nothing to create.
    if (ledgerPath !== ':memory:') fs.writeFileSync(ledgerPath, '', { flag: 'a', mode: 0o600 });
    db = new Database(ledgerPath);
    db.pragma('journal_mode = WAL');
    // A deleted row (the retention sweep below, a pruned cache entry) is overwritten with zeros, not left
    // readable in a free page of a file that holds raw tool output. Per connection, so set on every open.
    db.pragma('secure_delete = ON');
    db.exec(`
      CREATE TABLE IF NOT EXISTS distill_policy (
        tool_pattern TEXT PRIMARY KEY,
        fidelity TEXT CHECK (fidelity IN ('verbatim','structural','summarize')),
        priority INTEGER,
        updated_at TEXT
      );
      
      CREATE TABLE IF NOT EXISTS distill_feedback (
        id TEXT PRIMARY KEY,
        tool_name TEXT,
        skill TEXT,
        content_hash TEXT,
        region_text TEXT,
        embedding_blob BLOB,
        signal INTEGER,
        created_at TEXT
      );
      
      CREATE INDEX IF NOT EXISTS idx_distill_feedback_tool ON distill_feedback(tool_name);
      CREATE INDEX IF NOT EXISTS idx_distill_feedback_created ON distill_feedback(created_at);

      CREATE TABLE IF NOT EXISTS events (
        ts TEXT,
        layer TEXT,
        request_id TEXT UNIQUE PRIMARY KEY,
        session_id TEXT,
        skill TEXT,
        route TEXT,
        is_local_call INTEGER,
        slm_model TEXT,
        api_model TEXT,
        in_tok INTEGER,
        out_tok INTEGER,
        api_in_tok INTEGER,
        api_out_tok INTEGER,
        cost_usd REAL,
        slm_latency_s REAL,
        api_latency_s REAL,
        verifier_flags TEXT,
        quality_score REAL,
        slm_gate TEXT,
        meta TEXT,
        provider TEXT,
        agent TEXT,
        environment TEXT
      );

      CREATE TABLE IF NOT EXISTS cache (
        key TEXT PRIMARY KEY,
        value TEXT,
        ts TEXT
      );

      -- The model gate's distillation decisions: for each original tool result (by key), the exact
      -- text the gate sent. The first decision wins: every later request must resend the same bytes,
      -- or provider caches and Claude's thinking break. Pruned only after ELISION_RETENTION_DAYS,
      -- when no conversation can still be resending it (startup sweep below).
      CREATE TABLE IF NOT EXISTS llm_distilled (
        key TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        outcome TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- synced = 1 marks a row claimed by a flush in progress (both gates flush this queue); claimed_at
      -- lets a claim left by a process that died mid-flight be released. Shipped rows are deleted.
      CREATE TABLE IF NOT EXISTS langfuse_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payload TEXT,
        synced INTEGER DEFAULT 0,
        attempts INTEGER DEFAULT 0,
        claimed_at TEXT
      );

      -- Queue rows Langfuse kept rejecting item by item. Parked here, never deleted, so a
      -- malformed row cannot block the queue and its data is still there to inspect or resend.
      CREATE TABLE IF NOT EXISTS langfuse_dead_letter (
        id INTEGER PRIMARY KEY,
        payload TEXT,
        attempts INTEGER,
        error TEXT,
        dead_at TEXT
      );

      CREATE TABLE IF NOT EXISTS elision_cache (
        id TEXT PRIMARY KEY,
        tool_name TEXT,
        args TEXT,
        original_text TEXT,
        ranges TEXT,
        content_hash TEXT,
        created_at TEXT,
        last_accessed_at TEXT,
        size_bytes INTEGER
      );

      -- Learned protections: every sentence the brain model once reported missing from a
      -- shortened skill run, in normalised form. A line that contains one is protected by code from then
      -- on, so the same loss never recurs and the list grows without anyone editing patterns. Rows are
      -- never pruned automatically; "pnpm run protections -- --forget" removes one on purpose.
      CREATE TABLE IF NOT EXISTS distill_protect (
        pattern TEXT PRIMARY KEY,
        tool_name TEXT,
        hits INTEGER DEFAULT 1,
        first_seen TEXT,
        last_seen TEXT
      );

      -- Conditioning cache dependencies (used by decision memory and the repository index): the repository state a cached conditioning relied on.
      -- A hit is served only while every path still has this mtime and no expires_at has passed.
      -- Rows without dependencies (every row before this table) are served as before.
      CREATE TABLE IF NOT EXISTS condition_deps (
        key TEXT NOT NULL,
        path TEXT NOT NULL,
        mtime INTEGER NOT NULL,
        expires_at TEXT,
        PRIMARY KEY (key, path)
      );

      -- Decision memory: one FTS5 index of every repo's .slm-gate/decisions files, keyed by
      -- repo root, plus the revision it was built from so it is rebuilt only when a file changed.
      CREATE VIRTUAL TABLE IF NOT EXISTS decisions_fts USING fts5(root UNINDEXED, path UNINDEXED, title, body, tokenize='unicode61');
      CREATE TABLE IF NOT EXISTS decisions_index (
        root TEXT PRIMARY KEY,
        revision TEXT NOT NULL
      );

      -- Repository symbol index (the repository index, REPO_INDEX=on): one FTS5 row per symbol, the mtime each file was
      -- indexed at, and a per-root revision that moves whenever a file changed (the cache dependency).
      CREATE TABLE IF NOT EXISTS repo_files (
        root TEXT NOT NULL,
        path TEXT NOT NULL,
        mtime INTEGER NOT NULL,
        PRIMARY KEY (root, path)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS repo_fts USING fts5(root UNINDEXED, path UNINDEXED, line UNINDEXED, kind UNINDEXED, name, tokens, signature, tokenize='unicode61');
      CREATE TABLE IF NOT EXISTS repo_index (
        root TEXT PRIMARY KEY,
        revision INTEGER NOT NULL
      );

      -- Conversation memory (docs/briefs/2026-10-22-conversation-memory.md): one short running summary per
      -- conversation, folded by the model gate from the turns it sees, read by the local steps. The summary
      -- text lives ONLY here: never in events.meta (that is mirrored to Langfuse), never in logs.
      CREATE TABLE IF NOT EXISTS conversation_memory (
        key TEXT PRIMARY KEY,          -- conversation key (sha256 of the first user entry), plus ':<discriminator>' for a fork
        root TEXT,                     -- the workspace the conversation names, when the request says (slice 2)
        summary TEXT NOT NULL,         -- the running summary, under MEMORY_MAX_TOKENS
        turns INTEGER NOT NULL,        -- the cursor: history entries the summary has actually read
        discriminator TEXT,            -- sha256 of the second user entry, once there is one
        started_at TEXT NOT NULL,      -- when this conversation was first seen
        folded_at TEXT NOT NULL,       -- the last successful fold
        fold_failed_at TEXT,           -- the last failed fold; at or after folded_at means "unusable until a good fold"
        fold_count INTEGER NOT NULL DEFAULT 0,
        fold_ms INTEGER,               -- the last fold's duration
        prompt_version TEXT NOT NULL
      );
    `);


    // Additive, idempotent column migrations. CREATE TABLE IF NOT EXISTS above only covers
    // fresh databases, and this process runs headless inside MCP hosts where nobody will
    // remember to run scripts/migrations/*. Every column here must be nullable.
    for (const [table, column, ddl] of [
      ['events', 'provider', 'ALTER TABLE events ADD COLUMN provider TEXT'],
      ['events', 'agent', 'ALTER TABLE events ADD COLUMN agent TEXT'],
      ['events', 'environment', 'ALTER TABLE events ADD COLUMN environment TEXT'],
      ['langfuse_queue', 'attempts', 'ALTER TABLE langfuse_queue ADD COLUMN attempts INTEGER DEFAULT 0'],
      ['langfuse_queue', 'claimed_at', 'ALTER TABLE langfuse_queue ADD COLUMN claimed_at TEXT'],
    ] as const) {
      const tableInfo = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[] | undefined;
      if (!Array.isArray(tableInfo) || tableInfo.some(c => c.name === column)) continue;
      try {
        db.exec(ddl);
        log.info('ledger', `Migrated: added ${table}.${column}`);
      } catch (err) {
        // "duplicate column name" means another process won the race — benign.
        const message = err instanceof Error ? err.message : String(err);
        if (!/duplicate column name/i.test(message)) throw err;
      }
    }

    const policyCount = db.prepare('SELECT count(*) as c FROM distill_policy').get() as { c: number } | undefined;
    if (!policyCount || policyCount.c === 0) {
      const stmt = db.prepare('INSERT INTO distill_policy (tool_pattern, fidelity, priority, updated_at) VALUES (?, ?, ?, ?)');
      const now = new Date().toISOString();
      // Skills: these rows are the "off" default only. The DISTILL_SKILLS switch decides for every
      // skill payload (on → summarize under the fidelity guard); see distillToolResultWithStats.
      stmt.run('%skill%', 'verbatim', 10, now);
      stmt.run('get_skill', 'verbatim', 10, now);
      stmt.run('read_file', 'structural', 5, now);
      stmt.run('view_file', 'structural', 5, now);
      stmt.run('run_command', 'summarize', 0, now);
      stmt.run('get_logs', 'summarize', 0, now);
      stmt.run('grep_search', 'summarize', 0, now);
      stmt.run('list_dir', 'summarize', 0, now);
      stmt.run('*', 'summarize', -1, now);
    }

    // Automatic cleanup (startup sweep): every cached table loses what is older than ELISION_RETENTION_DAYS.
    // The semantic cache prunes itself when it is opened (src/cache/index.ts); events are never pruned.
    const retentionDays = CONFIG.ELISION_RETENTION_DAYS ?? 180;
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - retentionDays);
    const cutoff = cutoffDate.toISOString();
    db.prepare(`DELETE FROM elision_cache WHERE created_at < ?`).run(cutoff);
    db.prepare(`DELETE FROM cache WHERE ts < ?`).run(cutoff);
    db.prepare(`DELETE FROM llm_distilled WHERE created_at < ?`).run(cutoff);

    removeCachedFailureNotes(db);
    if (busyTimeoutMs !== null) db.pragma(`busy_timeout = ${busyTimeoutMs}`);
  }
  return db;
}

/** Closes the connection at shutdown (src/shutdown.ts); a later getDb() would open the file again. */
export function closeDb(): void {
  if (!db) return;
  db.close();
  db = null;
}

/** Test-only: drops the open connection so the next getDb() opens the configured file afresh. */
export function __resetDbForTests(): void {
  db = null;
}

/**
 * Log the resolved ledger database path and event count to stderr.
 * Call at startup from each layer entry point so divergent paths are immediately obvious.
 * A ledger that cannot be opened (damaged, read-only, locked) is a warning, never a throw.
 *
 * @param layer - Identifier for the calling layer (e.g. 'mcp-gate', 'llm-gate', 'sync')
 */
export function logLedgerInfo(layer: string): void {
  const problem = CONFIG.LEDGER_PATH_PROBLEM;
  if (problem) {
    // Never opened (getDb refuses it): every row is dropped with a warning until the setting is fixed.
    log.warn(layer, `${problem.message} Fix: ${problem.fix}`);
    return;
  }
  const resolved = path.resolve(CONFIG.LEDGER_PATH);
  try {
    const database = getDb();
    const count = (database.prepare('SELECT count(*) as c FROM events').get() as { c: number })?.c ?? 0;
    log.info(layer, `Using database: ${resolved} (${count} events)`);
  } catch (err) {
    // Never fatal: a gate serves without its ledger, and each row it then cannot write is dropped with a warning.
    log.warn(layer, `Cannot open the ledger at ${resolved}; nothing is recorded while it cannot be used. Run \`slm-gate doctor\` for the fix`, { error: err });
  }
}

/**
 * Why the ledger file cannot be used, or null when it can or does not exist yet (the gate creates it).
 * For `slm-gate doctor`: opens the file read-only and reads its schema, so it never creates, migrates or
 * changes the ledger, which getDb() would.
 *
 * @param ledgerPath - The ledger file to check.
 * @returns The error that stopped the check, or null.
 */
export function ledgerFileProblem(ledgerPath: string): string | null {
  if (!fs.existsSync(ledgerPath)) return null;
  let database: Database.Database | null = null;
  try {
    fs.accessSync(ledgerPath, fs.constants.R_OK | fs.constants.W_OK);
    database = new Database(ledgerPath, { readonly: true, fileMustExist: true });
    database.prepare('SELECT count(*) FROM sqlite_master').get();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  } finally {
    database?.close();
  }
}

/**
 * The ledger's files and folder that other user accounts can read or change, with the command that makes them
 * the owner's alone, or null when there are none. The ledger holds raw tool output, so it gets the rule slm-gate's
 * settings file has (settingsFileProblem in src/llm-gate/upstream-key.ts). For `slm-gate doctor`: it only reads
 * modes and never changes one, so the owner decides.
 *
 * @param ledgerPath - The ledger file to check; its -wal, -shm and folder are checked too.
 * @returns What is open and the chmod that closes it, or null.
 */
export function ledgerPermissionProblem(ledgerPath: string): { problem: string; fix: string } | null {
  if (process.platform === 'win32') return null; // no Unix file modes there (Windows is not supported yet)
  // 0o077 is every read, write and run permission for the group and for everyone else. A missing path is not open.
  const othersCanUse = (target: string) => ((fs.statSync(target, { throwIfNoEntry: false })?.mode ?? 0) & 0o077) !== 0;
  const files = [ledgerPath, `${ledgerPath}-wal`, `${ledgerPath}-shm`].filter(othersCanUse);
  const folder = path.dirname(ledgerPath);
  const folders = othersCanUse(folder) ? [folder] : [];
  if (files.length === 0 && folders.length === 0) return null;
  const quote = (target: string) => `"${target}"`;
  return {
    problem: `${[...files, ...folders].join(', ')} can be read or changed by other user accounts`,
    fix: [
      ...(files.length > 0 ? [`chmod 600 ${files.map(quote).join(' ')}`] : []),
      ...folders.map(target => `chmod 700 ${quote(target)}`),
    ].join(' && '),
  };
}
