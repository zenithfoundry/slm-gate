/**
 * @fileoverview The dashboard's numbers, computed from the local ledger.
 *
 * One JSON document drives both servings of the dashboard page: `slm-gate dashboard`
 * computes it fresh per request, and `dashboard:export` bakes it into a static site.
 * Everything here is aggregate — counts, token sums, minutes, dates. No prompt text,
 * tool names or skill names leave the machine, so an export is safe to publish.
 *
 * The per-cycle view is the reason this exists locally: a provider window is a rolling
 * span opened by the first request (Claude: 5 h), so cycles can only be reconstructed
 * by clustering events by time — which Langfuse widgets cannot do.
 *
 * Rows from the old router benchmark (environment 'bench') are excluded from every savings figure
 * and from routing: they are synthetic. They are only counted, so the footer can say they were left out.
 */

import Database from 'better-sqlite3';
import { CONFIG } from '../config.js';
import {
  perEventBaselineTokens,
  perEventCycleMinutes,
  perEventTokensSaved,
  resolveProvider,
  routingOutcome,
  type LedgerEvent,
} from '../ledger/index.js';
import { getProviderRegistry } from '../pricing/providers.js';
import { usableLedgerPath } from '../ledger/db.js';

export interface CycleRow {
  /** ISO time of the first event or calendar period. */
  start: string;
  /** ISO end of a calendar period; absent for a rolling cycle. */
  end?: string;
  period?: 'week' | 'month';
  events: number;
  tokensSaved: number;
  /** Minutes returned, or null when no rolling-window budget is available. */
  minutes: number | null;
}

export interface WeekRow {
  /** Monday of the week, UTC, YYYY-MM-DD. */
  weekStart: string;
  events: number;
  tokensSaved: number;
  minutes: number | null;
}

export interface ProviderSection {
  id: string;
  label: string;
  plan: string;
  windowMinutes: number | null;
  windowMode: 'rolling' | 'calendar';
  calendarPeriod?: 'week' | 'month';
  /** Tokens per window or calendar period, or null when minutes are not measured. */
  windowBudgetTokens: number | null;
  events: number;
  tokensSaved: number;
  minutesTotal: number | null;
  avgMinutesPerCycle: number | null;
  medianMinutesPerCycle: number | null;
  cycles: CycleRow[];
  weeks: WeekRow[];
}

export interface DayRow {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  events: number;
  tokensSaved: number;
  baselineTokens: number;
  resolvedLocal: number;
  distilledForwarded: number;
  escalatedCloud: number;
}

export interface DashboardData {
  generatedAt: string;
  firstEventTs: string | null;
  lastEventTs: string | null;
  realEvents: number;
  benchEvents: number;
  /** Real traffic only, 'feedback' rows excluded: they record a user action, not a routing decision. */
  routing: { resolvedLocal: number; distilledForwarded: number; escalatedCloud: number };
  /** Tool definitions carried per model-gate request (real traffic, formats that report them). */
  toolDefs: ToolDefsSection;
  /** Skill shrinking fidelity (real conditionings that carry a measurement). */
  fidelity: FidelitySection;
  days: DayRow[];
  providers: ProviderSection[];
}

export interface FidelitySection {
  /** Conditionings whose meta carries fidelity (any mode, cache hits included). */
  conditionings: number;
  /** Conditionings where a model shortened text (summarize or not_shrunk): the ones the guard measured. */
  measured: number;
  /** Average recall over measured rows where the brain checked at least one run; null when none. */
  avgRecall: number | null;
  /** Share of measured rows whose protected blocks and tracked tokens all survived; null when none measured. */
  deterministicPassPct: number | null;
  notShrunk: number;
  /** Expansion rows per conditioning, all real traffic. */
  expansionRate: number | null;
  /** The three measured skills with the lowest recall. */
  worst: { skill: string; recall: number }[];
  /** Learned protections stored in the ledger; null when the loader did not supply the count. */
  learned: number | null;
}

/** Figures that live outside the events table; the loader supplies them, tests may omit them. */
export interface DashboardExtras {
  learnedProtections?: number;
}

/**
 * Aggregates `meta.fidelity` over condition rows for the "Skill fidelity" card. Only rows where a model shortened
 * text (summarize or not_shrunk) count as measured; cache hits and verbatim rows are counted but not scored, so
 * an unmeasured share never inflates recall. Expansions are rated per conditioning over all real traffic.
 */
function fidelitySection(events: LedgerEvent[], extras: DashboardExtras): FidelitySection {
  let conditionings = 0;
  let measured = 0;
  let deterministicPass = 0;
  let notShrunk = 0;
  const recalls: { skill: string; recall: number }[] = [];
  let conditionRows = 0;
  let feedbackRows = 0;
  for (const e of events) {
    if (e.route === 'feedback') feedbackRows++;
    if (e.route !== 'condition') continue;
    conditionRows++;
    if (!e.meta) continue;
    let meta: { fidelity?: { mode?: string; deterministic?: number; recall?: number | null } };
    try { meta = JSON.parse(e.meta); } catch { continue; }
    const f = meta.fidelity;
    if (!f || typeof f.mode !== 'string') continue;
    conditionings++;
    if (f.mode === 'not_shrunk') notShrunk++;
    if (f.mode !== 'summarize' && f.mode !== 'not_shrunk') continue;
    measured++;
    if (f.deterministic === 1) deterministicPass++;
    if (typeof f.recall === 'number') recalls.push({ skill: e.skill ?? 'unknown', recall: f.recall });
  }
  const pct = (n: number, d: number) => (d === 0 ? null : Number(((n / d) * 100).toFixed(1)));
  return {
    conditionings,
    measured,
    avgRecall: recalls.length === 0 ? null : Number((recalls.reduce((s, r) => s + r.recall, 0) / recalls.length).toFixed(3)),
    deterministicPassPct: pct(deterministicPass, measured),
    notShrunk,
    expansionRate: conditionRows === 0 ? null : Number((feedbackRows / conditionRows).toFixed(2)),
    worst: [...recalls].sort((a, b) => a.recall - b.recall).slice(0, 3),
    learned: extras.learnedProtections ?? null,
  };
}

export interface ToolDefsSection {
  /** Requests that reported tool counts. */
  requests: number;
  avgCount: number | null;
  avgDeferred: number | null;
  /** Average estimated tokens of the definitions that entered the context. */
  avgTokEst: number | null;
  last: { count: number; deferred: number; tokEst: number } | null;
  /** The latest request carried many tools and deferred none: tool search is not working through the gate. */
  warn: boolean;
}

const TOOL_DEFS_WARN_ABOVE = 20;

/**
 * Aggregates the tool-definition counts the model gate records on each request (`meta.tools_*`) for the "Tool
 * definitions in context" card. The warning keys on the LATEST request: many tools listed and none deferred means
 * server-side tool search is not working through the gate right now, whatever earlier requests did.
 */
function toolDefsSection(events: LedgerEvent[]): ToolDefsSection {
  const rows: { count: number; deferred: number; tokEst: number }[] = [];
  for (const e of events) {
    if (e.layer !== 'llm' || !e.meta) continue;
    let meta: Record<string, unknown>;
    try { meta = JSON.parse(e.meta); } catch { continue; }
    if (typeof meta.tools_count !== 'number') continue;
    rows.push({
      count: meta.tools_count,
      deferred: typeof meta.tools_deferred === 'number' ? meta.tools_deferred : 0,
      tokEst: typeof meta.tools_tok_est === 'number' ? meta.tools_tok_est : 0,
    });
  }
  if (rows.length === 0) return { requests: 0, avgCount: null, avgDeferred: null, avgTokEst: null, last: null, warn: false };
  const avg = (pick: (r: typeof rows[number]) => number) => Number((rows.reduce((s, r) => s + pick(r), 0) / rows.length).toFixed(1));
  const last = rows[rows.length - 1];
  return {
    requests: rows.length,
    avgCount: avg(r => r.count),
    avgDeferred: avg(r => r.deferred),
    avgTokEst: avg(r => r.tokEst),
    last,
    warn: last.count > TOOL_DEFS_WARN_ABOVE && last.deferred === 0,
  };
}

const PROVIDERS = [
  { id: 'claude', label: 'Claude' },
  { id: 'mistral', label: 'Mistral' },
  { id: 'chatgpt', label: 'ChatGPT' },
  { id: 'gemini', label: 'Gemini' },
] as const;

function resolvedPlan(id: string): { windowMinutes: number | null; windowMode: 'rolling' | 'calendar'; calendarPeriod?: 'week' | 'month'; plan: string } {
  const plans: Record<string, { windowMinutes: number | null; windowMode?: 'rolling' | 'calendar'; calendarPeriod?: 'week' | 'month'; plan?: string }> = {
    claude: CONFIG.RESOLVED_PLAN_CLAUDE,
    chatgpt: CONFIG.RESOLVED_PLAN_CHATGPT,
    gemini: CONFIG.RESOLVED_PLAN_GEMINI,
    mistral: CONFIG.RESOLVED_PLAN_MISTRAL,
  };
  const resolved = plans[id];
  return { windowMinutes: resolved.windowMinutes, windowMode: resolved.windowMode ?? 'rolling', calendarPeriod: resolved.calendarPeriod, plan: resolved.plan ?? id };
}

/** Monday of the event's week, UTC. */
function weekStartOf(ts: string): string {
  const date = new Date(ts);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

function calendarPeriodStart(ts: string, period: 'week' | 'month'): string {
  const date = new Date(ts);
  if (period === 'month') {
    date.setUTCDate(1);
    date.setUTCHours(0, 0, 0, 0);
    return date.toISOString();
  }
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString();
}

function calendarPeriodEnd(start: string, period: 'week' | 'month'): string {
  const date = new Date(start);
  if (period === 'month') date.setUTCMonth(date.getUTCMonth() + 1);
  else date.setUTCDate(date.getUTCDate() + 7);
  return date.toISOString();
}

/** Clusters events into rolling cycles or the provider's actual calendar quota periods. */
export function clusterCycles(params: { events: LedgerEvent[]; windowMinutes: number | null; providerId: string; windowMode?: 'rolling' | 'calendar'; calendarPeriod?: 'week' | 'month' }): CycleRow[] {
  const profile = getProviderRegistry()[params.providerId];
  const hasBudget = profile?.windowBudget != null;
  const cycles: CycleRow[] = [];
  let windowEndMs = -Infinity;
  let currentStart = '';
  for (const e of params.events) {
    const t = Date.parse(e.ts);
    const period = params.windowMode === 'calendar' ? params.calendarPeriod ?? 'month' : null;
    if (period) {
      const start = calendarPeriodStart(e.ts, period);
      if (start !== currentStart) {
        currentStart = start;
        cycles.push({ start, end: calendarPeriodEnd(start, period), period, events: 0, tokensSaved: 0, minutes: null });
      }
    } else {
      if (!params.windowMinutes) continue;
      if (t >= windowEndMs) {
        windowEndMs = t + params.windowMinutes * 60_000;
        cycles.push({ start: new Date(t).toISOString(), events: 0, tokensSaved: 0, minutes: hasBudget ? 0 : null });
      }
    }
    const cycle = cycles[cycles.length - 1];
    if (!cycle) continue;
    cycle.events += 1;
    cycle.tokensSaved += perEventTokensSaved(e);
    if (cycle.minutes !== null) cycle.minutes += perEventCycleMinutes(e, params.providerId) ?? 0;
  }
  return cycles.map(c => ({ ...c, minutes: c.minutes === null ? null : Number(c.minutes.toFixed(3)) }));
}

/** Pure aggregation over ledger events, so it is testable without a database. */
export function computeDashboardData(events: LedgerEvent[], extras: DashboardExtras = {}): DashboardData {
  const sorted = [...events].sort((a, b) => a.ts.localeCompare(b.ts));
  const real = sorted.filter(e => e.environment !== 'bench');
  const bench = sorted.filter(e => e.environment === 'bench');

  const routing = { resolvedLocal: 0, distilledForwarded: 0, escalatedCloud: 0 };
  const days = new Map<string, DayRow>();
  for (const e of real) {
    const day = new Date(e.ts).toISOString().slice(0, 10);
    const row = days.get(day) ?? { day, events: 0, tokensSaved: 0, baselineTokens: 0, resolvedLocal: 0, distilledForwarded: 0, escalatedCloud: 0 };
    row.events += 1;
    row.tokensSaved += perEventTokensSaved(e);
    row.baselineTokens += perEventBaselineTokens(e);
    // Feedback clicks and memory folds are not routing decisions.
    if (e.route !== 'feedback' && e.route !== 'memory_fold') {
      const outcome = routingOutcome(e) === 'resolved_local' ? 'resolvedLocal'
        : routingOutcome(e) === 'distilled_forwarded' ? 'distilledForwarded' : 'escalatedCloud';
      row[outcome] += 1;
      routing[outcome] += 1;
    }
    days.set(day, row);
  }

  const registry = getProviderRegistry();
  const providers: ProviderSection[] = PROVIDERS.map(({ id, label }) => {
    const plan = resolvedPlan(id);
    const mine = real.filter(e => resolveProvider(e) === id);
    const cycles = clusterCycles({ events: mine, windowMinutes: plan.windowMinutes, windowMode: plan.windowMode, calendarPeriod: plan.calendarPeriod, providerId: id });
    const budget = registry[id]?.windowBudget ?? null;
    // Calendar-quota providers (Mistral) never emit rolling minutes, even if a token
    // budget is configured. Minutes stay null so the dashboard does not invent them.
    const minutesEnabled = plan.windowMode !== 'calendar' && budget !== null;

    const weeks = new Map<string, WeekRow>();
    for (const e of mine) {
      const weekStart = weekStartOf(e.ts);
      const row = weeks.get(weekStart) ?? { weekStart, events: 0, tokensSaved: 0, minutes: minutesEnabled ? 0 : null };
      row.events += 1;
      row.tokensSaved += perEventTokensSaved(e);
      if (row.minutes !== null) row.minutes = Number((row.minutes + (perEventCycleMinutes(e, id) ?? 0)).toFixed(3));
      weeks.set(weekStart, row);
    }

    const minuteValues = cycles.map(c => c.minutes).filter((m): m is number => m !== null).sort((a, b) => a - b);
    const round = (n: number) => Number(n.toFixed(3));
    return {
      id,
      label,
      plan: plan.plan,
      windowMinutes: plan.windowMinutes,
      windowMode: plan.windowMode,
      calendarPeriod: plan.calendarPeriod,
      windowBudgetTokens: budget,
      events: mine.length,
      tokensSaved: mine.reduce((s, e) => s + perEventTokensSaved(e), 0),
      minutesTotal: !minutesEnabled ? null : round(minuteValues.reduce((s, m) => s + m, 0)),
      avgMinutesPerCycle: minuteValues.length === 0 ? null : round(minuteValues.reduce((s, m) => s + m, 0) / minuteValues.length),
      medianMinutesPerCycle: minuteValues.length === 0 ? null : round(minuteValues[Math.floor(minuteValues.length / 2)]),
      cycles,
      weeks: [...weeks.values()].sort((a, b) => a.weekStart.localeCompare(b.weekStart)),
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    firstEventTs: sorted[0]?.ts ?? null,
    lastEventTs: sorted[sorted.length - 1]?.ts ?? null,
    realEvents: real.length,
    benchEvents: bench.length,
    routing,
    toolDefs: toolDefsSection(real),
    fidelity: fidelitySection(real, extras),
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    providers,
  };
}

/** Reads the ledger read-only and aggregates it. Throws when the ledger does not exist yet. */
export function loadDashboardData(): DashboardData {
  const db = new Database(usableLedgerPath(), { readonly: true, fileMustExist: true });
  try {
    // Every row (the page has an "All" range and all-time cards) but only the columns the aggregation reads
    // (perEvent*, resolveProvider, routingOutcome and the sections above): the ids, latencies and cost are not.
    const events = db.prepare(`
      SELECT ts, route, verifier_flags, provider, api_model, agent, in_tok, out_tok, api_in_tok, api_out_tok, meta, environment, skill
      FROM events ORDER BY ts ASC
    `).all() as LedgerEvent[];
    // Older ledgers have no distill_protect table; the card then shows the count as not measured.
    let learnedProtections: number | undefined;
    try { learnedProtections = db.prepare('SELECT count(*) FROM distill_protect').pluck().get() as number; } catch { learnedProtections = undefined; }
    return computeDashboardData(events, { learnedProtections });
  } finally {
    db.close();
  }
}
