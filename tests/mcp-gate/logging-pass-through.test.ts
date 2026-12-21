/**
 * @fileoverview Logging pass-through: when the toolbox declares `logging`, the editor's logging/setLevel reaches it and
 * its notifications/message reach the editor, unchanged. When it does not, the gate declares no logging either.
 * End to end, with the real gate and the generic fake toolbox.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { LoggingMessageNotificationSchema, type LoggingMessageNotification } from '@modelcontextprotocol/sdk/types.js';
import { startGateSession, type GateSession } from './gate-session.js';

describe('logging pass-through, end to end', () => {
  describe('a toolbox that logs', () => {
    let session: GateSession;
    beforeAll(async () => {
      session = await startGateSession({ downstreamEnv: { FAKE_DOWNSTREAM_LOGGING: 'on' } });
    }, 60_000);
    afterAll(async () => {
      await session?.close();
    });

    it("sends the editor's level to the toolbox and the toolbox's messages to the editor, unchanged", async () => {
      expect(session.client.getServerCapabilities()?.logging).toEqual({});
      const messages: LoggingMessageNotification['params'][] = [];
      const two = new Promise<void>(resolve => session.client.setNotificationHandler(LoggingMessageNotificationSchema, notification => {
        messages.push(notification.params);
        if (messages.length === 2) resolve();
      }));
      await session.client.setLoggingLevel('info');
      await session.client.callTool({ name: 'log', arguments: {} });
      await two;
      expect(messages).toEqual([
        { level: 'info', logger: 'fake-downstream', data: { said: 'info' } },
        { level: 'error', logger: 'fake-downstream', data: { said: 'error' } },
      ]);
    }, 30_000);
  });

  describe('a toolbox that does not log', () => {
    let session: GateSession;
    beforeAll(async () => {
      session = await startGateSession();
    }, 60_000);
    afterAll(async () => {
      await session?.close();
    });

    it('declares no logging to the editor', () => {
      expect(session.client.getServerCapabilities()?.logging).toBeUndefined();
    });
  });
});
