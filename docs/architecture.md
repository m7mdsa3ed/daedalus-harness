# Architecture & storage

_Extracted from CLAUDE.md; the rationale behind the rules summarised there._

## The server

- `server/` — Node 22 + Hono + ws. **The ACP client lives here.** It spawns an agent
  process per thread (agent registry, `{apiKey}`/`{baseUrl}`/`{model}`/`{cwd}` placeholders
  filled from profile + project) and drives the protocol over its stdio with
  `@agentclientprotocol/sdk` (2.7.0, through the `/unstable` entry, via the `src/acp.ts`
  barrel only — see `docs/protocol.md` "The SDK seam") — one `AcpBridge` (`src/acp-bridge.ts`) per process, owning the
  handshake, `session/new`-vs-`session/load`, prompts, config, and the permission and
  elicitation requests the agent blocks on. What reaches the browser is *derived state*: the
  small command/event protocol in `src/protocol.ts`, over the same WebSocket. Also owns
  **profiles** (provider config: credentials/models, keys redacted from the API, plus the
  MCP/skill/command links every thread on it gets), **projects** (workspace: a cwd and a
  name — nothing linked), the **library** of reusable MCP servers/skills/commands
  and of **personas** (how a thread is worked on — one is *named* by a thread, not
  linked like the rest),
  bearer-token auth, the event log (reconnect/replay), and FCM push.
  `data/` holds secrets — gitignored, never commit.

## Storage: PostgreSQL via Drizzle

- **Storage is PostgreSQL via Drizzle** (`server/src/db/`), not JSON files.
  `data/config.json` (or `DATABASE_URL`) selects the database. Every query goes through the
  `db` exported by `db/index.ts`, and database work is asynchronous. **The schema is
  `db/schema.ts`, pushed — there are no migration files.** `pnpm db:push` runs Drizzle's
  schema diff directly, with no backup first. A fresh
  database gets the whole schema at boot (`ensureSchema` in `db/index.ts`); an existing one
  is never pushed silently by the server. A pre-Postgres install's SQLite database is
  imported once on first boot and retained as `daedalus.db.migrated`. Two things the JSON could not
  express: a profile's and a session's MCP/skill/command links are **join tables with
  `ON DELETE CASCADE`** (`profile_*`, `session_*`), so a dangling id cannot exist and nothing
  filters for one any more; and the **event log is a
  table** (`session_events`) keyed `(session_id, seq)` rather than an unbounded in-memory
  array, so `cursor` is a monotonic seq, a replay is a paged range scan, and a long thread
  costs no RAM — outliving its process, which is what makes a retired thread readable
  without one. Writes are buffered and flushed on the next tick in one transaction (a
  streaming turn is thousands of events, and the serialization belongs off the emit path);
  every read and every delete flushes first, so nothing can observe a log missing its
  newest events. `data/config.json`
  is the deliberate holdout — bootstrap (host/port/token/FCM path/database URL), hand-editable,
  and needed before any database exists.

## The agent runtime (`agent-rust/`, and the deprecated `deprecated/agent/`)

- **`agent-rust/` is the Daedalus agent, and all work on it goes there**: one binary that does what is
  described below, spawned as `daedalus acp`. Its prompts and tool schemas are its own
  (`agent-rust/assets/`). See `agent-rust/README.md`, which also lists what still needs `deprecated/agent/`.
- `deprecated/agent/` — **the same runtime on Node, deprecated**. The "Daedalus Agent" row (registry id
  `daedalus`, seed 14) is seeded on the Rust binary where it is built and on this one where it
  is not (`daedalusRuntime` in `registry.ts`). It is an independent package like the other two: an agent loop on the
  Vercel AI SDK (`streamText` + tools), OpenAI-compatible chat completions only, spawned
  as `node deprecated/agent/dist/index.js` (`{daedalusAgentEntry}` in `registry.ts`;
  `DAEDALUS_AGENT_ENTRY` overrides, and `scripts/build.sh agent` builds it).
  Configured entirely through `DAEDALUS_AGENT_*` env filled from the profile — the
  literal string `"null"` means unset, matching the unquoted-JSON placeholders. It
  implements the full surface the bridge negotiates: session/load replay and
  session/list from its own store (`~/.daedalus-agent/`, JSONL per session + index —
  which is what makes it importable), steering, four permission modes incl. `plan`,
  request_permission with sticky always-answers, form elicitation (`ask_user`, offered
  only when the client claims it), ACP plans (`write_todos`), model/effort/boolean
  config options (`liveConfig: "acp"` — the model select is read back from the
  allowlist the server materializes into `<cwd>/.claude/settings.local.json`), codex-
  style `_meta.terminal_output_delta` streaming from `bash`, MCP servers via
  `@modelcontextprotocol/sdk` wrapped in `dynamicTool` (`mcp__<server>__<tool>`),
  materialized commands/skills, persona via `{personaFile}`, compaction past ~80% of
  the window **the model it is on right now** declares — the window is a property of the
  model and the model is a live setting, so `{modelWindows}` ships the whole profile
  catalog at spawn (`DAEDALUS_AGENT_MODEL_WINDOWS`) rather than the one figure
  `{contextWindow}` used to freeze, and the 80% is of the window *less the answer's own
  room*, since a prompt at 80% of a 1M window has nowhere to put a 64k reply. A window no
  catalog knew is still guessed at, and the guess is flagged
  (`_meta.daedalus.windowEstimated`) so the ring draws a `~` instead of a percentage of a
  number nobody measured. Also the subagent RFD (`task` tool) with a journal-only fallback.
  It also reads the instruction files a repo already has — `AGENTS.md`,
  `CLAUDE.md`, `CLAUDE.local.md` from the cwd up to the **git root** (above a
  checkout is somebody's home directory) plus `~/.claude/CLAUDE.md` first and
  weakest — deduped by real path *and* by content, since `AGENTS.md ->
  CLAUDE.md` is a symlink half the repos in the wild ship; each block is
  labelled with its path so a rule can be traced to the file that set it. **The
  whole walk runs every turn, not once at `session/new`** — it is ~70
  `statSync` calls against a turn about to spend seconds in a model, and
  resolving it once meant a `CLAUDE.md` that did not exist when the thread
  opened stayed invisible until a respawn, which is exactly the file an agent
  asked to write down how the repo works has just created. They sit *before*
  the persona, which is the choice made for this thread on top of them. `deprecated/agent/docs/` is the standalone,
  prompting and management guide.
  **The agent row is editable now** (`PUT /api/agents/:id`, `POST
  /api/agents/:id/reset`, Settings › Agents): exactly the four fields the seed
  rules already promise never to overwrite — name, command, args, env — so an
  edit survives every release, while `spawnCategories`/`liveConfig`/
  `personaVia`/`quotaProbe` stay the seed's because they are statements about
  what the other end can do rather than preferences. A write evicts the
  `agent_options` probe cache for that agent on both sides (server `like
  '%:<id>:%'`, device-local `dropAgentOptionsFor`) — the probe's answer is a
  function of the env — and touches no running thread: the edit reaches one at
  its next spawn. The listing reports a computed `builtIn`, which is only ever
  "is there something to reset to". One SDK
  edge is load-bearing: outbound `notify()` is unvalidated, which is what lets the
  agent's own `_daedalus/*` updates travel (`Emitter` in `src/updates.ts` — the
  tests' `connectPair` re-addresses those exactly as the server's `rewriteInbound`
  does; `subagent_update` is in the SDK's union and needs no help). The other edge
  is gone: on the `/unstable` entry the inbound parser types `subagents`/`plan`, so
  `initialize` is registered on the SDK's own parser and the harness's claim
  survives it (`test:handshake` checks per key).
  Tests are in-process ACP clients over scripted `MockLanguageModelV4`s
  (`test/helpers/scripted.ts`); `cd deprecated/agent && pnpm test`.

## Agent registry & seeding

- Agents are spawned by their **globally installed binary**, not through `npx`:
  `npm install -g @agentclientprotocol/claude-agent-acp @agentclientprotocol/codex-acp`
  (codex-acp **1.7.0 or later** — that is the release that speaks subagent sessions, see
  the subagents note under Conventions).
  npx re-resolves the package on every spawn, and a thread spawns on create, on revive and
  on every profile/model change — measured here at ~3.2s per spawn versus ~0.4s for the
  binary. A runtime whose row sets `sharedProcess` (claude-code) spawns far less often than
  that: its threads share one pooled process per cwd, kept warm for five minutes after the
  last one leaves (`server/src/acp-connection.ts`, `docs/protocol.md` "A process is the
  pool's"). A missing binary fails with ENOENT, which surfaces in the thread; the
  self-installing form is `command: "npx"`, `args: ["-y", "<package>"]`. Defaults live in
  `DEFAULT_AGENTS` (`server/src/registry.ts`); each carries **two** seed versions —
  `introduced`, the release that first shipped the agent, fixed forever, and `since`, the
  release whose work the row still needs, bumped by every backfill — and `seedAgents()`
  inserts only the ones this install has never been offered, so **an agent
  added in a later release reaches installs that already have rows** (the old seed-if-empty
  rule could not). It backfills fields a release *adds* (e.g. `spawnCategories`) onto older
  built-in rows but never replaces name/command/args/env — those are the user's. A release
  that adds a single key *inside* one of them (the codex catalog key in `CODEX_CONFIG`) says
  so with a `backfill` on the seed entry, which merges that one key and leaves the rest; it
  also drops that agent's cached probe answers, since what the key adds is what the probe
  reports. The two versions have to be separate because a backfill bumps `since` past every
  row present, and "is this install past the release that introduced this agent" is the only
  way to read a *missing* row as **deleted on purpose** rather than as a fresh install owed
  the agent — with one version, backfilling a built-in resurrects it for everyone who
  removed it.
- **Whether a row's binary is actually there is a reading, not a row** (`server/src/agent-status.ts`,
  `GET /api/agents/status`, drawn on Settings › Agents). `checkInstalled` resolves the command
  the way `spawn` will (`locateCommand`: PATH lookup for a bare name, cwd-relative for a
  path) and requires every *absolute path among the args* to exist — which is how the
  harness's own `node <repo>/deprecated/agent/dist/index.js` reads as "not installed" when `dist` was
  never built, since `node` always is. A missing one carries its install line — the row's
  own `install` (seed 20), which was a table in `agent-status.ts` keyed by agent id until an
  agent somebody added turned out to have no way of carrying one. Versions are read the way
  everything about a runtime
  is read here: one ACP `initialize` per agent (`withAgentConnection`, on the virtual Default
  profile, in the server's cwd), whose answer carries the negotiated `protocolVersion` and
  `agentInfo {name, version}` — every runtime we ship fills it, so no `--version` output is
  parsed per CLI. The harness's own half (SDK pin, `acp.PROTOCOL_VERSION`) rides beside them.
  **Whether it is logged in is the agent's own answer first** (feature `agentAuthStatus`): when
  that `initialize` advertises `agentCapabilities.auth.status`, the probe asks ACP `auth/status`
  on the same connection (`advertisesAuthStatus`, `readAuthStatus` — the `AuthState` variants,
  anything unrecognised reads `unknown` as the schema says it MUST, accounts kept as display
  fields) and exposes it as `AgentStatus.auth`; `authenticated` is that answer, else the
  adapter's `_auth/status_update` push, else the CLI quota probe. The same answer is recorded
  per runtime in `agent-capabilities.ts` for the spawn decisions that need it before a
  handshake can answer.
  Cached in memory for five minutes, never in the database (the next boot may be on a host
  where the binary moved); an edit or reset of the row evicts, and `?refresh=1` re-measures
  for the case the cache cannot see — an `npm install -g` that just ran.
- Seed 16 added `subagentFeed` to the `opencode` row — a server-side sidecar for OpenCode
  1.x's children. **Seed 30 retired it** with OpenCode 2, whose `acp` rejects the sidecar's
  `--port`/`--hostname` and sends its children itself, and the `subagent_feed` column was
  dropped (by the push that ships it). Seed 30
  also moves the row's template (`OPENCODE_CONFIG`) to a `daedalus` provider declaring the
  thread's model, filled from harness placeholders so a profile with no endpoint prunes it
  away and OpenCode keeps its own login — replaced only on an exact match of seed 21's.
- **Seed 20 is the release that finished the job those fields started.** Everything the
  harness believed about a *particular* runtime and could not read off its row moved onto
  one, because every one of them was a place a fork, a rename or a fifth runtime silently
  got the wrong answer:
  - `workflowsVia: "native"` — `sessions.ts` compared `session.agentId === "claude-code"` to
    decide whether to hand a thread the harness's workflow tools (now the `agents` server's
    `steps`/`script`/`name` fields). A fork under another id got the lesser engine *and* kept
    its own.
  - `workspaceLayout` — where a runtime reads projected skills, commands and the model
    allowlist. `materialize.ts` wrote `<cwd>/.claude/…` for every thread whatever ran it, so
    a skill linked to a Codex thread did nothing and a project nobody ran Claude Code in grew
    a `.claude/` directory anyway. Claude Code and the harness's own agent share `.claude`;
    OpenCode reads `.opencode/{skills,commands}` (its commands never worked before, since
    only its *skills* have a `.claude` compatibility path); Codex declares none, because it
    resolves both only under `$CODEX_HOME`.
  - `builtinTools` — the runtime's own tools a harness MCP server replaces, and the door that
    closes them. Two literal name lists inside `AcpBridge.sessionMeta`, so linking the
    web-search server to any other runtime left that runtime's own search on beside ours.
  - `catalogProbe` — which binary is asked for the built-in model catalog (`codex debug
    models`), a module constant in `model-catalog.ts` reading `codex` off PATH.
  - `discovery` — the home-relative paths the library imports from, two of which were
    hardcoded in `discover.ts`. The parsers stay code (a `claude-json` and a `codex-toml`
    dialect); the paths, and one `*` segment for plugin marketplaces, are data.
  - `install` and `icon` — descriptive rather than protocol, so unlike the rest they are
    **editable**, and they are the only two fields seed 20 adds to `AgentInputSchema`.
  The backfill (`backfill20`) fills only what a row has nothing in, and touches no env, so
  the probe cache stands.

## Deployment (built, not tsx)

- **The server is deployed built, not with tsx.** `pnpm build` emits to `server/dist/` via
  `tsconfig.build.json` — the only place the server is emitted; `tsconfig.json` stays
  `noEmit` because it is what the editor and `tsc --noEmit` typecheck (tests included).
  `dist/` sits one level under `server/` exactly like `src/`, so every
  `join(dirname(fileURLToPath(import.meta.url)), "..")` — `data/`, `drizzle.config.ts` —
  resolves to the same directory built as it does under tsx. `pnpm serve` runs it; `pnpm
  pm2:start` builds, pushes the schema and
  (re)starts `ecosystem.config.cjs` on **port 4001**, `pm2:stop` / `pm2:logs` for
  the rest. The port there is `DAEDALUS_PORT` in the env, not `data/config.json`: `pnpm dev`
  reads that same file, so a port written into it would move dev too. `loadConfig` therefore
  lets the env win for `host`/`port` and *only* those — token, FCM and idle timeout stay the
  file's, and the token-seeding write puts the file's own port back rather than persisting
  the override. One instance, fork mode: the agent child processes, the WebSocket peers and
  the Postgres pool belongs to this process, and a cluster fork could not see another
  fork's bridges.

- **A deploy is the owner's `git pull && pnpm pm2:start`.** The server never updates itself;
  About prints that line. Which client builds a deployed server still serves is
  `docs/protocol.md` "Versioning".

- **The client deploys on Vercel as `vite build`, never `tsc -b`** (`deprecated/client/vercel.json`).
  The client's tsconfig paths reach into `../server/src` (`@daedalus/protocol`, `/delivery`,
  `/acp`) and Vercel installs only `deprecated/client/node_modules`, so every server import resolves to
  nothing there and the whole ACP vocabulary types as `any` — a typecheck that would pass
  while meaning nothing. Only `delivery.ts` crosses at runtime and it is dependency-free, so
  vite alone builds. Typechecking stays local (`pnpm test`), where the server's deps exist.
  The rationale lives here and not in the file: `vercel.json` is validated against a schema
  that forbids extra keys, so the `"//"` comment convention is a build-time error.

## Schema changes

- **Schema change: edit `server/src/db/schema.ts`, run `pnpm db:push`.** That is the whole
  path — no migration files are generated or committed, and nothing applies SQL at boot to an
  existing database (`ensureSchema` creates the initial schema only). `db:push` is plain
  `drizzle-kit push` (interactive diff) and takes no backup first. Two objects sit outside the schema: the full-text search index is maintained in
  `db/index.ts`/`search.ts` and hidden from Drizzle's push, and the table push does not know
  about may be **dropped**, so every table the server reads must be declared in `schema.ts`.
  Custom migration files are for changes that cannot be expressed as a schema diff — a data
  rewrite or a rename Drizzle would see as drop-and-add. `pnpm db:studio` browses the database.

## The PWA dev tunnel

- **The PWA needs https, so dev has `pnpm dev:tunnel`.** No secure context means no
  service worker and no install prompt, and `localhost` is one where a LAN IP is not —
  which is why plain `pnpm dev` gets you a browser shortcut on a phone, not an app.
  `deprecated/client/scripts/dev-tunnel.mjs` puts Cloudflare quick tunnels in front instead of
  issuing a certificate every device would have to be taught to trust. It tunnels
  **both** halves, because an https page may not open `ws://` to the server — the
  browser blocks that as mixed content — and prints the pair plus the token. It does
  not start the server; that stays `cd server && pnpm dev`. `DAEDALUS_TUNNEL=1` is what
  the tunnel tells `vite.config.ts`, whose only effect is HMR: the client derives its
  socket from the dev server's port, so behind a tunnel it needs `wss` on 443 told to
  it. `allowedHosts: true` already covers the random hostname. That hostname changes
  every run, so the URL saved on a device goes stale — `DAEDALUS_CLIENT_URL` /
  `DAEDALUS_SERVER_URL` skip the quick tunnel for a named one that doesn't. While it
  runs both ports are on the public internet with only the bearer token in front.
