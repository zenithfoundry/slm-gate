import { describe, expect, it } from '@jest/globals';
import { CONFIG, CONFIG_ENV_KEYS, envSchema, printableConfig, withoutSlmGateSettings } from '../../src/config.js';

/** The error as anyone would see it: its message and its structured issues. */
function errorText(result: ReturnType<typeof envSchema.safeParse>): string {
  return result.success ? '' : `${result.error.message}\n${JSON.stringify(result.error.issues)}`;
}

describe('the model gate\'s keys and client token', () => {
  it.each(['sk-has a space', 'sk-line\nbreak', 'sk-tab\there', 'sk-non-ascii-é'])(
    'refuse at start-up a key that is not one word of visible characters (%j), without quoting it',
    value => {
      const result = envSchema.safeParse({ UPSTREAM_MISTRAL_KEY: value });

      expect(result.success).toBe(false);
      expect(errorText(result)).toContain('UPSTREAM_MISTRAL_KEY must be one word of visible characters');
      expect(errorText(result)).not.toContain(value);
    },
  );

  it('refuse a client token shorter than 32 characters, without quoting it', () => {
    const result = envSchema.safeParse({ LLM_GATE_CLIENT_TOKEN: 'short-but-secret-token' });

    expect(result.success).toBe(false);
    expect(errorText(result)).toContain('LLM_GATE_CLIENT_TOKEN must be at least 32 characters');
    expect(errorText(result)).not.toContain('short-but-secret-token');
  });

  it('accept real-looking keys and a token from openssl rand -hex 32', () => {
    const result = envSchema.safeParse({
      UPSTREAM_ANTHROPIC_KEY: 'sk-ant-api03-AbC_123-xyz',
      UPSTREAM_GEMINI_KEY: 'AIzaSyA-1234567890_abcdefg',
      LLM_GATE_CLIENT_TOKEN: 'a3f1'.repeat(16),
    });

    expect(result.success).toBe(true);
  });

  it('are left out of another program\'s environment, with every other slm-gate setting, and nothing else is', () => {
    const env = { PATH: '/usr/bin', HOME: '/Users/someone', ...Object.fromEntries(CONFIG_ENV_KEYS.map(name => [name, `value-of-${name}`])) };

    expect(withoutSlmGateSettings(env)).toEqual({ PATH: '/usr/bin', HOME: '/Users/someone' });
  });
});

describe('SLM_PIN_COEXIST', () => {
  const coexist = (value: string | undefined) => envSchema.parse({ SLM_PIN_COEXIST: value }).SLM_PIN_COEXIST;

  it('is an empty list when unset or blank', () => {
    expect(coexist(undefined)).toEqual([]);
    expect(coexist('')).toEqual([]);
  });

  it('reads a single model name', () => {
    expect(coexist('gpt-oss:120b')).toEqual(['gpt-oss:120b']);
  });

  it('trims each name in a spaced list and drops empty entries', () => {
    expect(coexist(' gpt-oss:120b , qwen3-coder ,, ')).toEqual(['gpt-oss:120b', 'qwen3-coder']);
  });
});

describe('slm-gate config, as printed', () => {
  it("shows the names of the toolbox's own headers and env, never their values", () => {
    const http = JSON.stringify(printableConfig({ ...CONFIG, DOWNSTREAM_MCP: { url: 'https://toolbox.test/mcp', headers: { Authorization: 'Bearer S3CRET-HEADER' } } }));
    expect(http).not.toContain('S3CRET-HEADER');
    expect(http).toContain('"Authorization":"<SET>"');
    const command = JSON.stringify(printableConfig({ ...CONFIG, DOWNSTREAM_MCP: { command: 'toolbox', args: ['serve'], env: { TOOLBOX_TOKEN: 'S3CRET-ENV' } } }));
    expect(command).not.toContain('S3CRET-ENV');
    expect(command).toContain('"TOOLBOX_TOKEN":"<SET>"');
    expect(command).toContain('"args":["serve"]');
  });

  it('shows every key and token as <SET> or <UNSET>', () => {
    const printed = printableConfig({ ...CONFIG, CLOUD_API_KEY: 'sk-cloud', LLM_GATE_CLIENT_TOKEN: '' });
    expect(printed.CLOUD_API_KEY).toBe('<SET>');
    expect(printed.LLM_GATE_CLIENT_TOKEN).toBe('<UNSET>');
  });
});
