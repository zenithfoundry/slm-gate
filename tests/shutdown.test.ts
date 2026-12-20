/**
 * @fileoverview The shutdown sequence both daemons share: stop accepting, let in-flight work finish within a
 * bound, write the ledger rows a lock kept out, flush Langfuse, close the ledger, exit; and never exit before an
 * in-flight request that finishes in time.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.unstable_mockModule('../src/ledger/db.js', () => ({ closeDb: jest.fn() }));
jest.unstable_mockModule('../src/ledger/events.js', () => ({ flushQueuedEvents: jest.fn() }));

const { closeDb } = await import('../src/ledger/db.js');
const { flushQueuedEvents } = await import('../src/ledger/events.js');
const { beginRequest } = await import('../src/models/busy.js');
const { createShutdown, installShutdown } = await import('../src/shutdown.js');

const steps: string[] = [];
const sequence = (graceMs: number) => createShutdown({
  scope: 'test',
  graceMs,
  stopAccepting: () => { steps.push('stop'); },
  drainLangfuse: async () => { steps.push('drain'); },
  exit: code => { steps.push(`exit ${code}`); },
});

beforeEach(() => {
  steps.length = 0;
  (closeDb as jest.Mock).mockImplementation(() => { steps.push('closeDb'); });
  (flushQueuedEvents as jest.Mock).mockImplementation(() => { steps.push('rows'); });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

describe('createShutdown', () => {
  it('stops accepting first, waits for a request that finishes in time, then writes queued rows, drains, closes the ledger and exits 0', async () => {
    const done = beginRequest();
    setTimeout(() => { steps.push('request done'); done(); }, 50);
    await sequence(5_000)('SIGTERM');
    expect(steps).toEqual(['stop', 'request done', 'rows', 'drain', 'closeDb', 'exit 0']);
  });

  it('exits anyway once the grace period is over, still draining and closing', async () => {
    const done = beginRequest();
    try {
      await sequence(50)('SIGINT');
      expect(steps).toEqual(['stop', 'rows', 'drain', 'closeDb', 'exit 0']);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[test] in-flight work did not finish in time'));
    } finally {
      done();
    }
  });

  it('runs once: a second signal while the first is in progress is ignored', async () => {
    const shutdown = sequence(5_000);
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);
    expect(steps.filter(step => step === 'exit 0')).toHaveLength(1);
  });

  it('closes the toolbox alongside the drain, once in-flight work is done', async () => {
    const done = beginRequest();
    setTimeout(() => { steps.push('request done'); done(); }, 50);
    // Each waits for the other: run one after the other, they would never finish.
    let drainStarted: () => void = () => {};
    const drainStartedOnce = new Promise<void>(resolve => { drainStarted = resolve; });
    let toolboxClosed: () => void = () => {};
    const toolboxClosedOnce = new Promise<void>(resolve => { toolboxClosed = resolve; });
    const shutdown = createShutdown({
      scope: 'test',
      graceMs: 5_000,
      stopAccepting: () => { steps.push('stop'); },
      drainLangfuse: async () => { steps.push('drain started'); drainStarted(); await toolboxClosedOnce; steps.push('drained'); },
      closeDownstream: async () => { await drainStartedOnce; steps.push('toolbox closed'); toolboxClosed(); },
      exit: code => { steps.push(`exit ${code}`); },
    });
    await shutdown('SIGTERM');
    expect(steps).toEqual(['stop', 'request done', 'rows', 'drain started', 'toolbox closed', 'drained', 'closeDb', 'exit 0']);
  });

  it('still drains, closes the ledger and exits when closing the toolbox fails', async () => {
    const shutdown = createShutdown({
      scope: 'test',
      graceMs: 50,
      stopAccepting: () => {},
      drainLangfuse: async () => { steps.push('drain'); },
      closeDownstream: async () => { throw new Error('already gone'); },
      exit: code => { steps.push(`exit ${code}`); },
    });
    await shutdown('SIGTERM');
    expect(steps).toEqual(['rows', 'drain', 'closeDb', 'exit 0']);
  });

  it('still exits when a step throws', async () => {
    const shutdown = createShutdown({
      scope: 'test',
      graceMs: 50,
      stopAccepting: () => { throw new Error('socket already gone'); },
      drainLangfuse: async () => { steps.push('drain'); },
      exit: code => { steps.push(`exit ${code}`); },
    });
    await shutdown('SIGTERM');
    expect(steps).toEqual(['exit 0']);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('shutdown step failed'));
  });
});

describe('installShutdown', () => {
  it('keeps handling signals: a second SIGTERM during shutdown is ignored, not left to kill the process', async () => {
    const before = { SIGTERM: process.listeners('SIGTERM'), SIGINT: process.listeners('SIGINT') };
    let drained: () => void = () => {};
    installShutdown({
      scope: 'test',
      graceMs: 50,
      stopAccepting: () => {},
      drainLangfuse: () => new Promise<void>(resolve => { drained = resolve; }),
      exit: code => { steps.push(`exit ${code}`); },
    });
    try {
      process.emit('SIGTERM');
      // Still listening: without a handler, Node's default for the second signal ends the process mid-drain.
      expect(process.listenerCount('SIGTERM')).toBe(before.SIGTERM.length + 1);
      process.emit('SIGTERM');
      await new Promise(resolve => setTimeout(resolve, 100));
      drained();
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(steps.filter(step => step === 'exit 0')).toHaveLength(1);
    } finally {
      for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        for (const listener of process.listeners(signal)) if (!before[signal].includes(listener)) process.removeListener(signal, listener);
      }
    }
  });
});
