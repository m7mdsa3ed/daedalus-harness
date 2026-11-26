# Daedalus Harness — MCP 2026 extensions: skills, tasks, elicitation, file uploads

**Status: planned.** Nothing built yet. When it lands, the rule goes in `CLAUDE.md` › MCP,
skills, commands, workflows and the mechanism in `docs/mcp-and-workflows.md`.

## What it is

The MCP 2026-07-28 revision and its official extensions let a server do four things beyond
tools, prompts and resources:

| Extension | Identifier | What a server does |
|---|---|---|
| Skills over MCP (beta, SEP-2640) | `io.modelcontextprotocol/skills` | Publishes `SKILL.md` directories: `skills/list`, `skills/get`, files over `resources/read` |
| Tasks (GA, SEP-2663) | `io.modelcontextprotocol/tasks` | Answers a `tools/call` with a `taskId` (`resultType: "task"`); the client polls `tasks/get`, answers `input_required` with `tasks/update`, stops with `tasks/cancel` |
| Elicitation (core, GA) | — | Asks the user mid-call through a form or a URL |
| File uploads (experimental) | `x-mcp-file` in a tool's input schema | Moves file bytes out of band, so they do not pass through model context or JSON-RPC |

Every extension is opt-in on both sides: the client declares it under
`_meta["io.modelcontextprotocol/clientCapabilities"].extensions` on each request, and the server
under `capabilities.extensions` in its `server/discover` answer.

**Who has to implement this.** Claude Code threads already get all four from Claude Code's own
MCP client, and nothing here changes them. Two MCP clients belong to the harness, and both are
built on `@modelcontextprotocol/sdk` **1.30**, the v1 line, which implements none of the
extensions:

- the Daedalus agent's client, `agent/src/mcp.ts` (tools in front of the model), and
- the server's catalog client, `server/src/mcp-check.ts` (Settings › MCP, the composer's `/`
  and `@` lists).

**Elicitation already works** for the Daedalus agent: `agent/src/mcp-hooks.ts` forwards forms
and URLs as ACP `elicitation/create`. That path must keep working through the migration, and
tasks reuse it for `input_required`.

## The SDK

- `@modelcontextprotocol/client` **2.4.0** (the v2 line, implementing 2026-07-28). Clients
  connect with a `server/discover` probe and fall back to `initialize` for 2025-era servers. It
  ships skills as the subpath `@modelcontextprotocol/client/ext/skills`. Migration guide:
  `ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28`.
- `@modelcontextprotocol/ext-tasks` **0.2.3**: `createTaskSessionFromClient(client, …)` /
  `withTasks(session)` wraps a v2 `Client` and handles a polymorphic `tools/call`, polling,
  input routing and cancellation; `isCreateTaskResultV2` checks the result shape.
- File uploads has no published package yet; the spec is a draft in
  `modelcontextprotocol/experimental-ext-file-uploads`.

v1 keeps receiving fixes until at least 2027-01. A 2026-era client talks to a 2025-era
server, so our own `server/src/*-mcp.ts` servers can stay on v1 while the clients move.

## Phases

Each phase ships on its own, with its tests and its `CHANGELOG.md` line.

### Phase 1 — The Daedalus agent's client moves to SDK v2

`agent/src/mcp.ts`, `agent/src/mcp-hooks.ts`, `agent/package.json`.

- Replace `@modelcontextprotocol/sdk` with `@modelcontextprotocol/client`. Pin it exactly, like
  the ACP SDK, because an extension's beta wire shape can change between minors.
- Connect with version negotiation (`server/discover`, then `initialize`). Keep the three
  transports (stdio, SSE, streamable HTTP) and `CONNECT_TIMEOUT_MS`.
- Port the request handlers (sampling, roots, elicitation) and the notification handlers
  (logging, `list_changed`) from v1's schema objects to v2's string method names. Nothing is
  allowed to change in behaviour: `McpHooks` and `McpHandle` keep the same shape, so
  `app.ts`, `turn.ts` and `tools/index.ts` do not change.
- Gate: `pnpm test:mcp-features`, `pnpm test:mcp-prompts`, `pnpm test:tools`, then the whole
  `pnpm test`; `pnpm exec tsc --noEmit`. Add one test case against a 2025-era (v1) server
  fixture to cover the fallback.

### Phase 2 — Skills in the Daedalus agent

`agent/src/mcp.ts`, `agent/src/commands.ts` (`SkillDef`), `agent/src/turn.ts:1631`, a new
`agent/src/tools/read-skill.ts`.

- After connecting, a server that declares the skills extension is asked `skills/list` (paged
  with `nextCursor`). Store each entry on `McpHandle.skills` as
  `{ server, uri, name, description, resources }`. **Identity is server + URI, never the
  name**, because the spec says names are not unique.
- `SkillDef` gets an origin: `{ kind: "file", path } | { kind: "mcp", server, uri }`. The Skills
  section in `turn.ts` lists both kinds, labelling an MCP skill with its server
  (`code-review (from shopify)`), and subagents still get no skills.
- A `read_skill` tool loads an MCP skill: it reads `SKILL.md` through `resources/read`, and a
  supporting file by its manifest URI. It checks each file's sha256 against the manifest
  `digest` and refuses a mismatch as an error result. For `resources: "dynamic"` there is
  nothing to check, and the tool says so. A file skill is still read with `read_file`, so
  only the MCP origin gets the new tool.
- `skills/list` answers carry `ttlMs`: cache the listing per connection for that long, and
  refresh it at the next turn boundary after it expires, never in the middle of a turn.
- A server that declares the extension but fails `skills/list` keeps its tools. The failure
  goes into `handle.failures`, the same as a failed prompt listing.
- Test: a fixture server serving two skills (one static, one dynamic) and one wrong digest,
  added to `test/mcp-features.test.ts`.

### Phase 3 — Skills in the catalog and Settings

`server/src/mcp-check.ts`, `client/src/lib/settings.ts` (the client's `McpCheckResult`),
`client/src/components/settings/mcp-detail.tsx`, `client/src/components/settings/mcp.tsx`.

- Move `mcp-check.ts` to the v2 client, with the same pooled-client-per-row bargain.
- Add `skills?: McpCheckEntry[]` to `McpCheckResult` (name, description, URI, manifest size).
  It is stored inside `mcp_catalog.result`, which is `jsonb`, so **there is no schema change**,
  and an old remembered result simply has no skills until its TTL expires.
- `mcp-detail.tsx` gets a Skills section in its rail. Each skill's contract view shows the
  frontmatter as fields and the file manifest as a list, with the `SKILL.md` text one fold
  below. As with every entry on that page, this only displays the skill; nothing runs.
- The library row's badge counts skills beside tools, prompts and resources
  (`useMcpCatalog`).
- Gate: `pnpm test:mcp-check`, server and client typecheck.

### Phase 4 — Tasks in the Daedalus agent

`agent/src/mcp.ts` (`mcpTool`), `agent/src/mcp-hooks.ts`.

- Declare `io.modelcontextprotocol/tasks` on every `tools/call`, and wrap the client with
  `ext-tasks`.
- When a call comes back as a `CreateTaskResult`, poll `tasks/get` at the server's
  `pollIntervalMs`, or use `notifications/tasks` where the server offers them. Each
  `statusMessage` goes to `extras.onProgress`, which the tool row already draws.
- `input_required`: each entry in `inputRequests` that is an elicitation goes through the same
  `hooks.elicit` door, and the answers return with `tasks/update`. Any other request type is
  answered with an error, so the server is not left waiting.
- The turn's abort sends `tasks/cancel` and stops polling. Cancellation is cooperative, so the
  tool reports "cancelled" rather than waiting for the server to confirm.
- **A task is not limited by `CALL_TIMEOUT_MS`.** That limit covers only the `tools/call`
  that creates the task; polling has no deadline other than the task's `ttlMs`.
- The turn **waits** for the result, the same as for any other tool call (decision 2).
- Test: a fixture tool that returns a task, reports progress, asks one `input_required`
  elicitation and completes; plus a cancel case.

### Phase 5 — Task ids survive a restart

`agent/src/persistence.ts`.

- While a task is running, the agent writes `{ toolCallId, server, taskId }` to the session's
  JSONL as a pending record. A failed attempt still persists nothing unfinished: the tool's
  step is not written until its result comes back, so the record sits beside the step, not
  inside it.
- On `session/load`, a pending task whose server is connected again is polled to its end, and
  its result is offered to the model as a note at the next turn. The tool is never called
  again, because calling it again repeats a side effect the user already paid for.

### Phase 6 — Our own MCP servers adopt the features

`server/src/agents-mcp.ts`, `server/src/harness-mcp.ts`, the other `server/src/*-mcp.ts`. This
is the phase that moves them to `@modelcontextprotocol/server` v2.

- `agents-mcp`: a run that outlasts `waitSec` returns a Task instead of an id plus an
  instruction not to poll. Claude Code then waits on it natively, and the Daedalus agent does
  so through phase 4. The `<task-notification>` path stays for clients that do not declare
  the extension.
- `harness-mcp`: destructive operations (deleting a project, a profile or a thread) ask for a
  confirmation through elicitation before acting, if the client declared it.
- The built-in servers publish their usage notes as skills (`skill://harness/…`), replacing
  part of what their `instructions` string carries today, so it loads only when needed.
- Gate: `pnpm test:workflow-routes`, `pnpm test:harness`, `pnpm test:task-agent`.

### Phase 7 — File uploads (deferred)

Do not start this until the draft is proposed as a SEP or published as a package. The shape
is known: a tool argument marked `x-mcp-file` takes a path from the model, and the agent reads
the file and uploads the bytes, inline as base64 or through the upload the server asks for.
It then retries the call with the arguments unchanged. A file a tool returns is listed in the
result's `_meta` and saved into the cwd. The model only ever sees a path and a size.

## Decisions

1. **MCP skills are not copied into a runtime's `workspaceLayout` directory.** Copying would
   give OpenCode the skills, but they would stop updating along with the server, and Codex,
   which declares no directory, would still get nothing. Claude Code reads skills natively and
   the Daedalus agent reads them through phase 2. Revisit this if a runtime asks for it.
2. **A task blocks the turn first; running in the background comes later.** Waiting fits the
   existing tool-call model, including the hold-on-error rules. Running in the background
   would reuse the `<task-notification>` channel and `background` state, and is its own
   design.
3. **The clients move first and our servers last.** A 2026-era client still speaks to a
   2025-era server, so phase 1 does not wait on `server/src/*-mcp.ts`.

## Risks

- **The v2 SDK breaks the API**: there is no `initialize`-only `Client`, schemas become string
  method names, and the transport constructors change. Phase 1 is a port with no new
  features, so a regression is easy to bisect.
- **Skills are beta**: the `skills/list` shape may still change. Pinning the SDK exactly and
  keeping the reader in one function limits the damage.
- **A skill is text from a third party that enters the model's context.** The digest check
  catches tampering in transit but not a malicious server. An MCP skill is labelled with its
  server in the listing, so the model and the reader can see where it came from.
- **Some servers will never answer a task**: a `ttlMs` that runs out is reported as a failed
  tool call, never as a hold.
