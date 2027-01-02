/**
 * USD per 1,000,000 tokens (standard, non-batch, non-cached input).
 *
 * Verified against provider documentation on 2026-09-13:
 *   OpenAI    https://developers.openai.com/api/docs/pricing
 *   Anthropic https://platform.claude.com/docs/en/about-claude/models/overview
 *   Google    https://ai.google.dev/gemini-api/docs/pricing
 *   Mistral   https://docs.mistral.ai/inference/pricing (re-verified 2027-01-01)
 *
 * Re-verify before trusting cost figures: providers change these often, and a stale rate
 * silently corrupts every "Cost Saved" number on the dashboard.
 */
export const PRICING: Record<string, { in: number; out: number }> = {
  // ── OpenAI ──
  'gpt-6-astra': { in: 10, out: 50 },
  'gpt-5.6-sol': { in: 4, out: 20 },      // promotional through 2026-11-21
  'gpt-5.6-terra': { in: 2, out: 12 },
  'gpt-5.6-luna': { in: 0.20, out: 1.20 },
  'gpt-5.6-cyber': { in: 12.50, out: 75 },

  // ── Anthropic ──
  'claude-fable-5-1': { in: 10, out: 50 },
  'claude-opus-5': { in: 5, out: 25 },
  'claude-sonnet-5': { in: 2, out: 10 },
  'claude-haiku-4-5': { in: 1, out: 5 },

  // ── Google ──
  // 3.8/3.7/3.6 Flash share promotional pricing through 2026-12-31,
  // after which input rises to 1.50 and output to 7.50.
  'gemini-3.8-flash': { in: 0.75, out: 3.75 },
  'gemini-3.7-flash': { in: 0.75, out: 3.75 },
  'gemini-3.6-flash': { in: 0.75, out: 3.75 },
  'gemini-3.5-flash': { in: 1.50, out: 9.00 },
  'gemini-3.5-flash-lite': { in: 0.30, out: 2.50 },
  'gemini-3.1-flash-lite': { in: 0.25, out: 1.50 },
  // Pro preview is tiered: these are the <=200k-token prompt rates.
  'gemini-3.1-pro-preview': { in: 2.00, out: 12.00 },

  // Retired 2026-10-16 (Gemini Developer API). Retained only so historical ledger rows
  // still price correctly; do not use for new traffic.
  'gemini-2.5-pro': { in: 1.25, out: 10.00 },
  'gemini-2.5-flash': { in: 0.30, out: 2.50 },
  'gemini-2.5-flash-lite': { in: 0.10, out: 0.40 },
  'gemini-2.5-flash-free': { in: 0, out: 0 },

  // ── Mistral ──
  // Standard API rates per million tokens, verified 2027-01-01 against Mistral's model
  // cards and https://docs.mistral.ai/inference/pricing. Aliases are separate entries so
  // exact lookups remain unambiguous; dated snapshots resolve by longest-prefix match.
  'mistral-large-4-0': { in: 0.70, out: 2.10 },
  'mistral-large-4': { in: 0.70, out: 2.10 },
  'mistral-large-latest': { in: 0.70, out: 2.10 },
  'mistral-large': { in: 0.70, out: 2.10 },
  'mistral-small-4-0-26-03': { in: 0.15, out: 0.60 },
  'mistral-small-2603': { in: 0.15, out: 0.60 },
  'mistral-small-latest': { in: 0.15, out: 0.60 },
  'ministral-3-14b-25-12': { in: 0.20, out: 0.20 },
  'ministral-14b-2512': { in: 0.20, out: 0.20 },
  'ministral-14b-latest': { in: 0.20, out: 0.20 },
  'ministral-3-8b-25-12': { in: 0.15, out: 0.15 },
  'ministral-8b-2512': { in: 0.15, out: 0.15 },
  'ministral-8b-latest': { in: 0.15, out: 0.15 },
  'ministral-3-3b-25-12': { in: 0.10, out: 0.10 },
  'ministral-3b-2512': { in: 0.10, out: 0.10 },
  'ministral-3b-latest': { in: 0.10, out: 0.10 },
  'mistral-7b': { in: 0.25, out: 0.25 },
  'magistral-small': { in: 0.50, out: 1.50 },
  'magistral-medium': { in: 2.00, out: 5.00 },

  // To add a model, use its exact API id and cite the pricing page above.
};

export const LOCAL_RATE = { in: 0, out: 0 };

/**
 * The model an event is priced against when it names none and CLOUD_MODEL is unset. A current, cheap
 * model: the retired gemini-2.5-flash it replaces carried the same rates, so historical figures are unchanged.
 */
export const FALLBACK_CLOUD_MODEL = 'gemini-3.5-flash-lite';

export function isLocal(model: string): boolean {
  // An explicit local tag is authoritative. API model names alone cannot distinguish an
  // Ollama model from the same family's paid API, so only the established local families
  // use this fallback. In particular, Mistral API ids must never become free cloud traffic.
  if (model.startsWith('local:')) return true;
  const lower = model.toLowerCase();
  if (lower.includes('mistral') || lower.includes('codestral') || lower.includes('devstral') ||
      lower.includes('pixtral') || lower.includes('ministral') || lower.includes('magistral')) {
    return false;
  }
  // 'gemma' is deliberately excluded for the same reason: providerFromModel() classifies
  // it as Gemini, so cost and provider attribution must not disagree.
  return ['qwen', 'llama', 'phi', 'deepseek'].some(tag => lower.includes(tag));
}

/**
 * Strips host-specific decorations from a model id so it matches a PRICING key.
 *
 * Agents report ids like `claude-opus-5[1m]` (context-window suffix) or
 * `anthropic/claude-sonnet-5` (vendor-prefixed router style). Without normalisation these
 * all missed the table and silently fell back to the reference cloud model's rates.
 *
 * @param model Raw model id as reported by the host
 * @returns Normalised id suitable for a PRICING lookup
 */
export function normalizeModelId(model: string): string {
  return model
    .trim()
    .replace(/\[[^\]]*\]$/, '')      // trailing [1m] context-window marker
    .replace(/^[^/]+\//, '')          // vendor/ prefix
    .replace(/[:@](latest|preview)$/, '')
    .trim();
}

export function ratesFor(model: string): { in: number; out: number } {
  if (model in PRICING) {
    return PRICING[model];
  }
  const normalized = normalizeModelId(model);
  if (normalized in PRICING) {
    return PRICING[normalized];
  }
  // Longest-prefix match so dated snapshots (claude-opus-5-20260401) resolve to their family.
  const prefixMatch = Object.keys(PRICING)
    .filter(key => normalized.startsWith(key))
    .sort((a, b) => b.length - a.length)[0];
  if (prefixMatch) {
    return PRICING[prefixMatch];
  }
  const known = Object.keys(PRICING).join(', ');
  const error = new Error(`Pricing missing for model: ${model}. Known API models are: ${known}`);
  error.name = 'PricingMissingError';
  throw error;
}

export function calculateCostUsd(params: { model: string; inTok: number; outTok: number }): number {
  const { model, inTok, outTok } = params;
  let rate;
  if (isLocal(model)) {
    rate = LOCAL_RATE;
  } else {
    rate = ratesFor(model);
  }

  return (inTok * rate.in + outTok * rate.out) / 1e6;
}

/**
 * Like calculateCostUsd, but tolerates a missing model id by falling back to a reference
 * cloud model's rates. Mistral-family models are excluded from the fallback: their rates
 * differ from every other provider, so silently pricing an unlisted Mistral model as Gemini
 * would fabricate a cost. An unknown Mistral model costs $0 here rather than crash the
 * telemetry pipeline; add its exact API id to PRICING to price it correctly.
 */
export function safeCalculateCostUsd(params: { model: string | undefined; inTok: number; outTok: number; fallbackModel?: string }): number {
  const { model, inTok, outTok, fallbackModel = FALLBACK_CLOUD_MODEL } = params;
  const target = model || fallbackModel;
  if (target && !isLocal(target)) {
    const lower = target.toLowerCase();
    const isMistralFamily = ['mistral', 'codestral', 'devstral', 'pixtral', 'ministral', 'magistral']
      .some(tag => lower.includes(tag));
    if (isMistralFamily) {
      try {
        return calculateCostUsd({ model: target, inTok, outTok });
      } catch {
        return 0; // Unlisted Mistral model: never substitute another provider's rates.
      }
    }
  }
  try {
    return calculateCostUsd({ model: target, inTok, outTok });
  } catch {
    try {
      return calculateCostUsd({ model: fallbackModel, inTok, outTok });
    } catch {
      return 0;
    }
  }
}

