/**
 * @fileoverview Tool list pass-through: a toolbox that lists its tools in pages shows every page to the editor (the
 * cursor, nextCursor and _meta unchanged), the gate's own tools are added once, and a toolbox's
 * notifications/tools/list_changed reaches the editor. End to end, with the real gate and the generic fake toolbox.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { startGateSession, type GateSession } from './gate-session.js';

const GATE_TOOLS = ['expand_elision', 'ask_elision'];

/** Every tool name the editor sees, following the pages, and the first page as it came. */
async function listEverything(session: GateSession) {
  const first = await session.client.listTools();
  const names = first.tools.map(tool => tool.name);
  let cursor = first.nextCursor;
  while (cursor !== undefined) {
    const page = await session.client.listTools({ cursor });
    names.push(...page.tools.map(tool => tool.name));
    cursor = page.nextCursor;
  }
  return { first, names };
}

describe('tool list pass-through, end to end', () => {
  describe('a toolbox that pages its list and says when it changes', () => {
    let session: GateSession;
    beforeAll(async () => {
      session = await startGateSession({ downstreamEnv: { FAKE_DOWNSTREAM_PAGE_SIZE: '4', FAKE_DOWNSTREAM_LIST_CHANGED: 'on' } });
    }, 60_000);
    afterAll(async () => {
      await session?.close();
    });

    it("shows every page, with the toolbox's cursor and _meta, and the gate's own tools once", async () => {
      const { first, names } = await listEverything(session);
      expect(first.nextCursor).toBe('4');
      expect(first._meta).toEqual({ page: '0' });
      expect(names).toEqual(expect.arrayContaining(['say', 'progress', 'add_tool', ...GATE_TOOLS]));
      expect(names.length).toBe(new Set(names).size);
    }, 30_000);

    it('names the tools of every page in its instructions', () => {
      expect(session.client.getInstructions()).toContain('add_tool');
    });

    it("passes the toolbox's notifications/tools/list_changed to the editor", async () => {
      expect(session.client.getServerCapabilities()?.tools).toEqual({ listChanged: true });
      const changed = new Promise<void>(resolve => session.client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
      await session.client.callTool({ name: 'add_tool', arguments: {} });
      await changed;
      expect((await listEverything(session)).names).toContain('added');
    }, 30_000);
  });

  describe("a toolbox with tools named like the gate's own (REPO_INDEX off)", () => {
    let session: GateSession;
    beforeAll(async () => {
      session = await startGateSession({ downstreamEnv: { FAKE_DOWNSTREAM_CLASHING: 'on' } });
    }, 60_000);
    afterAll(async () => {
      await session?.close();
    });

    it("lists each name once: the gate's expand_elision, and the toolbox's find_existing, which answers", async () => {
      const names = (await session.client.listTools()).tools.map(tool => tool.name);
      expect(names.filter(name => name === 'expand_elision')).toHaveLength(1);
      expect(names.filter(name => name === 'find_existing')).toHaveLength(1);
      const result = await session.client.callTool({ name: 'find_existing', arguments: { query: 'anything' } });
      expect((result.content as { type: string; text: string }[])[0].text).toBe("the toolbox's own find_existing");
    }, 30_000);
  });

  describe('a toolbox with one page that never says its list changed', () => {
    let session: GateSession;
    beforeAll(async () => {
      session = await startGateSession();
    }, 60_000);
    afterAll(async () => {
      await session?.close();
    });

    it('declares no list changes to the editor, and lists everything on one page', async () => {
      expect(session.client.getServerCapabilities()?.tools).toEqual({});
      const first = await session.client.listTools();
      expect(first.nextCursor).toBeUndefined();
      expect(first.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['say', 'progress', ...GATE_TOOLS]));
    }, 30_000);
  });
});
