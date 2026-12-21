/**
 * The resolver: lists the open decisions in a skill and answers each from the best source it has
 * (conversation memory, decision files, repository evidence, convention, optionally a bounded cloud call),
 * then gates every answer by risk so only safe, confident ones are applied without asking.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { SLM } from '../models/slm.js';
import { selfConsistency } from '../models/reasoning.js';
import { getDb, writeEvent } from '../ledger/index.js';
import { CONFIG } from '../config.js';
import { log } from '../log.js';
import { keySafeAt } from '../utils/local-only.js';
import { withSlmTimeout } from '../models/helpers.js';
import { CHARS_PER_TOKEN, estimateTokens } from '../utils/elision.js';
import { DecisionMemory, decisionAnswer, loadDecisionMemory } from './decisions.js';
import { findExisting, linesAround, refreshRepoIndex } from '../index/repo-index.js';
import { repoIndexRevision } from '../ledger/index.js';
import {
  RiskLevel,
  SourceKind,
  OpenDecision,
  ResolvedItem,
  ResolverOutput,
  EnrichedAskUserItem,
  AutoAppliedItem
} from './types.js';

export type FsReadFn = (pattern: string) => Promise<string[]>;

const HEADING = /^#{1,6}\s/;
const MIN_SECTION_TOKENS = 150;

/** Confidence an answer needs before gateDecisions applies it without asking. */
const AUTO_APPLY_CONFIDENCE = 0.8;
/** An answer read from repository evidence (the symbol index or a file the brain named). */
const EVIDENCE_CONFIDENCE = 0.95;
/** The majority of several sampled answers (self-consistency, SELF_CONSISTENCY_K > 1). */
const SELF_CONSISTENCY_CONFIDENCE = 0.75;
/** One convention guess, or a line the conversation already decided: under the auto-apply bar on purpose. */
const CONVENTION_CONFIDENCE = 0.6;
/**
 * The most open decisions one run resolves. Each costs several sequential local-model calls, so a longer list
 * the brain returns despite the prompt is cut to its first ones, never rejected (that would lose them all).
 */
const MAX_OPEN_DECISIONS = 3;

/** Wall-clock ceiling for the cloud tier's one request. */
const CLOUD_TIMEOUT_MS = 30_000;
/** Output ceiling for the Anthropic Messages API, which requires one. */
const CLOUD_MAX_TOKENS = 1024;

/**
 * The skill text the resolver may put in one prompt. A whole skill plus the prompt can exceed the local
 * model's context (NUM_CTX), and Ollama then truncates silently: the reply is cut off or empty and the call
 * is recorded as a `format` error. Over the budget, every heading is kept (the outline survives) and each
 * section keeps its first share of the budget; what is cut is marked with an ellipsis line. Pure.
 */
export function prepareSkillContext(skillText: string, maxTokens: number): { text: string; tokEst: number; originalTokEst: number; trimmed: boolean } {
  const originalTokEst = estimateTokens(skillText);
  if (originalTokEst <= maxTokens) return { text: skillText, tokEst: originalTokEst, originalTokEst, trimmed: false };

  const sections: string[][] = [[]];
  for (const line of skillText.split('\n')) {
    if (HEADING.test(line) && sections[sections.length - 1].length > 0) sections.push([]);
    sections[sections.length - 1].push(line);
  }
  const perSection = Math.max(MIN_SECTION_TOKENS, Math.floor(maxTokens / sections.length));

  const out: string[] = [];
  let total = 0;
  for (const section of sections) {
    let used = 0;
    let cut = false;
    for (const line of section) {
      const cost = estimateTokens(line) + 1;
      const isHeading = HEADING.test(line);
      if (!isHeading && (used + cost > perSection || total + cost > maxTokens)) {
        if (!cut) { out.push('…'); cut = true; }
        continue;
      }
      out.push(line);
      used += cost;
      total += cost;
    }
  }
  const text = out.join('\n');
  return { text, tokEst: estimateTokens(text), originalTokEst, trimmed: true };
}

export interface ResolveInput {
  skillText: string;
  task: string;
  repoRoot?: string;
  /** The conversation memory's rendered summary, when a usable one exists (conversation memory). */
  conversation?: string | null;
  /** The summary's "Decided" lines, offered as pre-filled recommendations, never auto-applied. */
  decided?: string[];
}

/**
 * Whether the cloud tier may spend: the budget is a lifetime ceiling over every cost row in the ledger, not an
 * allowance per period, so the tier can never bill more than the one number the owner set, however long the
 * gate runs.
 */
function checkCloudBudget(): boolean {
  if (!CONFIG.RESOLVER_CLOUD_TIER || !CONFIG.CLOUD_API_KEY || !CONFIG.CLOUD_MODEL) {
    return false;
  }
  if (CONFIG.RESOLVER_CLOUD_BUDGET_USD <= 0) {
    return false; // budget is 0
  }
  const row = getDb().prepare('SELECT SUM(cost_usd) as total FROM events').get() as { total: number | null };
  const spent = row.total || 0;
  return spent < CONFIG.RESOLVER_CLOUD_BUDGET_USD;
}

// Bounded cloud API call
async function batchCloudResolve(
  unresolved: ResolvedItem[],
  skillText: string,
  task: string
): Promise<void> {
  if (unresolved.length === 0) return;

  const prompt = `You are an expert developer resolving ambiguities for a local agent.
Task: ${task}
Skill/Context: ${skillText}

For the following open decisions, provide the best answer. If uncertain, leave it null.
Decisions:
${unresolved.map(u => `- [${u.id}] ${u.question}`).join('\n')}

Respond in JSON matching this schema:
{
  "answers": [
    { "id": "decision_id", "answer": "best answer or null", "confidence": 0.0 to 1.0, "options": ["opt1", "opt2"] }
  ]
}`;

  const schema = z.object({
    answers: z.array(z.object({
      id: z.string(),
      answer: z.string().nullable(),
      confidence: z.number(),
      options: z.array(z.string()).optional()
    }))
  });

  const startTime = Date.now();
  const inTok = prompt.length / CHARS_PER_TOKEN; // rough estimate

  let content: string;
  try {
    const request = cloudRequest({ prompt, schema });
    const res = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
    });
    if (!res.ok) {
      log.warn('resolver', 'cloud tier answered with an error; decisions stay unresolved', { status: res.status });
      return;
    }
    content = request.replyText(await res.json());
  } catch (err) {
    // A failed call costs nothing, so it writes no cost row.
    log.warn('resolver', 'cloud tier call failed', { error: err });
    return;
  }

  const outTok = content.length / CHARS_PER_TOKEN;
  try {
    const parsed = schema.parse(JSON.parse(stripJsonFence(content)));
    for (const item of parsed.answers) {
      const target = unresolved.find(u => u.id === item.id);
      if (target && item.answer !== null) {
        target.answer = item.answer;
        target.confidence = item.confidence;
        target.source = 'api';
        if (item.options) target.options = item.options;
      }
    }
  } catch (err) {
    log.warn('resolver', 'cloud tier reply could not be parsed', { error: err });
  }

  // The reply was paid for whether or not it parsed: the cost row is what checkCloudBudget sums.
  const { calculateCostUsd } = await import('../pricing/index.js');
  let cost = 0;
  try {
    cost = calculateCostUsd({ model: CONFIG.CLOUD_MODEL || 'unknown', inTok, outTok });
  } catch {
    cost = 0;
  }
  writeEvent({
    ts: new Date().toISOString(),
    layer: 'mcp',
    request_id: `resolver_cloud_${randomUUID()}`,
    route: 'escalate',
    is_local_call: 0,
    api_model: CONFIG.CLOUD_MODEL || 'unknown',
    in_tok: 0,
    out_tok: 0,
    api_in_tok: Math.round(inTok),
    api_out_tok: Math.round(outTok),
    cost_usd: cost,
    slm_latency_s: 0,
    api_latency_s: (Date.now() - startTime) / 1000,
    slm_gate: 'on'
  });
}

/**
 * The one cloud request in the shape its API expects. OpenAI-style hosts take the JSON schema natively;
 * the Anthropic Messages API takes its own headers and body and answers in `content[0].text`.
 */
function cloudRequest(params: { prompt: string; schema: z.ZodSchema<unknown> }): {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  replyText: (data: any) => string;
} {
  const { prompt, schema } = params;
  // CLOUD_API_KEY goes only over https or to this computer (keySafeAt). The gates refuse to start with any other
  // CLOUD_BASE_URL (src/cloud-key.ts); this keeps the key off the network for anything else that makes the call.
  const keyFor = (url: string) => (keySafeAt(url) ? CONFIG.CLOUD_API_KEY : undefined);
  if (CONFIG.CLOUD_API_STYLE === 'anthropic') {
    const url = CONFIG.CLOUD_BASE_URL || 'https://api.anthropic.com/v1/messages';
    const key = keyFor(url);
    return {
      url,
      headers: { 'Content-Type': 'application/json', ...(key ? { 'x-api-key': key } : {}), 'anthropic-version': '2023-06-01' },
      body: { model: CONFIG.CLOUD_MODEL, max_tokens: CLOUD_MAX_TOKENS, messages: [{ role: 'user', content: prompt }] },
      replyText: data => String(data?.content?.[0]?.text ?? ''),
    };
  }
  const url = CONFIG.CLOUD_BASE_URL || 'https://api.openai.com/v1/chat/completions';
  const key = keyFor(url);
  return {
    url,
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: {
      model: CONFIG.CLOUD_MODEL,
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_schema', json_schema: { name: 'resolver_output', strict: true, schema: zodToJsonSchema(schema) } },
      temperature: 0,
    },
    replyText: data => String(data?.choices?.[0]?.message?.content ?? ''),
  };
}

/** A reply without a schema (Anthropic) may wrap its JSON in a markdown fence. Pure. */
function stripJsonFence(text: string): string {
  return text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
}

/**
 * Lists the open decisions in a skill. With the conversation memory's summary (`conversation`) the brain is told
 * not to list a decision the conversation already made (docs/briefs/2026-10-22-conversation-memory.md).
 */
export async function extractAmbiguities(params: {
  slm: SLM;
  skillText: string;
  task: string;
  /** The conversation so far (conversation memory); when given, decisions it already made are not listed. */
  conversation?: string | null;
}): Promise<OpenDecision[]> {
  const { slm, skillText, task, conversation } = params;
  const schema = z.object({
    decisions: z.array(z.object({
      id: z.string(),
      question: z.string(),
      kind: z.string()
    }))
  });

  const so_far = conversation ? `Conversation so far (do NOT list a decision it has already made):\n${conversation}\n\n` : '';
  const prompt = `${so_far}Extract concrete open decisions or ambiguities from the following task and skill context.
Task: ${task}
Context: ${skillText}

Output a list of decisions that need to be made before work can begin. If none, return an empty array. Limit to AT MOST ${MAX_OPEN_DECISIONS} critical decisions. Be very concise.`;

  const res = await withSlmTimeout({ promise: slm.generateJSON({ model: CONFIG.SLM_BRAIN_MODEL, prompt: prompt, schema: schema, temperature: 0 }), stage: 'resolver', timeoutMs: CONFIG.SLM_TIMEOUT_MS });
  return res.decisions.slice(0, MAX_OPEN_DECISIONS);
}

/**
 * Answers each open decision from the first source that has one, in order of how much it is trusted:
 * conversation memory, decision files, the symbol index, a file the brain names, then convention
 * (sampled when SELF_CONSISTENCY_K > 1). Cheaper, more reliable sources go first so the model guesses only
 * when nothing recorded answers.
 */
export async function resolveEach(params: {
  slm: SLM;
  fsRead: FsReadFn;
  decisions: OpenDecision[];
  repoRoot?: string;
  /** The repo's decision files; null or absent keeps the evidence path only. */
  memory?: DecisionMemory | null;
  /** The conversation memory's "Decided" lines; a line that answers a question pre-fills it (never auto-applied). */
  decided?: string[];
}): Promise<ResolvedItem[]> {
  const { slm, fsRead, decisions, repoRoot, memory, decided = [] } = params;
  const results: ResolvedItem[] = [];

  for (const dec of decisions) {
    // (00) CONVERSATION MEMORY: something the session itself already settled. Offered as a recommendation
    // with confidence 0.6 — under the auto-apply bar on purpose (owner decision) — so it lands in askUser
    // pre-filled. Null, an error or a timeout falls through to the paths below.
    if (decided.length > 0) {
      const schema = z.object({ answered: z.boolean(), answer: z.string().max(300) });
      try {
        const prompt = `These lines were decided earlier in the same conversation:\n${decided.map((d, i) => `${i + 1}. ${d}`).join('\n')}\n\nDoes any of them settle this question? Set answered to true only when one does, and give the answer in that line's own words.\nQuestion: ${dec.question}`;
        const res = await withSlmTimeout({ promise: slm.generateJSON({ model: CONFIG.SLM_BRAIN_MODEL, prompt: prompt, schema: schema, temperature: 0 }), stage: 'resolver', timeoutMs: CONFIG.SLM_TIMEOUT_MS });
        if (res.answered && res.answer.trim()) {
          results.push({
            id: dec.id,
            question: dec.question,
            answer: res.answer.trim(),
            confidence: CONVENTION_CONFIDENCE,
            source: 'conversation',
            evidence: 'decided earlier in this conversation',
            provenance: 'conversation memory',
          });
          continue;
        }
      } catch {
        // fall through
      }
    }

    let resolved: ResolvedItem = {
      id: dec.id,
      question: dec.question,
      answer: null,
      confidence: 0,
      source: 'unresolved'
    };

    // (0) DECISION MEMORY: an answer the owner wrote down once, as evidence under the same risk
    // gate as everything else. Null means nothing matched or the brain said it does not apply: fall through.
    if (memory) {
      const hit = await decisionAnswer({ slm, memory, question: dec.question });
      if (hit) {
        results.push({
          id: dec.id,
          question: dec.question,
          answer: hit.answer,
          confidence: hit.confidence,
          source: 'decision',
          evidence: hit.provenance,
          provenance: hit.provenance,
          dependency: hit.dependency,
        });
        continue;
      }
    }

    // (a0) INDEX EVIDENCE (the repository index, REPO_INDEX=on): the symbols the question names, read around their
    // definitions, instead of a guessed file path. One brain call; the index revision is the cache dependency.
    if (repoRoot && CONFIG.REPO_INDEX) {
      try {
        refreshRepoIndex(repoRoot);
        const hits = findExisting({ root: repoRoot, query: dec.question, limit: 3 });
        if (hits.length > 0) {
          const evidence = hits.map(h => `${h.path}:${h.line} (${h.kind} ${h.name})\n${linesAround({ root: repoRoot, symbol: h })}`).join('\n\n');
          const ansSchema = z.object({ answer: z.string(), options: z.array(z.string()) });
          const ansPrompt = `Given this evidence from the repository:\n${evidence.slice(0, 3000)}\nAnswer the question: ${dec.question}`;
          const ansRes = await withSlmTimeout({ promise: slm.generateJSON({ model: CONFIG.SLM_BRAIN_MODEL, prompt: ansPrompt, schema: ansSchema, temperature: 0 }), stage: 'resolver', timeoutMs: CONFIG.SLM_TIMEOUT_MS });
          results.push({
            id: dec.id,
            question: dec.question,
            answer: ansRes.answer,
            confidence: EVIDENCE_CONFIDENCE,
            source: 'evidence',
            evidence: `index: ${hits.map(h => `${h.path}:${h.line}`).join(', ')}`,
            options: ansRes.options,
            dependency: { path: `index:${repoRoot}`, mtime: repoIndexRevision(repoRoot), expiresAt: null },
          });
          continue;
        }
      } catch (err) {
        // ignore and fall through to the pattern path
      }
    }

    // (a) EVIDENCE
    if (repoRoot) {
      const patternSchema = z.object({ patterns: z.array(z.string()) });
      try {
        const patternPrompt = `What file paths or contents should we grep to answer this question: "${dec.question}"?
Return 1 or 2 simple patterns like "package.json" or "yarn.lock" or "docker-compose.yml".`;
        const patternRes = await withSlmTimeout({ promise: slm.generateJSON({ model: CONFIG.SLM_BRAIN_MODEL, prompt: patternPrompt, schema: patternSchema, temperature: 0 }), stage: 'resolver', timeoutMs: CONFIG.SLM_TIMEOUT_MS });
        
        let evidenceFound = '';
        for (const p of patternRes.patterns) {
          const contents = await fsRead(p);
          if (contents.length > 0) {
            // Single `\n`: the evidence block was previously joined with the literal characters
            // backslash-n, so the brain model saw one unbroken line of file contents.
            evidenceFound += contents.join('\n') + '\n';
            break;
          }
        }

        if (evidenceFound) {
          const ansSchema = z.object({ answer: z.string(), options: z.array(z.string()) });
          const ansPrompt = `Given this evidence from the repository:\n${evidenceFound.slice(0, 1000)}\nAnswer the question: ${dec.question}`;
          const ansRes = await withSlmTimeout({ promise: slm.generateJSON({ model: CONFIG.SLM_BRAIN_MODEL, prompt: ansPrompt, schema: ansSchema, temperature: 0 }), stage: 'resolver', timeoutMs: CONFIG.SLM_TIMEOUT_MS });
          
          resolved = {
            id: dec.id,
            question: dec.question,
            answer: ansRes.answer,
            confidence: EVIDENCE_CONFIDENCE,
            source: 'evidence',
            evidence: `Found evidence matching pattern.`,
            options: ansRes.options
          };
          results.push(resolved);
          continue;
        }
      } catch (err) {
        // ignore and fall through
      }
    }

    // (b) & (c) CONVENTION & SELF-CONSISTENCY
    const scSchema = z.object({
      answer: z.string(),
      options: z.array(z.string())
    });
    const scPrompt = `Based on standard software conventions, answer this open decision:
Question: ${dec.question}
Provide the most standard choice as 'answer' and 2-3 alternatives as 'options'.`;

    try {
      const scRes = await selfConsistency({
        slm,
        model: CONFIG.SLM_BRAIN_MODEL,
        prompt: scPrompt,
        schema: scSchema,
        k: CONFIG.SELF_CONSISTENCY_K,
        temperature: CONFIG.SELF_CONSISTENCY_TEMP
      });
      
      resolved = {
        id: dec.id,
        question: dec.question,
        answer: scRes.answer,
        confidence: CONVENTION_CONFIDENCE,
        source: 'convention',
        options: scRes.options
      };

      if (CONFIG.SELF_CONSISTENCY_K > 1) {
        resolved.source = 'self_consistency';
        resolved.confidence = SELF_CONSISTENCY_CONFIDENCE;
      }
    } catch (err) {
      // ignore
    }

    results.push(resolved);
  }

  return results;
}

/**
 * Sorts every answered decision into "applied" or "ask the user" by risk and confidence. A failed risk
 * classification counts as `security`: when the gate cannot tell how dangerous a decision is, the safe
 * reading is the one that asks.
 */
export async function gateDecisions(
  slm: SLM,
  items: ResolvedItem[]
): Promise<ResolverOutput> {
  const output: ResolverOutput = {
    autoApplied: [],
    askUser: []
  };

  const schema = z.object({
    risk: z.enum(['reversible', 'low', 'security', 'destructive'])
  });

  for (const item of items) {
    let risk: RiskLevel = 'low';
    try {
      const prompt = `Classify the risk of deciding this question automatically:
Question: ${item.question}
Answer: ${item.answer}

Categories:
- reversible: trivial formatting, naming conventions, minor tools
- low: standard library choices, standard config
- security: auth, tokens, crypto, permissions, network exposure
- destructive: dropping databases, deleting files, overwriting critical data`;

      const res = await withSlmTimeout({ promise: slm.generateJSON({ model: CONFIG.SLM_GATE_MODEL, prompt: prompt, schema: schema, temperature: 0 }), stage: 'resolver', timeoutMs: CONFIG.SLM_TIMEOUT_MS });
      risk = res.risk;
    } catch (err) {
      risk = 'security';
    }

    item.risk = risk;

    if (item.confidence >= AUTO_APPLY_CONFIDENCE && (risk === 'reversible' || risk === 'low')) {
      output.autoApplied.push({
        id: item.id,
        question: item.question,
        answer: item.answer || 'Unknown',
        provenance: item.provenance,
        note: `Auto-resolved based on ${item.source}`
      });
    } else {
      output.askUser.push({
        id: item.id,
        question: item.question,
        recommendedAnswer: item.answer,
        confidence: item.confidence,
        options: item.options || [],
        evidence: item.evidence,
        provenance: item.provenance
      });
    }
  }

  return output;
}

/**
 * @param params.signal The caller's deadline (the MCP gate's conditioning budget). Once it has ended the answer is
 *   no longer wanted, so the paid cloud tier is skipped; the local-model calls end through the caller's `slm`.
 */
export async function resolveAmbiguities(params: { slm: SLM; fsRead: FsReadFn; signal?: AbortSignal } & ResolveInput): Promise<ResolverOutput> {
  const { slm, fsRead, signal, ...input } = params;
  // Decision memory is read once per run; a repo without the folder gets an empty memory.
  const memory = input.repoRoot ? loadDecisionMemory(input.repoRoot) : null;
  const dependencies = memory?.dirDependency ? [memory.dirDependency] : [];
  const staleDecisions = memory?.stale ?? [];

  const decisions = await extractAmbiguities({ slm, skillText: input.skillText, task: input.task, conversation: input.conversation });
  if (decisions.length === 0) {
    return { autoApplied: [], askUser: [], dependencies, staleDecisions };
  }

  const resolved = await resolveEach({ slm, fsRead, decisions, repoRoot: input.repoRoot, memory, decided: input.decided ?? [] });

  // Cloud API Tier
  const unresolved = resolved.filter(r => r.confidence < AUTO_APPLY_CONFIDENCE);
  if (unresolved.length > 0 && !signal?.aborted && checkCloudBudget()) {
    await batchCloudResolve(unresolved, input.skillText, input.task);
  }

  const output = await gateDecisions(slm, resolved);
  for (const item of resolved) if (item.dependency) dependencies.push(item.dependency);
  return { ...output, dependencies, staleDecisions };
}
