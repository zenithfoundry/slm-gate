/**
 * @fileoverview With SLM_PROVIDER=openai the local-model client sends CLOUD_API_KEY to OLLAMA_HOST. Both gates refuse
 * to start when that is plain http to another computer (src/cloud-key.ts); as a second line, the client never puts the
 * key on such a request, whatever started it. https and an address on this computer still get it.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { z } from 'zod';

const KEY = 'sk-test-not-a-real-key-0123456789';
const CONFIG = {
  SLM_PROVIDER: 'openai',
  OLLAMA_HOST: 'http://192.168.1.20:11434',
  CLOUD_API_KEY: KEY,
  SLM_TIMEOUT_MS: 5_000,
  NUM_CTX: 4096,
  TEMPERATURE: 0,
  OLLAMA_KEEP_ALIVE: '5m',
};
jest.unstable_mockModule('../../src/config.js', () => ({ CONFIG }));

const { SLM } = await import('../../src/models/slm.js');

/** An OpenAI-style answer that suits all three calls: chat (JSON or text) and embeddings. */
const answer = () => new Response(JSON.stringify({
  choices: [{ message: { content: '{"ok":true}' } }],
  data: [{ embedding: [0.1, 0.2] }],
}), { status: 200, headers: { 'content-type': 'application/json' } });

/** Each of the client's three requests to OLLAMA_HOST, made once. */
async function everyRequest(): Promise<void> {
  const slm = new SLM();
  await slm.generateJSON({ model: 'small', prompt: 'p', schema: z.object({ ok: z.boolean() }) });
  await slm.generateText({ model: 'small', messages: [{ role: 'user', content: 'p' }] });
  await slm.embed('embed', 'p');
}

/** Every request the client made, as fetch received it. */
let sent: Array<{ url: string; init?: RequestInit }> = [];
beforeEach(() => {
  sent = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    sent.push({ url: String(url), init });
    return answer();
  });
});
afterEach(() => {
  CONFIG.OLLAMA_HOST = 'http://192.168.1.20:11434';
  jest.restoreAllMocks();
});

const authorizations = () => sent.map(({ init }) => (init?.headers as Record<string, string> | undefined)?.Authorization);

describe('the local-model client with SLM_PROVIDER=openai', () => {
  it('sends no key to plain http on another computer', async () => {
    await everyRequest();

    expect(sent).toHaveLength(3);
    expect(authorizations()).toEqual([undefined, undefined, undefined]);
    expect(JSON.stringify(sent)).not.toContain(KEY);
  });

  it.each(['https://api.example.test', 'http://localhost:11434', 'http://127.0.0.1:8000'])('sends the key to %s', async host => {
    CONFIG.OLLAMA_HOST = host;

    await everyRequest();

    expect(authorizations()).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`, `Bearer ${KEY}`]);
  });
});
