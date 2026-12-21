/**
 * @fileoverview Progress pass-through: the editor's progress token reaches the toolbox unchanged, the toolbox's progress
 * reaches the editor (the last notice too, sent right before the result), and progress keeps a long call alive past
 * the gate's time limit for toolbox calls (DOWNSTREAM_TIMEOUT_MS), as `resetTimeoutOnProgress` always meant.
 * End to end, with the real gate as a child process and the generic fake toolbox.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { CallToolResultSchema, type Progress } from '@modelcontextprotocol/sdk/types.js';
import { startGateSession, type GateSession } from './gate-session.js';

let session: GateSession;
beforeAll(async () => {
  session = await startGateSession({ env: { DOWNSTREAM_TIMEOUT_MS: '1000' } });
}, 60_000);
afterAll(async () => {
  await session?.close();
});

const textOf = (result: Record<string, unknown>) =>
  (result.content as { type: string; text: string }[]).find(block => block.type === 'text')?.text ?? '';

describe('progress pass-through, end to end', () => {
  it("passes the toolbox's progress to the editor, in order", async () => {
    const seen: Progress[] = [];
    const result = await session.client.callTool({ name: 'progress', arguments: { steps: 3 } }, CallToolResultSchema, { onprogress: progress => seen.push(progress) });
    expect(textOf(result)).toMatch(/^done; progress token: /);
    expect(seen).toEqual([1, 2, 3].map(step => ({ progress: step, total: 3, message: `step ${step}` })));
  }, 30_000);

  it('asks the toolbox for no progress when the editor asked for none', async () => {
    expect(textOf(await session.client.callTool({ name: 'progress', arguments: { steps: 1 } }))).toBe('done; no progress token');
  }, 30_000);

  it('keeps a call that reports progress alive past the time limit', async () => {
    // 4 steps 600 ms apart: 2.4 s in all, over the 1 s limit, never 1 s without a sign of life.
    const result = await session.client.callTool({ name: 'progress', arguments: { steps: 4, everyMs: 600 } }, CallToolResultSchema, { onprogress: () => {} });
    expect(textOf(result)).toMatch(/^done; progress token: /);
  }, 30_000);

  it("passes the editor's own progress token to the toolbox, unchanged", async () => {
    const result = await session.client.callTool({ name: 'progress', arguments: { steps: 0 }, _meta: { progressToken: 'editor-token-1' } });
    expect(textOf(result)).toBe('done; progress token: "editor-token-1"');
  }, 30_000);
});
