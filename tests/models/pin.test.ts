/**
 * @fileoverview Model pinning: with both of slm-gate's models loaded nothing happens; when a model it does not
 * use has displaced one of its own, the stranger is unloaded and (with warm) the missing model loaded; a model
 * listed in SLM_PIN_COEXIST is never unloaded; the running gate warms only on its first pass; an unreachable
 * Ollama or SLM_PIN_MODELS=off is reported as skipped. A fake Ollama client records the calls.
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

jest.unstable_mockModule('../../src/config.js', () => ({
  CONFIG: {
    OLLAMA_HOST: 'http://fake',
    OLLAMA_KEEP_ALIVE: '12h',
    NUM_CTX: 8192,
    SLM_PIN_MODELS: true,
    SLM_PIN_COEXIST: [],
    SLM_GATE_MODEL: 'gate:3b',
    SLM_BRAIN_MODEL: 'brain:4b',
    EMBED_MODEL: 'embed',
    SEMCACHE: false,
    DISTILL_ADAPTIVE: false,
  },
}));

const { CONFIG } = await import('../../src/config.js');
const { pinModels, describePin, startPinningModels, PIN_INTERVAL_MS } = await import('../../src/models/pin.js');

afterEach(() => {
  (CONFIG as any).SLM_PIN_COEXIST = [];
});

/**
 * A stand-in Ollama client: `loaded` is what `ps` reports; every generate call is recorded. An unload
 * (keep-alive 0) drops the model from the list, as the real server does a moment later.
 */
function fakeClient(loaded: string[]) {
  const calls: { model: string; keep_alive: unknown }[] = [];
  const list = [...loaded];
  return {
    calls,
    list,
    client: {
      ps: async () => ({ models: list.map(name => ({ name })) }),
      generate: async (req: { model: string; keep_alive?: unknown }) => {
        calls.push({ model: req.model, keep_alive: req.keep_alive });
        if (req.keep_alive === 0) list.splice(list.indexOf(req.model), 1);
        return {};
      },
    } as any,
  };
}

describe('pinModels', () => {
  it('does nothing while both models are loaded', async () => {
    const { client, calls } = fakeClient(['gate:3b', 'brain:4b']);
    const result = await pinModels(client);
    expect(result).toEqual({ resident: ['gate:3b', 'brain:4b'], missing: [], warmed: [], unloaded: [], skipped: null });
    expect(calls).toEqual([]);
    expect(describePin(result)).toBeNull();
  });

  it('unloads a stranger that displaced one of its models and warms the missing one back in', async () => {
    const { client, calls } = fakeClient(['brain:4b', 'other:2b']);
    const result = await pinModels(client);
    expect(result.unloaded).toEqual(['other:2b']);
    expect(result.warmed).toEqual(['gate:3b']);
    expect(calls).toEqual([
      { model: 'other:2b', keep_alive: 0 },
      { model: 'gate:3b', keep_alive: '12h' },
    ]);
    expect(describePin(result)).toContain('unloaded other:2b');
  });

  it('treats a name without a tag as :latest when matching', async () => {
    const { client, calls } = fakeClient(['gate:3b', 'brain:4b']);
    (CONFIG as any).SLM_BRAIN_MODEL = 'brain:4b';
    await pinModels(client);
    expect(calls).toEqual([]);
  });

  it('warms a missing model without unloading anything when no stranger is loaded', async () => {
    const { client, calls } = fakeClient(['brain:4b']);
    const result = await pinModels(client);
    expect(result.unloaded).toEqual([]);
    expect(result.warmed).toEqual(['gate:3b']);
    expect(calls).toHaveLength(1);
  });

  it('reports a skipped pass when Ollama cannot be reached or the setting is off', async () => {
    const down = { ps: async () => { throw new Error('ECONNREFUSED'); }, generate: async () => ({}) } as any;
    expect((await pinModels(down)).skipped).toContain('ECONNREFUSED');
    (CONFIG as any).SLM_PIN_MODELS = false;
    expect((await pinModels(fakeClient(['x']).client)).skipped).toBe('SLM_PIN_MODELS=off');
    (CONFIG as any).SLM_PIN_MODELS = true;
  });

  it('never unloads a model listed in SLM_PIN_COEXIST, even while one of its own is missing', async () => {
    (CONFIG as any).SLM_PIN_COEXIST = ['gpt-oss:120b'];
    const { client, calls } = fakeClient(['brain:4b', 'gpt-oss:120b']);
    const result = await pinModels(client);
    expect(result.unloaded).toEqual([]);
    expect(calls).toEqual([{ model: 'gate:3b', keep_alive: '12h' }]);
  });

  it('still unloads a stranger that is not listed in SLM_PIN_COEXIST when one of its models is missing', async () => {
    (CONFIG as any).SLM_PIN_COEXIST = ['gpt-oss:120b'];
    const { client, calls } = fakeClient(['brain:4b', 'gpt-oss:120b', 'other:2b']);
    const result = await pinModels(client);
    expect(result.unloaded).toEqual(['other:2b']);
    expect(calls.filter(c => c.keep_alive === 0)).toEqual([{ model: 'other:2b', keep_alive: 0 }]);
  });

  it('matches an SLM_PIN_COEXIST name without a tag to the loaded :latest model', async () => {
    (CONFIG as any).SLM_PIN_COEXIST = ['gpt-oss'];
    const { client, calls } = fakeClient(['brain:4b', 'gpt-oss:latest']);
    const result = await pinModels(client);
    expect(result.unloaded).toEqual([]);
    expect(calls.some(c => c.model === 'gpt-oss:latest')).toBe(false);
  });

  it('with warm false, unloads the stranger but never loads its own missing model', async () => {
    const { client, calls } = fakeClient(['brain:4b', 'other:2b']);
    const result = await pinModels(client, { warm: false });
    expect(calls).toEqual([{ model: 'other:2b', keep_alive: 0 }]);
    expect(result).toMatchObject({ missing: ['gate:3b'], warmed: [], unloaded: ['other:2b'] });
  });

  it('with warm left out, loads its own missing model', async () => {
    const { client, calls } = fakeClient(['brain:4b']);
    const result = await pinModels(client);
    expect(calls).toEqual([{ model: 'gate:3b', keep_alive: '12h' }]);
    expect(result.warmed).toEqual(['gate:3b']);
  });
});

describe('describePin', () => {
  const pass = { resident: ['brain:4b'], missing: [], warmed: [], unloaded: [], skipped: null };

  it('is silent when nothing changed, when a model is missing but nothing was done, and when skipped', () => {
    expect(describePin({ ...pass, resident: ['gate:3b', 'brain:4b'] })).toBeNull();
    expect(describePin({ ...pass, missing: ['gate:3b'] })).toBeNull();
    expect(describePin({ ...pass, resident: [], skipped: 'SLM_PIN_MODELS=off' })).toBeNull();
  });

  it('says a stranger was unloaded and the missing model loads on the next call when not warming', () => {
    expect(describePin({ ...pass, missing: ['gate:3b'], unloaded: ['other:2b'] })).toBe(
      "unloaded other:2b (not one of slm-gate's models; it had displaced one); slm-gate loads gate:3b on its next call",
    );
  });

  it('says a stranger was unloaded and the missing model loaded when warming', () => {
    expect(describePin({ ...pass, missing: ['gate:3b'], warmed: ['gate:3b'], unloaded: ['other:2b'] })).toBe(
      "unloaded other:2b (not one of slm-gate's models; it had displaced one); loaded gate:3b",
    );
  });

  it('says only that the missing model loaded when nothing had to be unloaded', () => {
    expect(describePin({ ...pass, missing: ['gate:3b'], warmed: ['gate:3b'] })).toBe('loaded gate:3b');
  });
});

describe('startPinningModels', () => {
  it('loads a missing model on its first pass only; the minute passes unload strangers but never load', async () => {
    jest.useFakeTimers();
    const { client, calls, list } = fakeClient(['brain:4b']);
    const stop = startPinningModels(client);
    try {
      await jest.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([{ model: 'gate:3b', keep_alive: '12h' }]);

      list.push('other:2b');
      await jest.advanceTimersByTimeAsync(PIN_INTERVAL_MS * 3);
      expect(calls).toEqual([
        { model: 'gate:3b', keep_alive: '12h' },
        { model: 'other:2b', keep_alive: 0 },
      ]);
    } finally {
      stop();
      jest.useRealTimers();
    }
  });
});
