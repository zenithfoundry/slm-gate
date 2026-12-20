/**
 * The orderly stop both daemons share. On SIGTERM or SIGINT: stop taking new work, give what is in flight a
 * bounded time to finish (a model reply streams to its end, a tool call completes), make the last try for ledger
 * rows a lock kept out, ship the Langfuse queue within its own budget, close the ledger, exit. A second signal is
 * ignored: the first is in charge.
 */
import { closeDb } from './ledger/db.js';
import { flushQueuedEvents } from './ledger/events.js';
import { log } from './log.js';
import { whenIdle } from './models/busy.js';

/** How long in-flight work may take to finish before the process exits anyway. */
const IN_FLIGHT_GRACE_MS = 10_000;

export interface ShutdownSteps {
  /** Log scope, e.g. 'llm-gate'. */
  scope: string;
  /** Refuse new work: close the listening sockets; nothing for a stdio server, whose input is already closed. */
  stopAccepting: () => void | Promise<void>;
  /** Ship the Langfuse queue, bounded by its own deadline (src/ledger/flush-lifecycle.ts). */
  drainLangfuse: () => Promise<void>;
  /** The MCP gate: close the toolbox it started, alongside the drain, once in-flight work is done. */
  closeDownstream?: () => Promise<void>;
  /** Tests: a shorter grace and no real exit. */
  graceMs?: number;
  exit?: (code: number) => void;
}

/** The shutdown sequence as one function; `installShutdown` wires it to the signals. */
export function createShutdown(steps: ShutdownSteps): (signal: string) => Promise<void> {
  const grace = steps.graceMs ?? IN_FLIGHT_GRACE_MS;
  const exit = steps.exit ?? ((code: number) => process.exit(code));
  let started = false;
  return async (signal: string) => {
    if (started) return;
    started = true;
    log.info(steps.scope, 'shutting down', { signal });
    try {
      await steps.stopAccepting();
      const finished = await Promise.race([
        whenIdle().then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), grace).unref()),
      ]);
      if (!finished) log.warn(steps.scope, 'in-flight work did not finish in time; exiting anyway', { grace_ms: grace });
      // Before the drain, so the Langfuse copies of these rows ship with it. One short try: written, or dropped with a warning.
      flushQueuedEvents();
      // A toolbox left running would outlive the gate; closing it (stdin, then SIGTERM, then SIGKILL) is bounded.
      const closing = steps.closeDownstream?.().catch(err => log.warn(steps.scope, 'could not close the toolbox', { error: err }));
      await Promise.all([steps.drainLangfuse(), closing]);
      closeDb();
    } catch (err) {
      log.error(steps.scope, 'shutdown step failed', { error: err });
    }
    exit(0);
  };
}

/**
 * Runs the sequence on SIGINT and SIGTERM. The handlers stay: a one-time handler leaves a second signal to Node's
 * default, which kills the process at once, mid-drain (createShutdown ignores the repeat instead).
 */
export function installShutdown(steps: ShutdownSteps): void {
  const shutdown = createShutdown(steps);
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
