# MCP servers, skills, commands & workflows

_Extracted from CLAUDE.md; the rationale behind the rules summarised there._

## Built-in MCP servers are library rows

- **The harness's own MCP servers are library rows, not profile toggles.** Web search and
  the knowledge base used to be `webSearch`/`knowledge` opt-ins on the profile (with per-profile
  search overrides); they are `mcp_servers.type = "builtin"` rows now — `BUILTIN_MCP` in
  `library.ts`, fixed ids `builtin:web-search` / `builtin:knowledge` — linked by a project, a
  profile or a thread exactly like any other server. The row is a *handle*: it stores no
  command, env or credentials, and `mcpServersFor` resolves it at spawn to `websearchServer()`
  (the default `search_providers` row, live, so a token is never cached in a row) or
  `knowledgeServer(project)` (the thread's project id in env — which is why it could never be a
  stored command). A linked web-search row resolves to *nothing* while no backend is configured: a
  tool that cannot answer is not advertised. `session.websearchViaMcp` — what makes the bridge disallow the runtime's own
  web tools and what gates usage recording — is now "the resolved list contains it",
  for any agent. **Which tools those are is the agent row's** (`AgentDef.builtinTools`, seed
  20: `{via: "acp-meta", tools: {webSearch: ["WebSearch", "WebFetch"], workflow:
  ["Workflow"]}}` on claude-code, plus seed 41's `subagent: ["Agent", "Task"]`, nothing on the
  rest): the bridge spells no tool name, so an
  agent with no declaration keeps its built-ins beside ours — which is all the harness can
  honestly do without a door to close them — and a runtime that grows one says so on its row.
  **The disallow travels with an allow rule for `mcp__web-search`**
  (`AcpBridge.claudeMeta`): a disallowed tool becomes one of the session's
  `alwaysDenyRules`, which the auto-mode classifier's prompt lists as "User Deny Rules" with
  a standing order to block the same effect reached through another tool — and a web search
  through our MCP server is exactly that, so it was denied as circumvention of a rule the
  harness wrote, and the model told the user to edit their settings. Allow rules resolve
  before the classifier is consulted; verified with the CLI on the same gateway (two denials
  → none). `POST /api/mcp-servers/builtin/:kind` (`mcpServers.ensureBuiltin`) is the
  "Add web search" / "Add knowledge base" button on the MCP page, idempotent by id, and a
  built-in row has no Edit (nothing to edit) but can be deleted. Migration `0021` linked every
  profile that had a toggle on to the injected row before dropping the columns.

## The web-search backends

- **The MCP server speaks each provider's API itself; the gateway is one kind among five.**
  `web-search` used to answer only through a single OpenAI-ish pair (`/v1/search` +
  `/v1/web/fetch`) served by a gateway — 9router, or cc-cli's `webproxy.ts`. That shape is now
  `kind: "custom"`, and beside it `brave`, `tavily`, `searxng` and `firecrawl` are called on their
  own APIs (`searchRaw`, `websearch.ts`), so nothing has to sit in the middle unless the person
  wants one. **Firecrawl is the one whose halves disagree**: `/v2/scrape` renders on your machine
  either way, but `/v2/search` only searches locally on the self-hosted Docker stack — Firecrawl
  Local (the single binary on :3002) forwards it to Firecrawl Cloud, keylessly and rate limited, and
  `FIRECRAWL_CLOUD=off` turns search off rather than making it local. That is `searchIsLocalOnly`
  in `websearch.ts`, reported per kind on `GET /api/search-providers/kinds` so the Settings form
  says it before a person finds out from an empty result list.
  The kinds' hosts, request shapes and answer parsers are one switch, behind the same
  `web_search` / `web_fetch` tools — a runtime sees no difference, and `toHits` still reads every
  envelope (`results`, `data`, `web.results`). **Every kind but `custom` is fetched by the harness
  itself** and reduced to text by `stripTags`: none of Brave, Tavily or SearXNG offers a page
  renderer, and adding one to a subprocess whose job is two tools is the wrong trade — which is
  also why `custom` keeps the gateway's fetch and `firecrawl` gets `/v2/scrape`, the two that
  render JavaScript.
- **The backend is a row, not a block in `config.json`** (`search_providers`,
  `search-providers.ts`): a name, a kind, a base URL, a key, a result count and one `isDefault`,
  with the key injected into the subprocess's env at spawn and never sent to a browser (a row
  says `hasKey`; a blank `apiKey` on save keeps the stored one). **The first row saved is the
  default** and a sole existing row cannot stop being it, because with one backend there is no
  other candidate; deleting the default hands it to the oldest survivor, so a spawn never sees
  rows with no default among them. `data/config.json`'s old `webSearch` block is migrated in
  once at boot behind an `app_settings` flag — not an "is the table empty" test, which would hand
  a deleted backend back on the next restart. Settings › Web search (`/settings/web-search`) is
  the editor, and its Check runs one real search against the saved row and draws the hits or the
  provider's own words.

## OAuth MCP shim

- **An HTTP MCP server that demands OAuth is fronted by a second shim, and the child never
  holds the token.** The MCP 2025-06-18 auth spec makes such a server an OAuth 2.1
  *protected resource*: 401 with `WWW-Authenticate: Bearer resource_metadata="…"`, RFC 9728
  metadata naming an authorization server, RFC 8414 metadata on that, RFC 7591 dynamic
  registration (there is no out-of-band client id for a personal tool), code + PKCE with the
  RFC 8707 `resource` indicator, and a short-lived bearer to refresh. `server/src/mcp-oauth.ts`
  is the protocol half — discovery, registration, both grants, the store — on the SDK's
  exported primitives (`discoverOAuthProtectedResourceMetadata`,
  `discoverAuthorizationServerMetadata`, `registerClient`, `startAuthorization`,
  `exchangeAuthorization`, `refreshAuthorization`) and deliberately **not** `auth()` or an
  `OAuthClientProvider`: those are written around a transport instance that owns the
  connection, and here the connection belongs to an agent in another process. We want the
  primitives, not the loop. The credential is attached by `server/src/mcp-shim.ts`, the same
  bargain `gateway-shim.ts` already states — *the endpoint and the credential are the shim's,
  not the child's*: the agent is handed `http://127.0.0.1:<port>/mx/<key>/<serverId>` and the
  token is resolved per request. The alternative — writing `Authorization: Bearer …` into the
  row's static headers at spawn — is ten lines and broken, because those headers are fixed at
  `session/new`, an access token lives an hour and a thread lives days: the first refresh
  window that passes mid-turn kills every tool on that server for the rest of the process. A
  credential that expires cannot be delivered as a constant. Proxying instead buys every
  consequence the gateway shim buys: **no agent learns a word about it** (`deprecated/agent/src/mcp.ts`
  does not change, which is the test of whether this is in the right place), refresh is
  transparent and mid-turn, revocation stops the *next* tool call rather than waiting for
  every thread to respawn, and an upstream 401 is recoverable — refresh once, retry, and only
  a second refusal clears the row and writes `lastError`. Refreshes are **coalesced by an
  in-flight map**, like the option probe's, because a turn opens several tool calls at once
  and a refresh token is frequently single-use — two concurrent refreshes is how an account
  ends up disconnected. `mcp_servers.auth` is a **stored** answer (`probeMcpAuth` sets it,
  from the form's Check and from the probe it runs on save), never a typed one, because a
  spawn must not make a network call to find out what to hand the agent; the tokens are a
  table of their own (`mcp_oauth`, `ON DELETE CASCADE` off the row) so connecting is an insert
  rather than an edit that collides with somebody renaming the server, and so deleting the
  server takes the tokens with it. An **unconnected** server is not advertised to the agent
  at all — `mcpServersFor` returns `{servers, skipped}` and the thread's tools read-out marks
  the row, following the rule the built-in web-search row already sets, that a tool which
  cannot answer is worse than an absent one. The browser half is three routes:
  `POST /api/mcp-servers/:id/authorize` (probe, DCR, PKCE, park the flow, answer an
  `authorizeUrl` the settings page opens in a popup), `GET /oauth/mcp/callback` — outside
  `/api` and unauthenticated **by necessity**, since an authorization server redirects a
  browser there and no bearer survives that hop, so **the `state` is the credential**: 32
  random bytes, single-use (deleted on first read), a ten-minute TTL, and it *names* the
  parked flow rather than being reflected into it — and `DELETE …/authorize`, which revokes
  at `revocation_endpoint` best-effort and always forgets locally, or a dead AS would make a
  server permanently un-disconnectable. The redirect URI has to match what was registered
  byte for byte, so it is `config.json`'s `mcpOauthRedirectBase` when set and otherwise
  derived from the request that started the flow — `X-Forwarded-Proto`/`X-Forwarded-Host`,
  then `Host`, and **never `Origin`**, which is the client bundle's origin (5173 in dev)
  where the callback route lives on the API's. A base that has moved **re-registers** rather
  than reuses: DCR is free, and an AS refusing a redirect it never saw is a dead end nobody
  can diagnose. Two things the shim has to get right beyond forwarding: the legacy HTTP+SSE
  transport opens with an `endpoint` event carrying a path for subsequent POSTs, which
  resolved against the proxy's origin misses the `/mx/<key>/<serverId>` prefix and posts into
  nothing (`rewriteEndpointSse`, the only place the shim looks inside a body — the shape
  `renamespaceSse` already has); and the `resource` indicator names the **real** server's
  canonical URL, never the proxy's, since a token minted for the proxy is one the upstream
  rejects. The documented escape hatch for a server this flow cannot handle is still a stdio
  row running `npx mcp-remote <url>` — it works today with no code, at the cost of running
  the flow on the *server's* machine (so a phone can authorize nothing), tokens in
  `~/.mcp-auth` outside the database, and a node process per server.
  `pnpm test:mcp-oauth` drives the whole of it against a stand-in authorization server and a
  stand-in protected MCP server.
- **Google's Workspace servers (`https://<product>mcp.googleapis.com/mcp/v1`) break three of those
  assumptions.** Their handshake and `tools/list` are open and only a tool call is refused, so a 200
  says nothing: `probeMcpAuth` reads the well-known metadata past it, but only with `signIn`, which is
  Connect. Check still answers `none`, since a server whose OAuth is optional looks the same, so the
  row's sign-in is set to OAuth by hand. Google registers nobody, so the row carries a client made in
  its console (`oauth_client_id`/`oauth_client_secret`); a def never holds the secret, so Connect reads
  it through `mcpServers.oauthClient`, again on every press, or a corrected secret would never be used.
  And a refresh token is given only for `access_type=offline` with `prompt=consent`
  (`askForRefreshToken`); without them the connection ends with its first access token.

## The harness's own MCP client

The server connects to MCP servers itself for two things: the listing
(`checkMcpServer`, cached as `mcp_catalog`) and the composer. Everything but the
Check button goes through **one pooled client per row** (`pooledClient` in
`mcp-check.ts`): a stdio server is a process, and connecting per call was a spawn
per read. An entry closes after 5 idle minutes, drops itself when its transport
closes, and is keyed on the resolved def, so an edited row or a builtin resolved
for another project connects afresh. A pooled client that hears `list_changed`
deletes the row's `mcp_catalog` entry, so the next read connects. **Check still
connects fresh** — that is what it means.

The listing carries `instructions`, the declared `capabilities` and
`resourceTemplates` beside tools, prompts and resources. The row's badge links
to the server's own page (`settings/mcp-detail.tsx`, `/settings/mcp/:id/tools`),
which draws each of them as the **contract** it is — a tool's input fields and
its `outputSchema`, a prompt's arguments, a resource's URI and type — as a rail
of what the server offers beside one entry's fields, with the raw schema one fold
below. It is a reading: nothing on it runs (that was the playground, and it is
gone). The page takes the whole settings frame (`isFullWidthSettings`).

**A thread's servers reach the composer through the harness, for every
runtime** — Claude Code and Codex included, whatever their own MCP client does:

- `GET /api/sessions/:id/mcp` lists the thread's linked servers (resolved through
  `mcpServersFor`, the spawn's own function) with their prompts, resources and
  templates, from the stored listing.
- **Prompts are `/server:prompt` harness commands** (`lib/mcp-composer.ts`).
  Sending one renders it (`POST /api/sessions/:id/mcp/:serverId/invoke`) and
  **fills the composer** with the text rather than sending it. The name is the
  one the Daedalus agent advertises its own copy under, so where the agent
  offers it, the agent's command wins the collision as for every harness
  command.
- **Resources join the `@` menu** after the files. A pick reads the resource and
  hands it to the attachment path as a `File`, so `resolveDelivery` decides
  image / embedded resource / link per runtime and model, and nothing downstream
  knows it came from MCP.
- Tools are never offered here: a tool call is the agent's, behind its gate.

Not done on the harness side: template variables in the `@` menu (our agent has
`list_resource_templates`) and completions in the composer.

`pnpm test:mcp-check` (server) and `pnpm test:mcp-features` (agent) both run
against `deprecated/agent/test/helpers/mcp-full-server.mjs`, a fixture exercising every
feature.

## The marketplace: browsing an MCP Registry

`server/src/mcp-registry.ts`, `GET /api/mcp-registry?q=&cursor=`, and the Browse destination
beside Import in Settings › MCP.

- **We index nothing.** The MCP Registry is an open spec — `GET /v0/servers` answering a
  `server.json` per server, with `packages` (stdio) and `remotes` (http) — so the whole
  feature is one fetch and `entriesOf`'s mapping onto `McpServerInput`. A catalog of our own
  would be a second thing to keep fresh, and `config.mcpRegistryUrl` is the one line that
  points this at a private registry implementing the same spec instead of the public one.
- **`version=latest` is not optional.** Without it the registry returns every published
  version as its own row, and a search for something popular comes back as twenty copies.
- **A registry server is flattened into one row per package or remote.** Most publish
  exactly one, so the cross is usually the identity — but a server offering both an npm
  package and a hosted remote is two real choices, and the reader is the one who makes it.
- **The registry never answers how a remote authenticates.** A browsed `http` row lands as
  `auth: "none"` and the save path's probe decides, exactly as a typed one does: a registry
  saying "streamable http" says nothing about a 401.
- **Installing is the form, never a one-click POST.** Half of what publishers ship is a
  `{placeholder}` or a required API key (`RegistryEntry.needs`, said on the row), so Browse
  hands the *existing* new-server form a prefill through route state and the ordinary save
  runs. Nothing here is a second way to write a library row.
- The name the agent addresses is the tail of the reverse-DNS name (`io.github.acme/search`
  → `search`); the qualified name and the repository stay on the row as provenance. A
  container's env has to cross the boundary as `-e NAME` flags, with the values still
  travelling as env so a secret stays out of the argv a `ps` would show.
- Pure mapping, so it has a self-check off real captures: `pnpm test:mcp-registry`.
- **Sources** (`SOURCES` in `mcp-registry.ts`, `&source=`): `official` (the MCP Registry, or `mcpRegistryUrl`), `smithery` (hosted remotes, `useCount` as popularity) and `npm` (`keywords:mcp-server`, weekly downloads). Each has its own cursor (token, page, offset); all are keyless. Glama needs a key and is not listed. Adding a source is one function plus a `SOURCES` row; the page reads the list from the response.

## Workflow engine v2 (current)

The sections below describe the card, the mirroring and the native bridge, which are unchanged. The
engine under them was rewritten (`server/src/workflows/`, design and rationale in
`docs/workflow-engine-v2.md`); where a paragraph below describes the v1 `pump`/`readySteps`
scheduler, the growing `def`, `workflow_runs` or "nothing survives a restart", this section wins.

- **One program model.** The `steps` of an `agent` call are validated (`graph.ts`) and *compiled*
  to a script (`compileDefinition`); `script` is the same dialect written by hand. `sandbox.ts` is the only
  interpreter. Beyond Claude Code's API it has `map vote refine route race approve sleep until waitFor
  sh artifact state`, and `agent()` takes `retry`, `tools`, `timeoutSec`, `onRestart`, `system`,
  `profile`/`agent`, `resumeSession`, `concurrencyKey`, `priority`.
- **The journal is the state.** `wf_runs` is the header; `wf_events` is append-only, `(run, seq)`
  gap-free (`journal.ts`), and `fold.ts` turns it into the `RunView` the routes and card read. A step's
  key is `hash(call)#occurrence` (`types.ts` `stepKey`); replaying the script answers every keyed call
  from the journal (`drive.ts`). `canon()` sorts object keys on both sides of the journal because
  Postgres `jsonb` reorders them and a re-ordered value changes the next prompt's hash.
- **A restart resumes.** `recoverAtBoot` appends `run_recovered` (downtime is not run time), rebuilds
  each running run and `resumeRecovered` drives it after agents are adopted. Completed steps are served
  from the journal; an unresolved approval, timer or signal wait resumes; a step in flight follows
  `onRestart` (`resume` the child thread, `rerun`, or `fail`). Under `DAEDALUS_SANDBOX=hosted` a
  `resume` step whose agent kept running is not prompted again: it waits on the surviving turn
  (`docs/protocol.md` "Durable agent processes"). `shutdown()` detaches rather than
  finishes, and leaves each step's child as it is, so the next boot continues. A run whose parent thread is gone is failed with a message.
- **Gates** (`gates.ts`) are durable and replayable: `approve` parks a `humanOnly` permission on the
  parent (never auto-answered by an autonomy policy) and is answered **only** over the bearer-gated
  `/api` route, never by the agent over the loopback; `sleep`/`until` use pausable timers sliced under
  Node's 2^31-1 ms limit; `waitFor` + `signal_workflow` deliver external events and buffer early ones;
  `sh` journals `shell_started` first and refuses to silently re-run a command that may have run
  (`{idempotent:true}` opts in) with a scrubbed environment; `artifact` writes under the run directory.
- **Flow control and budgets** (`limits.ts`): one `FlowScheduler` (global cap, per-run width, per-key
  pools, priority without head-of-line blocking) and a `BudgetTracker` (tokens, cost, agents, wall
  time minus paused time). A budget ends the run `budget_exceeded` with the partial result.
- **Neither a run nor a step has a clock unless it names one.** `ENGINE_LIMITS.totalTimeoutSec.default`
  and `stepTimeoutSec.default` are `null`: an absent `totalTimeoutSec` arms no wall clock, and a step
  with no `timeoutSec` waits on its turn however long it takes. They used to default to two hours and
  fifteen minutes, which failed long workflows (`timed out after 7200s`) for a deadline nobody chose —
  the numbers a runtime invents are a bug, not a safety net. What bounds a run is what its author said:
  `totalTimeoutSec`, `budgets.wallSec` (a distinct clock, still armed only when set),
  or an explicit cancel. `max` remains the ceiling on a value that *was* named.
- **Entry points.** The saved library is `wf_saved` mirrored to `.claude/workflows/` (`saved.ts`);
  the project page lists saved workflows with
  a Run form generated from `meta.inputs`. A run still needs a parent thread (`engine.start(parent, …)`);
  `POST /api/projects/:id/workflows/run` therefore needs a `sessionId` until a parentless door exists.
- **Tests.** `pnpm test:workflow-{fold,graph,sandbox,saved,limits,gates,step,engine,journal,routes}`.
  The engine and step suites run on injected fakes; `journal` needs the scratch Postgres.

## Workflows

- **Workflows are the harness's where the agent has none.** Codex and OpenCode have
  nothing like a workflow, so the `agents` server (`builtin:agents`) carries the workflow
  shapes of `agent` — `steps`, `script`, `name` — as well as subagents and asks. It used to
  be a second library row (`builtin:workflow`) with its own MCP server, which is what put two
  tool families in front of a model for one job; the row is retired at boot and its links
  cascade. On Claude Code, which has an engine of its own, linking `agents` disallows its
  native `Workflow` **and its `Agent` subagent launcher (`Task`, its old name, too)** and allows
  `mcp__agents` (`AcpBridge.sessionMeta`, `workflowViaMcp`), for exactly the classifier reason
  the web-search pair exists. The launcher goes with it because `agent` is every hand-off: a
  prompt alone is an own-pair subagent that is a real thread (openable, capped, resumable),
  and leaving the native one beside it was two tools for one job.

  **On a runtime with its own engine, the link is the choice** (`serversFor`): linking
  `agents` hands it ours, workflow shapes included, and switches its native `Workflow` and
  `Agent` off — one switch, so two engines are never offered side by side; leaving it unlinked
  keeps the native ones. It used to be refused outright (`ownsWorkflows`), on the grounds that a static
  graph was a trade down from a script — but the script engine below speaks Claude Code's
  API name for name, so picking ours costs nothing. Which runtime has one is still the row's
  (`AgentDef.workflowsVia === "native"`, seed 20), never a literal id.

  **There are two engines here now, and the second runs a program the agent wrote.**
  That reverses the rule the first was built on — stated at the top of
  `workflows/graph.ts` and repeated below — and it was reversed on purpose, because the
  rule cost more than it bought. What a script buys is not convenience but *capability*:
  fanning out over a list the run itself discovered, looping until a search goes dry,
  having agents judge each other's findings. A static graph cannot express any of those,
  and Claude Code's own workflows are built almost entirely out of them, so every agent
  without a native workflow tool — the entire reason the server carries these shapes — was
  being handed a strictly weaker instrument.

  What makes it affordable is that the agent writing the script **already runs shell
  commands on this machine**. A script can do nothing a `Bash` call could not, so the
  `node:vm` context in `workflows/sandbox.ts` is not a security boundary and is not asked to
  be one: it keeps an honest script from reaching what it has no business touching, and
  makes the failure legible when it does. The isolation that matters is unchanged — every
  agent a script spawns is a real child session carrying the parent's permission mode.

  **One runner serves both.** A script run's `def` is the very `WorkflowDefinition` the
  declarative engine reads, except that it *grows*: each `agent()` appends the step it
  spawned, so `runStep` — with its repair turn, its clocks, its pause and its cancel — is
  the one path an agent of either engine takes, `wf_runs` keeps one kind of record,
  and the client card learns nothing new. `meta.phases` is the outline, which is why it
  must be a pure literal: a card draws a run's shape from its first step, and a shape known
  only by running would leave nothing to draw. A phase the script enters that `meta` never
  declared is appended rather than refused — a stage that ran is a stage the reader must
  see.

  The API is Claude Code's, name for name (`agent`, `parallel`, `pipeline`, `phase`,
  `log`, `args`, `budget`), so a script written for one engine runs on the other. That
  includes the awkward part: `Date.now()`, `new Date()` and `Math.random()` all throw. A
  run that reads a clock cannot be replayed, and a harness whose scripts quietly diverge
  from the documented ones would be worse than one with none. They are patched *inside* the
  realm, because that is the only place its own `Math` and `Date` can be reached —
  injecting the host's would be worse than useless, since `{...Math}` copies nothing (its
  methods are non-enumerable) and a script mixing realms gets `instanceof` answers that are
  true in one and false in the other. The return value crosses back through a JSON round
  trip for the same reason: everything the script built has another realm's prototypes.

  **A definition is still the right answer for a pipeline you can write down in full.** It
  is validated before anything spawns — duplicate names, cycles, a template reading a step
  it never waited for — where a script's only pre-flight is that its `meta` parses. Two
  tools, and their descriptions say which is which.

  A definition is **declarative JSON**
  (`server/src/workflows/graph.ts`: named steps, `dependsOn` edges, `{{inputs.x}}` /
  `{{steps.y.output…}}` templates, an optional JSON-schema `output` that buys the step one
  repair turn before it fails) and never a script: the server does not interpret an agent's
  payloads, and it must not start interpreting a *program* an agent wrote — steps, edges and
  templates are data it can validate up front (duplicate names, a cycle, a template that
  reads a step it did not *directly* wait for, a schema `z.fromJSONSchema` cannot compile),
  draw, and replay. **Phases are sugar over those edges, not a second scheduler.** A
  definition is written either as flat `steps` or as `phases: [{name, steps}]` — named stages
  that run one after another, the steps inside one side by side — and the phase form is
  *desugared at parse time*: every step of phase k gains a `dependsOn` on every step of phase
  k-1, so `readySteps`, `dependentsOf`, the cycle check and the skip cascade never learned
  what a phase is. `WorkflowDefinitionSchema` therefore ends in a `.transform`, and the
  engine only ever sees one shape: a flat `steps[]` (each carrying its `phase` tag) plus a
  `phases[]` outline. Two rules come with the barrier. A template may read any step in a
  **strictly earlier phase** without declaring an edge — the barrier is the guarantee a
  direct dependency otherwise provides, and it is the whole ergonomic point, since otherwise
  every stage would have to restate the one before it — while a step in the *same* phase
  still needs the edge, because siblings run together. And a `dependsOn` pointing at a later
  phase is refused by name rather than as a "cycle", which is what `findCycle` would have
  called it. **Every step is a real thread**: `sessions.parent_session_id` names its
  parent, it has its own transcript, is searchable, openable and revivable, and is created
  **on the parent's own profile, agent, model and effort** — a step is the same actor working
  in another thread, never a second identity — with the parent's links, the title
  `<wf> · <step>` and the parent's `captureRestoreState()`, so a step does not ask what the
  parent would not. The parent sees it through **the RFD's own events**: the runner (`workflows/engine.ts`)
  emits `subagent_spawned` on the parent, every `update` the child journals re-addressed
  with the child's `sessionId`, and `subagent_state_update` when it closes — all as ordinary
  journaled `update`s through `SessionManager.emitOn`, so the client learned nothing new
  and replay is free. The spawn's `_meta.daedalus.workflow` names the run (`runId`, workflow
  name, step, index/total, this step's `phase`) — decoded only in `lib/tools/subagents.ts`
  (`workflowInfoOf`), stamped onto the `SubagentItem`, and folded at view time by
  `mergeWorkflowRuns` (`transcript-rows.ts`) into one `workflow-group` row per run, which
  `WorkflowRun` (`thread-items/rows.tsx`) draws as an **expandable run card** instead of N
  stray subagent rows: a run is N whole threads, and the transcript keeps the run's shape
  with its steps instead of sending the reader to another surface. The card answers the
  passing reader's questions and nothing else: a header (an icon chip in the run's state
  tint, the run's name, its **fact line**, the state as a word in `WorkflowPill`), **one
  progress bar** (`RunProgress`), and a foot line that live says the stage and step being
  written plus `currentActivity` (the newest call still open — `summarise`'s counts
  describe what a working step did a minute ago) and settled-failed names the step that
  failed. **The bar is one bar.**
  The header readings and segmented progress strip remain visible when the card is folded.
  Expanded, the card offers **Browse**, **Board**, **List**, **Timeline**, and (when a barrier
  joins parallel steps) **Graph**; the graph is hidden below the panel width where it is
  readable. A picked step opens within the same card, and Browse/List show step rows inline.
  The workflow outline is carried with every spawn, so the shape and pending steps are visible
  before they run. Subagent batches use the same card without a planned outline. There is no
  separate fullscreen or dialog surface for a run; the transcript remains in place while the
  reader changes views or opens a step.
  **The shape is drawn before it happens**: the same stamp carries `plan`,
  the whole outline (phases and the step names in them), repeated on *every* spawn — so
  the bar's denominator and the dialog's list show every step of the definition from the
  first spawn, the ones the runner has not reached yet drawn as `WorkflowPendingRow`s, and
  `phasesOf` is what joins the outline to the steps that have started. Repeating it is
  what keeps it journaled and replayed for free: an outline sent once would have to be an
  event kind of its own, and a view built only from spawns can only ever say what has
  already happened. A flat definition's outline — and every ad-hoc batch — is one phase
  named `null`, and gets **no heading at all**, as does a definition that turned out to
  have exactly one stage: a heading over the whole list is a level with one child, and the
  run's own name is already above it. That is also what a journal written before phases
  existed replays as, since `phasesOf` falls back to the arrived steps when there is no
  plan.
  A settled step's duration is start-to-last-activity (`lastActivityAt`): nothing records
  when a step *ended*, and the reducer never marks one done. Only `update`s are mirrored: a child's
  `turn_started`/`turn_ended` on the parent's log would cut the parent's replay windows at
  turns it never had. The mirror is said twice, so it is counted once — `emitOn` raises
  `emit`'s `mirrored` flag and the web-search usage ledger skips it, and `indexEventRow`
  (`search.ts`) skips any `update` row carrying a `sessionId`, or every search hit inside a
  step came back twice.
  What a step *cost* takes the same route, for the same reason: tokens travel in exactly
  one place on the wire (`turn_ended`), which is not mirrored, so the runner lifts the
  `Usage` out of the child's settled turn and says it again on the parent as
  **`_daedalus/subagent_usage`** — the harness's own update variant, declared beside the
  RFD's in `protocol.ts`, journaled and replayed like the spawn and the state, one per
  settled turn (a repair turn sends a second and the client sums with `addUsage`). It is
  stamped onto `SubagentItem.usage`; the child's `usage_update` — already mirrored, and
  until now dropped as session-level — is stamped onto `SubagentItem.context`, because a
  step *is* a session and its window is not the thread's. Drawn only when the
  **`showTokens`** view option is on, as a bare figure wherever the surface is itself a
  button (`TokenFigure`: the step row, the dialog's step tab, the run card's subtitle,
  which sums its steps) and as the figure with a hover breakdown where it is not
  (`TokenSummary`: the step panel's header, and the turn footer). The turn footer is the
  same slot the Sources strip sits in — `finishedTurns` in `thread-view.tsx` is the one
  anchor both hang off — and reads `ThreadState.turnUsage`, the per-turn readings kept
  unsummed beside the running total and matched to a position by the `turnId` on the
  message that opened the turn. A Task-tool subagent receives `_daedalus/subagent_usage`
  updates from the Daedalus runtime, keyed by its child session id, so its card shows an
  individual breakdown. Those tokens remain included in the parent turn's total; the child
  figure is attribution, not additional spend to add on top.
  **Inside a turn the same question is answered by `usage_update`, which is not the
  running context total its name suggests**: both runtimes that send one fill `used` with
  the *last model request's* own token count (claude-agent-acp from the assistant
  message's `message_start`/`message_delta` usage — main loop only, `parent_tool_use_id ===
  null`; codex-acp from `tokenUsage.last`), which is a step's bill — the context that
  request carried plus what it wrote. So the figure is real and only its **owner** has to
  be inferred, which is `markStepUsage` (`lib/store.tsx`, into `ThreadState.stepUsage`
  keyed by item id): a request reports twice, once as it opens with nothing written yet and
  once as it closes with the steps it decided on already in the transcript, so a reading
  whose **tail item has not moved** since the last one is the next request opening and is
  dropped, and one whose tail *has* moved is filed against that tail. One figure per model
  request, on the step it ended with — which is why most rows in a run carry none, and why
  the tail is the last **top-level** item (a reading arriving while a rail fills belongs to
  the Task call that owns the rail, not to the deepest row). Drawn by `StepTokens` — read
  through `StepTokensContext`, provided once in `thread-view.tsx`, since the two rows that
  print it (`ToolStep`, and a settled thought) are memoized per item several layers down —
  and written `~12.4k tokens`, the tilde being the difference between a figure an agent
  *reported* and one matched to a position. A re-fold (`onRewind`) clears the map and the
  cursor with the items, or the widened window's first reading would be measured against a
  position from the last fold.
  ACP's `PromptResponse` carries no text, so a step's answer is
  accumulated from its `agent_message_chunk`s in the same `subscribe` hook (capped at
  `LIMITS.outputBytes`); `whenTurnSettled(sessionId, turnId)` is how the runner waits,
  settled from `hostFor().onTurnSettled` (which gained `turnId` for it) and rejected by
  `processGone`, so a child that dies mid-step fails the step rather than hanging the run.
  `parent_session_id` is **not a foreign key**, and the `sessions` row's own comment says
  why: an SQL cascade would delete the children's rows underneath the manager's in-memory
  map — their journals, FTS rows and processes are the manager's to take down — so `softDelete`/`restore`/`purge` cascade to `childrenOf` by hand, children
- **A native (Claude Code) workflow run is drawn as the same row, from a different
  source.** A harness run's steps are real threads, so they arrive as `subagent_spawned`
  and fold through `mergeWorkflowRuns`. A dynamic workflow's agents live inside the CLI:
  they have no session anyone can open, and no ACP frame carries them. What the runtime
  does emit is a `workflow_progress` array on the SDK's `task_progress` — one entry per
  phase and per agent, with the script's own label, the phase, the state, the model, the
  tokens, the tool count and the tool it is on — **restated in full on every beat**, so it
  is a snapshot and is *replaced* rather than accumulated (`AsyncTaskItem.progress`).

  It is the only live source, and both alternatives were tried and measured before this
  was built. The `journal.jsonl` beside the run — which `tasks.ts` still tails, and which
  was all the harness had — holds nothing but `started`/`result` lines keyed by an agent
  hash, which is why a native run drew as a column of anonymous dots. The full snapshot
  (`<session>/workflows/<runId>.json`) has the whole shape but **is not written until the
  run reaches a terminal state**, verified by watching a live run's directory: during the
  run only `scripts/` exists. A post-mortem file cannot drive a live view.

  **Four things had to be true for the stream to arrive, and only the first was
  obvious.** Each of the other three swallowed the whole run in silence, and each
  was found by driving a live workflow and reading the journal rather than by
  reasoning — which is what `server/scripts/smoke-native-workflow.mjs` exists to
  repeat.

  1. The adapter republishes background work as an AIR async-task lifecycle
     (`async_task_spawned` / `_progress` / `_state_update`) but only to a client
     that advertises the capability, which the harness now does
     (`AIR_META`).
  2. It dropped `workflow_progress` on the floor while copying the rest of the
     beat. `pnpm patch:acp` puts it back in two lines
     (`server/scripts/patch-claude-acp.mjs` — idempotent, refuses rather than
     guesses when upstream moves, guarded by `test:acp-workflow` so an adapter
     upgrade cannot quietly undo it).
  3. The SDK's `session/update` router validates every frame against a closed
     union and logs-and-drops anything else, so all three variants died at the
     door. They ride the same detour the subagent RFD already uses
     (`SUBAGENT_UPDATE_KINDS`), which is why that constant is no longer only
     about subagents.
  4. The adapter pins `showInTranscript` to false for **every** task, because the
     SDK sends the `background_tasks_changed` level before `task_started` and a
     level carries no transcript policy. Marking the task panel-only keeps that
     decision monotonic, so a late `skip_transcript` cannot retract a card it had
     already drawn — right for a task whose kind it does not yet know, and always
     wrong for this one, so the reducer does not consult it for a workflow.

  Without step 2 a run still earns its name, its live totals and its terminal
  state — everything except the per-agent tree — so that degradation is a smaller
  card and never a broken one. Without 1, 3 or 4 there is no card at all, which is
  why each of them now has a test standing on it.

  What the run reads by is the runtime's `description` — the model's one-line
  summary of the workflow — and not the script's `meta.name`. That is not a
  choice: the level announces the task before `task_started` carries the name,
  the adapter publishes a name exactly once, and no later frame can correct it.
  The summary is the better label anyway.

  **A step opens into its agent's own transcript, read off disk.** The progress
  array says what an agent is *doing* and never what it did, so a step drawn
  from it alone has nothing under it — which is what a reader notices first.
  The CLI does keep the history: one `agent-<agentId>.jsonl` per agent beside
  the run's journal, in its own record format. `TaskTailer.agentTranscript`
  (`POST /api/tasks/agent`) hands those lines back **unread** — the server does
  not interpret an agent's payloads — and `workflowAgentItems` turns them into
  ordinary `ThreadItem`s in the `lib/tools` quarantine with every other vendor
  shape. They then become rows through the same `buildRows`, so a step's steps
  draw with the same tool views, the same rail and the same nesting as
  everything else, and nothing downstream learns that this worker's history
  arrived as a file rather than as a stream.

  Fetched only when a step is opened, and re-read on a timer only while that
  step is live: a run of thirty agents is thirty files of a few hundred KB, and
  a reader opens one. A settled file does not change, so a settled step reads
  once. The read is bounded and takes the **tail** when an agent has written
  past the ceiling — what it is doing now is what the step was opened for — and
  drops the partial first line rather than mis-parsing it.

  Its safety is one rule, because the route reads absolute paths for a living:
  the path must carry a live thread's ACP session id as a real segment, checked
  before resolution so `..` cannot claim a segment and then climb out of it, and
  again after, so a symlink cannot smuggle the read elsewhere. The agent id
  names a file rather than a path, so it is refused outright unless it is a
  plain identifier rather than sanitised into one — the difference between a
  check and a guess. `test:task-agent` stands on all of it.

  The steps themselves are built **at view time** (`nativeWorkflowRun` in
  `transcript-rows.ts`) and stamped with the very `_meta.daedalus.workflow` shape the
  runner stamps on a spawn. That is the whole trick: from `WorkflowRun` down, a native run
  is not a special case — same phases, same counts, same elapsed, same per-step tokens,
  same row vocabulary, and none of that code learns where the run came from. The run row
  stands **in place of the tool call that launched it**, which is where it happened. Three
  things a synthesized step cannot have are stated rather than faked: its `sessionId` is
  deliberately unresolvable, so `useStepThread` says no and no "Open thread" link is
  offered for an agent that has no thread; its token split is reported as one number by
  the runtime, so the input/output halves are zeroes rather than an invented ratio; and it
  has no rail, so what the runtime previews instead — the brief, the report, the tool it
  is on — rides on the head (`SubagentItem.prompt`/`report`/`activity`) and is drawn by
  `SubagentBody`. Liveness is read off the runtime's own per-agent state and NOT off
  `subagentActive`, because that reads the parent's turn and a dynamic workflow's whole
  nature is to outlive the turn that launched it.

  **Because it outlives the turn, a turn ending is not the thread being done** — and that
  is a fact about the *thread*, not about a transcript somebody had to have open to see.
  The run's prompt answers `end_turn` at "launched", so `turnActive` is false while the
  workflow works, and every surface that read only that called the thread finished. So the
  bridge follows the AIR async-task lifecycle for the one task kind that is user work
  (`AcpBridge.background`: `taskType: "workflow"`, both ends, never during a `session/load`
  replay) and says it three ways: the absolute live-only `background` event to every peer,
  `caught_up.background` for one that attaches mid-run, and `backgroundActive` on the
  session row for a list with no socket at all (a phone, a desktop that has never opened
  the thread). The client reads them in that order (`backgroundOf`), with the transcript's
  own scan as the fallback for a server that predates the field. It is handed over rather
  than replayed for a reason particular to this one: **the run's beats are journaled**, so
  an archive of a run that died mid-flight ends on its last `running` and would keep the
  thread busy for good — which is also why a respawn mid-run no longer strands the reading.
  Three surfaces read it: the foot of the transcript (`statusFor`'s `background` rung, which
  names the run), every list (`markFor` reads it as running, with `turnActive` still the
  turn's — Stop, the queue and the turn footers are about a turn), and the "Turn finished"
  notification, which is **withheld** while a run is live: it would announce the launch as
  the end of the work, and the run says so itself when it ends, in the turn the runtime's
  own `<task-notification>` opens.

  first on purge. `wf_runs` is the opposite: one row per run with a `steps` JSON
  column (the only queries are "runs of this thread" and "what was running when the server
  stopped"), and it *does* cascade off the parent, which only a purge deletes. A child is
  **retired the moment its turn settles** — it is a single-purpose process, and its id is
  proven by that turn (`onSessionDurable`), so the thread stays readable from its log and
  revivable through `session/load` like any retired thread. The trigger is the awkward
  half: the `agents` MCP server (`agents-mcp.ts`) is a process the *agent* spawns and
  cannot reach the SessionManager, so it drives the engine over HTTP at
  `/wf/<key>/<sessionId>/…` (`workflows/routes.ts`) — outside `/api`, the `/gw`/`/ide`
  key-in-path rule: the key is derived from `data/loopback-secret` **and the thread's id** (`derive("wf", id)`) — stable across restarts, never written elsewhere,
  so it opens that thread and no other. It used to be one key for every thread, and swapping the id in the path
  was enough to act as another; that shared key still opens a thread whose process was *adopted* at boot
  (`Session.adoptedProcess`), because that process may have been handed it, and dies with it. **One level,
  never a tree**: `serversFor` hands no `agents` server to a session with a
  `parentSessionId`, whatever its profile links and whatever its runtime requires, and
  `WorkflowEngine.start` refuses a caller
  that is a step — a step that could start a workflow makes the caps, cancel propagation and
  restart recovery a tree, and a definition that spawns itself the obvious failure. **A run
  starts in the background, and its end is a message, never a poll** — Claude Code's
  `<task-notification>`. `agent` with a `steps`/`script`/`name` and no `waitSec` answers at once
  (`wait=0`), and **every** run is marked `notify` — a `waitSec` included, because a model
  that passed `waitSec: 1` to check the run started got a run that never said it ended, and
  the thread sat idle until a person typed "continue". `finishRun` hands the outcome to the parent
  through the scheduler's `fire` — the one door that queues behind a running turn, starts one
  on an idle thread and revives a retired one first — so the agent ends its turn and is woken
  with the result. An `agent_status` blocked when the run ends *is* the telling, so nothing is
  sent after it; neither is the agent's own `agent_control({action: "cancel"})`. A restart cannot prompt (boot
  recovery runs before adoption), so `recoverAtBoot` writes a one-shot scheduled message the
  scheduler delivers once it starts. `waitSec` still blocks ≤55s, because an MCP tool timeout
  is the agent runtime's — codex 60s, Claude Code a hard wall clock.

  **The rest of Claude Code's script surface rides doors that already existed.**
  `agent(…, {isolation: 'worktree'})` is `manager.create({worktree: true})` — a checkout of
  the step's own, left in place like any thread's. `agentType` is a library command's name,
  its body prepended to the step's prompt (an unknown one is refused by name). `projectId` is ours, not Claude Code's: the step runs in that project's cwd instead of the parent's (never the parent's worktree, which is a path inside the parent's repository); a one-step `agent` call takes the same field. `workflow(nameOrRef, args)` runs a child script inside the same run —
  one agent counter, its phases drawn under `▸ <name>`, one level. Saved workflows are files
  in **Claude Code's own directories** (`workflow-saved.ts`: `<project>/.claude/workflows/`
  and `~/.claude/workflows/` or `$CLAUDE_CONFIG_DIR/workflows/`, keyed by `meta.name`, the
  project's shadowing the personal one, a write through a symlink refused), so either tool
  runs what the other saved — `list_workflows`, `save_workflow`, `agent({name})`.
  `resumeFromRunId` relaunches a script run on its old script and args unless new ones are
  given, and an `agent()` call whose key (prompt and options hashed,
  `WorkflowStepRecord.key`) matches a completed step of the old run answers from it without
  spawning — by key rather than Claude Code's strict prefix, since an identical call is an
  identical answer. A cached step spawns nothing, so the card does not draw it. Children
  never push (`hostFor` gates `onTurnEnd`, permission and elicitation on `parentSessionId`:
  a phone told "turn finished" per step is told it five times for one workflow), and the
  idle sweep in the constructor now skips a session mid-turn (`bridge.promptActive`) and
  every child — a parent blocked inside a workflow call with no browser open was being
  retired under it. Child threads and queues are stored durably, but their live drivers are
  process-local. On restart, `recoverAtBoot` marks in-flight runs failed and journals
  `disconnected` on each parent instead of replaying prompts whose side effects may already
  have happened. Boot awaits this recovery before starting schedulers, so a due fire cannot
  race an unfinished recovery.
  `pnpm test:workflow-graph` covers the definition schema and the compiler.

## Handing work to another agent

- **One tool, `agent`, and every call makes a run** (`server/src/agents-mcp.ts`,
  `builtin:agents`). It replaced three surfaces that did almost the same thing — `ask_agent`
  here, `run_workflow`/`run_script` on a second `workflow` server, and the Daedalus agent's
  in-process `task` — which meant a model seeing two tools named `list_agents` answering
  different questions, two follow-up verbs and two waiting models. The server had always
  treated an ask as a one-step workflow run, so the split was a *tool* split, not an engine
  one. What kind of run a call makes comes from its **arguments**:
  `prompt` alone is one step on the thread's own pair (a **subagent**), `agent`/`profile`
  make that step another pair's (an **ask**), and `steps`/`script`/`name` make a **workflow**.
  The four companions are `agent_status`, `agent_message`, `agent_control` and `agent_list`;
  the workflow library is `list_workflows`/`save_workflow`/`delete_workflow`, which manage
  saved scripts and hand work to nobody.
- **The schema is flat and validation is not a mode.** There is no `oneOf` (some
  OpenAI-compatible providers reject union schemas) and no `mode` enum: every shape field is
  optional, exactly one of `prompt`/`steps` (`phases`)/`script`/`name` is required, and the
  handler answers a sentence naming what it got. The top-level pair and model are the
  **default for every step**, so a one-step call is not a special case — it is a workflow
  whose only step inherits everything. `model` beats `role`, and `role` beats the pair's
  default.
- **Everything a definition takes, the tool lets a graph say.** `phases`, `args` (a graph's
  `inputs` — a parameterised plan used to be refused outright), `budgets`, `maxParallel`,
  `priority`, `concurrencyKey`, `onRestart` and `totalTimeoutSec`, passed through and left
  absent when not given, because the engine spreads them over a definition's own and an
  `undefined` erases one. A one-step run refuses the graph fields **by name** instead of
  dropping them: an errand has no graph to order and no budget, so a call that names one and
  looks constrained is worse than one that is told to use `timeoutSec`.
- **A run's shape is read off the run, never off how many steps it has** (`RunView.kind`,
  `runKindOf` in `workflows/types.ts`, set by the fold from the spec). Only an **ask** and a
  **subagent** are answered as the one step's output; a workflow that happens to have a
  single step keeps its whole view — `result`, gates, usage, artifacts and budgets — on the
  start and on every later `agent_status`, which used to lose them to the same flatten.
- **`waitSec` has two defaults and says so.** A one-step errand blocks 45s by default because
  it usually answers by then; a workflow starts in the background (`wait=0`) unless asked,
  because a long job is not an errand. The manual's BACKGROUND paragraph is true exactly
  there, and the field description names both so a model cannot assume one for the other.
- **The schema is generated per thread.** `steps`/`phases`/`script`/`name`/`args` and the
  flow fields appear wherever the server is linked (on Claude Code that switches its own
  `Workflow` and `Agent` off); `role` appears only when the profile's vocabulary is non-empty,
  and the pair list in the description comes from `WorkflowEngine.pairs`. A capability that
  is not on offer is not advertised, which is the same rule `rolesClause` already followed.
- **`steps` and `script` both stay, on purpose.** `steps` compiles to a script
  (`compileDefinition`), so a script could express every graph — but a graph is **checked
  before anything spawns** (cycles, duplicate names, unknown reads and the step limit are
  refused up front by `graph.ts`, naming the path), where a script fails mid-run after the
  children it already ran have spent their tokens, and a model fills a flat schema more
  reliably than it writes code. The rule carried in the description: `steps` when the whole
  plan can be written down before starting, `script` when its shape depends on what an
  earlier step finds. Both dialects' manuals live in `workflows/manual.ts`, beside the
  validator whose option names they spell.
- **Every shape is one `WorkflowEngine.launch`**, so the id, the notification, the follow-up
  and the stop are the same for all three. What differs is what the `EngineSpec` carries:
  one step with no pair info (a plain subagent row), one step with `ask: AskInfo` (today's
  `launchAsk`, drawn with `AskAgentChip`), or a `source`/`meta` from a definition or a
  script (the run card). `RunKind` is `"workflow" | "ask" | "subagent"` and it is what
  decides the cap, the notification's wording and the child's `childKind`.
- **An own-pair subagent is a real child thread**, inheriting the parent's profile, agent,
  model, effort and mode as a workflow step already does — which is what buys it durability,
  an openable thread and a cap. It has **no clock** (`timeoutSec` is opt-in) and its spawn
  carries no `_meta` at all: `workflowInfoOf` finds no run and `askInfoOf` no pair, so the
  client draws the plain subagent shape it already had. It runs under `ASK_AUTONOMY` like an
  ask — the call is the person's go-ahead for its brief — and what still parks is repeated on
  the parent, as it is for every child.
- **An ask is unchanged underneath.** `ask_profiles` still outranks what the model passed, a
  missing choice still raises the `askAgentPair` elicitation (declined = abort, never a
  fallback to another pair), nothing that belongs to one pair crosses to another, and the
  answer the model reads stays one JSON object while the row's report is the `output` in it.
  `installed` is a path check, so the user still picks the profile.
- **What a step runs on is resolved in one place** (`step.ts` `resolveTarget`), for the one-step
  call, a graph step and a script's `agent()` alike: the pair, the `role` (from
  `sessions.helper_models` through `modelRoleDefs`), the model and the effort. A role only means
  anything in the caller's own catalog, so on another pair it is an error, not a translation. An
  unknown role, a model the profile does not list and an effort the model does not list are refused
  naming the ones that exist — a wrong model used to run on the profile's default with nobody told.
  A graph and a one-step call are checked before anything spawns (`WorkflowEngine.checkStep`). The
  resolved model and effort are journaled on `step_started`.
- **`context` hands over what the caller knows** (`workflows/context.ts`): `files` inlined when small
  and named when large (`ENGINE_LIMITS.context`), `fromRuns` the results of this thread's own runs. It
  is read when the step starts and is part of the call's key. `keyFields` adds `role` and `context`
  only when they are set: a field added for every call would change every key, and a run journaled
  before an upgrade would find none of its answers.
- **A provider's bad moment is retried by itself** (`workflows/transient.ts`). A dropped connection, a
  429 or a 5xx on a step that names no `retry` continues the same child thread, twice in a row at
  most; an attempt that called a tool starts the count again, six in all. An auth failure, a usage
  limit or a context overflow is never one of them, and `retry: {max: 0}` turns it off.
- **A child thread belongs to one run at a time** (`WorkflowEngine.claimChild`, `StepContext.heldBy`).
  Every continue is a new run on the same child, so "that run ended" is not "nobody is on that
  thread": a second continue naming the older run cancelled the newer one's turn, and the newer
  one's cleanup then stopped the process under both.
- **The parent is told in short** (`workflows/excerpt.ts`, `ENGINE_LIMITS.notifyChars`): 8 KB of a
  workflow's result, shared out between its parts so the last step is not the one that is lost, and
  16 KB of a one-step answer. `agent_status` cuts the same way, and its `step` and `field` return one
  part whole. `notifyOn` (`gate`, `failure`) adds notices before the end, status `running`, gathered
  for 1.5 s.
- **The manual is not in the description.** `agent`'s description names every option
  (`STEP_SUMMARY`, `SCRIPT_SUMMARY`); the whole text is the resources `agents://manual/steps` and
  `agents://manual/script`, `agent_list({manual})` for a runtime whose model cannot read resources,
  and comes with the first refusal of a plan or script that was written wrong.
- **`dryRun` checks and starts nothing** (`WorkflowEngine.plan`): the order, and each step's model,
  effort and pair. A script gets its meta, args and syntax checked. **`resumeFrom`** runs an edited
  plan on an ended run: unchanged calls answer from its journal (`StepView.reused`).
- **One waiting model.** A call returns when the run ends or `waitSec` does (1-55); a run
  still going arrives as a `<task-notification>`, and one that ends inside a wait is handed
  to that waiter and never said twice (`launch`'s `notify`). The model is told not to poll. A
  waiter whose request was closed is taken off (`wait`'s `signal`): it used to count as told, and
  the answer reached nobody.
- **`agent_message` speaks to a run that is going, and continues one that is not.** A running
  worker gets the words as a steer into its own turn, or, between turns, with its next prompt
  (`messageRun`); a message that comes after its last turn is answered before the step ends. A
  workflow needs `step`. It is never a second prompt beside the step's own. An ended one-step run is a new run on
  the *same* child thread with `resumeSession`, keeping its conversation — what
  `continue_agent` did. A **workflow run** is relaunched from its journal
  (`resumeFromRunId`): completed steps answer without running or costing anything, and only
  the failed, stopped or new calls run, which is what recovery already does after a reboot.
  **So do its gates** (`Gates`' second argument): a resolved `sh`, `approve`, timer or
  `waitFor` answers from the prior journal and is copied into the new one — matched on the
  call itself (command and cwd, question and options, timer reason), because gate keys are
  ordinals and an edited script can move them. A `sh("git push")` used to run twice.
  **A call that did not complete keeps its conversation**: `drive.ts` hands the replayed call
  the child thread its last attempt left, and `step.ts` revives it rather than spawning a fresh
  one (`onRestart: "rerun"` still refuses; a child that is gone falls back to a new thread).
  A prompt cannot steer an ended script (a changed prompt is a *new* call by the replay rules), so
  one is refused rather than ignored: `resumeFrom` is how its plan is changed.
- **`agent_control` is the run's own door**: cancel, pause, resume, and `signal` for a
  `waitFor`. An `approve()` gate stays answerable only by the person in the app — there is
  deliberately no tool for it (`test:workflow-routes` asserts it).
- **Caps stay split by shape**, so consulting two agents never locks a thread out of a
  workflow and a fan-out of subagents never takes every workflow slot. All three are
  `ENGINE_LIMITS`' (`workflows/types.ts`), beside every other engine ceiling:
  `asksPerParent` (4) for one-step runs on another pair, `subagentsPerParent` (8) for
  one-step runs on the thread's own, `runsPerParent` (3) for workflows.
- **One level, never a tree.** A thread with `parentSessionId` gets neither the server nor any
  of its tools, and `WorkflowEngine` refuses an ask or a subagent from a child.
- **The Daedalus agent always has it** (`AgentDef.requiredMcp`, seeded `["builtin:agents"]`
  for `daedalus` and null elsewhere). Its only way to delegate is this server, so a thread
  without it had silently lost the capability. `serversFor` folds `requiredMcp` into the
  thread's effective links **before** the library is filtered on `linked`, so no stored link
  set can leave it out and an unlink changes nothing; one level still wins. The pickers draw
  those rows on and locked with "required by <agent>" (`thread-tools/mcp-section.tsx`), reading
  `requiredMcp` off the agent row so the client compares no ids.
- **What that runtime gives up.** The in-process `task`/`list_agents`/`send_message`
  (`deprecated/agent/src/tools/`) are **withdrawn where the thread has this server** and kept where it
  does not, gated by one env key from the spawn: `DAEDALUS_AGENT_SUBAGENTS` = `harness` (a
  top-level thread), `off` (a step or an ask's child) or absent/`local` (standalone, where the
  in-process loop is all there is). It is said rather than inferred, because a step child has
  no servers either and reading "is the `agents` server among mine" would hand it the
  in-process `task` back and make a tree of the one-level rule.
- **The cost is spawn latency** for own-pair subagents: an in-process child started on the
  next model call, and as a step it is a new Daedalus process (~0.4s by the installed-binary
  rule) plus `initialize`. Ten parallel subagents are ten processes. That is the price of
  durability, an openable thread and a cap. Blocking also becomes background: a run longer
  than the wait comes back as a later message, which is the bargain asks already made.

## Driving the browser

The Preview panel still only draws files and diffs (`docs/client.md`). What an agent drives is
the project's **browser**: the same headless Chrome a person uses in the Browser panel. Plans:
`docs/plans/browser.md` (the browser and panel), `docs/plans/browser-devtools.md` (this agent
path, and the native desktop view still to come).

- **`builtin:browser` is Google's `chrome-devtools-mcp`, pointed at the `/cdp` relay.** A library
  row like `harness` (`BUILTIN_MCP.browser` in `library.ts`), linked to a profile or picked on a
  thread, thread-scoped (`THREAD_SCOPED_BUILTINS`), so Settings can neither connect to it nor list
  its tools. The spawn (`browserServer` in `devtools-mcp-status.ts`) is the **globally installed
  binary, never `npx`**, with `--wsEndpoint=ws://127.0.0.1:<port>/cdp/<key>/<sessionId>`
  (`engine.cdpUrlFor`) and fixed flags a row cannot drop: `--no-usage-statistics`,
  `--no-performance-crux` and `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1` (nothing leaves the
  machine), `--screenshotFormat=jpeg --screenshotMaxWidth=1280` (image tokens scale with size).
  `DAEDALUS_DEVTOOLS_MCP_ARGS` appends (`--slim`, `--category-memory=false`, …).
- **Measured, never assumed** (`devtools-mcp-status.ts`): found on PATH (`DAEDALUS_DEVTOOLS_MCP`
  overrides), versioned from MCP `initialize`'s `serverInfo.version`, never `--version`, and
  required **>= 1.14.0** (page-id routing on by default, `--wsEndpoint`). Cached 5 min in memory.
  **No Chrome, or no chrome-devtools-mcp new enough, no server**: the spawn leaves the row out
  and logs why, because a tool that cannot answer is not advertised. `GET /api/browser/status`
  carries `devtoolsMcp` (available, version, or the reason and the install line), and the MCP
  settings row says it.
- **Cost**: 33 tools, ~8.3k tokens in every thread that links it (1.14.0, measured), up from the
  ~2k our own nine tools cost. What it buys is performance traces with insights, Lighthouse, heap
  snapshots, network request bodies, emulation, CSS inspection and file upload.
- **One Chrome per project, shared** (`browsers.ts`): launched lazily on the first panel open or
  relay connection, headless, with a persistent profile in `data/browsers/<projectId>` so logins
  survive. Bounded like terminals: `MAX_BROWSERS` (4) server-wide with eviction of the least
  recently active idle one, idle close after 15 min with no viewer, no relay and no activity, a
  minute sweep, every browser closed on shutdown. Open tabs are written to `tabs.json` and reopened
  on launch, because Chrome's own session restore does nothing headless. **Deleting a project
  deletes its profile** (`killProjectBrowsers(id, { deleteProfile: true })`), logins included.
- **The pipe is the panel's** (puppeteer `pipe: true`). Chrome also listens on an ephemeral
  127.0.0.1 debugging port for the relay; that port is unauthenticated, as every Chrome debugging
  port is, and is never advertised or handed to a client.
- **The `/cdp` relay** (`browser-cdp.ts`, feature `browserCdp`). The upgrade checks the loopback
  key with `resolveCaller` before anything else (a wrong key is a 404, outside the bearer check
  like `/hm`), opens its own socket to Chrome's port (`host.cdpEndpoint`, read from
  `DevToolsActivePort`) and passes frames verbatim. `GET /cdp/<key>/<sessionId>/json/version`
  answers discovery with the relay's URL, so `--browserUrl` works as well as `--wsEndpoint`. The
  relay reads `id`, `method`, `sessionId` and `Target.attachedToTarget`, and never rewrites a frame.
- **What the relay adds**, the same for every client:
  - *activity*: a mapped method on a tab session (`Input.*`, navigation, `getFullAXTree`,
    `captureScreenshot`, dialogs, `setDeviceMetricsOverride`; never `Runtime.*`, which puppeteer
    uses for everything) is the panel's `agent` activity, a click as a 24px box around the press
    point, cleared 1.5 s after the last. The first one per thread per boot fans the live-only
    `browser_activity {projectId, tabId}` through `SessionManager.browserActivity`, which opens
    the thread dock's Browser panel on that tab (`docs/client.md`);
  - *the tab queue*: each `Input.*` frame goes through the tab's `runExclusive` queue beside the
    panel's own input (`relayInput`), released by Chrome's answer or by a dialog opening on the tab
    (the `untilDialog` rule), so an agent click that opens `alert()` cannot freeze the panel's
    answer. The queue orders events, not whole tool calls: a person's keystroke can land between
    two of a `fill`'s keys;
  - *the pause*: while the thread is held (`bridge.paused`), its `Input.*` frames are **refused
    at once** with a CDP error and never reach Chrome. Holding them instead was measured to fail
    anyway (chrome-devtools-mcp gives an action 5 s) and then deliver the input late. The model
    does not see our message: puppeteer's locator retries a failed input until that timeout and
    reports "did not become interactive". What holds is the effect;
  - *liveness*: an open relay keeps the browser off the idle sweep and out of eviction
    (`host.relays`), and the browser going away closes every relay on it with 1001.
    chrome-devtools-mcp reconnects on its own next call and tells the model page ids changed.
- **On the desktop app the browser is the app's, not the server's.** A desktop app with the
  project's Browser panel open claims the project over `/browser-host?projectId=&token=`
  (`browser-hosts.ts`, feature `browserNative`; bearer-checked like `/browser`), and while the
  claim holds the relay sends a client's frames there instead of to Chrome — the server's Chrome
  is not even launched. The host's main process answers the browser-level protocol over its
  WebContentsViews (`deprecated/client/electron/cdp-browser.cjs`) with no debugging port. One host per
  project, the newest claim wins (the older hears 4009), and every claim change closes the
  project's relays with 1001 so chrome-devtools-mcp reconnects to the new owner. Activity is
  forwarded to the host, which draws the ring inside the page; the pause refusal is the relay's
  and applies to both backends; the tab queue is the server Chrome's only (a person's input to a
  native view never passes through the server). The two backends are two browsers: logins and
  `localhost` are the desktop's on one and the server's on the other.
- **`client-rust/` on Windows is such an app too** (`src/local.rs`, WebView2; the browser-level protocol is
  `src/webview/cdp.rs`). It is preferred while it is there ("Browse from: This computer", on by default): its thread sockets
  say `/ws?browserHost=1`, and the relay asks for a claim only when such a device has *that thread* (or its parent) open.
  An app that merely runs is not waited for: 5 s on every first call for a thread nobody has open there. A thread already
  in the server's browser stays in it, and the app's panel opens on that one. The engine gives one DevTools line for
  each page, so agents share it: a `*.enable` that restates what is there is preceded by its `disable`, and what an
  agent emulated is cleared when it goes. It is a person's own computer, so `file:` addresses and
  `DOM.setFileInputFiles` are refused.
- **Where a thread's agent is, is state** (feature `threadBrowser`). The relay keeps `{sessionId, projectId, tabId, on,
  since}` for each thread and says it when it changes: `Session.browser`, the absolute live-only `browser_tab` event, and
  `caught_up.browser`. `browser_activity` is news and is said once, so a device opened later never learned of it. `since`
  is when the agent began in *that* browser and survives an idle Chrome coming back, so a device brings its panel up once
  for each. A child's is said on its parent, whose panel is the one a person has. It also moves `host.sessionTabs`, which is
  where a panel of the thread opens. In memory only: tab ids do not outlive a server.
- **A restart closes panels with 1012, not 4000** (`shutdownBrowsers`), which a panel takes for a lost connection, and no
  Chrome is launched once it has begun.
- **Pages, not our tabs.** chrome-devtools-mcp numbers pages itself and routes by `pageId` (on by
  default since 1.14), so several threads share one browser without stealing each other's page.
  **Subagents and workflow steps get the browser too**, on the parent's project browser: unlike
  `agents` and `harness` it is a capability, not delegation.
- **Tool views** (`deprecated/client/src/lib/tools/browser.ts`) match the leaf name and the server named
  `browser`, and read chrome-devtools-mcp's answers (`## Pages` with `[selected]`, `uid=… role
  "name"` snapshot lines). The harness's earlier tools (`tabs`, `navigate`, `snapshot`, `act`, …,
  served over the removed `/bm` loopback) are still read, because a journal keeps its shape.
- **Gated by feature names**: `browserMcp` in `compat.ts` (this row and the event),
  `browserCdp` for the relay, `browserPanel` for the panel and its routes.
- **The browser browses from the server's network.** `localhost` is the server's, which suits a
  dev server running there. This adds no reach the bearer token does not already give: the same
  token opens a terminal on that machine.

## Managing the harness

- **The `harness` server (`builtin:harness`) lets an agent do what the client can.** A
  library row like the others — linked to a profile or picked on a thread — it reaches the
  whole harness's own resources: agents, profiles and models, projects and helpers, spaces,
  the library (MCP servers, skills, commands, personas), rules, themes,
  knowledge, boards/columns/sprints/lists/views and tasks/comments/links, signals and their
  runs, scheduled messages, threads and their pending questions, plus quota and
  registry readouts.
- **Two tools, not one per operation.** One MCP tool per operation was 106 names costing
  **~14.5k tokens in every thread that links the server**, before the model does anything.
  So the child registers `harness_help` (find an operation, its fields, or `search` a name)
  and `harness_run` (`tool` + `args`), and answers discovery *from the catalog it already
  imports* — no round trip. Two definitions cost **~0.4k tokens**, and the catalog is read
  only when asked for (a search is ~0.5k, one operation's fields ~0.1k). `args` is one flat
  object: the catalog says which keys are path, which are query, and the rest are the body.
- **The catalog is data, and the server is one proxy.** `harness-tools.ts` is a pure table
  (`HARNESS_TOOLS`: name, method, path, params/query, whether it takes a free-form body) —
  `harness_run` builds the request from it and appends to `HARNESS_URL`, the workflow
  runner's loopback under `/hm/<key>/<sessionId>`. The route (`routes/harness.ts`) is a
  single `app.all` that verifies the key, re-attaches the server's bearer, and re-dispatches
  *in-process* to `/api/<rest>` — the app's own fetch. So a call is the same route the
  browser calls, side effects and all; adding a capability is one catalog entry plus the
  route that already exists. A write's fields are free-form (`data: true` on the entry),
  validated by the route's own schema — the catalog never holds a second copy. Secrets never
  leave the server (`redact` is the routes' own), and absent on purpose are the streaming
  reads (replay/spans/watch), the file, terminal and git workspace routes, attachments and
  the OAuth callbacks. `pnpm test:harness` drives the proxy against real routes and a real
  (temp) database, and `pnpm test:harness-mcp` drives the stdio child over it through a real
  MCP client, pinning the wire shape code mode reads.
- **An answer is both of MCP's shapes, because the two readers want different ones.**
  `harness_run` returns the route's JSON as a text block (what a direct call's reader sees)
  and, when it is an object, as `structuredContent` (the value a repl script reads). A list
  is text only: the spec reserves `structuredContent` for an object and the client SDK
  rejects a list outright — and code mode loses nothing, because `deprecated/agent/src/tools/repl.ts`'s
  `scriptValue` parses a JSON *string* back for the script. The agent half is the other
  way round: `deprecated/agent/src/mcp.ts` `mcpResult` hands a model the structured value when a
  server sent one and its text otherwise, so a code-mode script never `JSON.parse`es a
  JSON string, while a server's prose answer stays the prose it is. Both tool descriptions
  and the server's `instructions` say so, since that sentence is what tells the model a
  batch of `harness_run` calls is one script.
- **One level, like `agents`**: a child thread — a workflow step or a subagent — is never
  handed it.

## The thread inbox (prototype)

`builtin:inbox` (`server/src/inbox-mcp.ts`) gives a thread one tool, `inbox_post({kind, text,
replyTo?})`, so an agent can say something to a person without ending its turn. Kinds are
`decision`, `finding`, `milestone`, `blocker` and `answer`.

- **The feed is the thread's** (`thread_inbox`, `thread-inbox.ts`): every entry, deleted with the
  thread and carried by a backup. `GET /api/sessions/:id/inbox` answers the newest 200, oldest first.
- **Only `answer` and `blocker` reach the main inbox**, as notification source `inbox` (kinds
  `inbox_answer`, `inbox_blocker`; `ref` names the entry). Progress there would bury what a person is
  waiting on. A muted thread keeps its feed and raises nothing. No push is sent.
- **A person posts a `question` and nothing else; an agent posts everything else.** The `/hm`
  loopback's `x-harness-actor` tells them apart. `replyTo` must name an entry of the same thread.
- **Top-level threads only**, like `plan`: a subagent's report goes to its caller (409).
- **Claude Code gets an allow rule for `mcp__inbox`**, or posting would raise a permission.
- **A question is said to the agent** (`deliver.ts`, the door a finished run's notice takes): it
  joins a running turn at its next step boundary, queues on a held one, and wakes an idle or retired
  thread. It carries the entry's id, so the answer can name it in `replyTo`. It is stored first and
  removed if delivery throws (502), and refused on a thread without the server (409, `canAsk: false`).
- **The feed is drawn in Details** (`thread-inbox.tsx`), replies under what they answer. Every write
  sends a `threadInbox` hint for that thread on `/events`.
- **A question waits for the step in flight**, so a long command delays its answer. Nothing answers
  on the agent's behalf meanwhile.

## Pausing a run

- **A run pauses as a state of the run, never as a cancel-and-restart.** The Codex
  app-server issue asking for "non-destructive pause/resume for multi-agent thread trees"
  names the failure exactly: a root held on a question while its collaborators keep
  spending, and the only tool being an interrupt that throws their progress away. ACP has
  nothing better — `session/cancel` is its one interruption — so the engine keeps the hold
  itself. `WorkflowEngine.pause(runId)` moves the run to `status: "paused"`, which is a
  live state like `running` (`terminal()` is false for both, `recoverAtBoot` closes both):
  `pump` starts nothing while paused but still lets a run whose last step just finished
  complete; a step between its prompts (the JSON repair turn) waits on `whenRunning`; every
  running step whose thread's agent advertises the harness's pause (`bridge.canPause` — our
  own runtime, see docs/protocol.md) is told to hold at its next step boundary, and one
  that cannot runs to its end while its dependents wait. **Both clocks stand still**: the
  run's total timeout and each step's own are `PausableTimer`s, which keep the remaining
  time and re-arm once on resume — a deadline that kept advancing through a hold would
  fail the run for the minutes the user spent thinking, which is precisely the wall-clock
  complaint in that issue. `resume` re-arms them, releases the children, and pumps. Cancel
  works on a held run exactly as on a running one: the abort reaches every step's race,
  and a held child's cancel releases its pause with the turn.
  The hold is said on the parent as **`_daedalus/workflow_state {runId, paused}`** — the
  harness's own update variant beside `_daedalus/subagent_usage`, journaled for the same
  reason (the card is drawn from the parent's log alone, and a replayed run has to stand
  where it stood). A run has no item of its own — it is folded at view time from its
  steps — so the reducer stamps `paused` onto the `workflow` info of every step carrying
  the run's id, and `WorkflowRun` reads it off any head, prefixes the caption with
  "paused", and shows the hold toggle (`WorkflowHold`) while the run is live. The toggle
  needs the run's thread, which a row drawn from a log does not have in hand, so the
  spawn's `_meta.daedalus.workflow` also carries the parent `sessionId`; the routes are
  `POST /api/sessions/:id/workflows/:runId/pause|resume` (`statusFor` refuses a run of
  another thread — a run id is not a credential) and, for the agent that started it,
  `/wf/<key>/<sessionId>/runs/:id/pause|resume` behind `pause_workflow`/`resume_workflow`.
  `wait_workflow` must be re-called while the status is `paused` as it is while `running`.

## Skills: a directory, or a document

A skill is a directory holding `SKILL.md`, and a library row is either a pointer at one the
user made or the owner of one made here. `skills.source` says which:

- **`external`** — the row names a `path` on the server. A spawn symlinks it into the project
  and never writes to it; deleting the row leaves the user's files alone. Every row written
  before managed skills existed is this one, and a bundle written before it restores as it.
- **`managed`** — the row owns the text: `content` is the `SKILL.md` body (frontmatter is
  written from `name`/`description` by `renderSkillMd`, which is what makes the file's own
  frontmatter agree with the listing's), `files` are supporting files relative to the skill's
  directory, and `data/skills/<id>` is the copy of record — keyed on the id, never the name,
  because a rename is the one edit that must not move the directory under a running thread.
  `path` is null. Deleting the row removes the directory, and switching a row to `external`
  removes it too.

Materialising (`materialize.ts`) is one sweep over both kinds and one rule for what it may
delete: a symlink whose target is a library path, or a directory whose `SKILL.md` carries the
`managed by daedalus-harness` marker. A directory or symlink the user made with the same name
after the sweep is theirs and wins — the row is still linked, and the projection says nothing
about it. `materializeWorkspace` is async and awaited: it reads the library, and a spawn that
did not wait could start the agent before its skills were on disk.

The three routes that make a skill editable are `POST /api/skills/check` (what the agent's
listing would show, before it is saved), `GET /api/skills/:id/content` (the editor's load —
an external row's text is read off disk and is `editable: false`), and the generic CRUD on
`/api/skills`, whose payload is the union. The thread route `/api/sessions/:id/skills/:name/
content` still answers a "Load skill" row, and resolves a managed skill to its derived
directory.

## Link owners: thread, signal, and project defaults

- **MCP servers and skills are selected; library slash commands are globally available.**
  Profiles carry no MCP-server or skill links (there is no `profile_skills` table). Threads
  and signals link skills via `session_skills` and `signal_skills`, and projects store
  default selections in `projects.default_skill_ids` (exposed as `defaults.skillIds` and
  updated via `PATCH /api/projects/:id/defaults`). MCP servers are picked in the thread's
  session settings menu, beside model and effort (`McpSection`,
  `components/thread-tools/mcp-section.tsx`) — a link is a spawn input like the pair, so it
  belongs with the pair and not on a chip of its own; skills are picked in the thread
  Tools menu (`ThreadToolsMenu`, `components/thread-tools/menu.tsx`). Library commands are
  different: they are not injected into ordinary prompts and are not a per-thread selection.
  Every library command is available to invoke by `/name` on runtimes with a declared command
  workspace layout; the client surfaces the library catalog on drafts and the runtime's
  `available_commands_update` after spawn. Invoking one sends `/name args` as the prompt, so
  only the selected command's content applies. Deleting a library command removes it from
  future materializations. The old `session_commands` links and `commandIds` request fields
  remain for stored-data/API compatibility but no longer gate command availability.
  Thread and signal MCP-server and skill links use join tables with `ON DELETE CASCADE`
  (`session_skills` and `signal_skills` for skills; no `profile_skills`), read and written
  through `server/src/db/links.ts` (`readLinks`/`writeLinks`/`unionLinks`). `SessionManager.effectiveLinks`
  supplies the thread's own MCP servers to `session/new`; skills and slash commands are
  materialised into the project's cwd, which every thread of the project shares. The
  materialiser sweeps what it did not write, so `materializeFor` hands `materializeWorkspace`
  the union of selected skills across every live thread in that cwd plus the one spawning —
  and all library commands — never one thread's set alone. "That cwd" is the thread's
  (`threadCwd`): an isolated thread's is its git worktree, so materialized files are scoped
  there (see `docs/ops.md`, "A thread's own worktree"). It runs in `SessionManager.start`,
  not in `spawnAgent`, because only the manager knows the other threads; the probe writes no
  user-selected skills but can still offer the global command catalog. **Which directory is
  the runtime's** (`AgentDef.workspaceLayout`, seed 20), so the sweep is per layout and not per
  cwd: runtimes sharing a directory share one sweep, and a runtime declaring no directory —
  Codex — is written nothing at all. The frontmatter follows the layout too
  (`argumentHintKey`: Claude Code's `argument-hint`, nothing for OpenCode). A runtime with no
  command workspace cannot expose the library commands natively; the UI says so rather than
  implying otherwise. One consequence worth
  knowing: the cwd used to be created as a side effect of `mkdir -p <cwd>/.claude/skills`, so
  it is now made deliberately by `ensureProjectDir` on the same path — a spawn into a
  directory that does not exist fails as an `ENOENT` naming the *command*, which reads as a
  missing binary and is nothing of the kind.
