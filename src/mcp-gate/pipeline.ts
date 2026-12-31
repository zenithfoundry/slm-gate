/**
 * The conditioning pipeline of the MCP gate: one tool result in, the text the coding tool should see out.
 * Serves the exact and semantic caches, distils the text with the fidelity guard, grounds it in the
 * workspace, runs the resolver, writes the `condition` ledger row and appends the existing-code section.
 */
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { checkSemanticCache, setSemanticCache } from '../cache/index.js';
import { CONFIG } from '../config.js';
import { cacheDepsFresh, cacheGet, cacheSet, matchMemory, readMemoryRow, writeCacheDeps, writeEvent } from '../ledger/index.js';
import { log } from '../log.js';
import { parseSummary, renderSummary } from '../llm-gate/memory.js';
import { handleSlmError } from '../models/helpers.js';
import { checkKept, compressNarrativeRun } from '../models/reasoning.js';
import { SLM } from '../models/slm.js';
import { prepareSkillContext, resolveAmbiguities } from '../resolver/index.js';
import type { ResolverOutput } from '../resolver/types.js';
import { existingCodeSection, refreshRepoIndex } from '../index/repo-index.js';
import { repoIndexRevision } from '../ledger/index.js';

/** The repo root as a path, from the editor's root URI. */
function rootPathOf(rootUri: string): string {
  if (!rootUri.startsWith('file://')) return rootUri;
  try { return fileURLToPath(rootUri); } catch { return rootUri.substring(7); }
}

/**
 * The "Existing code that may already cover this" section, from the repository index: computed on every call from the current
 * index, hit or miss, and never cached — a code edit therefore never invalidates a cached conditioning by
 * itself. Empty when REPO_INDEX is off, there is no root, or nothing matches.
 */
function existingCodeFor(params: { rootUri?: string; task: string }): string {
  if (!CONFIG.REPO_INDEX || !params.rootUri) return '';
  try {
    return existingCodeSection({ root: rootPathOf(params.rootUri), task: params.task });
  } catch (err) {
    log.warn('pipeline', 'repo index skipped', { error: err });
    return '';
  }
}

/** The oldest a workspace's symbol index may be when a conditioning reads it. */
const REPO_INDEX_REFRESH_MS = 30_000;
/** When each workspace's index was last refreshed here (Date.now()). */
const lastIndexRefresh = new Map<string, number>();

/**
 * Brings a workspace's repository index up to date before a conditioning reads it, but only when the last
 * refresh here is REPO_INDEX_REFRESH_MS old or more: a refresh walks the tree with synchronous reads, which held
 * up each request when it ran on every call. Never on a timer, so an idle gate does no work. The first sight of a
 * root refreshes it at once, so the index exists before the first conditioning reads it; after that an edit is
 * seen by the first call at least REPO_INDEX_REFRESH_MS after the previous refresh.
 */
function refreshRepoIndexIfOld(root: string): void {
  const now = Date.now();
  const last = lastIndexRefresh.get(root);
  if (last !== undefined && now - last < REPO_INDEX_REFRESH_MS) return;
  lastIndexRefresh.set(root, now);
  try { refreshRepoIndex(root, { force: true }); } catch (err) { log.warn('pipeline', 'repo index refresh skipped', { error: err }); }
}

/**
 * The one warning for a ledger read or write the call went on without. A ledger that is locked past the busy
 * wait, read-only or damaged must never cost the coding tool its result. Logs the error's message only, never
 * tool text.
 */
function ledgerSkipped(what: string, err: unknown): void {
  log.warn('pipeline', `${what} (ledger unavailable; the tool result is still returned)`, { error: err });
}

/** Resolves pseudo-path dependencies (`index:<root>`, `memory:<key>`) from the ledger; real paths fall through to a stat. */
const depValue = (depPath: string): number | null | undefined => {
  if (depPath.startsWith('index:')) return repoIndexRevision(depPath.slice('index:'.length));
  // `memory:<key>` is the conversation memory's fold time (ms): a newer fold makes the conditioning a miss.
  if (depPath.startsWith('memory:')) { const row = readMemoryRow(depPath.slice('memory:'.length)); return row ? new Date(row.folded_at).getTime() : null; }
  return undefined;
};

// When this MCP session started: a conversation memory qualifies only if its conversation began at or after.
const MCP_SESSION_STARTED_AT = new Date().toISOString();

/** The usable conversation memory for this workspace, rendered, or nothing (conversation memory). */
function conversationFor(rootUri?: string): { text: string | null; decided: string[]; row: ReturnType<typeof matchMemory>['row']; match: ReturnType<typeof matchMemory>['match'] } {
  if (!CONFIG.CONVERSATION_MEMORY || !rootUri) return { text: null, decided: [], row: null, match: 'none' };
  let found: ReturnType<typeof matchMemory>;
  try {
    found = matchMemory({ root: rootPathOf(rootUri), startedAfter: MCP_SESSION_STARTED_AT });
  } catch (err) {
    ledgerSkipped('conversation memory not read', err);
    found = { row: null, match: 'none' };
  }
  const parsed = found.row ? parseSummary(found.row.summary) : null;
  if (!found.row || !parsed) return { text: null, decided: [], row: null, match: 'none' };
  return { text: renderSummary(parsed), decided: parsed.decided, row: found.row, match: found.match };
}
import { CHARS_PER_TOKEN, distillToolResultWithStats, estimateTokens, FidelityStats, FidelityVerify } from '../utils/elision.js';
import { scan } from './ground.js';
import { buildPreserveList } from '../utils/preserve-patterns.js';


/** Lines the resolver may read as evidence: the head of a file the model named, only ever inside the workspace. */
const EVIDENCE_MAX_LINES = 50;

/**
 * The only files the resolver may read as evidence, matched on the file name: project manifests, lockfiles and
 * well-known build config. The name comes from the brain model, asked about a question that came from the tool
 * output itself, and what it reads is appended to the text sent to the cloud model and cached, so anything else
 * (source, notes, keys) is never read.
 */
const EVIDENCE_FILES: readonly RegExp[] = [
  /^package\.json$/, /^package-lock\.json$/, /^pnpm-lock\.yaml$/, /^pnpm-workspace\.yaml$/, /^yarn\.lock$/,
  /^tsconfig(?:\.[\w-]+)?\.json$/, /^[\w-]+\.config\.(?:js|cjs|mjs|ts)$/,
  /^go\.(?:mod|sum)$/, /^Cargo\.(?:toml|lock)$/,
  /^pyproject\.toml$/, /^requirements(?:[\w.-]*)\.txt$/, /^Pipfile(?:\.lock)?$/, /^poetry\.lock$/,
  /^Gemfile(?:\.lock)?$/, /^composer\.(?:json|lock)$/,
  /^pom\.xml$/, /^(?:build|settings)\.gradle(?:\.kts)?$/,
  /^Makefile$/, /^Dockerfile$/, /^(?:docker-)?compose(?:[\w.-]*)\.ya?ml$/,
];

/** A name that may hold a secret even when it matches EVIDENCE_FILES (`secrets.config.js`). */
const SECRET_LOOKING = /env|secret|credential|passw|key|token|\.pem$|\.p12$|\.pfx$/i;

/** True when every part of a workspace-relative path is safe to read and the file is a known project file. */
function isEvidenceFile(relative: string): boolean {
  const parts = relative.split(path.sep);
  if (parts.some(part => part === '' || part.startsWith('.') || SECRET_LOOKING.test(part))) return false;
  const name = parts[parts.length - 1];
  return EVIDENCE_FILES.some(pattern => pattern.test(name));
}

/**
 * The first EVIDENCE_MAX_LINES lines of a workspace file the brain model named, or none. The path is
 * model-chosen, so it is read only when it is a known project file (EVIDENCE_FILES) and, with every symlink
 * followed, still inside the workspace: `../`, an absolute path, a dotfile such as `.env`, or a link out of the
 * workspace is refused. Both the name asked for and the real file must pass.
 */
export async function readWorkspaceLines(params: { rootPath: string; pattern: string }): Promise<string[]> {
  const { rootPath, pattern } = params;
  const allowed = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative) && isEvidenceFile(relative);
  };
  const root = path.resolve(rootPath);
  if (!allowed(root, path.resolve(root, pattern))) return [];
  try {
    const realRoot = await fs.realpath(root);
    const target = await fs.realpath(path.resolve(root, pattern));
    if (!allowed(realRoot, target)) return [];
    const content = await fs.readFile(target, 'utf-8');
    // Single `\n`: splitting on the two characters backslash-n never matched, so the whole
    // file arrived as ONE element and the line cap silently did nothing.
    return content.split('\n').slice(0, EVIDENCE_MAX_LINES);
  } catch {
    return [];
  }
}

let slmClient: ReturnType<typeof createSlmClient>;
/**
 * Creates and initializes a new instance of the Small Language Model (SLM) client.
 * @returns {SLM} A new SLM client instance.
 */
function createSlmClient() {
  return new SLM();
}

let cachedPreserveList: RegExp[] | null = null;
/**
 * Retrieves the compiled list of regular expressions used to identify text blocks 
 * that must be preserved verbatim during the distillation process. Results are cached.
 * @returns {Promise<RegExp[]>} A promise resolving to an array of preservation regular expressions.
 */
async function getPreserveList(): Promise<RegExp[]> {
  if (!cachedPreserveList) {
    cachedPreserveList = await buildPreserveList();
  }
  return cachedPreserveList;
}


/**
 * Which class of failure an SLM stage hit; null means it succeeded. `budget`: the stage was still running when
 * MCP_CONDITION_BUDGET_MS ran out (withinBudget), so the text went out as it stood.
 */
type SlmErrorKind = 'timeout' | 'format' | 'transport' | 'unknown' | 'budget' | null;

const SLM_ERROR_NOTES: Record<NonNullable<SlmErrorKind>, string> = {
  timeout: 'The local model exceeded SLM_TIMEOUT_MS. Raise the budget or use a smaller model.',
  format: 'The local model returned output that could not be parsed. Try a larger or more instruction-following model.',
  transport: 'The local model could not be reached. Check that Ollama is running at OLLAMA_HOST.',
  unknown: 'The local model failed for an unrecognised reason. See stderr for details.',
  budget: 'Conditioning ran past MCP_CONDITION_BUDGET_MS, so this result was sent as it stood. Raise the budget or use a smaller model.',
};

/** Thrown by withinBudget once the conditioning budget has run out. */
class ConditionBudgetExceeded extends Error {}

/**
 * Starts one conditioning stage and settles with it, or rejects with ConditionBudgetExceeded as soon as `signal`
 * ends, whichever comes first; a stage is not started once it has ended. The stage is not awaited past that: its
 * local-model calls end through the same signal (SLM.withSignal), so what is left of it fails at once.
 */
function withinBudget<T>(signal: AbortSignal, stage: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new ConditionBudgetExceeded());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ConditionBudgetExceeded());
    signal.addEventListener('abort', onAbort, { once: true });
    stage().then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * The `# Note` sections that report this call's local-model failures, or ''. They describe one call only, so
 * they are appended to the returned text and never to the cached text (see step 6 of conditionPrompt).
 * The ledger's startup cleanup (src/ledger/db.ts) matches the header written here.
 */
function failureNotes(kinds: { distill: SlmErrorKind; resolver: SlmErrorKind }): string {
  let notes = '';
  if (kinds.distill) notes += `\n\n# Note\n[distill_${kinds.distill}] ${SLM_ERROR_NOTES[kinds.distill]}`;
  if (kinds.resolver) notes += `\n\n# Note\n[resolver_${kinds.resolver}] ${SLM_ERROR_NOTES[kinds.resolver]}`;
  return notes;
}

/**
 * Classifies an SLM failure so the cause is actionable.
 *
 * @param err The thrown error
 * @returns The error class, never null (callers use null to mean "no error").
 */
function classifySlmError(err: unknown): NonNullable<SlmErrorKind> {
  const name = (err as { name?: string })?.name ?? '';
  const message = ((err as { message?: string })?.message ?? '').toLowerCase();
  if (name === 'SlmTimeoutError' || message.includes('timed out') || message.includes('timeout')) return 'timeout';
  if (name === 'SlmFormatError' || message.includes('json') || message.includes('parse')) return 'format';
  if (message.includes('fetch failed') || message.includes('econnrefused') || message.includes('econnreset')) return 'transport';
  return 'unknown';
}

/**
 * Writes a single `condition` ledger event.
 *
 * Centralised so the cache-hit path, the semantic-cache path and the full pipeline all
 * report identically — previously only the slow path emitted anything at all.
 *
 * @param params.text Raw inbound tool output
 * @param params.conditioned Text actually returned to the host
 * @param params.args Tool arguments, carrying host-supplied model/agent/session hints
 * @param params.startTime Epoch ms when conditioning began
 * @param params.cacheHit Which cache served this request, if any
 * @param params.errorKinds Per-stage failure classes, for diagnosis
 */
function emitConditionEvent(params: {
  text: string;
  conditioned: string;
  args?: any;
  startTime: number;
  cacheHit?: 'exact' | 'semantic';
  errorKinds?: { distill: SlmErrorKind; resolver: SlmErrorKind };
  /** What the resolver was given and found; absent on cache hits (no resolver work). */
  resolver?: { context_tok_est: number; skill_tok_est: number; trimmed: 0 | 1; questions: number; stale_decisions: string[] };
  /** What the fidelity guard measured; `{ mode: 'cache_hit' }` on hits (no measurement), null after a distil error. */
  fidelity?: FidelityStats | { mode: 'cache_hit' } | null;
  /** Which conversation memory the resolver read, if any (never the text). */
  memory?: { match: 'key' | 'root-recent' | 'none' };
}): void {
  const { text, conditioned, args, startTime, cacheHit, errorKinds, resolver, fidelity, memory } = params;
  const meta: Record<string, unknown> = {};
  if (cacheHit) meta.cache_hit = cacheHit;
  if (fidelity) meta.fidelity = fidelity;
  if (memory) meta.memory = memory;
  if (errorKinds?.distill) meta.distill_error = errorKinds.distill;
  if (errorKinds?.resolver) meta.resolver_error = errorKinds.resolver;
  if (resolver) meta.resolver = resolver;

  try {
    writeEvent({
      ts: new Date().toISOString(),
      layer: 'mcp',
      // randomUUID, not Date.now()+short random: the old id could collide within the same
      // millisecond, and INSERT OR REPLACE on the request_id PK then silently dropped a row.
      request_id: `cond_${crypto.randomUUID()}`,
      session_id: args?.sessionId ? String(args.sessionId) : (args?.session_id ? String(args.session_id) : undefined),
      skill: args?.skillName ? String(args.skillName) : undefined,
      route: 'condition',
      is_local_call: 1,
      slm_model: CONFIG.SLM_GATE_MODEL,
      api_model: args?.model ? String(args.model) : undefined,
      agent: args?.agent ? String(args.agent) : undefined,
      in_tok: Math.round(text.length / CHARS_PER_TOKEN),
      out_tok: Math.round(conditioned.length / CHARS_PER_TOKEN),
      api_in_tok: 0,
      api_out_tok: 0,
      cost_usd: 0,
      // A cache hit does no SLM work; charging it the wall-clock time would inflate latency stats.
      slm_latency_s: cacheHit ? 0 : (Date.now() - startTime) / 1000,
      api_latency_s: 0,
      slm_gate: 'on',
      meta: Object.keys(meta).length > 0 ? JSON.stringify(meta) : undefined,
    });
  } catch (err) {
    ledgerSkipped('ledger row dropped', err);
  }
}

/** What the distiller is told when a call states no task. */
const NO_TASK = 'Unknown task';

/**
 * The main entry point for the MCP gate pipeline. Processes an incoming tool result by checking the caches,
 * distilling (compressing) the text, and, for a result large enough to distil, grounding it with workspace
 * context and resolving ambiguities with the local models.
 *
 * @param params.text The raw tool result text received from the toolbox.
 * @param params.task A description of the current task, for context during distillation and resolution. Without
 *   one, the resolver and the existing-code search are skipped: asked about a placeholder, a local model invents
 *   questions from the result's own text, and they reach the user as if the task had raised them.
 * @param params.rootUri The workspace root URI, when the editor sent one: enables grounding, file evidence, the
 *   repository index and conversation memory.
 * @param params.toolName The toolbox tool that produced the text; picks the distillation policy and the cache key.
 * @param params.args The tool call's arguments; carry the host's model/agent/session hints for the ledger row.
 * @returns The conditioned text, ready for the cloud model.
 */
export async function conditionPrompt(params: { text: string; task?: string; rootUri?: string; toolName?: string; args?: any }): Promise<string> {
  const { text, rootUri, toolName, args } = params;
  const task = params.task ?? NO_TASK;
  const stated = params.task !== undefined;
  const existingCode = () => (stated ? existingCodeFor({ rootUri, task }) : '');
  const startTime = Date.now();
  
  if (!slmClient) {
    slmClient = createSlmClient();
    log.info('pipeline', 'Initialized SLM', { OLLAMA_HOST: CONFIG.OLLAMA_HOST });
  }

  // 1. Cache Check
  // PROMPT_VERSION participates in the key. It is documented in .env.example as the lever to
  // bump when prompt logic changes.
  // Conversation memory: the usable summary for this workspace joins the key (`m<folded_at>` or `nomem`), so
  // an entry cached without memory misses once memory exists, and a newer fold gives a fresh conditioning.
  const conversation = conversationFor(rootUri);
  const memoryPart = conversation.row ? `m${conversation.row.folded_at}` : 'nomem';
  const hash = crypto.createHash('sha256')
    .update(text + '||' + (params.task ?? '') + '||' + (rootUri || '') + '||' + (toolName || '') + '||' + CONFIG.PROMPT_VERSION + '||' + memoryPart)
    .digest('hex');
  const cacheKey = `condition_${hash}`;
  // A hit is served only while the repository state it relied on (decision files and the symbol index) is
  // unchanged; rows without dependencies are served as before. The index is refreshed here, before this compare
  // and every later read of it in this call, at most once per REPO_INDEX_REFRESH_MS, so a code edit is seen by
  // the first call at least that long after the previous refresh rather than at once.
  if (CONFIG.REPO_INDEX && rootUri) refreshRepoIndexIfOld(rootPathOf(rootUri));
  let cached: string | null = null;
  try {
    cached = cacheDepsFresh(cacheKey, { statMtime: depValue }) ? cacheGet(cacheKey) : null;
  } catch (err) {
    ledgerSkipped('conditioning cache not read', err);
  }
  if (cached) {
    // A cache hit is the BEST outcome — full compression at zero SLM compute — yet it used
    // to return before any writeEvent, making it invisible to every metric and biasing all
    // savings figures toward the slow path.
    emitConditionEvent({ text, conditioned: cached, args, startTime, cacheHit: 'exact', fidelity: { mode: 'cache_hit' }, memory: { match: conversation.match } });
    return cached + existingCode();
  }
  
  // A semantic hit returns before the resolver runs and cannot carry a memory dependency, so it is skipped
  // whenever a usable conversation memory exists.
  if (CONFIG.SEMCACHE && !conversation.row) {
    let semCached: unknown = null;
    try {
      semCached = await checkSemanticCache(text, rootUri ? rootPathOf(rootUri) : undefined);
    } catch (err) {
      ledgerSkipped('semantic cache not read', err);
    }
    if (semCached && typeof semCached === 'string') {
      emitConditionEvent({ text, conditioned: semCached, args, startTime, cacheHit: 'semantic', fidelity: { mode: 'cache_hit' } });
      return semCached + existingCode();
    }
  }

  const preserveList = await getPreserveList();

  // Steps 2 to 4 share one time budget, MCP_CONDITION_BUDGET_MS. The resolver alone makes many sequential
  // local-model calls of up to SLM_TIMEOUT_MS each, so a stuck model could hold one tool call for minutes. Past
  // the budget the text goes out as it stands, and every local-model call still running is aborted: they all go
  // through `slm`, whose requests end with the budget.
  const budget = new AbortController();
  const budgetTimer = setTimeout(() => budget.abort(), CONFIG.MCP_CONDITION_BUDGET_MS);
  budgetTimer.unref();
  const slm = slmClient.withSignal(budget.signal);

  // 2. Distill (the compressor is shared with the model gate; see compressNarrativeRun). The brain model
  // checks every shortened prose run against the requirement sentences the code listed: the skill fidelity guard.
  const slmFunc = (t: string, taskDesc?: string) => compressNarrativeRun({ slm, text: t, task: taskDesc });
  const verify: FidelityVerify = ({ inventory, compressed }) => checkKept({ slm, inventory, compressed });

  const startDistill = Date.now();
  let conditioned = text;
  let distillErrorKind: SlmErrorKind = null;
  let fidelity: FidelityStats | null = null;
  try {
    ({ text: conditioned, fidelity } = await withinBudget(budget.signal, () => distillToolResultWithStats({ slm: slmFunc, text, task, toolName, args, preservePatterns: preserveList, verify })));
  } catch (err: any) {
    if (err instanceof ConditionBudgetExceeded) {
      distillErrorKind = 'budget';
    } else {
      handleSlmError({ err, stage: 'pipeline:distill', model: CONFIG.SLM_GATE_MODEL });
      distillErrorKind = classifySlmError(err);
    }
    conditioned = text;
  }
  log.info('pipeline', 'distill', { s: ((Date.now() - startDistill) / 1000).toFixed(1) });

  // Grounding and the resolver are gated on the same size as distillation: a result too small to distil is
  // also too small to carry open decisions worth several local-model calls.
  const worthConditioning = estimateTokens(text) >= (CONFIG.DISTILL_MIN_TOKENS ?? 500);
  // A distillation cut by the budget leaves no time for the rest: the original goes out as it is.
  const distilCut = distillErrorKind === 'budget';

  // 3. Ground
  let groundCtx = '';
  if (rootUri && worthConditioning && !distilCut) {
    groundCtx = await scan(rootUri);
  }

  // 4. Clarify (Resolver)
  let fsReadFn = async (pattern: string) => [] as string[];
  if (rootUri) {
    const rootPath = rootPathOf(rootUri);
    fsReadFn = async (pattern: string) => readWorkspaceLines({ rootPath, pattern });
  }

  const startResolver = Date.now();
  let resolveOut: ResolverOutput = { autoApplied: [], askUser: [] };
  let resolverErrorKind: SlmErrorKind = null;
  // Slice 4: the resolver's prompt must fit the local context; a whole skill often does not.
  const skillContext = prepareSkillContext(text, CONFIG.RESOLVER_PROMPT_TOKENS);
  if (stated && worthConditioning && !distilCut) {
    try {
      resolveOut = await withinBudget(budget.signal, () => resolveAmbiguities({
        slm,
        fsRead: fsReadFn,
        signal: budget.signal,
        skillText: skillContext.text,
        task,
        conversation: conversation.text,
        decided: conversation.decided,
        repoRoot: rootUri ? rootPathOf(rootUri) : undefined
      }));
    } catch (err: any) {
      if (err instanceof ConditionBudgetExceeded) {
        resolverErrorKind = 'budget';
      } else {
        handleSlmError({ err, stage: 'pipeline:resolver', model: CONFIG.SLM_BRAIN_MODEL });
        resolverErrorKind = classifySlmError(err);
      }
    }
    log.info('pipeline', 'resolver', { s: ((Date.now() - startResolver) / 1000).toFixed(1) });
  }
  clearTimeout(budgetTimer);
  // Past the budget the text is what it was when time ran out: the distilled text (or the original), with
  // nothing appended and nothing cached (step 6).
  const budgetCut = distillErrorKind === 'budget' || resolverErrorKind === 'budget';
  if (budgetCut) log.warn('pipeline', 'conditioning ran past MCP_CONDITION_BUDGET_MS; the text goes out as it stands', { stage: distilCut ? 'distill' : 'resolver', budget_ms: CONFIG.MCP_CONDITION_BUDGET_MS });

  // Append findings to the conditioned output.
  // NOTE: single `\n` inside these template literals. `\\n` emits the two characters backslash-n,
  // so every appended section used to arrive at the cloud model as one unbroken line littered
  // with literal "\n" — markdown the model then had to read through.
  if (groundCtx && !budgetCut) {
    conditioned += `\n\n# Environment Context\n${groundCtx}`;
  }

  // Provenance of a decision-file answer: an answer from a decision file says so, with who verified it and when.
  if (resolveOut.autoApplied.length > 0) {
    conditioned += `\n\n# Auto-Resolved Decisions\n`;
    for (const res of resolveOut.autoApplied) {
      conditioned += `- **${res.question}**: ${res.answer}${res.provenance ? ` (${res.provenance})` : ''}\n`;
    }
  }

  if (resolveOut.askUser.length > 0) {
    conditioned += `\n\n# Pending Clarifications (Ask User)\n`;
    for (const ask of resolveOut.askUser) {
      conditioned += `- **${ask.question}** (Recommendation: ${ask.recommendedAnswer || 'None'}${ask.provenance ? `; ${ask.provenance}` : ''})\n`;
    }
  }
  
  // Report the ACTUAL failure. Both stages previously reported "timed out" for every error
  // class, so a model that simply could not produce valid JSON was indistinguishable from a
  // genuine timeout — the difference between raising SLM_TIMEOUT_MS and changing the model.
  // Kept apart from `conditioned`: the notes are returned to this call but never cached (step 6).
  const notes = failureNotes({ distill: distillErrorKind, resolver: resolverErrorKind });

  // 5. Ledger
  emitConditionEvent({
    text,
    conditioned: conditioned + notes,
    args,
    startTime,
    errorKinds: { distill: distillErrorKind, resolver: resolverErrorKind },
    fidelity,
    resolver: {
      // What the resolver was given (after trimming), beside the skill's full size.
      context_tok_est: skillContext.tokEst,
      skill_tok_est: skillContext.originalTokEst,
      trimmed: skillContext.trimmed ? 1 : 0,
      questions: resolveOut.autoApplied.length + resolveOut.askUser.length,
      stale_decisions: resolveOut.staleDecisions ?? [],
    },
    memory: { match: conversation.match },
  });

  // 6. Cache Set.
  //
  // Previously this required BOTH stages to succeed. The resolver fails on essentially
  // every call in practice, so the cache was never written and every identical tool call
  // re-ran the full distil + resolve pipeline from scratch. Distillation is the expensive,
  // valuable half and its result is correct on its own, so a resolver failure alone no
  // longer blocks caching.
  //
  // What is cached is `conditioned` WITHOUT the failure notes. A note describes this call
  // only ("the local model could not be reached"); cached, it was replayed on every later
  // hit, so one brief Ollama outage told agents for days that Ollama was down while it ran
  // fine. The notes are therefore appended on the return path below, after caching, like
  // the existing-code section. Do not move them back into `conditioned` before this step.
  //
  // A distillation that kept a run verbatim because the local model failed on it returns normally, with the
  // failure in `fidelity.errors`: cached, the unshrunk text would be an exact hit on every later identical
  // call until PROMPT_VERSION changes. Skipping the write makes the next call shrink again.
  // A budget-cut result is not cached either: the next identical call gets the whole budget again.
  const shrinkFailed = (fidelity?.errors.length ?? 0) > 0;
  if (!distillErrorKind && !shrinkFailed && !budgetCut) {
    try {
      cacheSet(cacheKey, conditioned);
      // The repository state this result relied on (decision files, the symbol index); a change makes the next call a miss.
      writeCacheDeps(cacheKey, [
        ...(resolveOut.dependencies ?? []),
        // The conversation memory this result read: a newer fold recomputes it (depValue resolves `memory:`).
        ...(conversation.row ? [{ path: `memory:${conversation.row.key}`, mtime: new Date(conversation.row.folded_at).getTime(), expiresAt: null }] : []),
      ]);
      if (CONFIG.SEMCACHE) {
        await setSemanticCache({ text, response: conditioned, rootPath: rootUri ? rootPathOf(rootUri) : undefined });
      }
    } catch (err) {
      ledgerSkipped('conditioning cache not written', err);
    }
  }

  // Appended after caching on purpose: the notes describe this call only, and the existing-code
  // section follows the index, not the cache.
  return conditioned + notes + existingCode();
}
