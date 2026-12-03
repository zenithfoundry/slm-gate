/**
 * What the configured local models cost this machine: warms them into Ollama, reads their sizes, and reports
 * them against the detected RAM so `models:check` can say whether the pair fits before the gates run, together
 * with any model kept loaded beside it (SLM_PIN_COEXIST).
 */
import ollama from 'ollama';
import { CONFIG } from '../config.js';
import { log } from '../log.js';
import { detectHardware, MIN_RAM_GB, modelsForRam, recommendPreset } from '../hardware.js';
import { sameModel } from './pin.js';

/**
 * Warms up the provided SLM models by sending a single, short prompt.
 * This forces the Ollama backend to load the model into memory, reducing latency on subsequent requests.
 * 
 * @param client - The Ollama client instance (defaults to the global imported ollama instance).
 * @returns A promise that resolves when the warmup chats are dispatched (or fail gracefully).
 * 
 * @example
 * // Warms up models configured in SLM_BRAIN_MODEL and SLM_GATE_MODEL
 * await warmup();
 */
export async function warmup(client = ollama): Promise<void> {
  const modelsToWarm = new Set([CONFIG.SLM_BRAIN_MODEL, CONFIG.SLM_GATE_MODEL]);
  
  try {
    const listResponse = await client.list();
    const availableModels = listResponse.models || [];
    
    for (const model of modelsToWarm) {
      if (!availableModels.some(m => m.name === model || m.model === model)) {
        console.warn(`not pulled — run ollama pull ${model}`);
      } else {
        try {
          await client.chat({
            model: model,
            messages: [{ role: 'user', content: 'hi' }],
            options: { num_predict: 1 }
          });
        } catch (e) {
          // Ignore error during warmup chat
        }
      }
    }
  } catch (err) {
    log.warn('models', 'Failed to connect to Ollama for warmup', { error: err });
  }
}

/**
 * Fetches the footprint (size in bytes) of specific models from the Ollama backend.
 * 
 * @param models - An array of model strings to check (e.g., ['qwen3:14b', 'qwen3:1.7b']).
 * @param client - The Ollama client instance (defaults to the global imported ollama instance).
 * @returns A promise that resolves to an object mapping each model name to its size in bytes.
 * 
 * @example
 * const sizes = await getModelsFootprint(['qwen3:14b']);
 * console.log(`Size: ${sizes['qwen3:14b']} bytes`);
 */
export async function getModelsFootprint(models: string[], client = ollama): Promise<{ [key: string]: number }> {
  const result: { [key: string]: number } = {};
  try {
    const listResponse = await client.list();
    const availableModels = listResponse.models || [];
    
    for (const model of models) {
      const found = availableModels.find(m => m.name === model || m.model === model);
      if (found && found.size) {
        result[model] = found.size;
      }
    }
  } catch (err) {
    // Ignore error
  }
  return result;
}

/**
 * Prints the loaded size of each model in SLM_PIN_COEXIST, as `ollama ps` reports it, and returns their total in
 * bytes. A listed model that is not loaded is reported as such and counts nothing.
 */
async function reportCoexisting(client: typeof ollama): Promise<number> {
  if (CONFIG.SLM_PIN_COEXIST.length === 0) return 0;
  const running = (await client.ps()).models;
  let totalBytes = 0;
  for (const model of CONFIG.SLM_PIN_COEXIST) {
    const found = running.find(m => sameModel(m.name, model));
    if (found) {
      console.log(`- ${model} (SLM_PIN_COEXIST): ${(found.size / (1024 * 1024 * 1024)).toFixed(2)} GB loaded`);
      totalBytes += found.size;
    } else {
      console.log(`- ${model} (SLM_PIN_COEXIST): not loaded`);
    }
  }
  return totalBytes;
}

/**
 * Generates and prints a detailed footprint report of the configured SLM models.
 * Used primarily for diagnostic purposes to ensure the user's models fit within their RAM budget.
 * 
 * @param client - The Ollama client instance.
 * @throws {Error} If the Ollama backend is completely unreachable.
 * 
 * @example
 * await footprintReport();
 * // Outputs:
 * // === SLM Footprint Report ===
 * // - qwen3:14b: 8.50 GB
 * // - qwen3:1.7b: 1.10 GB
 * // Total footprint: 9.60 GB
 * // Current RAM preset: custom
 * // 
 * // --- Recommendations (24GB RAM Detected) ---
 * // * Dedicated AI Node:   ram-24 (Max capacity)
 * // * Primary Workhorse:   ram-16 (Leaves headroom for apps)
 * // -----------------------------------------------
 */
export async function footprintReport(client = ollama): Promise<void> {
  console.log(`\n=== SLM Footprint Report ===`);
  const modelsToCheck = new Set([CONFIG.SLM_BRAIN_MODEL, CONFIG.SLM_GATE_MODEL]);
  let totalBytes = 0;
  
  try {
    const listResponse = await client.list();
    const availableModels = listResponse.models || [];
    
    for (const model of modelsToCheck) {
      const found = availableModels.find(m => m.name === model || m.model === model);
      if (found && found.size) {
        const sizeGB = (found.size / (1024 * 1024 * 1024)).toFixed(2);
        console.log(`- ${model}: ${sizeGB} GB`);
        totalBytes += found.size;
      } else {
        console.log(`- ${model}: not pulled — run ollama pull ${model}`);
      }
    }
    
    const totalGB = (totalBytes / (1024 * 1024 * 1024)).toFixed(2);
    console.log(`Total footprint: ${totalGB} GB`);
    const coexistBytes = await reportCoexisting(client);
    console.log(`Current RAM preset: ${CONFIG.RAM_PRESET}`);

    try {
      const hw = detectHardware();
      const workhorseRamGB = Math.max(MIN_RAM_GB, hw.totalRamGB - 8);
      const withCoexistGB = (totalBytes + coexistBytes) / (1024 * 1024 * 1024);
      if (CONFIG.SLM_PIN_COEXIST.length > 0 && withCoexistGB > workhorseRamGB) {
        console.log(`\nWarning: the brain, the gate and the SLM_PIN_COEXIST models come to ${withCoexistGB.toFixed(2)} GB, more than the ${workhorseRamGB} GB this report leaves for models (${hw.totalRamGB} GB detected, less room for your other apps).`);
        console.log(`When slm-gate's next call loads one of its models, Ollama itself may evict the coexisting model to make room. SLM_PIN_COEXIST only stops slm-gate's pinning from unloading it; pinning cannot prevent Ollama's own eviction. Choose smaller models or a lower NUM_CTX.`);
      }
      const dedicatedPreset = recommendPreset(hw.totalRamGB);
      const workhorsePreset = recommendPreset(workhorseRamGB);

      const dedicatedModels = modelsForRam(hw.totalRamGB);
      const workhorseModels = modelsForRam(workhorseRamGB);

      console.log(`\n--- Recommendations (${hw.totalRamGB}GB RAM Detected) ---\n`);
      
      console.log(`OPTION A: Dedicated AI Node (Preset: ${dedicatedPreset})`);
      console.log(`- Recommended Models: ${dedicatedModels.brain} (Brain) + ${dedicatedModels.gate} (Gate)`);
      console.log(`- Target Workload: Machines where SLM-Gate is the primary running application.`);
      console.log(`- Note: This maximizes AI capabilities but leaves minimal RAM for other heavy applications.\n`);

      console.log(`OPTION B: Primary Workhorse (Preset: ${workhorsePreset})`);
      console.log(`- Recommended Models: ${workhorseModels.brain} (Brain) + ${workhorseModels.gate} (Gate)`);
      console.log(`- Target Workload: Daily driver machines running browsers, IDEs, or databases simultaneously.`);
      console.log(`- Note: If you choose to run Option A's larger models on a workhorse machine, you MUST actively free up system RAM before starting. Otherwise, the OS will swap heavily, causing severe UI lag and slow token generation.`);
      console.log(`-----------------------------------------------`);
    } catch {
      // In case hardware detection fails gracefully
    }
  } catch (err) {
    throw new Error('Could not fetch model sizes. Is Ollama running?');
  }
}
