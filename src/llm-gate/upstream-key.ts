/**
 * @fileoverview When the model gate adds a provider key of its own to a request. One place, because it is a
 * security rule. A key goes out only for a request that named its upstream (x-llm-upstream), carries no login
 * of its own, arrives over a loopback connection, is not sent by a web page, and carries the client token
 * (LLM_GATE_CLIENT_TOKEN, which must be set). Every other request is forwarded as received, with no key added.
 * The key then goes only over https with the certificate checked (forward.ts), or to an address on this computer.
 * And, as ssh does with a private key, no key is used while the settings file holding it can be read or changed
 * by another user account.
 *
 * Web pages are excluded because the gate answers CORS for pages served from this computer: without that rule
 * a page on any local dev server could spend the keys. Programs send no Origin header; browsers always do.
 *
 * In plain English: your keys are only used for programs on this computer that ask for a provider by name,
 * bring no key of their own, and know your LLM_GATE_CLIENT_TOKEN. Other computers and websites can never use
 * them, and they only ever travel encrypted to the provider they belong to.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { isLoopbackAddress } from '../utils/local-only.js';
import { CLIENT_TOKEN_HEADER, UpstreamKey, UpstreamRoute } from './forward.js';

/**
 * Headers that already carry a login (an API key or an access token). A request with any of them keeps its own
 * login and the gate adds nothing. Node lower-cases every incoming header name, so `Authorization` matches too.
 */
const OWN_CREDENTIAL_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key'] as const;

/**
 * Headers only a web browser sends. Any request a page makes to the gate is cross-origin (the gate serves no
 * pages of its own), and browsers put `Origin` on every cross-origin request; current browsers also put
 * `Sec-Fetch-Site` and `Sec-Fetch-Dest` on every request. A page's script can neither remove nor fake any of
 * them (they are "forbidden header names"), so one of them present means a web page sent the request.
 *
 * Not `Sec-Fetch-Mode`: Node's own `fetch` sends `sec-fetch-mode: cors` on every request, with none of the
 * others, so counting it would refuse every Node program that uses `fetch`. A browser never sends it alone.
 */
const BROWSER_HEADERS = ['origin', 'sec-fetch-site', 'sec-fetch-dest'] as const;

/** Sent with an added Anthropic key when the request names no API version of its own. */
const ANTHROPIC_VERSION = '2023-06-01';

/**
 * `as-received`: forward unchanged (`reason` says why a named request gets no key). `add`: forward with these
 * headers added. `refuse`: answer 503 and forward nothing, because the gate is not set up to send this key
 * safely; `problem` says what to fix and never contains a secret.
 */
export type UpstreamKeyDecision =
  | { action: 'as-received'; reason?: string }
  | { action: 'add'; headers: Record<string, string> }
  | { action: 'refuse'; problem: string };

/**
 * True when the client's x-llm-gate-token equals the configured token.
 *
 * How: both values are hashed with SHA-256, which makes them the same length (32 bytes) whatever their own
 * lengths, and the hashes are compared with timingSafeEqual, which takes the same time wherever they differ.
 * A plain `===` stops at the first wrong character, so timing many attempts could reveal the token a character
 * at a time, and comparing values of different lengths would reveal its length.
 */
function tokenMatches(given: string | string[] | undefined, expected: string): boolean {
  // Missing, or not a single value: never a match. (Node passes a header sent twice as one string joined
  // with ", ", which cannot equal a token that has no spaces in it.)
  if (typeof given !== 'string') return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

/**
 * Why the gate must not add a key to this request, or null when every rule passes. Each rule shuts out one
 * kind of caller; all four must pass. The order only decides which reason is logged first. A reason never
 * contains a header's value, only which rule failed.
 */
function withheldReason(params: { headers: http.IncomingHttpHeaders; remoteAddress: string | undefined }): string | null {
  const { headers, remoteAddress } = params;

  // Rule 1: the client brought its own login. It is billed to that login, as the client asked; adding the
  // gate's key as well would also leave the provider to choose between two credentials.
  if (OWN_CREDENTIAL_HEADERS.some(name => headers[name] !== undefined)) return 'the request carries its own credential';

  // Rule 2: the connection comes from this computer. remoteAddress is the other end of the TCP connection, set
  // by the operating system: unlike the Host header, the client cannot write it. The gate listens on loopback
  // only, so this already holds; checking it again keeps it true if that ever changes. A socket that has closed
  // has no address and fails too.
  if (!isLoopbackAddress(remoteAddress)) return 'the connection is not from a loopback address';

  // Rule 3: no web page sent it. A page open in a browser also runs on this computer, so rule 2 lets it through,
  // and the gate's CORS answer lets pages served from localhost call it. Browsers mark every such request with
  // headers a page cannot remove (BROWSER_HEADERS).
  if (BROWSER_HEADERS.some(name => headers[name] !== undefined)) return 'the request was sent by a web page';

  // Rule 4: the client knows the token. This is what shuts out every other program and every other user
  // account on this computer, and anything forwarded in through a tunnel or port forward, which arrives from
  // loopback too. When no token is configured at all, upstreamKeyDecision refuses before any key is used.
  const token = CONFIG.LLM_GATE_CLIENT_TOKEN;
  if (token && !tokenMatches(headers[CLIENT_TOKEN_HEADER], token)) {
    return `${CLIENT_TOKEN_HEADER} is missing or does not match LLM_GATE_CLIENT_TOKEN`;
  }

  return null;
}

/**
 * The headers that carry the key, in the form each provider documents. Rule 1 has already made sure the
 * request has no header of these names, so nothing the client sent is overwritten.
 */
function keyHeaders(params: { key: UpstreamKey; value: string; headers: http.IncomingHttpHeaders }): Record<string, string> {
  const { key, value, headers } = params;
  // OpenAI, Google's OpenAI-compatible endpoint and Mistral read `Authorization: Bearer <key>`.
  if (key.scheme === 'bearer') return { authorization: `Bearer ${value}` };
  // Anthropic reads `x-api-key`, and refuses a request without an API version; the client's own version wins.
  return { 'x-api-key': value, ...(headers['anthropic-version'] === undefined ? { 'anthropic-version': ANTHROPIC_VERSION } : {}) };
}

/**
 * True when a key sent to this address cannot be read on the way: it is https (encrypted, and forward.ts checks
 * the certificate), or it is this computer (a local gateway or test stub), where it never crosses a network.
 */
function keySafeAt(url: URL): boolean {
  if (url.protocol === 'https:') return true;
  const host = url.hostname.replace(/^\[|\]$/g, ''); // URL writes IPv6 hosts in brackets: [::1]
  return host === 'localhost' || isLoopbackAddress(host);
}

/**
 * What is wrong with slm-gate's settings file, the file the keys come from, or null when only its owner can read
 * or change it. The same rule ssh applies to a private key. A file other accounts can read hands them the keys; a
 * file they can write lets them add an UPSTREAM_*_URL of their own and receive the key; a file another account
 * owns, it can change at will.
 *
 * How: one stat of the file (following a symbolic link to the real file) on every request that would use a key,
 * so a fix such as `chmod 600` counts at once, without a restart.
 */
function settingsFileProblem(file: string): string | null {
  if (process.platform === 'win32') return null; // no Unix file modes there (Windows is not supported yet)
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    // No settings file: the keys came from the environment the gate was started with, so there is no file to guard.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return `${file} cannot be checked (${(err as NodeJS.ErrnoException).code ?? 'error'})`;
  }
  // The account the gate runs as must own the file: any other owner can change its permissions and contents.
  if (stat.uid !== process.getuid?.()) return `${file} belongs to another user account`;
  // 0o077 is every read, write and run permission for the file's group and for everyone else.
  if ((stat.mode & 0o077) !== 0) return `${file} can be read or changed by other user accounts (run: chmod 600 ${file})`;
  return null;
}

/**
 * Decides whether the gate adds a provider key to a request.
 *
 * @param params.route The resolved route; only a named one (`route.named`) can get a key
 * @param params.headers The client's request headers
 * @param params.remoteAddress The connection's peer address (`req.socket.remoteAddress`)
 * @returns Forward as received, forward with the key's headers added, or refuse (503) because the gate is not
 *   set up to send this key safely
 */
export function upstreamKeyDecision(params: {
  route: UpstreamRoute;
  headers: http.IncomingHttpHeaders;
  remoteAddress: string | undefined;
}): UpstreamKeyDecision {
  const { route, headers, remoteAddress } = params;

  // Only a request that named its upstream can ever get a key. Coding tools never send x-llm-upstream, so
  // their requests always leave here unchanged, with their own login.
  if (!route.named) return { action: 'as-received' };

  // A rule failed: forward without a key. A request with no login of its own is then refused by the provider.
  const reason = withheldReason({ headers, remoteAddress });
  if (reason) return { action: 'as-received', reason };

  // Ollama runs on this computer and takes no key: there is nothing to add.
  const key = route.named.key;
  if (!key) return { action: 'as-received' };

  // The request qualifies for a key. Before one is used, the gate itself must be set up to send it safely; if
  // not, refuse (503) and say what to fix, rather than forward without the key and leave the client a bare 401.
  const value = CONFIG[key.setting];
  const problems = [
    ...(value ? [] : [`${key.setting} is not set`]),
    // Without a token, rule 4 cannot tell your client from any other program or user on this computer.
    ...(CONFIG.LLM_GATE_CLIENT_TOKEN ? [] : ['LLM_GATE_CLIENT_TOKEN is not set (any program on this computer could use the key)']),
    ...(keySafeAt(route.url) ? [] : [`${route.named.urlSetting} is not https (a key is sent only over https, or to this computer)`]),
    // The file the key came from must be its owner's alone.
    ...[settingsFileProblem(path.join(CONFIG.HOME_DIR, '.env'))].filter((problem): problem is string => problem !== null),
  ];
  if (!value || problems.length > 0) return { action: 'refuse', problem: problems.join('; ') };

  return { action: 'add', headers: keyHeaders({ key, value, headers }) };
}
