import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'dotenv';
import { ensureClientToken, withClientToken } from '../../src/setup/client-token.js';

const TOKEN = 'a'.repeat(64);

describe('withClientToken', () => {
  it('fills in the blank token line where it is, and changes nothing else', () => {
    const text = '# keys\nUPSTREAM_MISTRAL_KEY=mk-1\nLLM_GATE_CLIENT_TOKEN=\nNUM_CTX=8192\n';

    expect(withClientToken({ text, token: TOKEN })).toBe(`# keys\nUPSTREAM_MISTRAL_KEY=mk-1\nLLM_GATE_CLIENT_TOKEN=${TOKEN}\nNUM_CTX=8192\n`);
  });

  it('adds the token on a line of its own when the file has no token line, even without a final line break', () => {
    expect(withClientToken({ text: 'UPSTREAM_OPENAI_KEY=sk-1', token: TOKEN })).toBe(`UPSTREAM_OPENAI_KEY=sk-1\nLLM_GATE_CLIENT_TOKEN=${TOKEN}\n`);
    expect(withClientToken({ text: 'UPSTREAM_OPENAI_KEY=sk-1\n', token: TOKEN })).toBe(`UPSTREAM_OPENAI_KEY=sk-1\nLLM_GATE_CLIENT_TOKEN=${TOKEN}\n`);
  });

  it('leaves one token line when the file had several blank ones', () => {
    const next = withClientToken({ text: 'LLM_GATE_CLIENT_TOKEN=\nUPSTREAM_GEMINI_KEY=g-1\nLLM_GATE_CLIENT_TOKEN=\n', token: TOKEN })!;

    expect(next.match(/LLM_GATE_CLIENT_TOKEN=/g)).toHaveLength(1);
    expect(parse(next)).toEqual({ LLM_GATE_CLIENT_TOKEN: TOKEN, UPSTREAM_GEMINI_KEY: 'g-1' });
  });

  it.each([
    ['no key is set', 'UPSTREAM_MISTRAL_KEY=\nLLM_GATE_CLIENT_TOKEN=\n'],
    ['a token is already set', `UPSTREAM_MISTRAL_KEY=mk-1\nLLM_GATE_CLIENT_TOKEN=${'b'.repeat(64)}\n`],
    ['two token lines disagree (the last, blank, one wins for dotenv)', `UPSTREAM_MISTRAL_KEY=mk-1\nLLM_GATE_CLIENT_TOKEN=${'b'.repeat(64)}\nLLM_GATE_CLIENT_TOKEN=\n`],
  ])('changes nothing when %s', (_label, text) => {
    expect(withClientToken({ text, token: TOKEN })).toBeNull();
  });
});

describe('ensureClientToken', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-token-'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes a 64-character random token next to a key, makes the file readable by its owner only, and does it once', () => {
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, 'UPSTREAM_MISTRAL_KEY=mk-1\nLLM_GATE_CLIENT_TOKEN=\n', { mode: 0o644 });

    expect(ensureClientToken(file)).toBe(true);
    const token = parse(fs.readFileSync(file)).LLM_GATE_CLIENT_TOKEN;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    // A second start finds the token and changes nothing.
    expect(ensureClientToken(file)).toBe(false);
    expect(parse(fs.readFileSync(file)).LLM_GATE_CLIENT_TOKEN).toBe(token);
    // No temporary file is left behind.
    expect(fs.readdirSync(dir)).toEqual(['.env']);
  });

  it('keeps a symbolic link a link, and writes the file it points at', () => {
    const real = path.join(dir, 'real.env');
    const link = path.join(dir, '.env');
    fs.writeFileSync(real, 'UPSTREAM_OPENAI_KEY=sk-1\n');
    fs.symlinkSync(real, link);

    expect(ensureClientToken(link)).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(parse(fs.readFileSync(real)).LLM_GATE_CLIENT_TOKEN).toMatch(/^[0-9a-f]{64}$/);
  });

  it('leaves a file without a key, and a missing file, alone', () => {
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, 'NUM_CTX=8192\n', { mode: 0o644 });
    fs.chmodSync(file, 0o644);

    expect(ensureClientToken(file)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('NUM_CTX=8192\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
    expect(ensureClientToken(path.join(dir, 'missing.env'))).toBe(false);
  });
});
