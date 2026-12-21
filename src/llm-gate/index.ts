/**
 * Entry point of the model gate: opens the ledger with a short busy timeout, serves on this computer only,
 * warms the local model, pins the models and installs the Langfuse flush lifecycle.
 */
import type http from 'node:http';
import { requestListener, server } from './server.js';
import { exitIfCloudKeyUnsafe } from '../cloud-key.js';
import { listenOnThisComputer } from '../utils/local-only.js';
import { CONFIG } from '../config.js';
import { installLangfuseFlushLifecycle } from '../ledger/flush-lifecycle.js';
import { logLedgerInfo, useGateBusyTimeout } from '../ledger/index.js';
import { log } from '../log.js';
import { installShutdown } from '../shutdown.js';
import { isEntryPoint } from '../utils/entry-point.js';
import { warmUpLocalModel } from './distill.js';
import { startPinningModels } from '../models/pin.js';

/**
 * Entry point for the `llm-gate` layer.
 * 
 * Can be imported as a module (`export { server }`) for integration testing,
 * or executed directly via CLI to boot the standalone HTTP proxy server.
 */

if (isEntryPoint(import.meta.url)) {
  exitIfCloudKeyUnsafe('llm-gate');
  const sinks = ['sqlite'];
  if (CONFIG.LANGFUSE_PUBLIC_KEY && CONFIG.LANGFUSE_SECRET_KEY && CONFIG.LANGFUSE_HOST) {
    sinks.push('langfuse');
  }

  logLedgerInfo('llm-gate');
  // Ledger writes are synchronous: another process holding the write lock must not freeze every stream through
  // the gate. Wait briefly; a row that still cannot be written is retried in the background (writeEvent).
  useGateBusyTimeout();
  if (CONFIG.LLM_GATE_DISTILL) warmUpLocalModel();
  // Keep room for both models: a model loaded by anything else evicts one of ours. Loads the pair now; every
  // minute after, it only unloads strangers (never SLM_PIN_COEXIST models) while one of ours is missing, which
  // then loads on its next call. See src/models/pin.ts.
  startPinningModels();
  const langfuse = installLangfuseFlushLifecycle('llm-gate');

  // SIGTERM/SIGINT: stop listening (a reply in flight streams to its end), then flush, close the ledger, exit.
  let listening: http.Server[] = [];
  installShutdown({
    scope: 'llm-gate',
    stopAccepting: () => { for (const s of listening) { s.close(); s.closeIdleConnections(); } },
    drainLangfuse: langfuse.drainForShutdown,
  });

  listenOnThisComputer({
    handler: requestListener,
    port: CONFIG.LLM_GATE_PORT,
    onListening: () => log.info('llm-gate', `LLM Gate running on port ${CONFIG.LLM_GATE_PORT}, for programs on this computer only (pass-through: anthropic, chat-completions, responses, gemini). sinks: [${sinks.join(', ')}]`),
  }).then(servers => {
    listening = servers;
  }).catch(err => {
    log.error('llm-gate', `LLM Gate could not listen on port ${CONFIG.LLM_GATE_PORT}`, { error: err });
    process.exit(1);
  });
}

export { server };
