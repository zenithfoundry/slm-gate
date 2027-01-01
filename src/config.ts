/**
 * Loads this install's `.env` (never the workspace's) and exposes the frozen CONFIG every module reads.
 * The only module allowed to read `process.env`: everything the gates take from the environment is a key of
 * `envSchema`, which is also what `.env.example` must list (tests/config/env-template.test.ts) and what the
 * MCP server strips before it starts the shared model gate (src/setup/model-gate.ts).
 */
import { config } from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { ramPresets } from './hardware.js';
import { resolveHomeDir } from './home-dir.js';
import { getSubscriptionPlan, getValidPlanKeys, isValidPlanKey, type ProviderId } from './pricing/plans.js';
import { isEntryPoint } from './utils/entry-point.js';

const filename = fileURLToPath(import.meta.url);
const dirname = path.dirname(filename);
const ROOT_DIR = path.resolve(dirname, '..');
// Settings and data (.env, output/): the checkout for a git clone, ~/.slm-gate for an npm install,
// or SLM_GATE_HOME (src/home-dir.ts).
const HOME_DIR = resolveHomeDir({ installDir: ROOT_DIR, env: process.env, userHome: os.homedir() });
const OUTPUT_DIR = path.join(HOME_DIR, 'output');

// Load THIS INSTALL'S .env, from HOME_DIR. Deliberately not cwd-relative:
// MCP hosts spawn the gate with cwd set to whatever workspace the user has open, so a
// bare dotenv.config() silently found nothing and left LANGFUSE_*/PROVIDER undefined
// while LEDGER_PATH's module-relative default still resolved — a gate that looked
// healthy and shipped no telemetry.
//
// The caller's cwd .env is deliberately NOT loaded as a fallback: it would pull an
// unrelated project's PROVIDER, CLOUD_API_KEY and CLOUD_MODEL into this process.
// Host-supplied process.env still wins, because dotenv never overrides an existing var.
// debug: false whatever DOTENV_CONFIG_DEBUG says: dotenv's debug lines go to stdout, which in the stdio MCP server is
// the protocol channel, and this runs before anything can move console.log to stderr.
const SETTINGS_FILE = path.join(HOME_DIR, '.env');
const envFile = config({ path: SETTINGS_FILE, debug: false });
const DEFAULT_LEDGER_PATH = path.join(OUTPUT_DIR, 'ledger.sqlite');

// Zod pre-processors for env strings
const parseInteger = (fallback: number) => z.string().optional().transform(v => v ? parseInt(v, 10) : fallback);
// Blank stays undefined: the default is worked out below from another setting.
const parseDerivedInteger = () => z.string().optional().transform(v => v ? parseInt(v, 10) : undefined);
const parseFloatNumber = (fallback: number) => z.string().optional().transform(v => v ? parseFloat(v) : fallback);
const parseBoolean = (fallback: boolean) => z.string().optional().transform(v => {
  if (!v) return fallback;
  return v.toLowerCase() === 'on' || v.toLowerCase() === 'true' || v === '1';
});
const parseNumberArray = (fallback: number[]) => z.string().optional().transform(v => v ? v.split(',').map(n => parseInt(n.trim(), 10)) : fallback);
// A comma-separated list of names: entries trimmed, empty ones dropped, blank = none.
const parseStringList = () => z.string().optional().transform(v => v ? v.split(',').map(s => s.trim()).filter(Boolean) : []);
// The toolbox to proxy: a command to start (stdio) or a URL (streamable HTTP). Anything else stops slm-gate
// here, naming the setting, instead of silently running standalone.
const downstreamMcpSchema = z.union([
  z.object({ command: z.string().min(1), args: z.array(z.string()).optional(), env: z.record(z.string()).optional() }),
  z.object({ url: z.string().url(), headers: z.record(z.string()).optional() }),
]);
export type DownstreamMcp = z.infer<typeof downstreamMcpSchema>;
const parseDownstreamMcp = () => z.string().optional().transform((v, ctx): DownstreamMcp | null => {
  if (!v) return null;
  let json: unknown;
  try {
    json = JSON.parse(v);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'DOWNSTREAM_MCP is not valid JSON' });
    return z.NEVER;
  }
  const parsed = downstreamMcpSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'DOWNSTREAM_MCP must be {"command": "...", "args": [...], "env": {...}} or {"url": "...", "headers": {...}}' });
  return z.NEVER;
});

// A key or token is one word of visible ASCII characters, so it can go into an HTTP header exactly as written,
// and a paste with a space or a line break in it fails at start-up instead of in the middle of a request.
// zod's error names the setting and never quotes the value.
const VISIBLE_WORD = /^[\x21-\x7e]+$/;
const secretSetting = (name: string) => z.string().regex(VISIBLE_WORD, `${name} must be one word of visible characters (no spaces or line breaks)`);

export const envSchema = z.object({
  // STEP 1
  SLM_PROVIDER: z.enum(['ollama', 'openai']).default('ollama'),
  OLLAMA_HOST: z.string().default('http://localhost:11434'),
  OLLAMA_KEEP_ALIVE: z.string().default('12h'),
  // Conversation memory: the model gate keeps a short running
  // summary per conversation, folded by the brain model off the request path, for the local steps to read.
  // On by default: every reader fails closed without a usable summary, so nothing changes until a fold lands.
  CONVERSATION_MEMORY: parseBoolean(true),
  // The summary's size, the most new text one fold reads, how often a conversation may fold, and how old a
  // summary may be before every reader ignores it. The first two must fit NUM_CTX with the answer, so blank
  // means the value for this NUM_CTX (see CONFIG below).
  MEMORY_MAX_TOKENS: parseDerivedInteger(),
  MEMORY_FOLD_INPUT_TOKENS: parseDerivedInteger(),
  MEMORY_FOLD_INTERVAL_MS: parseInteger(20000),
  MEMORY_MATCH_WINDOW_MS: parseInteger(600000),
  // Keep room for the two local models (src/models/pin.ts): the model gate loads them at start, then checks
  // every minute and, while one is missing, unloads the models it does not use. It never warms them on a
  // timer: a missing model loads on slm-gate's next call. Off leaves Ollama's memory alone.
  SLM_PIN_MODELS: parseBoolean(true),
  // Ollama models the pinning check never unloads, e.g. a large coding model kept loaded beside slm-gate's
  // pair (gpt-oss:120b). Comma-separated; a name without a tag means :latest. Each needs its own Ollama slot.
  SLM_PIN_COEXIST: parseStringList(),
  SLM_BRAIN_MODEL: z.string().optional(), // resolved below
  SLM_GATE_MODEL: z.string().optional(),  // resolved below
  NUM_CTX: parseInteger(8192),
  TEMPERATURE: parseFloatNumber(0),
  SLM_TIMEOUT_MS: parseInteger(120000),
  SELF_CONSISTENCY_K: parseInteger(3),
  SELF_CONSISTENCY_TEMP: parseFloatNumber(0.7),

  // STEP 2
  CLOUD_API_STYLE: z.enum(['openai', 'anthropic']).default('openai'),
  CLOUD_BASE_URL: z.string().optional(),
  CLOUD_API_KEY: z.string().optional(),
  CLOUD_MODEL: z.string().optional(),

  // Semantic CACHE
  SEMCACHE: parseBoolean(false),
  SEMCACHE_THRESHOLD: parseFloatNumber(0.95),
  EMBED_MODEL: z.string().default('nomic-embed-text'),

  // STEP 3
  LLM_GATE_PORT: parseInteger(8787),
  // When a coding tool starts slm-gate's MCP server, also start the model gate (in the background) if it
  // is not running, and keep it running while tools are open. Off = you start it yourself (`slm-gate start`).
  LLM_GATE_AUTOSTART: parseBoolean(true),
  // Distil large command, search and listing tool results before requests leave the machine. Off makes
  // the gate a plain pass-through; ongoing conversations then resend their distilled history in full
  // once (one prompt-cache miss, and Claude drops its earlier thinking once).
  LLM_GATE_DISTILL: parseBoolean(true),
  // Where the model gate forwards each wire format. Built in; override only when your requests
  // must already go through a company gateway. The tool's own login is forwarded either way.
  UPSTREAM_ANTHROPIC_URL: z.string().url().default('https://api.anthropic.com'),
  UPSTREAM_OPENAI_URL: z.string().url().default('https://api.openai.com/v1'),
  UPSTREAM_CHATGPT_URL: z.string().url().default('https://chatgpt.com/backend-api/codex'),
  UPSTREAM_GEMINI_URL: z.string().url().default('https://generativelanguage.googleapis.com'),
  // Further upstreams an automated client can name with the x-llm-upstream header (src/llm-gate/forward.ts):
  // Google's OpenAI-compatible endpoint, Mistral, and Ollama's OpenAI-compatible API.
  UPSTREAM_GEMINI_OPENAI_URL: z.string().url().default('https://generativelanguage.googleapis.com/v1beta/openai'),
  UPSTREAM_MISTRAL_URL: z.string().url().default('https://api.mistral.ai/v1'),
  UPSTREAM_OLLAMA_URL: z.string().url().optional(), // resolved below
  // The keys the gate adds for a client that names an upstream and sends no login of its own: only from this
  // computer, and only with an x-llm-gate-token matching LLM_GATE_CLIENT_TOKEN, which must be set for any key to
  // be used (src/llm-gate/upstream-key.ts). 32 characters at the least, so it cannot be guessed by trying.
  UPSTREAM_ANTHROPIC_KEY: secretSetting('UPSTREAM_ANTHROPIC_KEY').optional(),
  UPSTREAM_OPENAI_KEY: secretSetting('UPSTREAM_OPENAI_KEY').optional(),
  UPSTREAM_GEMINI_KEY: secretSetting('UPSTREAM_GEMINI_KEY').optional(),
  UPSTREAM_MISTRAL_KEY: secretSetting('UPSTREAM_MISTRAL_KEY').optional(),
  LLM_GATE_CLIENT_TOKEN: secretSetting('LLM_GATE_CLIENT_TOKEN')
    .min(32, 'LLM_GATE_CLIENT_TOKEN must be at least 32 characters; make one with `openssl rand -hex 32`')
    .optional(),
  DOWNSTREAM_MCP: parseDownstreamMcp(),
  // A toolbox reached over HTTP (DOWNSTREAM_MCP `url`) may ask for the editor's workspace folders only when this is
  // on: folder paths are personal data. A toolbox started as a command always may.
  DOWNSTREAM_HTTP_ROOTS: parseBoolean(false),
  // A toolbox reached over HTTP may put questions to the person in the editor (MCP elicitation) only when this is on.
  // A toolbox started as a command always may.
  DOWNSTREAM_HTTP_ELICITATION: parseBoolean(false),
  // The most time one request to the toolbox may run without a sign of life: a tool call, its tool list. The toolbox's
  // progress starts it again, and a question waiting for the person's answer holds it. Its own setting: a toolbox's
  // work has nothing to do with how fast the local model is (SLM_TIMEOUT_MS).
  DOWNSTREAM_TIMEOUT_MS: parseInteger(120000),
  // The most time the toolbox may take to start: its handshake and first tool list. The editor's own handshake waits
  // for it, and editors give up on a server after about 30 s, so past this the gate stops with a message that says why.
  DOWNSTREAM_CONNECT_TIMEOUT_MS: parseInteger(20000),
  // The toolbox's prompts (slash commands) and resources (attachments) reach the editor through the gate, unchanged,
  // only when this is on. Off by default: an editor that also lists the toolbox on its own would show them twice.
  DOWNSTREAM_PROMPTS_AND_RESOURCES: parseBoolean(false),
  MCP_GATE_TRANSPORT: z.enum(['stdio', 'http']).default('stdio'),
  MCP_GATE_PORT: parseInteger(8788),

  // STEP 4
  PROVIDER: z.enum(['gemini', 'claude', 'chatgpt', 'mistral']).optional(),
  LEDGER_PATH: z.string().default(DEFAULT_LEDGER_PATH),
  LANGFUSE_PUBLIC_KEY: z.string().optional(),
  LANGFUSE_SECRET_KEY: z.string().optional(),
  LANGFUSE_HOST: z.string().optional(),
  // Langfuse environment dimension. Keeps synthetic runs out of the real
  // traffic view — the dashboard's Env selector filters on this. Langfuse requires
  // lowercase alphanumeric plus - and _, and forbids the 'langfuse' prefix.
  // Not 'default': that is where any other writer to the same Langfuse project lands
  // when it sets no environment, so the gate's traffic would be mixed with theirs.
  LANGFUSE_ENVIRONMENT: z.string()
    .regex(/^(?!langfuse)[a-z0-9_-]+$/, "LANGFUSE_ENVIRONMENT must be lowercase alphanumeric (- and _ allowed) and must not start with 'langfuse'")
    .default('slm-gate'),
  SUBSCRIPTION_PLAN: z.string().optional(),
  PLAN_CLAUDE: z.string().optional(),
  PLAN_CHATGPT: z.string().optional(),
  PLAN_GEMINI: z.string().optional(),
  PLAN_MISTRAL: z.string().optional(),
  // Usage-window budgets for rolling savings cards (src/pricing/providers.ts): tokens per window for Claude
  // and Gemini, messages per window for ChatGPT. Mistral uses calendar quotas and does not emit minutes.
  // Blank = the estimate for the plan named above, or no figure when no plan is named.
  CLAUDE_WINDOW_BUDGET: z.coerce.number().int().positive().optional(),
  CHATGPT_WINDOW_BUDGET: z.coerce.number().int().positive().optional(),
  GEMINI_WINDOW_BUDGET: z.coerce.number().int().positive().optional(),
  // Reserved for a measured Mistral calendar-period token budget; it never creates rolling minutes.
  MISTRAL_WINDOW_BUDGET: z.coerce.number().int().positive().optional(),
  // A JSON file that overrides the built-in provider registry (window lengths, model name patterns).
  PROVIDER_REGISTRY_PATH: z.string().optional(),

  // STEP 5
  RESOLVER_CLOUD_TIER: parseBoolean(false),
  RESOLVER_CLOUD_BUDGET_USD: parseFloatNumber(0),
  // The most skill text the resolver puts in one local-model prompt; longer skills are trimmed by section.
  // Blank means the value for this NUM_CTX (see CONFIG below).
  RESOLVER_PROMPT_TOKENS: parseDerivedInteger(),
  // Part of every cache key. The shipped value: a settings file without it must hit the same cache rows as
  // one written by `slm-gate init`.
  PROMPT_VERSION: z.string().default('v12'),
  // The presets in src/hardware.ts ramPresets. Every value recommendPreset() can print must be accepted
  // here, or following doctor's advice stops slm-gate from starting. slm-gate needs 16 GB of RAM or more.
  RAM_PRESET: z.enum(['ram-16', 'ram-24', 'ram-32', 'ram-48', 'ram-64', 'ram-128', 'custom']).default('custom'),
  TLS_ADAPTER: parseBoolean(false),
  // A relative path is read from the install folder, where configs/ ships: the MCP server runs in whatever
  // folder the coding tool has open, so resolving it against the working folder never found the default.
  DISTILL_PRESERVE_PATH: z.string().optional().transform(v => v?.trim() ? path.resolve(ROOT_DIR, v.trim()) : null),
  DISTILL_PRESERVE_MODE: z.enum(['extend', 'replace']).default('extend'),
  DISTILL_SKILLS: parseBoolean(false),
  // Repository symbol index: the find_existing tool, index-backed resolver evidence and the
  // "Existing code that may already cover this" section on conditioned skills. Disk only, no model.
  REPO_INDEX: parseBoolean(false),
  // Who may vouch for a decision file (`.slm-gate/decisions/*.md`): its `verified_by: human:<name>` must name one
  // of these, or the file is only a recommendation. Blank means this computer's user name (see CONFIG below).
  DECISIONS_TRUSTED_BY: parseStringList(),
  DISTILL_ADAPTIVE: parseBoolean(false),
  DISTILL_ADAPTIVE_THRESHOLD: parseFloatNumber(0.86),
  DISTILL_ADAPTIVE_EXPLORE_RATE: parseFloatNumber(0.15),
  DISTILL_MAX_TOKENS: parseInteger(2000),
  DISTILL_MIN_TOKENS: parseInteger(500),
  // How long the model gate may hold one request to distil its new tool results. Past it, a result is
  // sent (and kept, forever) as the original. Warm local-model runs take ~0.5 s per ~600 words.
  DISTILL_BUDGET_MS: parseInteger(3000),
  // How long the MCP gate may spend conditioning one tool result: shrinking plus the open-decision step, which
  // can make many local-model calls of up to SLM_TIMEOUT_MS each. Past it the text goes out as it stands (shrunk
  // if shrinking finished) and the local-model calls still running are stopped. Measured: 95% finish under 19 s.
  MCP_CONDITION_BUDGET_MS: parseInteger(60000),
  // Skill shrinking fidelity guard. A compressed prose run is kept only when the brain model
  // confirms every code-listed requirement sentence survived: recall >= MIN (1.0 = nothing missing).
  DISTILL_FIDELITY_MIN: parseFloatNumber(1.0),
  // At most this many prose runs per document are compressed and checked; the rest stay verbatim.
  DISTILL_FIDELITY_MAX_RUNS: parseInteger(8),
  // Wall-clock budget for one document's shrinking; runs past it stay verbatim.
  DISTILL_FIDELITY_BUDGET_MS: parseInteger(60000),
  // Prose runs the gate model shortens at the same time. One GPU: two calls share it, so 2 is not twice as
  // fast as 1; `pnpm run bench:gate` measures both on this machine.
  MAX_CONCURRENT_SEGMENT_CALLS: parseInteger(2),
  ELISION_RETENTION_DAYS: parseInteger(180),
  ELISION_MAX_MB: parseInteger(500),
  // How many days of data your Langfuse plan keeps (Hobby: 30). Only the dashboard text reads it: the
  // cards cover this rolling window, while the local ledger keeps everything.
  LANGFUSE_RETENTION_DAYS: parseInteger(30),

});

// A variable that is present but blank means "unset". dotenv and MCP-host env blocks both
// deliver `LEDGER_PATH=` (as shipped in every .env template) as '', and zod's .default() only
// fires on undefined — so a blank value used to defeat the absolute default and leave a
// cwd-relative './output/ledger.sqlite', which ENOENTs when the host's cwd does not exist
// (Claude Desktop). Dropping empties here fixes that for every variable in one place.
const envInput = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== ''));

/** True when the environment this process was started with gives the setting a value .env does not (dotenv never overrides it). */
const setInEnvironment = (name: string) => envInput[name] !== undefined && envInput[name] !== envFile.parsed?.[name];

const FROM_ENVIRONMENT = 'the environment slm-gate was started with (for example your editor\'s MCP settings for slm-gate), not its settings file';

/** The last line of the settings file that sets the setting (dotenv keeps the last), or null. */
function settingsFileLine(name: string): number | null {
  let text: string;
  try {
    text = fs.readFileSync(SETTINGS_FILE, 'utf8');
  } catch {
    return null;
  }
  const setsIt = new RegExp(`^\\s*(?:export\\s+)?${name.replace(/[^\w]/g, '\\$&')}\\s*[=:]`);
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    if (setsIt.test(lines[index])) return index + 1;
  }
  return null;
}

/**
 * Where a setting's value comes from, for a problem message that sends the fix to the right place: the line of
 * slm-gate's settings file that sets it, or the environment slm-gate was started with (a coding tool's MCP "env"
 * block, or the shell), which wins over that file, so editing the file would change nothing.
 *
 * @param name A setting slm-gate reads, e.g. 'LEDGER_PATH'
 * @returns e.g. `/Users/you/.slm-gate/.env line 12`, or the environment, or the built-in default
 */
export function settingSource(name: string): string {
  if (setInEnvironment(name)) return FROM_ENVIRONMENT;
  if (envFile.parsed?.[name] !== undefined) {
    const line = settingsFileLine(name);
    return line === null ? SETTINGS_FILE : `${SETTINGS_FILE} line ${line}`;
  }
  return envInput[name] === undefined ? 'slm-gate\'s built-in default' : FROM_ENVIRONMENT;
}

/** A setting slm-gate refuses: what is wrong (with where it was set) and how to fix it. */
export interface SettingProblem {
  message: string;
  fix: string;
}

/**
 * Why LEDGER_PATH cannot be used, or null. A relative path is refused, never resolved: MCP servers run in whatever
 * folder the coding tool has open, so it would put a ledger full of tool output inside every project opened.
 * ':memory:' is SQLite's ledger with no file (the tests use it).
 */
function ledgerPathProblem(ledgerPath: string): SettingProblem | null {
  if (ledgerPath === ':memory:' || path.isAbsolute(ledgerPath)) return null;
  return {
    message: `LEDGER_PATH is not a full path: ${ledgerPath} (set in ${settingSource('LEDGER_PATH')}). It is refused, because a ` +
      'relative path is read from whatever project folder your coding tool has open, which would put a ledger full of ' +
      'tool output inside every project you open. Nothing is recorded until it is fixed.',
    fix: `Set LEDGER_PATH to a full path, such as the default ${DEFAULT_LEDGER_PATH}, or leave it blank to use that default. ` +
      'Then restart the model gate and your coding tools.',
  };
}

/**
 * Every environment variable slm-gate's configuration reads. The automatically started model gate is
 * launched without these, so it takes its settings only from slm-gate's own .env — never from the MCP env
 * block of whichever coding tool happened to start it (src/setup/model-gate.ts).
 */
export const CONFIG_ENV_KEYS: readonly string[] = Object.keys(envSchema.shape);

/**
 * A copy of an environment without any variable slm-gate's configuration reads, for starting a program that is
 * not slm-gate (a downstream toolbox). slm-gate's settings, its keys and tokens among them, are slm-gate's alone:
 * dotenv has copied slm-gate's .env into this process's environment above, and a child process inherits whatever
 * environment it is given. A toolbox's own settings go in DOWNSTREAM_MCP's `env`.
 *
 * @param env The environment to copy (process.env)
 * @returns The same variables minus every name in CONFIG_ENV_KEYS, minus SLM_GATE_HOME (read outside the schema, in
 *   src/home-dir.ts, because it says where the .env is), and minus anything else slm-gate's own .env set (an old
 *   setting, a key kept there for a script). A value the environment itself set (the editor's) still goes through.
 */
export function withoutSlmGateSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const fromEnvFile = (name: string) => envFile.parsed?.[name] !== undefined && env[name] === envFile.parsed[name];
  return Object.fromEntries(Object.entries(env).filter(([name]) => !CONFIG_ENV_KEYS.includes(name) && name !== 'SLM_GATE_HOME' && !fromEnvFile(name)));
}

/** The model gate's keys and client token, which `slm-gate config` prints only as <SET> or <UNSET>. */
const GATE_SECRET_SETTINGS = ['UPSTREAM_ANTHROPIC_KEY', 'UPSTREAM_OPENAI_KEY', 'UPSTREAM_GEMINI_KEY', 'UPSTREAM_MISTRAL_KEY', 'LLM_GATE_CLIENT_TOKEN'] as const;
const parsedEnv = envSchema.parse(envInput);

const preset = ramPresets[parsedEnv.RAM_PRESET] || ramPresets['custom'];

const DEFAULT_PLANS: Record<ProviderId, string> = { claude: 'claude-pro', chatgpt: 'chatgpt-plus', gemini: 'gemini-pro', mistral: 'mistral-pro' };

/**
 * The plan behind a provider's usage window: PLAN_<PROVIDER>, else SUBSCRIPTION_PLAN when it names this
 * provider, else the provider's base plan. Only a plan the user named carries a window-budget estimate: the
 * savings cards stay empty rather than show minutes for a plan nobody chose.
 */
const resolvePlan = (provider: ProviderId) => {
  const named = parsedEnv[`PLAN_${provider.toUpperCase()}` as 'PLAN_CLAUDE' | 'PLAN_CHATGPT' | 'PLAN_GEMINI' | 'PLAN_MISTRAL']
    || (parsedEnv.SUBSCRIPTION_PLAN?.startsWith(provider) ? parsedEnv.SUBSCRIPTION_PLAN : undefined);
  const planKey = named || DEFAULT_PLANS[provider];
  if (!isValidPlanKey(planKey)) {
    throw new Error(`Invalid plan key '${planKey}' for ${provider}. Valid keys: ${getValidPlanKeys().join(', ')}`);
  }
  const resolved = getSubscriptionPlan(planKey);
  return {
    windowMinutes: resolved.windowMinutes,
    windowMode: resolved.windowMode,
    calendarPeriod: resolved.calendarPeriod,
    source: resolved.source,
    plan: planKey,
    windowBudget: named ? resolved.windowBudget : null,
  };
};

const claudePlan = resolvePlan('claude');
const chatgptPlan = resolvePlan('chatgpt');
const geminiPlan = resolvePlan('gemini');
const mistralPlan = resolvePlan('mistral');

// Three prompt budgets that must fit NUM_CTX next to the answer: the smaller values are for the 16 GB preset
// (NUM_CTX 4096), where the larger ones made Ollama cut prompts silently.
const roomy = parsedEnv.NUM_CTX >= 8192;

/**
 * The names a decision file's `verified_by: human:<name>` must match to be trusted: DECISIONS_TRUSTED_BY, or this
 * computer's user name when it is blank. A user name that cannot be read trusts no one (every decision file is
 * then only a recommendation), never everyone.
 */
const trustedDecisionNames = (listed: string[]): string[] => {
  if (listed.length > 0) return listed;
  try {
    return [os.userInfo().username];
  } catch {
    return [];
  }
};

export const CONFIG = Object.freeze({
  ...parsedEnv,
  ROOT_DIR,
  HOME_DIR,
  OUTPUT_DIR,
  SLM_BRAIN_MODEL: parsedEnv.SLM_BRAIN_MODEL || preset.brain,
  SLM_GATE_MODEL: parsedEnv.SLM_GATE_MODEL || preset.gate,
  MEMORY_MAX_TOKENS: parsedEnv.MEMORY_MAX_TOKENS ?? (roomy ? 400 : 300),
  MEMORY_FOLD_INPUT_TOKENS: parsedEnv.MEMORY_FOLD_INPUT_TOKENS ?? (roomy ? 3000 : 2000),
  RESOLVER_PROMPT_TOKENS: parsedEnv.RESOLVER_PROMPT_TOKENS ?? (roomy ? 3000 : 2000),
  DECISIONS_TRUSTED_BY: trustedDecisionNames(parsedEnv.DECISIONS_TRUSTED_BY),
  // Ollama serves its OpenAI-compatible API under /v1, the address src/models/slm.ts calls too.
  UPSTREAM_OLLAMA_URL: parsedEnv.UPSTREAM_OLLAMA_URL ?? `${parsedEnv.OLLAMA_HOST.replace(/\/+$/, '')}/v1`,
  // Where every session looks for, and starts, the one shared model gate: LLM_GATE_PORT as slm-gate's own
  // .env sets it. LLM_GATE_PORT above prefers the process environment, so a value in one coding tool's MCP
  // env block (or the shell) would send that session to another port, where it would start a second gate.
  MODEL_GATE_PORT: envSchema.shape.LLM_GATE_PORT.parse(envFile.parsed?.LLM_GATE_PORT || undefined),
  // The settings whose value comes from the environment this process was started with (a coding tool's MCP
  // env block, or the shell) and not from .env, which they override. Problem messages name these, so the fix
  // goes in the file that really sets them: editing .env changes nothing for them.
  SET_IN_ENVIRONMENT: CONFIG_ENV_KEYS.filter(setInEnvironment),
  // A relative LEDGER_PATH: refused, never opened (getDb), and reported at start-up and by `slm-gate doctor`.
  LEDGER_PATH_PROBLEM: ledgerPathProblem(parsedEnv.LEDGER_PATH),
  RESOLVED_PLAN_CLAUDE: claudePlan,
  RESOLVED_PLAN_CHATGPT: chatgptPlan,
  RESOLVED_PLAN_GEMINI: geminiPlan,
  RESOLVED_PLAN_MISTRAL: mistralPlan,
});

/**
 * Validates that specific keys exist and are non-empty. Throws actionable errors if missing.
 * Called right before an operation that requires them, NOT on module boot.
 */
export function requireKeys(keys: Array<keyof typeof CONFIG>) {
  const missing = keys.filter(k => !CONFIG[k]);
  if (missing.length > 0) {
    throw new Error(`Missing required configuration for this operation: ${missing.join(', ')}. Please update your .env file.`);
  }
}

/**
 * The configuration as `slm-gate config` prints it: every key and token as <SET> or <UNSET>, and the values of the
 * toolbox's own DOWNSTREAM_MCP `headers` and `env` (its tokens, say) as <SET>, with their names shown.
 */
export function printableConfig(config: typeof CONFIG): Record<string, unknown> {
  const shown = (value: unknown) => value ? '<SET>' : '<UNSET>';
  const printable: Record<string, unknown> = {
    ...config,
    CLOUD_API_KEY: shown(config.CLOUD_API_KEY),
    LANGFUSE_SECRET_KEY: shown(config.LANGFUSE_SECRET_KEY),
    LANGFUSE_PUBLIC_KEY: shown(config.LANGFUSE_PUBLIC_KEY),
  };
  for (const key of GATE_SECRET_SETTINGS) printable[key] = shown(config[key]);
  const downstream = config.DOWNSTREAM_MCP;
  const hidden = (values?: Record<string, string>) => values && Object.fromEntries(Object.keys(values).map(name => [name, '<SET>']));
  if (downstream) printable.DOWNSTREAM_MCP = 'command' in downstream ? { ...downstream, env: hidden(downstream.env) } : { ...downstream, headers: hidden(downstream.headers) };
  return printable;
}

// Config test script executed via `pnpm run config`
if (isEntryPoint(import.meta.url)) {
  console.log('=== SMALL-LANGUAGE-MODEL-GATE CONFIGURATION ===');
  
  console.log(JSON.stringify(printableConfig(CONFIG), null, 2));

  console.log('\n--- Summary ---');
  console.log(`brain: ${CONFIG.SLM_BRAIN_MODEL} | gate: ${CONFIG.SLM_GATE_MODEL}`);
  for (const plan of [claudePlan, chatgptPlan, geminiPlan, mistralPlan]) {
    console.log(`plan: ${plan.plan} (${plan.windowMode === 'calendar' ? `${plan.calendarPeriod}ly quota` : `${plan.windowMinutes} min window`}, budget ${plan.windowBudget ?? 'not set'})`);
  }
  
  const downstream = CONFIG.DOWNSTREAM_MCP ? ('command' in CONFIG.DOWNSTREAM_MCP ? `command: ${CONFIG.DOWNSTREAM_MCP.command}` : `url: ${CONFIG.DOWNSTREAM_MCP.url}`) : 'standalone';
  console.log(`downstream: ${downstream}`);
  
  const sinks = ['sqlite'];
  if (CONFIG.LANGFUSE_PUBLIC_KEY && CONFIG.LANGFUSE_SECRET_KEY && CONFIG.LANGFUSE_HOST) {
    sinks.push('langfuse');
  }
  console.log(`sinks: [${sinks.join(', ')}]`);
}
