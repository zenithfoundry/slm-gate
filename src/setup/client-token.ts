/**
 * @fileoverview Creates LLM_GATE_CLIENT_TOKEN by itself. The model gate uses no provider key until a client
 * token is set (src/llm-gate/upstream-key.ts), so as soon as slm-gate's settings file holds a key and no token,
 * a token is made and written into that same file, just before the model gate starts. Nobody has to make one or
 * find the right file: it is whichever file the gate is about to read.
 *
 * The write never changes anything but the token line, and it saves the file readable by its owner only, since
 * it holds keys. It does not load the configuration, so the CLI can call it before any gate process exists.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'dotenv';
import { log } from '../log.js';

/** The settings whose presence means the gate will want a client token. */
const KEY_SETTINGS = ['UPSTREAM_ANTHROPIC_KEY', 'UPSTREAM_OPENAI_KEY', 'UPSTREAM_GEMINI_KEY', 'UPSTREAM_MISTRAL_KEY'];
const TOKEN_SETTING = 'LLM_GATE_CLIENT_TOKEN';

/** The value a single settings line gives the token, as dotenv reads it ('' for a blank line); undefined when it is another line. */
function tokenOnLine(line: string): string | undefined {
  return parse(line)[TOKEN_SETTING];
}

/**
 * The settings text with a new token in it, or null when the file must not change: no key is set, a token is
 * already set, or two token lines disagree (one with a value, one blank), which the person sorts out, since a
 * guess could replace the token a client already uses.
 *
 * @param params.text The settings file as it is
 * @param params.token The token to write
 * @returns The new text: the first blank token line filled in and any other blank ones removed, or the token
 *   added on a line of its own at the end; null when nothing should change
 */
export function withClientToken(params: { text: string; token: string }): string | null {
  const { text, token } = params;
  const settings = parse(text);
  if (!KEY_SETTINGS.some(name => settings[name])) return null;
  if (settings[TOKEN_SETTING]) return null;

  const lines = text.split('\n');
  const tokenLines = lines.flatMap((line, index) => (tokenOnLine(line) === undefined ? [] : [index]));
  if (tokenLines.some(index => tokenOnLine(lines[index]))) return null;

  const newLine = `${TOKEN_SETTING}=${token}`;
  if (tokenLines.length === 0) {
    // On a line of its own: a file whose last line has no line break must not get the token glued to it.
    return `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${newLine}\n`;
  }
  const [first, ...others] = tokenLines;
  // Keep a Windows line ending if the line had one.
  return lines
    .map((line, index) => (index === first ? newLine + (line.endsWith('\r') ? '\r' : '') : line))
    .filter((_, index) => !others.includes(index))
    .join('\n');
}

/**
 * Adds a client token to slm-gate's settings file when the file holds a key and no token. The file is replaced
 * in one step (a new file, renamed over the old one), so it is never left half-written, and the new file is
 * readable and writable by its owner only. A symbolic link stays a link: the file it points at is replaced.
 * Never throws: a file it cannot read or write stays as it is, and the gate then refuses to use any key with a
 * 503 that says the token is not set.
 *
 * @param envPath slm-gate's settings file (the .env the model gate is about to read)
 * @returns True when a token was written
 */
export function ensureClientToken(envPath: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(envPath, 'utf8');
  } catch {
    return false; // no settings file: no key can come from it
  }
  // 32 random bytes, written as 64 hexadecimal characters: the same as `openssl rand -hex 32`.
  const next = withClientToken({ text, token: randomBytes(32).toString('hex') });
  if (next === null) return false;

  let temporary: string | undefined;
  try {
    const target = fs.realpathSync(envPath);
    temporary = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
    fs.writeFileSync(temporary, next, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, target);
    log.info('slm-gate', `created ${TOKEN_SETTING} in ${envPath} (now readable by you only): give the same value to your automated clients, which send it in an x-llm-gate-token header`);
    return true;
  } catch (err) {
    if (temporary) fs.rmSync(temporary, { force: true });
    log.warn('slm-gate', `could not add ${TOKEN_SETTING} to ${envPath}; set it by hand`, { error: err });
    return false;
  }
}
