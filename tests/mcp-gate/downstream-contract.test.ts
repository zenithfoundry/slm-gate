/**
 * @fileoverview The contract a toolbox can rely on when the MCP gate starts it (docs/reference/mcp-pass-through.md):
 * none of slm-gate's settings in its environment, its own DOWNSTREAM_MCP `env` on top, and the gate's working
 * folder as its own. Checked end to end: the real gate starts the generic fake toolbox, which reports what it got.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startGateSession, type GateSession } from './gate-session.js';

// Settings slm-gate reads, secrets among them, as they would sit in its .env or the editor's MCP env block.
const GATE_SECRETS = {
  CLOUD_API_KEY: 'fake-cloud-key-for-the-contract-test',
  UPSTREAM_OPENAI_KEY: 'fake-openai-key-for-the-contract-test',
  LLM_GATE_CLIENT_TOKEN: 'fake-client-token-for-the-contract-test-0123456789',
  LANGFUSE_ENVIRONMENT: 'test',
};

let session: GateSession;
let workFolder: string;
let reported: { cwd: string; env: Record<string, string | null> };

beforeAll(async () => {
  workFolder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-workfolder-')));
  // EDITOR_SET_VARIABLE stands for anything else in the environment the editor started the gate with.
  // GATE_ENV_FILE_EXTRA stands for a line in slm-gate's own .env that is no setting (an old one, a key for a script).
  session = await startGateSession({ env: { ...GATE_SECRETS, EDITOR_SET_VARIABLE: 'inherited' }, downstreamEnv: { TOOLBOX_OWN_SETTING: 'kept' }, cwd: workFolder, envFile: 'GATE_ENV_FILE_EXTRA=from-the-gate-env-file\n' });
  const names = [...Object.keys(GATE_SECRETS), 'DOWNSTREAM_MCP', 'SLM_GATE_HOME', 'OLLAMA_HOST', 'GATE_ENV_FILE_EXTRA', 'TOOLBOX_OWN_SETTING', 'EDITOR_SET_VARIABLE'];
  const result = await session.client.callTool({ name: 'environment', arguments: { names } });
  const text = (result.content as { type: string; text: string }[]).find(block => block.type === 'text')?.text ?? '{}';
  reported = JSON.parse(text);
}, 60_000);

afterAll(async () => {
  await session?.close();
  fs.rmSync(workFolder, { recursive: true, force: true });
});

describe('what a toolbox gets when the MCP gate starts it', () => {
  it('none of slm-gate\'s settings, keys and tokens included, nor its home folder or anything else its .env set', () => {
    for (const name of [...Object.keys(GATE_SECRETS), 'DOWNSTREAM_MCP', 'OLLAMA_HOST', 'SLM_GATE_HOME', 'GATE_ENV_FILE_EXTRA']) {
      expect([name, reported.env[name]]).toEqual([name, null]);
    }
  });

  it('its own DOWNSTREAM_MCP env, and the rest of the environment', () => {
    expect(reported.env.TOOLBOX_OWN_SETTING).toBe('kept');
    expect(reported.env.EDITOR_SET_VARIABLE).toBe('inherited');
  });

  it('the working folder the gate was started in', () => {
    expect(fs.realpathSync(reported.cwd)).toBe(workFolder);
  });
});
