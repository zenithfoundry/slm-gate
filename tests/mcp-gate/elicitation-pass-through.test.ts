/**
 * @fileoverview Elicitation pass-through: a toolbox behind the MCP gate can put a question to the person in the
 * editor, and gets the answer back unchanged, as it would connected to the editor directly. End to end, with the
 * real gate as a child process and the generic fake toolbox; the editor is a test client.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import { ElicitationCompleteNotificationSchema, ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { startGateSession, type GateSession } from './gate-session.js';
import { downstreamCapabilities } from '../../src/mcp-gate/server.js';

const textOf = (result: Awaited<ReturnType<GateSession['client']['callTool']>>) =>
  (result.content as { type: string; text: string }[]).find(block => block.type === 'text')?.text ?? '';

/** The answer the toolbox received, as it reported it. */
const askThroughGate = async (session: GateSession, args: Record<string, unknown> = {}) =>
  JSON.parse(textOf(await session.client.callTool({ name: 'ask', arguments: args }))) as ElicitResult;

let session: GateSession | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

describe('elicitation pass-through, end to end', () => {
  it('declares no elicitation to the toolbox when the editor has none', async () => {
    session = await startGateSession();
    const view = JSON.parse(textOf(await session.client.callTool({ name: 'client_view', arguments: {} })));
    expect(view.capabilities).toEqual({});
  }, 60_000);

  it('passes a form question to the editor and its accept, decline and cancel answers back unchanged', async () => {
    session = await startGateSession({ editor: { capabilities: { elicitation: { form: {} } } } });
    const asked: unknown[] = [];
    const answers: ElicitResult[] = [
      { action: 'accept', content: { decision: 'approve' } },
      { action: 'decline' },
      { action: 'cancel' },
    ];
    session.client.setRequestHandler(ElicitRequestSchema, async request => {
      asked.push(request.params);
      return answers[asked.length - 1];
    });

    const view = JSON.parse(textOf(await session.client.callTool({ name: 'client_view', arguments: {} })));
    expect(view.capabilities).toEqual({ elicitation: { form: {} } });

    for (const answer of answers) {
      expect(await askThroughGate(session, { message: 'The agent wants to deploy: the tests passed.' })).toEqual(answer);
    }
    // The question reached the editor as the toolbox sent it.
    expect(asked[0]).toEqual({
      mode: 'form',
      message: 'The agent wants to deploy: the tests passed.',
      requestedSchema: {
        type: 'object',
        properties: { decision: { type: 'string', title: 'Decision', oneOf: [{ const: 'approve', title: 'Approve' }, { const: 'deny', title: 'Deny' }] } },
        required: ['decision'],
      },
    });
  }, 60_000);

  it('waits for an answer longer than the call time limit (DOWNSTREAM_TIMEOUT_MS), which still limits other calls', async () => {
    session = await startGateSession({ env: { DOWNSTREAM_TIMEOUT_MS: '1000' }, editor: { capabilities: { elicitation: {} } } });
    session.client.setRequestHandler(ElicitRequestSchema, () =>
      new Promise(resolve => setTimeout(() => resolve({ action: 'accept', content: { decision: 'deny' } }), 2500)));
    expect(await askThroughGate(session)).toEqual({ action: 'accept', content: { decision: 'deny' } });
    // No question waiting: a toolbox call past the limit still fails as before.
    await expect(session.client.callTool({ name: 'sleep', arguments: { ms: 2500 } })).rejects.toThrow(/timed out/i);
  }, 60_000);

  it('gives the toolbox the whole time limit again once the person has answered', async () => {
    session = await startGateSession({ env: { DOWNSTREAM_TIMEOUT_MS: '1000' }, editor: { capabilities: { elicitation: {} } } });
    session.client.setRequestHandler(ElicitRequestSchema, () =>
      new Promise(resolve => setTimeout(() => resolve({ action: 'accept', content: { decision: 'approve' } }), 700)));
    // Answered at about 0.7 s; the toolbox then works 0.6 s more, past the first second but within a second of the answer.
    expect(await askThroughGate(session, { afterMs: 600 })).toEqual({ action: 'accept', content: { decision: 'approve' } });
  }, 60_000);

  it('passes on a URL question and its completion notice', async () => {
    session = await startGateSession({ editor: { capabilities: { elicitation: { url: {} } } } });
    session.client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'accept' }));
    const completed: string[] = [];
    session.client.setNotificationHandler(ElicitationCompleteNotificationSchema, notification => { completed.push(notification.params.elicitationId); });
    expect(await askThroughGate(session, { mode: 'url' })).toEqual({ action: 'accept' });
    const end = Date.now() + 5000;
    while (completed.length === 0 && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 50));
    expect(completed).toEqual(['question-1']);
  }, 60_000);
});

describe('what the gate declares to the toolbox about questions', () => {
  const editor = { elicitation: { form: {}, url: {} } };

  it("the editor's elicitation modes, exactly, for a toolbox started as a command", () => {
    expect(downstreamCapabilities({ editor, http: false, httpRoots: false, httpElicitation: false })).toEqual({ elicitation: { form: {}, url: {} } });
    expect(downstreamCapabilities({ editor: { elicitation: { form: {} } }, http: false, httpRoots: false, httpElicitation: false })).toEqual({ elicitation: { form: {} } });
  });

  it('none for a toolbox reached over HTTP unless DOWNSTREAM_HTTP_ELICITATION is on', () => {
    expect(downstreamCapabilities({ editor, http: true, httpRoots: true, httpElicitation: false })).toEqual({});
    expect(downstreamCapabilities({ editor, http: true, httpRoots: false, httpElicitation: true })).toEqual({ elicitation: { form: {}, url: {} } });
  });
});
