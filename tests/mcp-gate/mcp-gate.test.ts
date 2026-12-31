import { jest } from '@jest/globals';
import { CallToolRequestSchema, CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

// Mock config
jest.unstable_mockModule('../../src/config.js', () => ({
  withoutSlmGateSettings: (env: NodeJS.ProcessEnv) => env,
  CONFIG: {
    DOWNSTREAM_MCP: { command: 'echo' },
    MCP_GATE_TRANSPORT: 'stdio',
    DOWNSTREAM_TIMEOUT_MS: 90_000,
  }
}));

// Mock pipeline
jest.unstable_mockModule('../../src/mcp-gate/pipeline.js', () => ({
  conditionPrompt: jest.fn(async ({ text }: { text: string }) => {
    // Mock conditioning that adds Open questions and preserves MUST
    return text.replace('Long boring text', '') + '\n\n## Open questions\n- Question 1';
  })
}));

// Mock sdk client. The gate asks the toolbox for its tool list when it starts, so every
// tools/list request answers with the fake toolbox's tools; tests queue tools/call results.
const toolboxTools = [{ name: 'get_skill', inputSchema: { type: 'object' } }];
const mockRequest = jest.fn<(...args: any[]) => Promise<any>>();
const answerToolsList = () => mockRequest.mockImplementation(async (req: any) =>
  req.method === 'tools/list' ? { tools: toolboxTools } : undefined
);
jest.unstable_mockModule('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: jest.fn().mockImplementation(() => ({
    connect: jest.fn<() => Promise<void>>().mockResolvedValue(),
    request: mockRequest,
    getInstructions: () => 'Toolbox says hello.',
    getServerCapabilities: () => ({ tools: {} }),
    setNotificationHandler: () => {}
  }))
}));

const { conditionPrompt } = await import('../../src/mcp-gate/pipeline.js');
const { createServer } = await import('../../src/mcp-gate/server.js');
const { CONFIG } = await import('../../src/config.js');

describe('mcp-gate server (proxy mode)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    answerToolsList();
  });

  const callToolHandler = (server: any) => {
    const handler = server._requestHandlers.get(CallToolRequestSchema.shape.method.value);
    if (!handler) throw new Error("Handler not registered");
    return handler;
  };

  it('intercepts get_skill, conditions RESULT text, and returns shorter output with MUST and Open questions', async () => {
    const { server } = await createServer();

    // Simulate fake downstream returning the original skill in RESULT
    const originalText = `Long boring text\nYou MUST do this.\nEnd of skill`;
    mockRequest.mockResolvedValueOnce({
      content: [{ type: "text", text: originalText }]
    });

    const req = {
      method: 'tools/call',
      params: {
        name: 'get_skill',
        arguments: { task: 'test task' }
      }
    };

    // Trigger the handler directly since we mocked the server
    const handler = (server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);
    if (!handler) throw new Error("Handler not registered");

    const result = await handler(req as any, { signal: new AbortController().signal } as any);

    // Every downstream call has the gate's own time limit (DOWNSTREAM_TIMEOUT_MS), as a signal: the SDK default of 60 s failed
    // any toolbox tool that runs longer, and only when called through the gate. The SDK's own timer is set past it
    // (tests/mcp-gate/elicitation-pass-through.test.ts checks the limit end to end).
    expect(mockRequest).toHaveBeenCalledWith({
      method: "tools/call",
      params: req.params
    }, CallToolResultSchema, { timeout: 2_147_483_647, resetTimeoutOnProgress: true, signal: expect.any(AbortSignal) });

    expect(conditionPrompt).toHaveBeenCalledWith({ text: originalText, task: 'test task', rootUri: undefined, toolName: 'get_skill', args: { task: 'test task' } });

    const conditionedText = result.content[0].text;
    expect(conditionedText.length).toBeLessThan(originalText.length + 30); // account for Open questions
    expect(conditionedText).toContain('You MUST do this.');
    expect(conditionedText).toContain('## Open questions');
    expect(conditionedText).not.toContain('Long boring text');
  });

  it.each([[{ skillName: 'x' }], [{ skillName: 'x', task: '  ' }]])(
    'passes on no task for a call that states none: %o',
    async (args) => {
      const { server } = await createServer();
      mockRequest.mockResolvedValueOnce({ content: [{ type: 'text', text: 'A skill' }] });
      await callToolHandler(server)({ method: 'tools/call', params: { name: 'get_skills', arguments: args } } as any, { signal: new AbortController().signal } as any);
      expect(conditionPrompt).toHaveBeenCalledWith({ text: 'A skill', task: undefined, rootUri: undefined, toolName: 'get_skills', args });
    }
  );

  it("tells the editor which toolbox tools it serves, including the toolbox's own instructions", async () => {
    const { server } = await createServer();
    const instructions = (server as any)._instructions as string;
    expect(instructions).toContain('get_skill');
    expect(instructions).toContain('Toolbox says hello.');
  });

  it("rewrites the toolbox's own tool names in results so they resolve to slm-gate", async () => {
    const { server } = await createServer();
    mockRequest.mockResolvedValueOnce({
      content: [{ type: "text", text: 'Next, call `mcp__tech-lead-stack__get_skill`.' }]
    });
    const result = await callToolHandler(server)(
      { method: 'tools/call', params: { name: 'get_skill', arguments: { task: 't' } } } as any,
      { signal: new AbortController().signal } as any
    );
    expect(result.content[0].text).toContain('`mcp__slm-gate__get_skill`');
    expect(result.content[0].text).not.toContain('mcp__tech-lead-stack__');
  });

  describe('returns toolbox results whole, conditioning only their text', () => {
    const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' };
    const call = async (server: any) => callToolHandler(server)(
      { method: 'tools/call', params: { name: 'get_skill', arguments: { task: 't' } } } as any,
      { signal: new AbortController().signal } as any
    );

    it('conditions every text block once, together, and keeps the picture', async () => {
      const { server } = await createServer();
      mockRequest.mockResolvedValueOnce({ content: [{ type: 'text', text: 'first' }, image, { type: 'text', text: 'second' }] });
      const result = await call(server);
      expect(conditionPrompt).toHaveBeenCalledTimes(1);
      expect(conditionPrompt).toHaveBeenCalledWith({ text: 'first\n\nsecond', task: 't', rootUri: undefined, toolName: 'get_skill', args: { task: 't' } });
      expect(result.content).toHaveLength(2);
      expect(result.content[0].text).toContain('first\n\nsecond');
      expect(result.content[1]).toEqual(image);
    });

    it('keeps every text block as sent, names rewritten, when conditioning changes nothing', async () => {
      const { server } = await createServer();
      const first = { type: 'text', text: 'Next, call `mcp__toolbox__get_skill`.', annotations: { audience: ['user'] } };
      const second = { type: 'text', text: 'second', _meta: { part: 2 } };
      mockRequest.mockResolvedValueOnce({ content: [first, image, second] });
      (conditionPrompt as jest.Mock<typeof conditionPrompt>).mockImplementationOnce(async ({ text }) => text);
      const result = await call(server);
      expect(result.content).toEqual([{ ...first, text: 'Next, call `mcp__slm-gate__get_skill`.' }, image, second]);
    });

    it('returns a picture-only result untouched, without conditioning anything', async () => {
      const { server } = await createServer();
      const original = { content: [image] };
      mockRequest.mockResolvedValueOnce(original);
      expect(await call(server)).toEqual(original);
      expect(conditionPrompt).not.toHaveBeenCalled();
    });

    it('keeps the error flag and structured data next to the conditioned text', async () => {
      const { server } = await createServer();
      mockRequest.mockResolvedValueOnce({ content: [{ type: 'text', text: 'boom' }], isError: true, structuredContent: { code: 42 } });
      const result = await call(server);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ code: 42 });
      expect(result.content[0].text).toContain('boom');
    });

    it('returns the toolbox result exactly as it came when conditioning fails', async () => {
      const { server } = await createServer();
      const original = { content: [{ type: 'text', text: 'mcp__toolbox__get_skill said hello' }, { type: 'text', text: 'second' }], structuredContent: { ok: true } };
      mockRequest.mockResolvedValueOnce(original);
      (conditionPrompt as jest.Mock<typeof conditionPrompt>).mockRejectedValueOnce(new Error('database is locked'));
      expect(await call(server)).toEqual(original);
    });

    it('passes on results as the MCP client parses them: no content, or extra fields', async () => {
      const { server } = await createServer();
      const errorOnly = CallToolResultSchema.parse({ isError: true });
      mockRequest.mockResolvedValueOnce(errorOnly);
      expect(await call(server)).toEqual(errorOnly);

      const withTask = CallToolResultSchema.parse({ content: [{ type: 'text', text: 'done' }], task: { taskId: 't1' }, _meta: { m: 1 } });
      mockRequest.mockResolvedValueOnce(withTask);
      const result = await call(server);
      expect(result).toMatchObject({ task: { taskId: 't1' }, _meta: { m: 1 } });
      expect(result.content[0].text).toContain('done');
    });
  });
});
