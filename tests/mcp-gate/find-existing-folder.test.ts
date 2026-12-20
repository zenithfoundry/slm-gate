/**
 * @fileoverview find_existing (REPO_INDEX=on) searches the workspace folder the editor lists with roots/list, as
 * standard editors report it (they send no root in initialize). Only find_existing uses that folder: conditioning goes
 * on without it, so what conditioning adds and records is unchanged. End to end, with the real gate and the generic
 * fake toolbox.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startGateSession, type GateSession } from './gate-session.js';

let session: GateSession;
let project: string;
const textOf = (result: Record<string, unknown>) => (result.content as { type: string; text: string }[])[0]?.text;

beforeAll(async () => {
  // A small project that is not a git checkout: the repository index walks it.
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-project-'));
  fs.mkdirSync(path.join(project, 'src'));
  fs.writeFileSync(path.join(project, 'src', 'widgets.ts'), 'export function makeWidget(size: number): number {\n  return size * 2;\n}\n');
  session = await startGateSession({ env: { REPO_INDEX: 'on' }, editor: { capabilities: { roots: { listChanged: true } } } });
  session.client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(project).href, name: 'project' }] }));
}, 60_000);
afterAll(async () => {
  await session?.close();
  fs.rmSync(project, { recursive: true, force: true });
});

describe("find_existing and the editor's workspace folder", () => {
  it('searches the folder the editor lists', async () => {
    const text = textOf(await session.client.callTool({ name: 'find_existing', arguments: { query: 'make widget' } }));
    expect(text).toContain('makeWidget');
    expect(text).toContain(path.join('src', 'widgets.ts'));
  }, 30_000);

  it('keeps the folder out of conditioning: a large result gets no workspace context', async () => {
    const text = textOf(await session.client.callTool({ name: 'search_files', arguments: { lines: 200 } }));
    expect(text).not.toContain('# Environment Context');
  }, 60_000);
});
