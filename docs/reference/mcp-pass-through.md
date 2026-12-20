# What the MCP gate passes through

Every MCP message that can flow between your coding tool (the editor), the MCP gate and your
[toolbox](../README.md#glossary), and what the gate does with it. This page is the one list of the gate's
deliberate changes; anything not listed as changed should arrive as it was sent.

First checked against `src/mcp-gate/server.ts` at commit `6aa19df`, with `@modelcontextprotocol/sdk` 1.32.2, by
reading the code and by a probe session through the running gate; rows are updated with each change. Line
numbers refer to `6aa19df`; later rows name the function instead.

**Passes** means the message arrives unchanged. **Changes** names the change. **Drops** means it is lost on
the way. **Not supported** means the other side gets "Method not found" (or a capability error) back.

## Connecting

| Message | Direction | What the gate does today | Where |
| :--- | :--- | :--- | :--- |
| `initialize` from the editor | editor → gate | Answered by the gate itself. The gate holds it until it has connected the toolbox, so the toolbox can be told what the editor supports. | `serve()`, `holdUntilInitialize()` in `server.ts` |
| Editor's `clientInfo` | editor → toolbox | **Drops.** The toolbox sees the gate's own `mcp-gate-proxy` 1.0.0, never the editor's name. | `createServer()` |
| Editor's capabilities | editor → toolbox | **Changes.** The gate declares the editor's `roots` and `elicitation` (each exactly as declared) and nothing else; nothing when the editor declares none. For a toolbox reached over HTTP, each only with `DOWNSTREAM_HTTP_ROOTS=on` / `DOWNSTREAM_HTTP_ELICITATION=on`. A toolbox never sees `sampling`. | `downstreamCapabilities()` |
| Toolbox's `serverInfo` | toolbox → editor | **Changes.** The editor sees `small-language-model-gate` 1.0.0. | `server.ts:115-119` |
| Toolbox's capabilities | toolbox → editor | **Changes.** The gate advertises `tools`, with `listChanged` only when the toolbox declares it, and `logging` only when the toolbox declares it. A toolbox's `prompts`, `resources` and `completions` are not advertised. | `createServer()` |
| Toolbox's `instructions` | toolbox → editor | **Changes (deliberate).** Passed on inside the gate's own instructions, after the list of tools the gate serves and any start-up notice. | `server.ts:107-111`, `tool-names.ts:43-72` |
| `ping` | both | Answered by whichever side receives it; never forwarded. | SDK default |
| The toolbox stops | — | A toolbox that crashes, exits or sends a message too large to read (over 10 MB) is started again on the next request; requests that arrive meanwhile wait for that one new start. The call it was running fails, and the gate logs the stop on stderr. | `connectedToolbox()` in `createServer()` |

## Workspace folders (roots)

| Message | Direction | What the gate does today | Where |
| :--- | :--- | :--- | :--- |
| `roots/list` from the toolbox | toolbox → editor | **Passes** when the editor declared `roots`: asked of the editor once its handshake is done, and its answer returned unchanged. An editor that does not answer within 10 s, or fails, gives the toolbox an empty list, never a guess. | `ListRootsRequestSchema` handler in `createServer()` |
| `notifications/roots/list_changed` | editor → toolbox | **Passes** when the editor declared `roots.listChanged`. | `RootsListChangedNotificationSchema` handler in `createServer()` |
| Editor's roots, for the gate's own use | editor → gate | Read only from a non-standard `initialize.params.capabilities.roots` array, or a top-level `params.rootUri`, in stdio and HTTP mode. Standard editors send neither (they answer `roots/list`), so the gate usually has no root of its own for grounding. The array form is also rejected by the SDK's `initialize` schema, so an editor that sent it could not connect at all. | `legacyRootUri()` |

## Tools

| Message | Direction | What the gate does today | Where |
| :--- | :--- | :--- | :--- |
| `tools/list` request | editor → toolbox | **Passes** `params` whole, the editor's `cursor` and `_meta` included. At start-up the gate also reads every page itself, to name the toolbox's tools in its instructions. | `ListToolsRequestSchema` handler, `allToolNames()` |
| `tools/list` result: each tool | toolbox → editor | **Passes**: `name`, `title`, `description`, `inputSchema`, `outputSchema`, `annotations`, `icons`, `execution`, `_meta`. A field the SDK's tool schema does not know is stripped by its parser. | `server.ts:132-133` |
| `tools/list` result: the list | toolbox → editor | **Passes** every page, with its `nextCursor`, `_meta` and any other field. The gate appends `expand_elision`, `ask_elision` and (with `REPO_INDEX=on`) `find_existing` to the first page (deliberate). A toolbox tool with one of those names is left out of the list, with a warning on stderr, because the gate's own tool answers calls to it; with `REPO_INDEX=off` a toolbox's own `find_existing` is listed and answers. | `ListToolsRequestSchema` handler |
| `tools/call` request | editor → toolbox | **Passes** `params` whole, `arguments` and `_meta` (including `progressToken`) included. Calls to the gate's own tool names never reach the toolbox. | `server.ts:349-355`, `166`, `183`, `254` |
| `tools/call` result: text | toolbox → editor | **Changes (deliberate).** All text blocks are joined in order and conditioned once (shrunk, grounded, open decisions added). When that changes the text, it is placed where the first text block was and later text blocks are removed, keeping only the first block's `annotations` and `_meta`. When it changes nothing, every text block stays as sent. Either way, `mcp__<server>__<tool>` names of the toolbox's tools are rewritten to `mcp__slm-gate__<tool>`. | `tools/call` handler, `pipeline.ts`, `tool-names.ts` |
| `tools/call` result: everything else | toolbox → editor | **Passes**: pictures, audio, resource links and embedded resources (in their order, after the joined text), `isError`, `structuredContent`, the result's `_meta`, and any other result field. A result with no text block is returned exactly as sent, and so is any result whose conditioning fails (the local model or the ledger, say; logged on stderr). | `tools/call` handler |
| `notifications/tools/list_changed` | toolbox → editor | **Passes** when the toolbox declares `tools.listChanged`. The editor then lists the tools again, and the gate learns the new names from that list. The instructions, fixed at the handshake, still name the tools the toolbox served then. | `ToolListChangedNotificationSchema` handler |
| Errors from the toolbox | toolbox → editor | **Passes** the JSON-RPC error code and message. | SDK |

## Progress, cancellation, logging

| Message | Direction | What the gate does today | Where |
| :--- | :--- | :--- | :--- |
| `notifications/progress` | toolbox → editor | **Passes** when the editor asked for progress (a `progressToken` in the call's `_meta`, which reaches the toolbox unchanged): each of the toolbox's progress notices reaches the editor unchanged and in order, the last one too when it arrives together with the result. Each one also starts the call's `SLM_TIMEOUT_MS` again, so a long call that keeps reporting progress does not run out. Without a token from the editor, the toolbox is asked for no progress. | `tools/call` handler, `callDeadline()` |
| `notifications/cancelled` | editor → toolbox | **Drops.** The gate stops answering the cancelled call, but the toolbox keeps running it, and the gate still conditions the result and writes its ledger row. | `server.ts:352-355` |
| `notifications/message` (logging) | toolbox → editor | **Passes**, unchanged, when the toolbox declares `logging`; the gate then declares `logging` to the editor too. The gate's own log goes to stderr, never here. | `LoggingMessageNotificationSchema` handler |
| `logging/setLevel` | editor → toolbox | **Passes** when the toolbox declares `logging`; the toolbox alone decides which messages pass the level. Not supported otherwise. | `SetLevelRequestSchema` handler |

## Questions to the person (elicitation)

| Message | Direction | What the gate does today | Where |
| :--- | :--- | :--- | :--- |
| `elicitation/create` | toolbox → editor | **Passes** when the editor declared `elicitation`: the question goes to the editor once its handshake is done, and the person's answer (`accept` with its content, `decline` or `cancel`) comes back unchanged. The gate never answers it, never logs the answers and sets no time limit of its own: it waits as long as the toolbox does, and the toolbox's cancellation ends the wait. While a question waits, no tool call runs out of `SLM_TIMEOUT_MS`, and once it is answered every call's limit starts again. The gate cannot tell which call asked (the toolbox's question does not say), so one question holds every call's limit. | `ElicitRequestSchema` handler, `callDeadline()` |
| `notifications/elicitation/complete` | toolbox → editor | **Passes** when the editor declared `elicitation.url`. | `ElicitationCompleteNotificationSchema` handler |

With the gate in HTTP mode (`MCP_GATE_TRANSPORT=http`), a question is sent on the editor's open event stream, not
on the response stream of the tool call that caused it; an editor that keeps no event stream open does not see it.

## Not supported

`prompts/*`, `resources/*` (and their `list_changed` and `updated` notifications), `completion/complete`,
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
