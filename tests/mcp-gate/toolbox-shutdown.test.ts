/**
 * @fileoverview When the gate shuts down, it closes the toolbox it started, even one that would keep running after its
 * input closes. End to end, with the real gate and the generic fake toolbox.
 */
import { afterAll, describe, expect, it } from '@jest/globals';
import type { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startGateSession, type GateSession } from './gate-session.js';

let session: GateSession | undefined;
let toolboxPid: number | undefined;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
afterAll(async () => {
  // A toolbox the gate failed to close must not outlive the test run.
  if (toolboxPid !== undefined && alive(toolboxPid)) process.kill(toolboxPid, 'SIGKILL');
  await session?.close();
});

describe('shutting the gate down', () => {
  it('closes a toolbox that would otherwise keep running', async () => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-shutdown-')), 'pids');
    session = await startGateSession({ downstreamEnv: { FAKE_DOWNSTREAM_PID_FILE: pidFile, FAKE_DOWNSTREAM_LINGER: 'on' } });
    toolboxPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    const gatePid = (session.client.transport as StdioClientTransport).pid;
    expect(gatePid).toEqual(expect.any(Number));
    expect(alive(toolboxPid)).toBe(true);

    process.kill(gatePid!, 'SIGTERM');
    const end = Date.now() + 15_000;
    while (alive(toolboxPid) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 100));
    expect(alive(toolboxPid)).toBe(false);
  }, 30_000);
});
