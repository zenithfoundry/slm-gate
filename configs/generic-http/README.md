# Generic HTTP MCP Configuration

First: `npm install -g @zenithfoundry/slm-gate`, then `slm-gate init --profile starter` (or `proven` or `toolbox`,
see [Profiles](../../docs/npm/profiles.md)), the `ollama pull` line it prints, and `slm-gate doctor`
([Install](../../docs/npm/install.md)).

For clients that connect to an MCP server by web address (streamable HTTP; not the older SSE transport). Run `slm-gate serve --layer mcp --transport http` and keep it running: a client that connects by address does not start the server itself. Once running, it starts and watches the model gate the same way the stdio server does.

Only programs on this computer can connect. Other computers on your network, web pages from other sites, and clients inside a Docker container or virtual machine are refused, because this server's tools can read and change your files. Use `localhost` or `127.0.0.1` in the address, as below.

Every request must also carry slm-gate's client token, so no other program or user account on this computer can take the server over:

1. Open `~/.slm-gate/.env`. If `LLM_GATE_CLIENT_TOKEN=` has no value, put one there: `openssl rand -hex 32` prints one. The server refuses to start without it.
2. Put the token's value (the text after `LLM_GATE_CLIENT_TOKEN=`) in your client's entry, as the header `Authorization: Bearer <token>`. Without it, every request gets `401`.

**File Location:** Depends on your MCP client's configuration schema.

```json
{
  "mcpServers": {
    "slm-gate": {
      "url": "http://localhost:8788/mcp",
      "headers": { "Authorization": "Bearer <the value of LLM_GATE_CLIENT_TOKEN>" }
    }
  }
}
```

The token is a password: keep this file readable by you only, and do not commit it.

Each connection gets its own session and its own toolbox, so a client that restarts simply connects again. At most
four sessions stay open; when a fifth starts, the oldest is closed with its toolbox.

Some clients name the field `serverUrl` (Antigravity), or also need `"type": "http"` next to `url` (Gemini CLI): follow your client's MCP documentation. `8788` is `MCP_GATE_PORT`. Check with `slm-gate doctor`.
