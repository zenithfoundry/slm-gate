import { describe, expect, it, jest } from '@jest/globals';

// What src/config.ts does for real: slm-gate's .env and the coding tool's MCP env block both end up in
// process.env of every slm-gate process. The real configuration module reads these.
process.env.DOWNSTREAM_MCP = JSON.stringify({ command: 'echo', env: { TOOLBOX_SETTING: 'kept' } });
process.env.CLOUD_API_KEY = 'fake-cloud-api-key-for-the-toolbox-test';
process.env.LANGFUSE_SECRET_KEY = 'fake-langfuse-secret-for-the-toolbox-test';
process.env.UPSTREAM_MISTRAL_KEY = 'fake-mistral-key-for-the-toolbox-test';
process.env.LLM_GATE_CLIENT_TOKEN = 'fake-client-token-for-the-toolbox-test-0123';
process.env.NUM_CTX = '4096';

jest.unstable_mockModule('../../src/mcp-gate/pipeline.js', () => ({ conditionPrompt: jest.fn() }));

// Records how the toolbox would be started, instead of starting it.
const started: Array<{ env?: Record<string, string> }> = [];
jest.unstable_mockModule('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: jest.fn().mockImplementation((options: unknown) => {
    started.push(options as { env?: Record<string, string> });
    return {};
  }),
}));
jest.unstable_mockModule('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: jest.fn().mockImplementation(() => ({
    connect: jest.fn<() => Promise<void>>().mockResolvedValue(),
    request: jest.fn(async (req: { method: string }) => (req.method === 'tools/list' ? { tools: [] } : undefined)),
    getInstructions: () => '',
    getServerCapabilities: () => ({ tools: {} }),
    setNotificationHandler: () => {},
  })),
}));

const { CONFIG_ENV_KEYS } = await import('../../src/config.js');
const { createServer } = await import('../../src/mcp-gate/server.js');

describe('a downstream toolbox', () => {
  it('is started with none of slm-gate\'s settings, keys included, and with its own DOWNSTREAM_MCP env', async () => {
    await createServer();

    const env = started[0]?.env ?? {};
    for (const name of ['CLOUD_API_KEY', 'LANGFUSE_SECRET_KEY', 'UPSTREAM_MISTRAL_KEY', 'LLM_GATE_CLIENT_TOKEN', 'NUM_CTX', 'DOWNSTREAM_MCP']) {
      expect([name, env[name]]).toEqual([name, undefined]);
    }
    expect(Object.keys(env).filter(name => CONFIG_ENV_KEYS.includes(name))).toEqual([]);
    expect(env.TOOLBOX_SETTING).toBe('kept');
    expect(env.PATH).toBe(process.env.PATH);
  });
});
