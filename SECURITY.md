# Security Policy

## Supported versions

The latest [release](https://github.com/zenithfoundry/slm-gate/releases) and `main` are supported. Security
fixes land on `main` and ship in the next release, whose notes name the advisory. Older releases are not patched.

## Reporting a vulnerability

Please report security problems privately, not in a public issue:
**[Report a vulnerability](https://github.com/zenithfoundry/slm-gate/security/advisories/new)**.

Include what you found, the steps to reproduce it, and what an attacker could do with it. The report and
the fix are handled in that private advisory, and the advisory is published once a fix is on `main`.

## Verifying a release

Every release carries a signed provenance bundle for its package tarball and SBOM, made by the workflow that built
them. Check a download with the GitHub CLI:

```bash
gh attestation verify zenithfoundry-slm-gate-1.0.0.tgz -R zenithfoundry/slm-gate
```

The release's `slm-gate-<version>.spdx.json` is an SPDX SBOM listing every dependency.

The npm package is that same tarball, staged by the same workflow with npm's trusted publishing and made public only
after a maintainer approves it with 2FA, so its page on npmjs.com shows **Provenance** linking to the build. In a project that depends on it, `npm audit signatures`
checks it.

## What counts

`slm-gate` makes these promises. A way to break one is a vulnerability:

- **Only programs on this computer can reach the gate.** The model gate, and the MCP server in HTTP
  mode, accept connections from this machine only, and refuse web pages from other sites. The MCP server in
  HTTP mode also needs `LLM_GATE_CLIENT_TOKEN` as `Authorization: Bearer <token>` on every request (compared in
  constant time), so another program or user account on this computer cannot take it over, and it refuses to
  start without the token. See
  [Only Programs on This Computer](ARCHITECTURE.md#only-programs-on-this-computer).
- **Your login goes only where your tool would have sent it.** The model gate passes your coding tool's
  own subscription login or API key to that tool's provider unchanged, and never adds a key of its own to a
  coding tool's request. See
  [Credentials and Billing](ARCHITECTURE.md#credentials-and-billing).
- **A key you give the gate is added only when that is safe.** A key in `UPSTREAM_*_KEY` goes only to its own
  provider, and only on a request that names that provider in `x-llm-upstream`, carries no credential of its
  own, arrives over a loopback connection, was not sent by a web page (no `Origin`, `Sec-Fetch-Site` or `Sec-Fetch-Dest` header), and
  carries an `x-llm-gate-token` matching `LLM_GATE_CLIENT_TOKEN` (compared in constant time). Each rule closes
  one way in:
  - **Loopback** is read from the socket's peer address, which a client cannot choose (unlike the `Host` header).
    Other machines never get a key.
  - **No browser headers**: the gate answers cross-origin requests from pages served from this computer, and a
    page cannot remove these headers. Without this rule, a page on any local dev server could spend the keys.
  - **The token** keeps out other programs and other user accounts on the same computer, and anything tunnelled
    or port-forwarded in, all of which arrive over loopback too. It is required: no key is used until it is set,
    and it must be at least 32 characters. When the settings file holds a key and no token, slm-gate writes a
    random 64-character one into it before the gate starts, so it is never left unset by mistake.
  - **The settings file is its owner's alone**, as ssh requires of a private key: no key is used while the file
    can be read or changed by another user account, or belongs to one. Otherwise another account could read the
    keys, or add an address of its own for a key to be sent to. Checked on every request that would use a key.
  - **Only over https**, with the certificate checked even when `NODE_TLS_REJECT_UNAUTHORIZED=0` is set, or to an
    address on this computer. Redirects are never followed.

  A request that fails a rule (for example, a missing or wrong `x-llm-gate-token`) is forwarded as it came, with
  no key, so a provider that needs one answers `401`. When the gate itself is not set up to send the key safely
  (the key or `LLM_GATE_CLIENT_TOKEN` not set, the address not https, or the settings file open to other
  accounts), it answers `503` saying what to fix, never a keyless forward. The keys and the token are
  never logged, written to the ledger or Langfuse, returned in one of the gate's errors, handed to a downstream
  toolbox (it is started with none of slm-gate's settings), or sent anywhere but that provider; the token is
  never forwarded at all. A provider's own error reply
  passes back unchanged, and some providers quote a masked part of a rejected key in it. See
  [Automated clients](docs/npm/connect-your-tool.md#automated-clients-with-no-key-of-their-own).

  **What this cannot protect against:** anything that can read slm-gate's settings file, such as any program
  running under your own account, can read the keys straight from it, as with any key stored in a file. Keep
  that file readable by you alone: `chmod 600 ~/.slm-gate/.env`.
- **A tool result cannot make the gate read your files.** To answer an open question in a toolbox result, the
  local model may name a file to read. Only a project manifest, lockfile or build config inside the workspace is
  read: never a dotfile such as `.env`, a name that looks like it holds a secret, or a file reached through a link
  out of the workspace.
- **`CLOUD_API_KEY` goes only over https, or to this computer.** It is sent to `CLOUD_BASE_URL` (the resolver's
  optional cloud tier) and, with `SLM_PROVIDER=openai`, to `OLLAMA_HOST`. With a key set, a plain `http://`
  address on another computer stops both gates at start-up, naming the setting and the file and line that set
  it; at send time the key is never attached to such an address. See
  [Settings](docs/reference/settings.md).
- **The ledger stays where you put it.** `LEDGER_PATH` must be a full path (or `:memory:`). A relative one is
  refused and nothing is created for it, so a ledger full of tool output never lands inside the project your
  coding tool has open. Rows the gate deletes are overwritten in the ledger file (SQLite `secure_delete`), not
  left in a free page; an older copy can stay in the `-wal` file beside it until SQLite reuses that file.
- **Langfuse gets nothing unless you set it up.** With the Langfuse keys blank, nothing is queued for it. When
  it is set up, the fidelity guard's record of a shortened tool result reaches it with counts in place of the
  sentences it found lost and the model errors it met; their text stays in the local ledger.
- **The published dashboard holds numbers only.** `pnpm run dashboard:export` writes counts, token sums,
  minutes and dates, never prompts, tool names or skill names.

Problems in the tools and models you connect (Ollama, your coding tool, a downstream MCP server) belong
with those projects.
