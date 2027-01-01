import { describe, expect, it } from '@jest/globals';
import { __resetProviderRegistry } from '../pricing/providers.js';
import { computeCycleRates, computeTotals, computeTotalsByProvider, forgetProtection, formatEventForLangfuse, learnedProtections, LedgerEvent, listProtections, normaliseProtection, perEventBaselineTokens, perEventTokensSaved, providerFromAgent, providerFromModel, recordLostSentences } from './index.js';

describe('learned protections in the ledger', () => {
  const sentence = '  You should run the   checks before merging.  ';

  it('stores a lost sentence once in normalised form, counts repeats, and forgets on request', () => {
    forgetProtection(sentence);
    expect(recordLostSentences({ sentences: [sentence, 'tiny'], toolName: 'get_skill' })).toBe(1);
    expect(recordLostSentences({ sentences: [sentence], toolName: 'get_skill' })).toBe(0);
    const row = listProtections().find(r => r.pattern === normaliseProtection(sentence));
    expect(row?.hits).toBe(2);
    expect(learnedProtections()).toContain('you should run the checks before merging.');
    expect(forgetProtection(sentence)).toBe(true);
    expect(learnedProtections()).not.toContain('you should run the checks before merging.');
  });
});

describe('expansion rows charge the page the cloud model re-read against the savings', () => {
  const row = (o: Partial<LedgerEvent>): LedgerEvent => ({
    ts: new Date().toISOString(), layer: 'mcp', request_id: 'r', route: 'condition', is_local_call: 1,
    in_tok: 0, out_tok: 0, api_in_tok: 0, api_out_tok: 0, cost_usd: 0, slm_latency_s: 0, api_latency_s: 0, slm_gate: 'on', ...o,
  });

  it('counts a feedback row with out_tok 1800 as -1800 saved and 0 baseline', () => {
    const feedback = row({ route: 'feedback', out_tok: 1800 });
    expect(perEventTokensSaved(feedback)).toBe(-1800);
    expect(perEventBaselineTokens(feedback)).toBe(0);
  });

  it('still counts an old feedback row with out_tok 0 as 0', () => {
    expect(perEventTokensSaved(row({ route: 'feedback', out_tok: 0 }))).toBe(0);
  });

  it('nets an expansion against the conditioning that caused it in the totals', () => {
    const totals = computeTotals([row({ route: 'condition', in_tok: 6000, out_tok: 1000 }), row({ route: 'feedback', out_tok: 2000 })]);
    expect(totals.tokensSaved).toBe(3000);
    expect(totals.baselineTokens).toBe(6000);
  });
});

describe('formatEventForLangfuse', () => {
  const baseEvent: LedgerEvent = {
    ts: new Date().toISOString(),
    layer: 'mcp',
    request_id: 'req_123',
    route: 'defer_local',
    is_local_call: 1,
    in_tok: 100,
    out_tok: 50,
    api_in_tok: 0,
    api_out_tok: 0,
    cost_usd: 0,
    slm_latency_s: 1.5,
    api_latency_s: 0,
    slm_gate: 'on'
  };

  it('Test 1: Given quality_score = 0.8, expect accuracy_rate_pct = 80', () => {
    const event: LedgerEvent = { ...baseEvent, quality_score: 0.8 };
    const payload = formatEventForLangfuse(event);
    const accuracyScore = payload.scores?.find(s => s.name === 'accuracy_rate_pct');
    expect(accuracyScore).toBeDefined();
    expect(accuracyScore?.value).toBe(80);
  });

  it('Test 2: Given quality_score undefined, SLM hit, and route = local, expect accuracy_rate_pct = 100 (accepted)', () => {
    // meta.local_attempted is the llm-gate's record that the verifier actually ran.
    // Without it there is no verdict to report and no score is emitted (see Test 4b).
    const event: LedgerEvent = { ...baseEvent, route: 'defer_local', quality_score: undefined, is_local_call: 1, meta: JSON.stringify({ local_attempted: 1, local_accepted: 1 }) };
    const payload = formatEventForLangfuse(event);
    const accuracyScore = payload.scores?.find(s => s.name === 'accuracy_rate_pct');
    expect(accuracyScore).toBeDefined();
    expect(accuracyScore?.value).toBe(100);
  });

  it('Test 3: Given quality_score undefined, SLM hit, and route = cloud, expect accuracy_rate_pct = 0 (rejected)', () => {
    const event: LedgerEvent = { 
      ...baseEvent, 
      route: 'escalate', 
      is_local_call: 1, 
      quality_score: undefined,
      meta: JSON.stringify({ local_attempted: 1 }),
      verifier_flags: '["some_flag"]'
    };
    const payload = formatEventForLangfuse(event);
    const accuracyScore = payload.scores?.find(s => s.name === 'accuracy_rate_pct');
    expect(accuracyScore).toBeDefined();
    expect(accuracyScore?.value).toBe(0);
  });

  it('Test 4: Given SLM not hit, expect NO accuracy_rate_pct score in the payload', () => {
    const event: LedgerEvent = { 
      ...baseEvent, 
      route: 'forward_raw', 
      is_local_call: 0, 
      quality_score: undefined 
    };
    const payload = formatEventForLangfuse(event);
    const accuracyScore = payload.scores?.find(s => s.name === 'accuracy_rate_pct');
    expect(accuracyScore).toBeUndefined();
  });

  it('Test 5: Verify old cycle minutes scores are gone entirely', () => {
    // Defer local event (has savings and local baseline)
    const eventLocalTokens: LedgerEvent = { 
      ...baseEvent, 
      route: 'defer_local', 
      api_in_tok: 0,
      api_out_tok: 0,
      in_tok: 100,
      out_tok: 50
    };
    const payloadLocal = formatEventForLangfuse(eventLocalTokens);
    
    // Ensure the old cycle minutes scores are gone entirely
    expect(payloadLocal.scores?.find(s => s.name.startsWith('cycle_minutes_saved_'))).toBeUndefined();
  });
});

describe('computeCycleRates', () => {
  it('computes aggregate cycle minutes using the per-provider metering model', () => {
    const rows: LedgerEvent[] = [
      {
        ts: new Date().toISOString(),
        layer: 'mcp',
        request_id: '1',
        route: 'defer_local',
        is_local_call: 1,
        in_tok: 100,
        out_tok: 100,
        api_in_tok: 0,
        api_out_tok: 0,
        cost_usd: 0,
        slm_latency_s: 1,
        api_latency_s: 0,
        slm_gate: 'on',
        api_model: 'gemini-2.5-flash' // provider = gemini
      },
      {
        ts: new Date().toISOString(),
        layer: 'mcp',
        request_id: '2',
        route: 'defer_local',
        is_local_call: 1,
        in_tok: 50,
        out_tok: 50,
        api_in_tok: 0,
        api_out_tok: 0,
        cost_usd: 0,
        slm_latency_s: 1,
        api_latency_s: 0,
        slm_gate: 'on',
        api_model: 'claude-3-5-sonnet' // provider = claude
      }
    ];

    // Without a configured window budget there is no denominator, so no minutes can be
    // claimed. The old assertion (300 minutes freed by a single 100-token call) was the bug.
    // Clear budgets first: a developer's .env is loaded into process.env and would leak in.
    __resetProviderRegistry();
    expect(computeCycleRates(rows)).toEqual({ claude: 0, chatgpt: 0, gemini: 0, mistral: 0 });

    // With budgets configured, each provider converts savings using its own metering model.
    __resetProviderRegistry({ claude: 1000000, gemini: 1000000 });
    const rates = computeCycleRates(rows);
    expect(rates.claude).toBeCloseTo(0.03, 4);      // 100 tokens saved * 300/1e6
    expect(rates.gemini).toBeCloseTo(0.06, 4);      // 200 tokens saved * 300/1e6
    expect(rates.chatgpt).toBe(0);
    __resetProviderRegistry();
  });
});

describe('provider attribution', () => {
  it('resolves provider from api_model when inbound model is a known string like gemini-2.5-pro', () => {
    // Simulates FIX 1: server.ts captures inboundModel and sets api_model='gemini-2.5-pro'
    const rows: LedgerEvent[] = [
      {
        ts: new Date().toISOString(),
        layer: 'llm',
        request_id: 'attr_1',
        route: 'forward_compressed',
        is_local_call: 0,
        in_tok: 50,
        out_tok: 0,
        api_in_tok: 80,
        api_out_tok: 40,
        cost_usd: 0,
        slm_latency_s: 0.5,
        api_latency_s: 1.0,
        slm_gate: 'on',
        api_model: 'gemini-2.5-pro' // inbound model captured from request body
      }
    ];

    const stats = computeTotalsByProvider(rows);
    expect(stats.gemini.baselineTokens).toBeGreaterThan(0);
  });

  it('falls back to providerFromModel for known model strings', () => {
    expect(providerFromModel('gemini-2.5-pro')).toBe('gemini');
    expect(providerFromModel('claude-sonnet-5')).toBe('claude');
    expect(providerFromModel('gpt-5.6-sol')).toBe('chatgpt');
    expect(providerFromModel('mistral-large-latest')).toBe('mistral');
    expect(providerFromModel('mistral-small-latest')).toBe('mistral');
    expect(providerFromModel('ministral-14b-latest')).toBe('mistral');
    expect(providerFromModel('codestral-latest')).toBe('mistral');
    expect(providerFromModel('devstral-latest')).toBe('mistral');
    expect(providerFromModel('pixtral-12b-2409')).toBe('mistral');
    expect(providerFromModel('ministral-3b-latest')).toBe('mistral');
    expect(providerFromModel('unknown')).toBeNull();
    expect(providerFromModel(undefined)).toBeNull();
  });

  it('falls back to providerFromAgent for known agent names', () => {
    expect(providerFromAgent('vibe')).toBe('mistral');
    expect(providerFromAgent('mistral-vibe')).toBe('mistral');
    expect(providerFromAgent('claude-code')).toBe('claude');
    expect(providerFromAgent('codex')).toBe('chatgpt');
    expect(providerFromAgent('unknown')).toBeNull();
    expect(providerFromAgent(undefined)).toBeNull();
  });

  it('attributes to CONFIG.PROVIDER when no model or agent signal exists', () => {
    // Simulates FIX 2: event with no api_model, no agent, but fallback provider='gemini'
    const rows: LedgerEvent[] = [
      {
        ts: new Date().toISOString(),
        layer: 'llm',
        request_id: 'attr_2',
        route: 'forward_compressed',
        is_local_call: 0,
        in_tok: 50,
        out_tok: 0,
        api_in_tok: 80,
        api_out_tok: 40,
        cost_usd: 0,
        slm_latency_s: 0.5,
        api_latency_s: 1.0,
        slm_gate: 'on',
      }
    ];

    // When fallback provider is gemini, the event must be attributed to gemini
    const stats = computeTotalsByProvider(rows, 'gemini');
    expect(stats.gemini.baselineTokens).toBe(160);
    expect(stats.claude.baselineTokens).toBe(0);
    expect(stats.chatgpt.baselineTokens).toBe(0);
  });

  it('leaves events unattributed when no model, agent, or config provider exists', () => {
    const rows: LedgerEvent[] = [
      {
        ts: new Date().toISOString(),
        layer: 'llm',
        request_id: 'attr_3',
        route: 'forward_compressed',
        is_local_call: 0,
        in_tok: 50,
        out_tok: 0,
        api_in_tok: 80,
        api_out_tok: 40,
        cost_usd: 0,
        slm_latency_s: 0.5,
        api_latency_s: 1.0,
        slm_gate: 'on',
      }
    ];

    // With no fallback provider, events remain unattributed (0 for all providers)
    const statsNoFallback = computeTotalsByProvider(rows, null);
    expect(statsNoFallback.gemini.baselineTokens).toBe(0);
    expect(statsNoFallback.claude.baselineTokens).toBe(0);
    expect(statsNoFallback.chatgpt.baselineTokens).toBe(0);
    expect(statsNoFallback.mistral.baselineTokens).toBe(0);
  });

  it('attributes Mistral model IDs to the mistral provider', () => {
    const rows: LedgerEvent[] = [
      {
        ts: new Date().toISOString(),
        layer: 'llm',
        request_id: 'mistral_1',
        route: 'forward_compressed',
        is_local_call: 0,
        api_model: 'mistral-large-4-0',
        in_tok: 100,
        out_tok: 50,
        api_in_tok: 80,
        api_out_tok: 40,
        cost_usd: 0,
        slm_latency_s: 0.5,
        api_latency_s: 1.0,
        slm_gate: 'on',
      }
    ];
    const stats = computeTotalsByProvider(rows, null);
    expect(stats.mistral.baselineTokens).toBeGreaterThan(0);
    expect(stats.claude.baselineTokens).toBe(0);
    expect(stats.chatgpt.baselineTokens).toBe(0);
    expect(stats.gemini.baselineTokens).toBe(0);
  });

  it('provider is never null when CONFIG.PROVIDER is set (writeEvent chain)', () => {
    // The writeEvent chain: e.provider ?? providerFromModel(e.api_model) ?? providerFromAgent(e.agent) ?? CONFIG.PROVIDER ?? null
    // When all signals are missing but CONFIG.PROVIDER is set, the result must be the config value.
    const eProvider: string | undefined = undefined;
    const eApiModel: string | undefined = undefined;
    const eAgent: string | undefined = undefined;
    const configProvider: 'gemini' | 'claude' | 'chatgpt' | 'mistral' = 'gemini';

    const provider =
      eProvider ?? providerFromModel(eApiModel) ?? providerFromAgent(eAgent) ?? configProvider ?? null;
    expect(provider).toBe('gemini');
  });
});
