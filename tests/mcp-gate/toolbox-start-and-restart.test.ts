/**
 * @fileoverview The toolbox's start and restart, end to end with the real gate and the generic fake toolbox:
 * - a toolbox stuck at start-up stops the gate within DOWNSTREAM_CONNECT_TIMEOUT_MS, with a message that says why
 *   and what to do, instead of holding the editor's handshake until the editor gives up;
 * - a toolbox that restarted hears the editor's log level again, and the editor is told to list the tools again.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LoggingMessageNotificationSchema, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { startGateSession, type GateSession } from './gate-session.js';

describe('a toolbox stuck at start-up', () => {
  it('stops the gate within DOWNSTREAM_CONNECT_TIMEOUT_MS, saying why and what to do, and leaves no toolbox running', async () => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-stuck-')), 'pids');
    let stderr = '';
    const started = Date.now();
    await expect(startGateSession({
      env: { DOWNSTREAM_CONNECT_TIMEOUT_MS: '1500' },
      downstreamEnv: { FAKE_DOWNSTREAM_SILENT: 'on', FAKE_DOWNSTREAM_PID_FILE: pidFile },
      onStderr: text => { stderr += text; },
    })).rejects.toThrow();
    // The SDK's own limit is 60 s; the editor gives up after about 30 s.
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(stderr).toMatch(/did not finish starting within 1\.5 s \(DOWNSTREAM_CONNECT_TIMEOUT_MS\)/);
    expect(stderr).toMatch(/Fix: start the toolbox once by hand/);
    // The stuck toolbox ignores its closed input; the gate stops it before it stops itself.
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      expect(alive()).toBe(false);
    } finally {
      if (alive()) process.kill(pid, 'SIGKILL');
    }
  }, 30_000);
});

describe('a toolbox that restarted', () => {
  let session: GateSession;
  const logged: string[] = [];
  let toolListChanges = 0;

  beforeAll(async () => {
    session = await startGateSession({
      downstreamEnv: { FAKE_DOWNSTREAM_LOGGING: 'on', FAKE_DOWNSTREAM_LIST_CHANGED: 'on' },
    });
    session.client.setNotificationHandler(LoggingMessageNotificationSchema, notification => {
      logged.push(notification.params.level);
    });
    session.client.setNotificationHandler(ToolListChangedNotificationSchema, () => { toolListChanges++; });
  }, 60_000);
  afterAll(async () => {
    await session?.close();
  });

  it('hears the editor\'s log level again, and the editor is told to list the tools again', async () => {
    await session.client.setLoggingLevel('error');
    await session.client.callTool({ name: 'log', arguments: {} });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(logged).toEqual(['error']);

    await expect(session.client.callTool({ name: 'crash', arguments: {} })).rejects.toThrow();
    logged.length = 0;
    await session.client.callTool({ name: 'log', arguments: {} });
    await new Promise(resolve => setTimeout(resolve, 200));
    // A new toolbox process starts at its own default level (debug): without the level sent again, all three arrive.
    expect(logged).toEqual(['error']);
    expect(toolListChanges).toBe(1);
  }, 30_000);
});
