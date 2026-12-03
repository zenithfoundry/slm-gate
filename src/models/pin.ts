/**
 * @fileoverview Keeps room for slm-gate's two local models ("pinning").
 *
 * slm-gate works with a pair of models on every request, the brain and the gate; the machine's RAM decides
 * their size and context (RAM_PRESET), not their number. Ollama's slot count (OLLAMA_MAX_LOADED_MODELS) is
 * therefore 2, exactly the pair, plus one for each model listed in SLM_PIN_COEXIST. Every call slm-gate makes
 * carries a long keep-alive, so its models never time out on their own. What does evict them is a model nobody
 * planned for being loaded by something else: `ollama run some-other-model`, a benchmark trying a different gate
 * model, another app. With more models than slots, one is always being unloaded and the next call pays the
 * reload — the "models keep unmounting" symptom.
 *
 * `pinModels` puts that right: when one of the gate's models is missing, it asks Ollama to unload every
 * stranger (a request with keep-alive 0). A stranger is a loaded model that is neither one of slm-gate's nor
 * listed in SLM_PIN_COEXIST: a listed model (a local coding agent kept loaded on purpose) is never unloaded.
 * With `warm` (the default) it then loads the missing model; without it, the missing model loads on slm-gate's
 * next real call (src/models/slm.ts). It touches nothing while both models are resident, and it never unloads
 * anything unless one of its own models was displaced.
 *
 * The model gate runs it with `warm` once at start (the initial load), then every minute without: a timer
 * never loads slm-gate's models, so a reload only ever happens when slm-gate actually needs the model. The
 * benchmark runs it with `warm` when it finishes. `SLM_PIN_MODELS=off` turns it off.
 */
import { Ollama } from 'ollama';
import { CONFIG } from '../config.js';
import { log } from '../log.js';
import { requiredModels } from '../setup/local-models.js';

/** How often the running model gate checks. A reload costs seconds, so a minute's lag is acceptable. */
export const PIN_INTERVAL_MS = 60_000;

export interface PinResult {
  /** Models the gate uses that were loaded when checked. */
  resident: string[];
  /** Models the gate uses that were not loaded when checked. Those not warmed load on slm-gate's next call. */
  missing: string[];
  /** Models the gate uses that were missing and have been warmed in. */
  warmed: string[];
  /** Loaded models the gate does not use that were unloaded to make room. */
  unloaded: string[];
  /** Ollama could not be reached, or the check was turned off. */
  skipped: string | null;
}

/** Ollama lists `name:tag`; a setting without a tag means `:latest`. */
export function sameModel(a: string, b: string): boolean {
  const norm = (s: string) => (s.includes(':') ? s : `${s}:latest`);
  return norm(a) === norm(b);
}

/**
 * One check-and-repair pass. Safe to call often: the common case (both models resident) is a single
 * list call and no change.
 *
 * @param client The Ollama client to ask (the one at OLLAMA_HOST by default)
 * @param options.warm Load a missing model of slm-gate's now (default true). False leaves it to load on
 *   slm-gate's next call, as the running model gate's minute check does.
 */
export async function pinModels(
  client: Ollama = new Ollama({ host: CONFIG.OLLAMA_HOST }),
  { warm = true }: { warm?: boolean } = {},
): Promise<PinResult> {
  const result: PinResult = { resident: [], missing: [], warmed: [], unloaded: [], skipped: null };
  if (!CONFIG.SLM_PIN_MODELS) return { ...result, skipped: 'SLM_PIN_MODELS=off' };

  const wanted = [...new Set(requiredModels().map(m => m.name))];
  let loaded: string[];
  try {
    loaded = (await client.ps()).models.map(m => m.name);
  } catch (err) {
    return { ...result, skipped: `Ollama not reachable: ${err instanceof Error ? err.message : String(err)}` };
  }

  result.resident = wanted.filter(w => loaded.some(l => sameModel(l, w)));
  result.missing = wanted.filter(w => !result.resident.includes(w));
  if (result.missing.length === 0) return result;

  // Only when one of ours was displaced: free the slots strangers hold. A model listed in SLM_PIN_COEXIST is
  // kept loaded on purpose, so it is never a stranger and never unloaded.
  const kept = [...wanted, ...CONFIG.SLM_PIN_COEXIST];
  const strangers = loaded.filter(l => !kept.some(k => sameModel(l, k)));
  for (const name of strangers) {
    try {
      await client.generate({ model: name, prompt: '', keep_alive: 0 });
      result.unloaded.push(name);
    } catch {
      // A model that refuses to unload is left alone; ours may still fit beside it.
    }
  }
  // Without warm, the missing model loads on slm-gate's next call, which sends its own keep-alive.
  if (!warm) return result;
  // Ollama frees the slot a moment after answering. Warming before it has would evict a model we just
  // warmed, so wait (briefly) until no unloaded model is still listed.
  if (result.unloaded.length > 0) await untilGone(client, result.unloaded);
  for (const name of result.missing) {
    try {
      await client.generate({ model: name, prompt: 'ok', keep_alive: CONFIG.OLLAMA_KEEP_ALIVE, options: { num_ctx: CONFIG.NUM_CTX, num_predict: 1 } });
      result.warmed.push(name);
    } catch {
      // Not pulled, or Ollama busy: the next real call reports that on its own.
    }
  }
  return result;
}

/** Polls `ps` until none of the named models is listed, or the wait runs out (then warming proceeds anyway). */
async function untilGone(client: Ollama, names: string[], waitMs = 5000, stepMs = 250): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      const loaded = (await client.ps()).models.map(m => m.name);
      if (!names.some(n => loaded.some(l => sameModel(l, n)))) return;
    } catch {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
}

/**
 * Describes a pass that changed something; null otherwise, so a quiet minute logs nothing (a model that is
 * still missing, with nothing left to unload, is not news every minute).
 */
export function describePin(result: PinResult): string | null {
  if (result.skipped) return null;
  if (result.unloaded.length === 0 && result.warmed.length === 0) return null;
  const parts: string[] = [];
  if (result.unloaded.length) parts.push(`unloaded ${result.unloaded.join(', ')} (not one of slm-gate's models; it had displaced one)`);
  if (result.warmed.length) parts.push(`loaded ${result.warmed.join(', ')}`);
  const waiting = result.missing.filter(name => !result.warmed.includes(name));
  if (waiting.length) parts.push(`slm-gate loads ${waiting.join(', ')} on its next call`);
  return parts.join('; ');
}

/**
 * Starts the periodic check in a long-running process. The first pass loads the pair (start-up); every later
 * pass only makes room and never loads a model, so nothing is reloaded on a timer. The timer never keeps the
 * process alive on its own. Returns a stop function.
 */
export function startPinningModels(client: Ollama = new Ollama({ host: CONFIG.OLLAMA_HOST })): () => void {
  const run = async (warm: boolean) => {
    const line = describePin(await pinModels(client, { warm }));
    if (line) log.info('models', line);
  };
  void run(true);
  const timer = setInterval(() => { void run(false); }, PIN_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
