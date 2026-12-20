/**
 * @fileoverview The toolbox's prompts and resources reach the editor through the gate only with
 * DOWNSTREAM_PROMPTS_AND_RESOURCES=on: requests and answers unchanged, never conditioned or recorded, and the toolbox's
 * change notices passed on. Off (the default), the gate offers neither. End to end, with the real gate and the generic
 * fake toolbox.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { startGateSession, type GateSession } from './gate-session.js';

let session: GateSession | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

const until = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !check()) await new Promise(resolve => setTimeout(resolve, 50));
  return check();
};

/** Event rows in the session's own ledger (none when nothing was written yet). */
function eventRows(home: string): number {
  const ledger = path.join(home, 'output', 'ledger.sqlite');
  if (!fs.existsSync(ledger)) return 0;
  const db = new Database(ledger, { readonly: true });
  try {
    return (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
  } finally {
    db.close();
  }
}

describe('prompts and resources', () => {
  it('are not offered by default, even when the toolbox has them', async () => {
    session = await startGateSession({ downstreamEnv: { FAKE_DOWNSTREAM_PROMPTS: 'on' } });
    const capabilities = session.client.getServerCapabilities();
    expect(capabilities?.prompts).toBeUndefined();
    expect(capabilities?.resources).toBeUndefined();
    await expect(session.client.listPrompts()).rejects.toThrow();
  }, 60_000);

  it('are not offered when the toolbox has none, whatever the setting', async () => {
    session = await startGateSession({ env: { DOWNSTREAM_PROMPTS_AND_RESOURCES: 'on' } });
    const capabilities = session.client.getServerCapabilities();
    expect(capabilities?.prompts).toBeUndefined();
    expect(capabilities?.resources).toBeUndefined();
  }, 60_000);

  it('pass through unchanged when on, with no ledger row, and their change notices reach the editor', async () => {
    session = await startGateSession({ env: { DOWNSTREAM_PROMPTS_AND_RESOURCES: 'on' }, downstreamEnv: { FAKE_DOWNSTREAM_PROMPTS: 'on' } });
    const { client } = session;
    expect(client.getServerCapabilities()?.prompts).toEqual({ listChanged: true });
    expect(client.getServerCapabilities()?.resources).toEqual({ subscribe: true, listChanged: true });

    expect(await client.listPrompts()).toEqual({
      prompts: [{ name: 'greet', description: 'Greets someone.', arguments: [{ name: 'who', description: 'Whom to greet.', required: true }] }],
      _meta: { from: 'fake-downstream' },
    });
    expect(await client.getPrompt({ name: 'greet', arguments: { who: 'Sam' } })).toEqual({
      description: 'A greeting.',
      messages: [{ role: 'user', content: { type: 'text', text: 'Say hello to Sam.' } }],
    });
    expect(await client.listResources()).toEqual({ resources: [{ uri: 'note://readme', name: 'readme', mimeType: 'text/plain' }] });
    expect(await client.listResourceTemplates()).toEqual({ resourceTemplates: [{ uriTemplate: 'note://{name}', name: 'note' }] });
    expect(await client.readResource({ uri: 'note://readme' })).toEqual({
      contents: [{ uri: 'note://readme', mimeType: 'text/plain', text: 'the note at note://readme' }],
    });
    await client.subscribeResource({ uri: 'note://readme' });
    await client.unsubscribeResource({ uri: 'note://readme' });
    // Prompts and resources are the person's own picks, not tool output: nothing is conditioned or recorded.
    expect(eventRows(session.home)).toBe(0);

    const heard: string[] = [];
    client.setNotificationHandler(PromptListChangedNotificationSchema, notification => { heard.push(notification.method); });
    client.setNotificationHandler(ResourceListChangedNotificationSchema, notification => { heard.push(notification.method); });
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, notification => { heard.push(`${notification.method} ${notification.params.uri}`); });
    await client.callTool({ name: 'announce_changes', arguments: {} });
    expect(await until(() => heard.length === 3)).toBe(true);
    expect(heard.sort()).toEqual([
      'notifications/prompts/list_changed',
      'notifications/resources/list_changed',
      'notifications/resources/updated note://readme',
    ]);
  }, 60_000);
});
