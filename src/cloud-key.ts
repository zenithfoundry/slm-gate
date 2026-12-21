/**
 * @fileoverview Where CLOUD_API_KEY may go. It is sent as a bearer key to CLOUD_BASE_URL (the resolver's cloud tier)
 * and, with SLM_PROVIDER=openai, to OLLAMA_HOST (src/models/slm.ts). Over plain http to another computer anyone on the
 * network between could read it, so both gates refuse to start with such a setting, and the places that send the key
 * never attach it to such an address. The rule is the model gate's for its own keys: keySafeAt in
 * src/utils/local-only.ts (https, or this computer).
 */
import { CONFIG, settingSource, type SettingProblem } from './config.js';
import { log } from './log.js';
import { keySafeAt } from './utils/local-only.js';

type CloudKeySettings = Pick<typeof CONFIG, 'CLOUD_API_KEY' | 'CLOUD_BASE_URL' | 'SLM_PROVIDER' | 'OLLAMA_HOST'>;

/** An address as a message may show it: scheme, host and port only, never a user name or password written into it. */
function shownAddress(address: string): string {
  return URL.canParse(address) ? new URL(address).origin : 'not a full address (it needs https:// or http://)';
}

/**
 * Why CLOUD_API_KEY would travel unencrypted, or null. Only addresses that receive the key count: CLOUD_BASE_URL
 * whenever it is set (a blank one means the provider's https default), OLLAMA_HOST only with SLM_PROVIDER=openai.
 *
 * @param settings The settings to check (CONFIG; tests pass their own)
 * @returns What is wrong, with where each setting was set, and the fix; never the key
 */
export function cloudKeyProblem(settings: CloudKeySettings = CONFIG): SettingProblem | null {
  if (!settings.CLOUD_API_KEY) return null;
  const unsafe = [
    ...(settings.CLOUD_BASE_URL && !keySafeAt(settings.CLOUD_BASE_URL)
      ? [`CLOUD_BASE_URL is ${shownAddress(settings.CLOUD_BASE_URL)} (set in ${settingSource('CLOUD_BASE_URL')})`]
      : []),
    ...(settings.SLM_PROVIDER === 'openai' && !keySafeAt(settings.OLLAMA_HOST)
      ? [`OLLAMA_HOST is ${shownAddress(settings.OLLAMA_HOST)} (set in ${settingSource('OLLAMA_HOST')}), and SLM_PROVIDER=openai sends the key there`]
      : []),
  ];
  if (unsafe.length === 0) return null;
  return {
    message: `CLOUD_API_KEY would travel unencrypted over the network, where anyone on it could read it: ${unsafe.join('; ')}. ` +
      'A key goes only over https, or to an address on this computer, so slm-gate does not start.',
    fix: 'Use an https:// address, or one on this computer (localhost, 127.0.0.1 or ::1), ' +
      `or remove CLOUD_API_KEY (set in ${settingSource('CLOUD_API_KEY')}).`,
  };
}

/**
 * The start-up check of both gates: stops this process, with the problem on stderr, when CLOUD_API_KEY would travel
 * unencrypted. Called first thing, before anything could send it.
 *
 * @param scope Log scope of the calling gate, e.g. 'mcp-gate'
 */
export function exitIfCloudKeyUnsafe(scope: string): void {
  const problem = cloudKeyProblem();
  if (!problem) return;
  log.error(scope, `${problem.message} Fix: ${problem.fix}`);
  process.exit(1);
}
