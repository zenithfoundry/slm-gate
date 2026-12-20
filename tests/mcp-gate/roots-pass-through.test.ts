/**
 * @fileoverview Roots pass-through: a toolbox behind the MCP gate learns which folders the editor has open, exactly
 * as a toolbox connected to the editor directly would. End to end, with the real gate as a child process and the
 * generic fake toolbox; the editor is a test client that declares (or not) `roots`.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import { CancelledNotificationSchema, ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { startGateSession, type GateSession } from './gate-session.js';
import { downstreamCapabilities } from '../../src/mcp-gate/server.js';

const FOLDERS = [{ uri: 'file:///work/project-a', name: 'project-a' }, { uri: 'file:///work/project-b' }];

/** What the toolbox reports about its client: the declared capabilities, its roots and the notifications it got. */
async function clientView(session: GateSession): Promise<{ capabilities: Record<string, unknown>; roots: unknown; notifications: string[] }> {
  const result = await session.client.callTool({ name: 'client_view', arguments: {} });
  const text = (result.content as { type: string; text: string }[]).find(block => block.type === 'text')?.text ?? '{}';
  return JSON.parse(text);
}

const until = async (check: () => Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return false;
};

let session: GateSession | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

describe('roots pass-through, end to end', () => {
  it('declares no roots to the toolbox when the editor has none', async () => {
    session = await startGateSession();
    const view = await clientView(session);
    expect(view.capabilities).toEqual({});
    expect(view.roots).toBeNull();
  }, 60_000);

  it("answers the toolbox's roots/list with the editor's folders, unchanged", async () => {
    session = await startGateSession({ editor: { capabilities: { roots: { listChanged: true } } } });
    session.client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: FOLDERS }));
    const view = await clientView(session);
    expect(view.capabilities).toEqual({ roots: { listChanged: true } });
    expect(view.roots).toEqual(FOLDERS);
  }, 60_000);

  it('sends the editor no cancel for a roots/list it has answered, even after the time limit', async () => {
    session = await startGateSession({ editor: { capabilities: { roots: {} } } });
    session.client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: FOLDERS }));
    const cancelled: unknown[] = [];
    session.client.setNotificationHandler(CancelledNotificationSchema, notification => { cancelled.push(notification.params); });
    expect((await clientView(session)).roots).toEqual(FOLDERS);
    // The gate's limit for the editor's answer is 10 s (ROOTS_TIMEOUT_MS in server.ts).
    await new Promise(resolve => setTimeout(resolve, 10_500));
    expect(cancelled).toEqual([]);
  }, 60_000);

  it('passes the editor\'s notifications/roots/list_changed on to the toolbox', async () => {
    session = await startGateSession({ editor: { capabilities: { roots: { listChanged: true } } } });
    session.client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: FOLDERS }));
    await session.client.sendRootsListChanged();
    const current = session;
    expect(await until(async () => (await clientView(current)).notifications.includes('notifications/roots/list_changed'))).toBe(true);
  }, 60_000);

  it('gives the toolbox an empty list, within the time limit, when the editor does not answer', async () => {
    session = await startGateSession({ editor: { capabilities: { roots: {} } } });
    // An editor that never answers roots/list.
    session.client.setRequestHandler(ListRootsRequestSchema, () => new Promise(() => {}));
    const started = Date.now();
    const view = await clientView(session);
    expect(view.capabilities).toEqual({ roots: {} });
    expect(view.roots).toEqual([]);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);
});

describe('what the gate declares to the toolbox', () => {
  const editor = { roots: { listChanged: true }, sampling: {}, experimental: { x: {} } };

  it('only the editor\'s roots, as declared, for a toolbox started as a command', () => {
    expect(downstreamCapabilities({ editor, http: false, httpRoots: false, httpElicitation: false })).toEqual({ roots: { listChanged: true } });
    expect(downstreamCapabilities({ editor: { roots: {} }, http: false, httpRoots: false, httpElicitation: false })).toEqual({ roots: {} });
    expect(downstreamCapabilities({ editor: {}, http: false, httpRoots: false, httpElicitation: false })).toEqual({});
    expect(downstreamCapabilities({ http: false, httpRoots: false, httpElicitation: false })).toEqual({});
  });

  it('no roots for a toolbox reached over HTTP unless DOWNSTREAM_HTTP_ROOTS is on', () => {
    expect(downstreamCapabilities({ editor, http: true, httpRoots: false, httpElicitation: false })).toEqual({});
    expect(downstreamCapabilities({ editor, http: true, httpRoots: true, httpElicitation: false })).toEqual({ roots: { listChanged: true } });
  });
});
