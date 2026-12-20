/**
 * @fileoverview A toolbox that stops is started again on the next request: the call it was running fails, the calls
 * after it work, and calls that arrive together share one new start. End to end, with the real gate and the generic
 * fake toolbox.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startGateSession, type GateSession } from './gate-session.js';

let session: GateSession;
let pidFile: string;
const starts = () => fs.readFileSync(pidFile, 'utf8').trim().split('\n').length;
const textOf = (result: Record<string, unknown>) => (result.content as { type: string; text: string }[])[0]?.text;

beforeAll(async () => {
  pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-restart-')), 'pids');
  session = await startGateSession({ downstreamEnv: { FAKE_DOWNSTREAM_PID_FILE: pidFile } });
}, 60_000);
afterAll(async () => {
  await session?.close();
});

describe('a toolbox that stops', () => {
  it('fails the call it was running, then is started again for the next one', async () => {
    expect(starts()).toBe(1);
    await expect(session.client.callTool({ name: 'crash', arguments: {} })).rejects.toThrow();
    expect(textOf(await session.client.callTool({ name: 'say', arguments: { text: 'back again' } }))).toBe('back again');
    expect(starts()).toBe(2);
    const names = (await session.client.listTools()).tools.map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining(['say', 'expand_elision', 'ask_elision']));
  }, 30_000);

  it('is started once for calls that arrive together', async () => {
    await expect(session.client.callTool({ name: 'crash', arguments: {} })).rejects.toThrow();
    const results = await Promise.all(['one', 'two', 'three'].map(text => session.client.callTool({ name: 'say', arguments: { text } })));
    expect(results.map(textOf)).toEqual(['one', 'two', 'three']);
    expect(starts()).toBe(3);
  }, 30_000);
});
