# What the MCP gate passes through

Every MCP message that can flow between your coding tool (the editor), the MCP gate and your
[toolbox](../README.md#glossary), and what the gate does with it. This page is the one list of the gate's
deliberate changes; anything not listed as changed should arrive as it was sent.

First checked against `src/mcp-gate/server.ts` at commit `6aa19df`, with `@modelcontextprotocol/sdk` 1.32.2, by
reading the code and by a probe session through the running gate; rows are updated with each change. Line
numbers refer to `6aa19df`; later rows name the function instead. Since 2.0.0 the package pins the SDK at exactly
1.32.3.

**Passes** means the message arrives unchanged. **Changes** names the change. **Drops** means it is lost on
the way. **Not supported** means the other side gets "Method not found" (or a capability error) back.

## Connecting

| Message | Direction | What the gate does today | Where |
| :--- | :--- | :--- | :--- |
| `initialize` from the editor | editor → gate | Answered by the gate itself. The gate holds it until it has connected the toolbox, so the toolbox can be told what the editor supports. A toolbox that has not finished its handshake and first tool list within `DOWNSTREAM_CONNECT_TIMEOUT_MS` (20 s) is stopped, and the gate stops with a message saying why and what to do, before the editor gives up on its own. In HTTP mode each editor connection gets its own session, with its own toolbox; at most four stay open, and the oldest is closed with its toolbox. | `serve()`, `holdUntilInitialize()` in `server.ts` |
| Editor's `clientInfo` | editor → toolbox | **Drops.** The toolbox sees the gate's own `mcp-gate-proxy` 1.0.0, never the editor's name. | `createServer()` |
| Editor's capabilities | editor → toolbox | **Changes.** The gate declares the editor's `roots` and `elicitation` (each exactly as declared) and nothing else; nothing when the editor declares none. For a toolbox reached over HTTP, each only with `DOWNSTREAM_HTTP_ROOTS=on` / `DOWNSTREAM_HTTP_ELICITATION=on`. A toolbox never sees `sampling`. | `downstreamCapabilities()` |
| Toolbox's `serverInfo` | toolbox → editor | **Changes.** The editor sees `small-language-model-gate` 1.0.0. | `server.ts:115-119` |
| Toolbox's capabilities | toolbox → editor | **Changes.** The gate advertises `tools`, with `listChanged` only when the toolbox declares it, and `logging` only when the toolbox declares it. A toolbox's `prompts` and `resources` are advertised, as the toolbox declared them, only with `DOWNSTREAM_PROMPTS_AND_RESOURCES=on`; `completions` never. | `createServer()` |
| Toolbox's `instructions` | toolbox → editor | **Changes (deliberate).** Passed on inside the gate's own instructions, after the list of tools the gate serves and any start-up notice. | `server.ts:107-111`, `tool-names.ts:43-72` |
| `ping` | both | Answered by whichever side receives it; never forwarded. | SDK default |
| The toolbox stops | — | A toolbox that crashes, exits or sends a message too large to read (over 10 MB) is started again on the next request; requests that arrive meanwhile wait for that one new start. The new start has the same `DOWNSTREAM_CONNECT_TIMEOUT_MS`; if it runs out, those requests fail, the gate keeps running, and the next request tries again. The call it was running fails, and the gate logs the stop on stderr. After the new start, the toolbox is sent the editor's last `logging/setLevel` again, and the editor gets `notifications/tools/list_changed` when the gate declared it, so it lists the tools again. A toolbox reached over HTTP that answers 404 (it no longer knows the gate's session) is treated the same way: that call fails and the next request starts a new session. | `connectedToolbox()` in `createServer()` |
| The gate stops | gate → toolbox | When the editor closes the gate, or it gets SIGTERM or SIGINT, it closes a stdio toolbox it started (its input first, then SIGTERM after 2 s, then SIGKILL) while it finishes sending to Langfuse, and does not start it again. No toolbox is left running after the gate. | `closeToolbox()` in `createServer()`, `src/shutdown.ts` |

## Workspace folders (roots)

| Message | Direction | What the gate does today | Where |
| :--- | :--- | :--- | :--- |
| `roots/list` from the toolbox | toolbox → editor | **Passes** when the editor declared `roots`: asked of the editor once its handshake is done, and its answer returned unchanged. An editor that does not answer within 10 s, or fails, gives the toolbox an empty list, never a guess. | `ListRootsRequestSchema` handler in `createServer()` |
| `notifications/roots/list_changed` | editor → toolbox | **Passes** when the editor declared `roots.listChanged`. | `RootsListChangedNotificationSchema` handler in `createServer()` |
| Editor's roots, for `find_existing` | gate → editor | With `REPO_INDEX=on` and an editor that declared `roots`, the gate asks the editor's `roots/list` itself once the handshake is done, and again after each `notifications/roots/list_changed`, and searches the first folder. An editor that does not answer within 10 s leaves `find_existing` with no folder, and it says so. | `askEditorFolder()` in `createServer()` |
| Editor's roots, for conditioning | editor → gate | Read only from a non-standard `initialize.params.capabilities.roots` array, or a top-level `params.rootUri`, in stdio and HTTP mode. Standard editors send neither (they answer `roots/list`), so conditioning usually has no root for grounding. Kept that way on purpose: grounding with the folder from `roots/list` would change what conditioning adds and the token figures it records. The array form is also rejected by the SDK's `initialize` schema, so an editor that sent it could not connect at all. | `legacyRootUri()` |

## Tools

| Message | Direction | What the gate does today | Where |
| :--- | :--- | :--- | :--- |
| `tools/list` request | editor → toolbox | **Passes** `params` whole, the editor's `cursor` and `_meta` included. At start-up the gate also reads every page itself, to name the toolbox's tools in its instructions. | `ListToolsRequestSchema` handler, `allToolNames()` |
| `tools/list` result: each tool | toolbox → editor | **Passes**: `name`, `title`, `description`, `inputSchema`, `outputSchema`, `annotations`, `icons`, `execution`, `_meta`. A field the SDK's tool schema does not know is stripped by its parser. | `server.ts:132-133` |
| `tools/list` result: the list | toolbox → editor | **Passes** every page, with its `nextCursor`, `_meta` and any other field. The gate appends `expand_elision`, `ask_elision` and (with `REPO_INDEX=on`) `find_existing` to the first page (deliberate). A toolbox tool with one of those names is left out of the list, with a warning on stderr, because the gate's own tool answers calls to it; with `REPO_INDEX=off` a toolbox's own `find_existing` is listed and answers. | `ListToolsRequestSchema` handler |
| `tools/call` request | editor → toolbox | **Passes** `params` whole, `arguments` and `_meta` (including `progressToken`) included. Calls to the gate's own tool names never reach the toolbox. | `server.ts:349-355`, `166`, `183`, `254` |
| `tools/call` result: text | toolbox → editor | **Changes (deliberate).** All text blocks are joined in order and conditioned once (shrunk, grounded, open decisions added). When that changes the text, it is placed where the first text block was and later text blocks are removed, keeping only the first block's `annotations` and `_meta`. When it changes nothing, every text block stays as sent. Either way, a reference `mcp__<server>__<tool>` (or `mcp_<server>_<tool>`) whose `<tool>` is one of the toolbox's tools is rewritten to `mcp__slm-gate__<tool>`, whatever `<server>` is: the gate cannot know what name an editor or a skill gives the toolbox. A reference to another server's tool that happens to share a toolbox tool's name is rewritten too; that call then reaches the toolbox's tool of that name. | `tools/call` handler, `pipeline.ts`, `tool-names.ts` |
| `expand_elision` of a file read | gate → toolbox | **Changes (deliberate).** When the cut result came from the toolbox's `read_file` or `view_file` (exact names), the gate calls that tool again with the original arguments and shows the fresh text, so an edit made since is not hidden behind the stored copy. An error result, a result with no text, or a failed call falls back to the stored original. The stored original and its row are never changed. | `expand_elision` handler | `tools/call` handler, `pipeline.ts`, `tool-names.ts` |
| `tools/call` result: everything else | toolbox → editor | **Passes**: pictures, audio, resource links and embedded resources (in their order, after the joined text), `isError`, `structuredContent`, the result's `_meta`, and any other result field. A result with no text block is returned exactly as sent, and so is any result whose conditioning fails (the local model or the ledger, say; logged on stderr). | `tools/call` handler |
| `notifications/tools/list_changed` | toolbox → editor | **Passes** when the toolbox declares `tools.listChanged`. The editor then lists the tools again, and the gate learns the new names from that list. The instructions, fixed at the handshake, still name the tools the toolbox served then. | `ToolListChangedNotificationSchema` handler |
| Errors from the toolbox | toolbox → editor | **Passes** the JSON-RPC error code and message. | SDK |

## Progress, cancellation, logging

| Message | Direction | What the gate does today | Where |
| :--- | :--- | :--- | :--- |
| `notifications/progress` | toolbox → editor | **Passes** when the editor asked for progress (a `progressToken` in the call's `_meta`, which reaches the toolbox unchanged): each of the toolbox's progress notices reaches the editor unchanged and in order, the last one too when it arrives together with the result. Each one also starts the call's `DOWNSTREAM_TIMEOUT_MS` again, so a long call that keeps reporting progress does not run out. Without a token from the editor, the toolbox is asked for no progress. | `tools/call` handler, `callDeadline()` |
| `notifications/cancelled` | editor → toolbox | **Passes.** The editor's cancellation of a tool call reaches the toolbox (the gate cancels its own request for that call), and the gate stops waiting. A result that arrives anyway is neither conditioned nor recorded: nobody reads it. The same holds for a call that runs out of `DOWNSTREAM_TIMEOUT_MS`: the toolbox is told to stop. | `tools/call` handler |
| `notifications/message` (logging) | toolbox → editor | **Passes**, unchanged, when the toolbox declares `logging`; the gate then declares `logging` to the editor too. The gate's own log goes to stderr, never here. | `LoggingMessageNotificationSchema` handler |
| `logging/setLevel` | editor → toolbox | **Passes** when the toolbox declares `logging`; the toolbox alone decides which messages pass the level. Not supported otherwise. | `SetLevelRequestSchema` handler |

## Questions to the person (elicitation)

| Message | Direction | What the gate does today | Where |
| :--- | :--- | :--- | :--- |
| `elicitation/create` | toolbox → editor | **Passes** when the editor declared `elicitation`: the question goes to the editor once its handshake is done, and the person's answer (`accept` with its content, `decline` or `cancel`) comes back unchanged. The gate never answers it, never logs the answers and sets no time limit of its own: it waits as long as the toolbox does, and the toolbox's cancellation ends the wait. While a question waits, no tool call runs out of `DOWNSTREAM_TIMEOUT_MS`, and once it is answered every call's limit starts again. The gate cannot tell which call asked (the toolbox's question does not say), so one question holds every call's limit. | `ElicitRequestSchema` handler, `callDeadline()` |
| `notifications/elicitation/complete` | toolbox → editor | **Passes** when the editor declared `elicitation.url`. | `ElicitationCompleteNotificationSchema` handler |

### Prompts and resources (`DOWNSTREAM_PROMPTS_AND_RESOURCES=on`)

Off by default: an editor that also lists the toolbox on its own would show its slash commands twice. On, each
passes only when the toolbox declared it, and is never conditioned or recorded: a prompt or a resource is what the
person picked, not tool output.

| Message | Direction | What the gate does | Where |
| :--- | :--- | :--- | :--- |
| `prompts/list`, `prompts/get` | editor → toolbox | **Passes** unchanged both ways (cursor, arguments and `_meta` included), with the editor's cancellation and `DOWNSTREAM_TIMEOUT_MS`. | `createServer()` |
| `resources/list`, `resources/templates/list`, `resources/read` | editor → toolbox | **Passes** unchanged both ways, the same way. | `createServer()` |
| `resources/subscribe`, `resources/unsubscribe` | editor → toolbox | **Passes** when the toolbox declared `resources.subscribe`. | `createServer()` |
| `notifications/prompts/list_changed`, `notifications/resources/list_changed`, `notifications/resources/updated` | toolbox → editor | **Passes** when the toolbox declared the matching `listChanged` or `subscribe`. | `createServer()` |

With the gate in HTTP mode (`MCP_GATE_TRANSPORT=http`), a question (and the toolbox's `roots/list`) is sent on the
response stream of a tool call that is still open, the latest one, so an editor that keeps no standalone event
stream open still sees it. The toolbox's question does not say which call asked; any open call's stream reaches the
editor. A question asked while no call is open goes on the standalone stream.

## Not supported

`prompts/*` and `resources/*` while `DOWNSTREAM_PROMPTS_AND_RESOURCES` is off, `completion/complete`,
`sampling/createMessage` (deprecated in the 2026-07-28 specification; the gate does not use it) and the
experimental `tasks/*` requests. The editor or the toolbox gets "Method not found". A `tools/call` with a
`task` parameter is passed on as it came.

## What a toolbox can rely on when the gate starts it

A stdio toolbox (`DOWNSTREAM_MCP` with `command`) is started:

- **with the gate's environment minus every slm-gate setting**, plus its own `DOWNSTREAM_MCP` `env` on top. No
  slm-gate setting (provider keys, the client token, `CLOUD_API_KEY`, the Langfuse keys or any other) reaches it
  (`withoutSlmGateSettings`, `server.ts:97`). The MCP SDK also passes `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`
  and `USER`, which the gate's environment already holds. `SLM_GATE_HOME`, read outside the settings schema
  (`src/home-dir.ts`), is removed too, and so is any other line of slm-gate's own `.env` (an old setting, a key
  kept there for a script) unless the editor's environment set that variable itself;
- **in the gate's working folder**, which is the folder the coding tool started the gate in. Coding tools differ
  in what that folder is, so a toolbox should ask for roots rather than read its working folder.

An HTTP toolbox (`DOWNSTREAM_MCP` with `url`) is connected to at that address, with the setting's `headers` (an
access token, say) on every request.

Tests: `tests/mcp-gate/downstream-contract.test.ts` and `tests/mcp-gate/http-downstream-headers.test.ts`, with
the generic fake toolbox in `tests/mcp-gate/fake-downstream.ts`.

## The metrics baseline

`tests/mcp-gate/metrics-baseline.test.ts` runs one scripted session through the real gate (tools/list; a short
text result, text with a picture, a picture alone, an error result, a long result that is cut, `expand_elision`,
`ask_elision` twice, the long result again) and compares the ledger rows it writes with
`metrics-baseline.fixture.json`. A change to the gate that changes a row fails it on purpose.
