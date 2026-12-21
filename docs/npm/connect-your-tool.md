# Connect your tool

The MCP entry for each coding tool, and which tools can also send their AI requests through the gate.

Every tool needs the same MCP entry: an MCP server named `slm-gate` that runs the command `slm-gate` with the
argument `mcp`. Only the file and its format differ. Each page below shows it, and the `npx` form for a tool
that should start `slm-gate` without installing it.

| Tool | Page |
| :--- | :--- |
| Antigravity (IDE, Antigravity 2, `agy` CLI) | [configs/antigravity](../../configs/antigravity/README.md) |
| Claude Code (CLI, VS Code and JetBrains extensions) | [configs/claude-code](../../configs/claude-code/README.md) |
| Claude Desktop | [configs/claude-desktop](../../configs/claude-desktop/README.md) |
| Cline, Continue, OpenCode | [configs/cline-continue-opencode](../../configs/cline-continue-opencode/README.md) |
| Cursor | [configs/cursor](../../configs/cursor/README.md) |
| Codex | `codex mcp add slm-gate -- slm-gate mcp` (CLI and IDE extension share `~/.codex/config.toml`) |
| Gemini CLI | `gemini mcp add -s user slm-gate slm-gate mcp` (without `-s user` it works in one folder only) |
| Any other tool that starts MCP servers | [generic stdio](../../configs/generic-stdio/README.md) |
| Any tool that connects by web address | [generic HTTP](../../configs/generic-http/README.md) (needs `LLM_GATE_CLIENT_TOKEN`, sent as `Authorization: Bearer`) |

Restart the tool after adding the entry. It then shows `slm-gate` as connected, with your toolbox's tools under
it if you have one. `slm-gate doctor` checks the rest.

A value in the entry's `env` block applies to that tool's MCP gate only; the shared model gate reads only
`~/.slm-gate/.env` ([Where settings come from](install.md#where-settings-come-from)).

## Send the tool's AI requests through the gate too

Tools that let you change where their AI requests go can send them through the model gate, which shrinks the
large command, search and listing output in each request before it leaves your computer, then passes the request
to the same provider with the tool's own login or key. Nothing is billed differently; less is sent.

**Run `slm-gate doctor`.** Its "Coding tool settings" section prints the exact line for each tool, with your
current port. Copy it from there rather than from memory: each tool wants the address in a slightly different
form (with or without `/v1`, or the full path), and the lines change when you change `LLM_GATE_PORT`.

| Tool | MCP gate | Model gate | Login that works through the model gate |
| :--- | :---: | :---: | :--- |
| **Claude Code** (CLI, VS Code and JetBrains extensions) | yes | yes | claude.ai Pro/Max login or API key |
| **Codex** (CLI and IDE extension) | yes | yes | ChatGPT login or API key |
| **Gemini CLI**, **Antigravity CLI (`agy`)** | yes | yes | Gemini API key only |
| **Cline, Roo Code, Kilo Code, Continue, OpenCode, Zed, Junie CLI, Aider** | yes | yes | your own API key |
| **GitHub Copilot Chat** (Custom Endpoint) | yes | yes | your own API key |
| **Cursor, Windsurf** | yes | no | |
| **Claude Desktop** (chat and its Code tab), **claude.ai** | yes | no | |
| **Antigravity IDE / Antigravity 2** | yes | no | |
| **Gemini Code Assist, the ChatGPT and Gemini apps** | not covered here | no | |

Why some tools cannot:

- **Cursor and Windsurf** send every model request through the vendor's own servers first, and those servers
  cannot reach a server on your computer.
- **Claude Desktop, claude.ai, Antigravity IDE, Gemini Code Assist, and the ChatGPT and Gemini apps** have no
  setting for the model's address.
- **Gemini CLI and `agy` with a Google-account login** ignore the address setting, and Google's terms say using
  that login through other tools may get the account suspended. Use a Gemini API key.
- **Models bundled in a tool's own subscription** (Cline, Kilo, Copilot and others) cannot be redirected; only
  your own API key can.

> **Claude Pro/Max login through the gate.** Claude Code keeps using your claude.ai login when only its address
> is changed; Anthropic documents this. Anthropic's legal terms also say developers may not "intermediate
> Claude.ai credentials or session tokens". `slm-gate` only passes your own login from your own tool to
> Anthropic, on your own computer, but check the terms yourself before relying on it.

**Only programs on this computer can reach the gate.** Other computers on your network cannot connect, a web
page from another site is refused, and so is a coding tool running inside a Docker container or a virtual
machine.

## Automated clients with no key of their own

A program on this computer that holds no provider key (a bot or agent you run, not a coding tool with its own
login) can send its requests through the model gate and use a key the gate holds. It names the provider in an
`x-llm-upstream` header:

| `x-llm-upstream` | Paths it accepts | Goes to | Key the gate adds |
| :--- | :--- | :--- | :--- |
| `anthropic` | `/v1/messages`, `/v1/messages/count_tokens` | `UPSTREAM_ANTHROPIC_URL` | `UPSTREAM_ANTHROPIC_KEY` as `x-api-key`, plus `anthropic-version: 2023-06-01` when the request names no version |
| `openai` | `/v1/chat/completions`, `/v1/responses` | `UPSTREAM_OPENAI_URL` | `UPSTREAM_OPENAI_KEY` as `Authorization: Bearer` |
| `google` | `/v1/chat/completions` | `UPSTREAM_GEMINI_OPENAI_URL` (Gemini's OpenAI-compatible API) | `UPSTREAM_GEMINI_KEY` as `Authorization: Bearer` |
| `mistral` | `/v1/chat/completions` | `UPSTREAM_MISTRAL_URL` | `UPSTREAM_MISTRAL_KEY` as `Authorization: Bearer` |
| `ollama` | `/v1/chat/completions` | `UPSTREAM_OLLAMA_URL` (blank: `OLLAMA_HOST` followed by `/v1`) | none |

Set it up once, one step at a time:

1. Find slm-gate's settings file: `slm-gate doctor` prints it ("Settings file is present (…)"). It is
   `~/.slm-gate/.env` for an npm install, and `.env` in the checkout when you run slm-gate from source
   (`pnpm run slm-gate doctor`). With both on one computer, the running gate reads the one of the install that
   started it.
2. Open it in an editor and put each provider key after its `UPSTREAM_…_KEY=`. A file made before these
   settings existed has no such lines: add each one once. Keep one line per setting; when a name appears twice,
   the last line wins.
3. Restart the model gate: `slm-gate restart` (from source: `pnpm run slm-gate restart` in the checkout). It
   sees a key and no token, so before the gate starts it writes `LLM_GATE_CLIENT_TOKEN=` with a new random token
   into the same file, makes the file readable by you only, and prints where. You make nothing yourself. (A token
   that is already set is never replaced; one you set yourself must be at least 32 characters.)
4. Give your client that token's **value**: the 64 characters after `LLM_GATE_CLIENT_TOKEN=` in the settings
   file. The client must send it in an `x-llm-gate-token` header on every request, next to `x-llm-upstream`.
   Where the client keeps the value is up to the client, usually its own `.env` under a name its code reads.
   Copying it there does nothing until the client's code puts it in that header.

To try it, run this in a terminal. It reads the token from the settings file (here an npm install's; from
source, use `.env` in the checkout) and passes it to curl through a pipe, so the token is never typed, shown, or
visible to other accounts in the process list:

```bash
curl http://localhost:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -H 'x-llm-upstream: mistral' \
  -H @<(grep '^LLM_GATE_CLIENT_TOKEN=' ~/.slm-gate/.env | tail -n 1 | sed 's/^LLM_GATE_CLIENT_TOKEN=/x-llm-gate-token: /') \
  -d '{"model":"mistral-small-latest","messages":[{"role":"user","content":"hi"}]}'
```

The gate adds the key only when all of these hold. Otherwise it forwards the request as it came, with no key,
and a provider that needs one answers `401`; the gate's log line for the request says which rule failed, after
`key_withheld=`:

- The request names its upstream.
- It carries no login of its own: no `authorization`, `x-api-key` or `x-goog-api-key` header. A client that
  sends its own key keeps using it.
- The connection comes from a loopback address (this computer).
- No web page sent it: it has no `Origin`, `Sec-Fetch-Site` or `Sec-Fetch-Dest` header. Programs send none;
  browsers always do. (Node's `fetch` sends `Sec-Fetch-Mode`, which is fine.)
- Its `x-llm-gate-token` header matches `LLM_GATE_CLIENT_TOKEN`. No key is used until the token is set: without
  it, any program on this computer could spend your keys.

The key then goes only over https, with the provider's certificate checked, or to an address on this computer.
And, as ssh does with a private key, no key is used while the settings file can be read or changed by another
user account on this computer: fix it with `chmod 600` on that file, which counts at once.

The other answers, and nothing is forwarded for either:

- `400`: the `x-llm-upstream` value is unknown, or that upstream does not accept the path (for example
  `anthropic` on `/v1/chat/completions`).
- `503`: the gate cannot use that key safely. The message says what to fix: the key is not set,
  `LLM_GATE_CLIENT_TOKEN` is not set, the upstream's address is not https, or the settings file can be read or
  changed by other user accounts. Fix it in slm-gate's settings file, then run `slm-gate restart` (a `chmod 600`
  needs no restart). The gate reads only that file: a key in your shell or in a tool's MCP `env` block is never
  seen.

The gate never forwards its own two headers. Each request's ledger row names the provider (`upstream` in its
`meta`) and carries `gate_key: 1` when it went out on the gate's key, so a cost or a failure can be traced to one
provider and one key. Streaming, timeouts and the shrinking of tool output work as they do for coding tools. A
request without `x-llm-upstream` is forwarded exactly as before and never gets a key.

---

Next: [Daily use](daily-use.md)
