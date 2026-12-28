# Daedalus Harness

Generic ACP (Agent Client Protocol) harness. Four parts, one repo.

This file is the **rules only**, kept short because it is read on every turn. The mechanism
and the reasoning — the failure each rule was written for — live in `docs/`, linked per
section. **Read the linked file before changing the behaviour a rule describes**; every one
of them cost a bug. `CLAUDE.md` is a symlink to this file.

## The four parts → `docs/architecture.md`

- **`server/` is the ACP client** (Node 22 + Hono + ws): one agent process per thread, one
  `AcpBridge` (`src/acp-bridge.ts`) per process, derived state to the browser over a
  WebSocket (`src/protocol.ts`). It owns profiles (provider config + the MCP/skill/command
  links its threads get), projects (a cwd and a name — nothing linked), the library, personas,
  bearer auth, the event log and FCM push. `data/` holds secrets — gitignored, never commit.
- **Storage is SQLite via Drizzle** (`server/src/db/`), better-sqlite3, synchronous because
  spawn paths are. Every query goes through the `db` exported by `db/index.ts`. Links are join
  tables with `ON DELETE CASCADE`, so a dangling id cannot exist and nothing filters for one.
  `data/config.json` is the deliberate holdout: bootstrap only, needed before any database.
- **`client-rust/` is the frontend** (Rust on GPUI, for desktop, web and Android). **Any ask about
  the frontend, the client, the app or its UI means this one**: do it there without asking which
  client, and do not copy it into `deprecated/client/`. `landing/` is a separate site. → `client-rust/README.md`.
- **`deprecated/client/` is the old React client, and it is deprecated.** Change it only when the user names it,
  when a server change would stop it building (`setup.sh` still ships it), or when a
  component of generated views changes, because every agent's prompt is generated from its
  `src/lib/openui/library.tsx`. Read it, and `docs/client.md`, for how something `client-rust/` does
  not have yet behaves. Do not delete it: the Windows and Android builds of `client-rust/` take
  files from it. It is Vite + React 19 + Tailwind v4 + shadcn on **Base UI, NOT Radix**: compose
  triggers with `render={...}` not `asChild`; `SelectValue` needs explicit children. **The
  browser does not speak ACP** — `src/lib/thread-socket.ts` is a plain WebSocket and
  `@agentclientprotocol/sdk` is a devDependency, imported type-only.
- **`agent-rust/` is the harness's own ACP runtime** ("the Daedalus agent"): one binary, spawned as
  `daedalus acp`, OpenAI-compatible chat completions or Anthropic messages, configured entirely
  through `DAEDALUS_AGENT_*` env from the profile (the literal `"null"` means unset). It reads the
  repo's `AGENT.md`/`AGENTS.md`/`CLAUDE.md` on **every turn**. **Any ask about the Daedalus agent, its
  prompt or its tools means this one**: do it there without asking which, and do not copy it into
  `deprecated/agent/`. → `agent-rust/README.md`; how it is prompted and managed is `deprecated/agent/docs/`.
- **`deprecated/agent/` is the same runtime on Node, and it is deprecated.** Change it only when the user names
  it, or when a server change would break it: a checkout with no built `agent-rust/` binary, which is
  what `setup.sh` leaves, still runs it (`daedalusRuntime` in `registry.ts`). Do not delete it: the parity runs of `agent-rust/` hold their conversations with it and
  use its test servers.
- **No build-time client config**: server URL and token are entered at runtime.

## Commands

- Server `cd server && pnpm dev` (prints token) / `pnpm test`. Client `cd deprecated/client && pnpm dev`
  / `build` / `electron:dev` / `electron:dist:win`. The deprecated Node agent `cd deprecated/agent && pnpm test`.
- Typecheck `pnpm exec tsc -b` (client), `pnpm exec tsc --noEmit` (server).
- **`client-rust/` is on GPUI** (`gpui-kit =1.0.0`): one crate for the desktop (`cargo run`) and the web PWA (`trunk serve` / `trunk build --release`, wasm, single-threaded on stable). The Windows `.exe` is built from WSL by `scripts/windows.sh`. Check every target: `cargo test`, `cargo check --target wasm32-unknown-unknown` and `--target x86_64-pc-windows-msvc`. It mirrors `API`/`MIN_SERVER_API` from `server/src/compat.ts` in `src/compat.rs` — **bump both together**. How updates fold (`src/fold.rs`), how a workflow run is read, the signal builder's logic and the themes came from the React client and **are its own now**: change them here, and edit what the tests expect (`tests/`, `assets/themes.json`) in the same change. `scripts/*-snapshot.mjs` and `scripts/themes.mjs` write the React client's answer back, so they are no longer a check. Everything that opens over a page goes through `src/float.rs`. → `client-rust/README.md`.
- **`agent-rust/`** is one binary with a terminal UI: `daedalus-rs` (TUI), `daedalus-rs <prompt>`, `daedalus-rs acp`. A row is moved to it by its `command`/`args`. **Its prompts, tool descriptions and schemas are its own** (`assets/`): edit them there. A behaviour change is made here only, with a test of its own; where it makes a parity scenario part from `deprecated/agent/`, say so in `tests/parity/known.mjs` and in the README's list, and never change `deprecated/agent/` to match. Run cargo from inside the directory. Checks: `cargo test`, `cargo clippy --all-targets`, `node tests/parity/run.mjs`, `node tests/parity/cli.mjs`, `node tests/tui/run.mjs`. → `agent-rust/README.md`.
- **`server-rust/` is where `server/` is being rebuilt in Rust** (TASK-94), to run inside the Windows and Android apps too. So far it holds only its parity runner: `node tests/parity/run.mjs --self` holds every scenario with `server/` on both sides, and without `--self` one side is the crate. No build is needed for the first. The runner makes scratch databases through the server suites' own guard and lets nothing leave the machine. → `server-rust/README.md`.
- **Ask the user before every Rust build, and wait for the yes.** That is anything that compiles:
  `cargo build`/`run`/`test`/`check`/`clippy`, `trunk build`/`serve`, `scripts/windows.sh`,
  `scripts/android.sh`, and the parity and TUI suites when they need a fresh binary. Say which target
  and why, how much is free on `F:`, and what you would remove first. One yes covers the builds it
  named, not later ones. With no yes, or nobody there to ask, do not build: finish the rest and
  report the checks as not run.
- **Free space before any Rust build, and measure it on the drive that holds the WSL disk**
  (`df -h / /mnt/f`; this distro is `F:\WSL\main.vhdx`). `/` is a file on `F:` that grows and never
  shrinks by itself, so the hundreds of GB `df /` shows are not there. First check that no other
  build is running (`pgrep -a 'cargo|rustc|trunk'`), then `rm -rf` by name what this build will not
  use: `target/**/incremental` of other targets and profiles, then whole idle ones
  (`client-rust/target/x86_64-pc-windows-msvc/debug`, `client-rust/target/android`). A build can reuse
  that space, but `F:` does not get it back: with under 10 GB free on `F:`, stop and ask the user to
  compact the disk (`F:\WSL\compact.ps1`). Never run that yourself, it shuts WSL down and every
  thread with it. **Never a bare `cargo clean`**: `agent-rust/target/release/daedalus` is the binary
  live threads spawn, a running `trunk serve` owns
  `client-rust/target/{wasm32-unknown-unknown/debug,wasm-bindgen,serve-dist}`, and
  `client-rust/target/windows-release` holds the built installer. Build only the target you need, one
  build at a time, with `CARGO_INCREMENTAL=0` for a one-off check. **Never with it for `cargo test` in
  `client-rust/`**: all its tests are in the one app crate, so without the cache every run compiles the whole
  of it again (about 3 minutes, against 30 seconds after a small change). The cache is about 1.7 GB.
- `tsconfig` uses `erasableSyntaxOnly` — no TS constructor parameter properties.
- eslint crashes at startup (typescript-eslint vs typescript 7 — pre-existing).
- **Schema change: edit `server/src/db/schema.ts`, run `pnpm db:push`.** No migration files
  exist, and **`db:push` is plain `drizzle-kit push` — it takes no backup first**.
  **A table push does not know about is a table
  push drops** — anything the server reads must be declared there. The FTS index is maintained
  outside Drizzle.
- **Never test on, drop or empty the install's database.** The server suites wipe whatever
  database they are given, so `DAEDALUS_TEST_DATABASE_URL` is never set to `databaseUrl`, and
  the guard (`server/scripts/test-database-url.ts`) is fixed when it refuses, never worked around.
- **Agents spawn by their globally installed binary, never `npx`** (~0.4s vs ~3.2s, and a
  thread spawns on create, revive and every profile/model change). codex-acp **≥ 1.12.0**,
  claude-agent-acp **≥ 0.78.0** — the release both adapters put the tool's own name on the
  ACP tool call in (`ToolCall.name`), which `lib/tools/naming.ts` prefers over a vendor
  `_meta` block.
  Seeding backfills new fields but **never** replaces name/command/args/env — those are the
  user's, and so are `install`/`icon` (descriptive, not protocol).
- **What the harness believes about a runtime is a column on its row, never a comparison
  against its id.** `spawnCategories`, `liveConfig`, `quotaProbe`, `personaVia`,
  `subagentFeed`, `rewindVia`, `workflowsVia`, `workspaceLayout`, `builtinTools`, `sharedProcess`,
  `catalogProbe`, `discovery`, `install`, `icon` — a user who repoints `command` at a fork
  repoints these with it, and nothing outside `registry.ts` spells a vendor's tool name,
  config path, install line or id.
- **Whether an agent is installed is measured, never assumed** (`server/src/agent-status.ts`),
  and versions come from the ACP `initialize` answer, never a parsed `--version`.
- **Deployed built, not with tsx**: `pnpm pm2:start` builds, pushes the schema and starts on
  port **4001** from `DAEDALUS_PORT` (env wins over `data/config.json` for `host`/`port` and
  only those). One instance, fork mode.
- **The PWA needs https, so dev has `pnpm dev:tunnel`.** It does not start the server, and
  while it runs both ports are public behind only the bearer token.

## Protocol and transport → `docs/protocol.md`

- **The server is the ACP client; the browser is a subscriber.** Nothing but the bridge may
  attach a `data` listener to the child's stdout. Commands get exactly one `reply`; events fan
  out minus the peer that caused them. **The server never interprets a `session/update`.**
- **Four kinds are journaled and replayed** — `update`, `session_config`, `turn_started`,
  `turn_ended`; the rest are live-only. **A permission or elicitation is never journaled** —
  it lives in `bridge.pending` while the agent blocks. First answer wins. **The cross-thread
  inbox reads that map and nothing else** (`GET /api/pending`), and its answer route is
  `bridge.answer` with no origin peer — the socket's own door, so a lost race is a 409.
- **State is handed over on `caught_up`; only history is replayed.** The queue, the hold and
  a staged change are not journaled — and **the context reading is journaled and still not
  the replay's to decide**: a resume's delta may hold no `usage_update`. The newest is the
  row's (`sessions.context`), said after the replay.
- **A thread is opened over HTTP, and a socket is opened by an outgoing message and by
  nothing else.** Replay and the socket are one code path through the same `handle` switch —
  one parser, one set of callbacks. `ready()` is the one door to a live socket. **A dropped
  socket reattaches on its own, and never respawns**: a close that says nothing about the
  thread (no code, 1006, the client's own watchdog) books the ladder, which asks for the
  thread *as it is* — a live process gets its socket, a retired one is read from its
  journal. Only a send or the button puts a process back. The four codes that mean the
  thread is gone or taken over (4000/4001/4002/4004) are still said once, with a button.
- **A thread nobody has open learns its status from `/events`, never from a refetched row.**
  One server-wide socket per device (`server-events.ts`, feature `serverEvents`): `hello` is
  a whole snapshot, then `thread_status` is **absolute** and `thread_gone` drops; everything
  else is an `invalidate` hint, **never data** — the GET routes stay the owners. **A
  subscriber is never a peer** (push fires only while a thread has none). Read once per tick
  through the row's own `readThreadStatus`, said on change only, never for a token. **A
  separate socket by design**, not a multiplex of `/ws`/`/terminal`/the browser socket
  (head-of-line blocking, per-socket backpressure and deflate, per-thread close codes, ladder
  and cursor). → `docs/protocol.md` "Server events".
- **A run of streamed chunks is replayed as the one event it draws: an open turn is merged
  when it is read, a closed turn is compacted in place** (`coalescedPage`, `compactTurn`).
  Never at append, because a cursor resuming *inside* a live run has to be answerable from
  rows nothing merged. After `turn_ended` the runs are rewritten as the events the read
  would send, at the run's **last** seq, and the rest of the run's rows go. **Seq gets gaps
  and is never renumbered**, so every reader moves by seq, never by row count. A resume whose
  cursor lands inside a compacted run (`compactedFrom < cursor`) is answered as a fresh
  replay from 0. A replay holds `holdRead` for its length, and compaction never runs under
  one. Downstream, what spans the log is counted in seqs and never in events: the replay's
  progress. → `docs/plans/journal-compaction.md`.
- **A restart keeps the journal and drops the load's narration, not the other way round**
  (`restart.kept`): the clear is what made a setting change cost every peer a rebuild, and it
  took the turn boundaries `rewindPoint`, the turn rail and every window are read from with
  it. Kept only where the log is *holding* this conversation — live process, non-empty log,
  no respawn queued — a rewind truncates at its cut first, then keeps — and taken back by a
  `historyLost`. Where it is not kept the old bargain stands: **while a restart runs the
  doomed socket's events are dropped** — a cleared journal being refilled is the transcript
  already on screen, said again — and **a replay that replaces a transcript commits once,
  not per frame** (`seamless`).
- **The ACP SDK is named in one file per half** — `server/src/acp.ts`, `deprecated/agent/src/acp.ts`,
  the client's `@daedalus/acp`. Import `acp` from there, never from the package. The version
  is pinned exactly in all three manifests.
- **`session_config` is absolute — never make it a delta.** Replay start is *stated* on
  `attached`, never inferred. **A resume replays the delta after the device's cursor; a fresh attach replays
  the thread's newest part to a client that asks (`window=1`, feature `threadWindow`) and the
  whole log to one that does not.** The part is cut where a page can be folded on its own
  (`session-window.ts`), so an older page (`GET …/earlier?before=`) is put above what is on
  screen and nothing is ever folded twice; a long thread lets its oldest rows go the same way
  (`deprecated/client/src/lib/store/part.ts`). **Anything that reads the whole of `thread.items` reads what
  is loaded**: count from `thread.turns`, or say so. Thread-scoped callbacks go through `send`,
  never `dispatch`. → `docs/protocol.md` "Part of a thread".
- **ACP schema is the source for modes, config options and usage** — render generically,
  never hardcode per-agent knowledge in the client.
- **The client mints session ids and threads start as drafts**: no row and no agent until the
  first message, so anything treating the server's list as authoritative must let drafts
  through — including the boot prune, which is why the row is persisted per device and
  re-minted before it runs (`lib/draft-sessions.ts`).
- **An agent's session id is earned, not announced** (`acp_session_provisional`): only a
  *proven* id may replace a proven one. **The journal is a cache for reading, never a source
  for resuming** — the agent restores from its own store: `session/resume` (no replay) when
  the journal is whole (`Session.journalClean`, false at boot) and the agent offers it,
  `session/load` otherwise. A rewind truncates the journal at the cut (`truncateFrom`) and
  keeps the rest, then loads the fork quietly — a clear-and-reload lost every row the
  harness wrote (turn boundaries, workflow cards).
- **A process is the pool's; a session is the thread's** (`acp-connection.ts`). One
  `AcpConnection` per process, one `initialize`, frames routed by session id, creations
  serialised. **Only a runtime that takes a thread's env per session shares**
  (`sharedProcess`, claude-code via `_meta`); the rest get a process of their own and a
  bridge closing kills it, as before. A shared bridge closing is `session/close`, and the
  process stays warm 5 min — the draft's probe asks on it, so the first message skips
  `initialize`. A crash takes every session on the process with it.
- **Importing a thread writes a pointer, never a transcript.** Listing is ACP's
  `session/list`, never a runtime's files.
- **A capability we don't advertise is a feature the agent turns off.** Questions arrive as
  `elicitation/create`, not permission requests; narrow with
  `isFormElicitation`/`isUrlElicitation`, never `mode === "form"`.
- **ACP has no pause, so pause is the harness's own — one API, a mechanism per runtime.**
  `bridge.pause()/resume()`, `session_config.canPause` and the `paused` event are the same for
  every agent; what holds the loop is our runtime's `_daedalus/session/pause` where it is
  advertised, else the row's `pauseVia` (`"acp-meta"`: Claude Code's `PostToolBatch` /
  `UserPromptSubmit` HTTP hooks, `pause-hooks.ts`, whose answer is **late, never "no"** — a
  blocked step hook ends the turn). No mechanism, no `canPause`, no control drawn. Either way
  it holds at the next step boundary with nothing lost, and a cancel clears it.
- **A failed turn is held at that same boundary, not ended** — the second reason the loop
  waits, and the same wait. **Any** failure holds, not a chosen list: an error part, a thrown
  call, and the finish reasons that mean the step did not do what was asked (`error`,
  `content-filter`, `length` — the first of which used to be reported as a clean `end_turn`).
  **A failed tool call is not one of them**: it goes back to the model, which is what it is
  for. It keeps every settled step, tells the harness why
  (`_daedalus/session/paused`, the pair's one agent→client direction), and waits for a model
  change and a resume. **A held turn is still `turnActive`**: no `turn_ended`, no error row,
  and `reason: "error"` on the absolute `paused` event is a state to draw, never a failure to
  record. **A thread with nobody in front of it never holds** (`DAEDALUS_AGENT_HOLD_ON_ERROR`,
  off for a workflow step or a scheduled run), because `whenTurnSettled` would wait forever.
  Subagents never hold: theirs would re-run every tool it already ran.
- **A retry is said, not just logged** (`_daedalus/session/retry`): announced *before* the
  backoff, because the backoff is the silence it explains, and absolute and live-only like the
  hold — `caught_up` carries it, nothing journals it, and it is taken back before a `paused`
  goes out in its place. The count is **the harness's** retries; the AI SDK's own are inside
  one `streamText` call and reporting those means owning the policy (`maxRetries: 0`).
- **A failed attempt persists nothing it did not finish.** The JSONL is append-only, so the
  write is what is delayed — down to the last step whose tool calls all came back. An
  assistant message carrying a call with no result is what the next `session/load` hands back
  to a provider that rejects it.
- **A goal is the runtime's; the harness reads it, drives it and draws it** (AIR
  `_session/goal`, feature `sessionGoal`). The offer is the `initialize` answer's **top-level**
  `_meta.jetbrains.air.goal` (`session_config.goalActions`), the goal is the snapshot on a
  `session_info_update` — absolute and live-only as the `goal` event, newest on `caught_up`,
  and a respawn says only what *this* process published by the end of its handshake. `set` and
  `resume` go through the prompt door as a `/goal …` message (queued, counted, no persona note),
  and so do `pause` and `clear` on an idle thread — a runtime may answer the direct request with
  a turn of its own; only into a running turn (ours, or the runtime continuing the goal on its own) are they the request, bounded and never cancelled.
  A `/goal` row is never joined to another by Send now. **An `active` goal with no prompt of ours
  in flight is background work** (Codex continues on turns of its own), except after a cancelled
  or failed turn, on a closed process, or on a runtime that advertises `daedalus/goal-in-prompt`
  — the Daedalus agent, whose continuation lives inside the one `session/prompt`.
  → `docs/protocol.md` "Goals".
- **Subagents: the store is flat, the transcript is a tree.** Ownership is resolved in one
  place and lands as `parentId`; consumers reading `thread.items` must ignore `parentId`
  items where the thread's own are meant. OpenCode's children are read off the side of the
  process, server-side — nothing downstream learns a fourth shape. Handing work on is one
  tool, `agent`, and every call makes a run (`docs/mcp-and-workflows.md`): `agent_list` and
  `agent_message` reach any run this thread started, a stopped or failed child resumes from
  its last complete model/tool step (the conversation, not an in-flight model request or
  unfinished tool call), and a running one is steered inside its own turn, never prompted beside
  it. **A child thread belongs to one run at a time** (`WorkflowEngine.claimChild`).
  The Daedalus agent's in-process `task` survives only standalone: a spawn says which of the
  three worlds it is in (`DAEDALUS_AGENT_SUBAGENTS` — `harness`, `off`, or absent for
  standalone), because a step child has no server either and inferring it hands that child a
  `task` back and makes a tree of the one-level rule.
- Agent stderr is spliced into errors on the way out; every route throw becomes the
  `{ error }` shape the client parses.

## Profiles, models, config, personas → `docs/profiles-and-config.md`

- **A profile is a provider, not an agent; a thread is a (profile, agent) pair.** The agent is
  chosen at draft time, lives on `sessions.agent_id`, and survives a respawn.
- **A model's price is one number, and when it is not, the schedule is a sentence.** `pricing`
  is the listed per-Mtok rate; `ModelDef.peak` says when that rate is not what a request costs —
  `windows` (free-form, `server/src/peak.ts`), `when: "peak" | "off-peak"` and `multiplier`,
  defaulting to peak x2. Providers do not agree on a shape (DeepSeek raises two weekday UTC
  windows, Alibaba discounts a Beijing night), so the grammar is **one parser aliased into both
  halves** (`@daedalus/peak`, like `@daedalus/tps`) and never a column per vendor, and a sentence
  it cannot read is no schedule at all — never a guess, because a billing fact is not a place to
  infer. The composer's `PeakIndicator` is the only thing that acts on one and its phase is
  **what the price is doing, never which side of the windows the clock is on** (`bandLabel`) —
  those part company on an `off-peak` card, where the hours inside the window are the cheap ones.
  A moment at the listed price is `Off-peak` only where the windows are the dear ones; on an
  `off-peak` card it says `Listed price`, and `standard` is what an absent window means for
  *either* `when`: "cheap because it is not peak" is a discount nobody granted. The *tone* is
  what costs say (warn above the listed price, muted at it, success for a real discount), and
  the face leads with the reader's own clock — `Peak in 40m`, `1h 12m left` — because the
  distance to the next change is the only number somebody about to send can act on. Every
  boundary is read in the reader's time first with the provider's spelling beside it, and a
  next rise that is not the next change at all (a weekday card seen on a Saturday) is named
  too: `upcomingTransitions` decides it from the band each edge *opens*, so an `off-peak`
  card's window closing — the hour getting dearer — is not reported as a discount starting. **Which families bill by the clock is a
  fact, not a default** (`server/src/peak-schedules.ts`): DeepSeek and the Z.AI/Zhipu coding
  plans are named there and backfilled once at boot, matched on the leaf id; Anthropic, OpenAI
  and Mistral are deliberately absent — Anthropic removed its peak-hour reduction on 2026-05-06
  and the other two vary by tier rather than by hour.
- **A transcriber is a profile model, and the voice note's engine is a side lane.**
  `ModelDef.kind: "transcription"` with wire `openai-transcriptions` (OpenAI's multipart
  `{base}/audio/transcriptions`, which Groq, Cohere's API and vLLM answer) or `gemini-interactions`
  (Google's `/v1beta/interactions`, always sent `store: false`) is chosen on the
  `transcription` lane in `side-models.ts`, beside `completion` and `decision`, never in a
  provider table of its own: one key store, one editor, and `servesChat` already keeps a
  transcription-only profile out of every thread picker. `POST /api/transcribe` takes **raw
  audio**, no multipart, and owns no retry, because the client holds the clip; a failure keeps
  it (Retry, Attach audio). **No lane answer means the browser's Web Speech**, and the device pick
  (`ComposerPrefs.dictationEngine`) is a preference, never an off switch: it is not honoured into
  no note at all. On the OpenAI wire, hosts that are not OpenAI get webm remuxed to ogg; both wires send
  an explicit placeholder key, so the SDK never reads the operator's own from the env. → `docs/plans/dictation-providers.md`.
- **The speech models on this machine are a virtual profile, and nobody starts them.**
  `builtin:local-speech` (`server/src/local-speech.ts`, feature `localSpeech`) offers what
  `scripts/asr-sidecar/models.json` lists, after the user's own models; the first recording installs and
  starts a model's process, idle time stops it. It has no agent and no base URL **on purpose**: clients take
  the first profile with an address for writing jobs. A new model is a row there, an engine file and an
  extra, never a change here. → `scripts/asr-sidecar/README.md`.
- **The live assistant is the same helper over a socket the server holds** (`helpers/assistant-live.ts`,
  `realtime.ts`, lane `assistantLive`, feature `assistantLive`): the app never talks to the provider,
  sound is never stored, and a spoken yes approves nothing. With no `realtime` model chosen the
  assistant records, transcribes and answers in text. → `docs/plans/voice-assistant.md` "Live".
- **The voice assistant is a helper, not a thread, and its hands are the client's routes.**
  Speech is the voice note's own `useDictation` (owner `assistant`), the text is a turn of the
  `assistant` helper (`server/src/helpers/assistant.ts`) on the `assistant` chat lane, and its
  tools are the harness MCP's two (`harness_help`/`harness_run` over `HARNESS_TOOLS`), dispatched
  in-process through the one proxy (`harness-dispatch.ts`) the MCP loopback also uses — never a
  second copy of a route. **A destructive catalog entry waits for a person**: every `DELETE` is
  `destructive`, a helper tool's `needsApproval` parks the turn on a transient `data-approval`
  part answered at `POST /api/helper-sessions/:sid/approve`, and 90 s or a cancel is a denial.
  **The app's own actions are WebMCP-shaped page tools, not server tools**: each surface
  registers what it can do in `lib/model-context.ts` (`useModelTool`; the dock, the theme, the
  shortcuts), and the assistant reaches them through two generic tools, `page_help`/`page_run`,
  over the engine's client round trip (`callClient` → transient `data-client-call` → `POST
  /api/helper-sessions/:sid/tool-result`, 30 s). Never a server tool per client action. **One microphone, one owner** (`lib/mic.ts`): the note, the call and the assistant
  refuse rather than end each other. The composer's voice key is unchanged.
  → `docs/plans/voice-assistant.md`.
- **The profile decides who owns the model — and only the model and the effort.** Every other
  agent option passes through untouched and stays live.
- **Being env at spawn does not mean being env forever.** `POST /api/sessions/:id/config` is
  the one door; it answers `{live}` and falls through to respawn when it cannot. **Respawn is
  atomic and server-side**, never driven from the browser.
- **A change that costs the process is staged when it is picked, and the next spawn takes
  it** — held in `session.stagedConfig`, fanned as the absolute live-only `staged_config`.
  **Two mechanisms, no third and no timer**: `respawnNow` *folds* the patch into any spawn
  that happens anyway (the revive behind a send, a rewind, the restart route) as a value
  substitution — never by re-entering `applyConfig`, which recurses into a second spawn — and
  `flushStagedNow` takes it outright, from the two doors a turn can start at: `prompt`, and
  `resumeTurn` (Continue on a held turn, which is the hold's own promise — it waits for a
  model change and a resume).
  A **queue drain never flushes** (it calls `startTurn` directly) and neither does a **steer**
  (`!promptActive` is the test), so the old `continued` rule survives: no restart between two
  messages the user sent together — **except into a held turn** (`|| paused`), where the flush
  is the whole point: the "never staged onto a hold" guard below reads the hold at *pick* time,
  so a pick made during the retry window would otherwise be stranded behind a steer. Never
  staged: `defer:false`, a **held** turn (stopped
  *waiting* for the change), and an **agent** change — a different runtime, whose `session/load`
  would name an id in the *old* one's store. **A flush that fails re-stages and refuses to
  send**; a patch whose profile went stale is dropped with a notice, never thrown inside a
  prompt. There is no `turn_ended` flush: a turn ending is not a reason to respawn for a user
  who is still reading.
- **The route answers the decision, not the restart.** `{restarting:true}`, and the sequence
  reports itself as `restart` started/ready/failed to **every** peer — a device that was not
  holding the menu used to fold the reload's re-narration in as news. Answering early is
  conditional on the caller saying it can hear those events (`follow`).
- **A pick is drawn before it lands, as an overlay and never as a patch of the row**
  (`ThreadState.pendingConfig`, read through `configView`): the row is the server's and a
  list refresh replaces it. **Picks coalesce** — one request per menu, not per row.
- **Nothing about these settings asks before it acts.** They are reversible, and the undo is
  on the toast a restart raises, not a dialog in front of a menu row.
- **A setting a person changed is said in the transcript, and `origin` is what says a person
  changed it.** One emitter per door — `applyConfig` diffs a *reading* per setting taken
  before and after (never the request: a menu sends model and effort on every call), and the
  agent's own selectors write theirs in `setMode`/`setConfigOption`, gated on the peer that
  asked so a restore never narrates its own bookkeeping. Idle or mid-turn, live or respawn,
  the row is the same; only *when* it lands differs, because a running turn holds it for its
  step boundary. Reporting all of them is safe because `showConfigNotices` can hide them —
  the reader picks, not the server.
- **A setting survives a change to a different one.** A restart copies the agent's selectors
  off the live process (`captureRestoreState`), and a revive that has no process to copy from
  replays them from `sessions.config_choices` — the same row-shaped bargain `mode_id` makes,
  and the reason an idle-retired thread no longer comes back on the agent's defaults. Model
  and effort keep their own columns; a value written twice can disagree with itself.
- **A message typed into a running turn is queued, not steered — and the queue is the
  server's.** Steering is a composer send action only (`prompt {steer:true}`, ⌘Enter); queued
  rows wait for the turn to finish unless the user chooses Send now. The `queue` event is
  absolute and reaches every peer including the origin.
- **Escape stops the turn and can take back the newest queued row** (`cancel {reclaim:true}`),
  one only, back into an empty composer. Atomic and server-side, and **the take-back comes
  before the cancel**: a queued row never left the server. A composer steer is already on the
  wire; if still held when stopped, it returns to the queue to run next. Opt-in, because the
  reclaimed message leaves the queue: only a caller with somewhere to put the words may ask.
- **Claude Code reaches a profile's gateway through the harness's own shim**
  (`server/src/gateway-shim.ts`), which forwards byte for byte and makes exactly one repair.
  **The key in the path is the credential** — minted per boot, never stored.
- **A persona goes in through each runtime's own door** (`AgentDef.personaVia`); **nothing is
  pasted in front of the user's message**. Changing it always costs a respawn.
- **Rules are the layer above personas** (`server/src/rules.ts`): one global block plus one per
  project, composed and folded into every spawn **beneath** the persona through the same doors.
  Spawn-time like a persona — a change costs a respawn.
- **Every agent gets a virtual "Default" profile** (`default:<agentId>`) with no credentials
  and deliberately no models. Never written to `data/`, uneditable.
- **A draft cannot ask a process that does not exist**: option sets come from a live session
  or a cached one-shot probe, coalesced so two tabs cost one spawn.
- **A project carries the settings a thread started in it opens with** (`projects.default_*`,
  `PATCH /api/projects/:id/defaults`), because that is the scope the change is about —
  changing the project changes the model, and the pick follows the person to every device.
  `lib/thread-defaults.ts` is down to the one field a project row cannot hold: which project
  the front door opens in. A project that has named no pair has the resolved fallback written
  back (`seedProjectPair` on draft mint), and a pick publishes only **the keys it names** —
  a whole-row write would clobber a concurrent one from another device. `configChoices` is
  one object on the wire and is merged from the draft row, never from a cache the last write
  has not answered yet.

## MCP, skills, commands, workflows → `docs/mcp-and-workflows.md`

- **MCP servers, skills and commands have two owners and the agent gets the union** (profile
  links, thread picks). All link tables go through the one helper `server/src/db/links.ts`.
- **Skills and commands are materialised into the directory the runtime declares**
  (`AgentDef.workspaceLayout`), inside the project's cwd every thread of the project shares —
  pass the union across every live thread in that cwd **that shares the layout**, never one
  thread's. A runtime that declares none (codex, which resolves both only under
  `$CODEX_HOME`) is written nothing, and the link pickers say so rather than going quiet.
  The cwd itself is made deliberately (`ensureProjectDir`), not as a side effect of a mkdir.
- **The harness's own MCP servers are library rows, not profile toggles** (`BUILTIN_MCP`); a
  tool that cannot answer is not advertised at all. **Disallowing a runtime's built-in
  equivalent must travel with an allow rule for the MCP namespace**, or Claude Code's
  auto-mode classifier reads the MCP call as circumvention and blocks it. **Which tools those
  are, and the door that closes them, are the agent row's** (`builtinTools`) — the bridge
  spells no tool name.
- **An HTTP MCP server that demands OAuth is fronted by a second shim, and the child never
  holds the token.** `mcp_servers.auth` is a **stored** answer, never a typed one; the
  callback route is unauthenticated by necessity, so **the `state` is the credential**.
- **What an MCP server offers is read, remembered and drawn without being asked for.** The
  listing (`mcp-check.ts` → `mcp_catalog`) expires on a TTL like the quota does rather than
  being invalidated, is coalesced per row server-side, and every library row draws its counts
  from the one shared query (`useMcpCatalog`). **Check means connect *now*** — `POST …/check`
  is the only door that refuses the stored answer. The row's badge links to the server's own
  page (`settings/mcp-detail.tsx`, `/settings/mcp/:id/tools`), which draws **both sides of
  each contract** — a tool's input fields and its `outputSchema`, a prompt's arguments, a
  resource's URI and type, each as a field list with the raw schema one fold below — as a
  rail of what the server offers beside one entry's contract. It is a reading and nothing
  more: running an entry from Settings was the playground, and it is gone. The listing reads
  on a **pooled client per row** (the composer's reads share it; only Check connects fresh).
  **Something that ran and failed is an answer, not an error** — only a call that never
  happened is one.
- **A thread's MCP prompts and resources reach the composer through the harness's own client,
  for every runtime**: `/server:prompt` is a harness command that *fills* the composer with the
  rendered text, and a resource picked from `@` is read into a `File` and goes the attachment
  path. The agent's own `server:prompt` wins the name collision. The Daedalus agent itself
  speaks the rest — media, instructions, `list_changed`, elicitation, sampling (behind a
  permission), roots, progress — and joins a tool's images to the next step as a user message,
  because an OpenAI-compatible tool message is text only.
- **The marketplace indexes nothing** (`server/src/mcp-registry.ts`): Browse proxies an MCP
  Registry's `GET /v0/servers` (`config.mcpRegistryUrl`, the official one by default) and maps
  `server.json` onto `McpServerInput` — `version=latest` or a search is twenty copies of one
  server, one row per package *or* remote, and **installing is the existing form prefilled**,
  never a one-click POST, because half of what publishers ship is a placeholder or an API key.
  **The registry never says how a remote authenticates**: a browsed row is `auth: "none"` and
  the save path's probe decides.
- **Workflows are the harness's; on a runtime with its own, the link picks**
  (`AgentDef.workflowsVia === "native"` — Claude Code: linking `agents` offers ours and
  disallows its `Workflow`, unlinked it keeps its own; never both). A definition is **declarative JSON compiled to a script** (`workflows/graph.ts`): there is one program model and one scheduler, and the journal (`wf_events`) is the run's state. **Every step is a real thread** on the parent's own profile, agent, model,
  effort, persona and links. One level, never a tree. **A restart resumes a run, it does not end it**: the script replays from the journal, a completed step is never re-run, an unresolved gate resumes, and a step in flight follows its `onRestart` (`resume` by default). Downtime is not run time (`run_recovered`). Anything hashed or handed back to a script crosses `canon()` first, because `jsonb` reorders keys. Design: `docs/workflow-engine-v2.md`.
- **A run outlives the turn that launched it, so a turn ending is not the thread being
  done.** A native workflow answers its prompt at "launched" and works on, so `turnActive`
  stays false and the thread is not finished: the bridge keeps that fact (`background` — its
  own event, `caught_up`, and `backgroundActive` on the row, never journaled because the
  run's beats are) and every reading takes it from there — the lists, the transcript's foot,
  and the "Turn finished" notification, which is withheld while a run is live.
- **A run pauses as a state, never as a cancel-and-restart**, and its clocks stand still. A
  restart ends a paused run as it ends a running one.
- **A child thread belongs to one run at a time, and the parent is told in short**
  (`WorkflowEngine.claimChild`, `workflows/excerpt.ts`). A running worker is spoken to inside its own
  turn (`agent_message` → `messageRun`), never prompted beside it. What a step runs on is resolved in
  one place (`resolveTarget`) and a role, model or effort that does not exist is refused, never
  replaced. A new `agent()` option joins `keyFields` **only when set**, or every journaled run loses
  its answers. The `agent` description names options; the manual is a resource.
  → `docs/mcp-and-workflows.md` "Handing work to another agent".
- **Handing work to another worker is ONE tool, `agent`, and every call makes a run**
  (`builtin:agents`, `agents-mcp.ts`, which absorbed the `workflow` server's tools). What kind
  of run comes from the arguments, never from which tool was picked: `prompt` alone is one
  step on the thread's own pair (a **subagent**), `agent`/`profile` make that step another
  pair's (an **ask**), and `steps`/`script`/`name` make a **workflow** — all through
  `WorkflowEngine.launch`, so the id, the notification, the follow-up (`agent_message`), the
  stop (`agent_control`) and the cap are one system. The schema is flat (no `oneOf`: some
  providers reject unions), exactly one shape field is required and the handler says which
  it got, and it is generated per thread — `role` only when the vocabulary is non-empty.
  **An ask** is unchanged underneath: `ask_profiles` outrank the model, a missing choice
  raises the `askAgentPair` elicitation, the parent's model and mode ids never cross to
  another pair, and its row wears an `AskAgentChip`. **An own-pair subagent** is a real child
  thread (durable, openable, capped at `ENGINE_LIMITS.subagentsPerParent`) drawn as a plain
  subagent — no `_meta` at all. One level, never a tree, offered to every runtime. A run still going
  when the call returns reports back as a `<task-notification>`; `waitSec` is the only
  waiting model and the model is told not to poll.
- **The Daedalus agent always has that server** (`AgentDef.requiredMcp`, seeded
  `["builtin:agents"]` for `daedalus`, null elsewhere): its only way to delegate is this
  server, so `serversFor` folds `requiredMcp` into the thread's links before the library is
  filtered and an unlink changes nothing — while one level still wins, so a child gets
  neither the row nor the tool. The pickers draw those rows on and locked ("required by
  <agent>"), reading the column rather than comparing ids.
- **A thread's plan and todos live on a board task, through the `plan` MCP server, never in
  a file and never in a todo list of the runtime's own** (`builtin:plan`, `server/src/plan-mcp.ts`,
  `plan_get`/`plan_set`/`plan_step`/`plan_note`). The plan is ONE task, the thread's anchor: the
  card it was started on (`sessions.taskId`), else one made the first time it writes a plan and
  adopted through `SessionManager.setTaskId` — never for a draft or a thread that makes none. The
  todos are the checklist, with a third state (`ChecklistItem.status`; `done` is always
  `status === "completed"`, and `status` wins when both are sent); the prose is a `## Plan`
  section of the description that the person's own text above and below survives
  (`plan-board.ts`). A todo may have sub-steps, one level: a flat checklist with `parentId`, nested
  as `todos[].steps` on the plan routes; a saved item that says no `parentId` keeps the one it had. **A write made over someone else's is refused as an answer**
  (`{applied: false, plan}`, `expectedRev`, a version of the todos and prose only — a comment does
  not make it stale), never as an error. The server rides the `/hm` loopback and the
  `/api/sessions/:id/plan` routes, so the actor is the harness's word. **The runtime's own list is
  replaced, not mirrored** (the server never interprets a `session/update`): `builtinTools.plan`
  closes Claude Code's `TodoWrite` beside an allow rule for `mcp__plan`, the Daedalus agent drops
  `write_todos` and never defers the plan tools, and a runtime that declares nothing (Codex,
  OpenCode) is told in the trailer. `docs/plans/plan-mcp.md`.
- **A thread's inbox is its own feed, and only answers and blockers leave it** (`builtin:inbox`,
  `inbox_post({kind, text, replyTo?})`, `server/src/thread-inbox.ts`, table `thread_inbox`).
  Those two are also raised in `notifications` as source `inbox`, unless the thread is muted. An
  agent posts everything but a `question` and a person posts only that, told apart by the
  loopback's actor. A question is said to the agent through `deliverToThread` (`deliver.ts`), the
  one door the workflow notices use too. Linked by choice, required by no runtime. → `docs/mcp-and-workflows.md`.

## Client and UI (the deprecated React client) → `docs/client.md`

File and component names here are `deprecated/client/`'s. What a rule says about behaviour also holds for
`client-rust/` when something is brought over; how that one is built, looks and moves is in
`client-rust/README.md`.

- **State has two owners, split by what moves it**: the reducer in `src/lib/store.tsx` holds
  what the *socket* writes; everything a *route* answers is TanStack Query
  (`src/lib/queries/`). One owner per slice, nothing mirrored; writes **invalidate** rather
  than re-read by hand. Thread-lifecycle side effects stay in `src/lib/actions.ts`.
- **Default is the only built-in theme and it is shadcn's stock palette** (`:root` / `.dark` in
  `index.css`; `styles/themes.css` is hand-maintained and adds only radius, fonts, depth and
  tracking). Every other theme is user-made, from the studio. Radius steps are **multiples** of
  `--radius`, never offsets.
- **Reading a tool call is `lib/tools/`; drawing one is `components/tool-views/`.** **No
  component matches on a vendor tool name** — a new runtime's tool is one file's edit. ACP
  `kind` decides the layout family only; web views match the tool's **leaf** name. A vendor's
  `_meta` namespace is named once, in `lib/tools/helpers.ts` (`vendorMeta`); the readers know
  the shape, never the key.
- **A fenced `openui-lang` block is a generated view, and it reaches only as far as the reader.** The model writes a program
  in `openui-lang` (`@openuidev/react-lang`) and the client draws the UI it describes —
  splitting the message and handing each prose run to `Prose` is what turns the fence
  (`ProseWithOpenui` in `tool-parts.tsx`; **every** run of agent prose goes through it, not
  just the tail of one that also carries an insight or plan block), and the
  parser, the library and recharts ride the lazy `components/openui-view.tsx` chunk, so a
  transcript that never holds a fence never pays for any of it. **What it may not do is reach
  the server**: no `toolProvider` is passed, so a `Query()`/`Mutation()` is dropped rather than
  run, and the prompt carries `toolCalls:false` so neither is offered — a generated view
  composes what the model already knows, and every tool call stays an ACP one with a
  permission in front of it. **The one thing it may do is ask, on the reader's behalf, for
  words** (`interactive` group, `lib/openui/components/interactive.tsx`): a `Button`'s `Action` reaches
  the client as an `ActionEvent`, and `continue_conversation` is filled into the composer
  **unsent** through `lib/openui/actions.tsx` — the same bargain a suggestion pick makes, so
  the reader still presses send; `open_url` opens a real tab for an http(s) URL and nothing
  else. A field's value is the view's own state (`$variables`, `bindings:true` in the
  generator), never a stored row, so it is gone on reload — and `bindings` is the library's
  flag, not a group's, so it costs the Built-in Functions section on every thread the lane is
  on. **An unclosed fence draws too, from the moment it opens** — the
  language puts `root` first and resolves forward references as their statements arrive, so a
  program fills in over the answer rather than appearing at the end; what that demands is that
  the drawing be forgiving, so the "came out empty" fallback is suspended while the row is
  still being written (a one-line program is legitimately an empty shell). A fence that will
  not parse falls back to the source, and the components are the harness's own (`Notice`, `Empty`,
  the `--chart-*` tokens) in `lib/openui/library.tsx` — the component table, which is one
  file's edit. **Anything framed goes through its `Box`, which asks where it is** — a card on
  the page, a recessed well inside another frame, a bare cell in a `StatRow` — so no generated
  component picks its own ground, and one type scale (`TITLE`/`BODY`/`META`/`LABEL`) sizes all
  of them. **The prompt is generated from that table, never hand-written**:
  `pnpm openui` in deprecated/client/ runs `scripts/gen-openui.mjs` (the library's own prompt generator,
  under Node) into `server/src/openui-prompt.ts`, and `pnpm openui:check` is the drift gate —
  so the text the model is told and the components the reader gets cannot disagree. **The
  table travels in the spawn trailer, like the suggestions one** (`OPENUI_INSTRUCTIONS`,
  `personas.ts`), so every runtime on a profile is asked with the same components — it used
  to be pushed by our own runtime alone, which told every other one the lane was not for it. Adding a
  component is the library edit and one regeneration. **A generated view reflows on the panel's
  width, not the window's** — the components carry `@panel-sm:` variants (`StatRow` falls two-up,
  `KeyValue` stacks key over value, the chart's tick gutters shrink, and a **`Table` becomes one
  block per row** — first column its name, the rest named facts under it — because a five-column
  grid in a phone panel was a sideways scroller showing two of them), because the one thing the
  model cannot control is how wide the box it lands in is. The lane is written for a thread with a
  **reader**: a subagent's answer is a report to its caller, and an unattended run
  (`holdOnError` off, the workflow-step and scheduled-run case) wants prose it can grep.
  **The toggle governs the asking, never the drawing** (`sessions.ui_blocks`, "Draw answers as
  UI"): off, the model is not told the lane exists — and a fence that arrives anyway, whether
  the user typed it or the toggle was flipped back on mid-thread, still renders, because the
  renderer reads no switch. That is what makes a mid-thread flip change nothing already on
  screen.
- **An aside is a thread, not an annotation store** (`thread-view/aside-window.tsx`): "Aside"
  on a transcript selection mints a draft on the parent's pair with the passage quoted in its
  composer, drawn in a mini window over the parent. The link is `forkedFromSessionId` (turn
  null) and the flag is `sessions.aside_quote` — the sidebar badges it, and the parent marks
  the passage with the CSS Custom Highlight API (`aside-highlights.ts`, one shared `aside`
  highlight, matched ignoring whitespace), never by rewriting its rows. A click on the mark
  reopens it; "Open as tab" is the same thread in the dock.
- **⌘K's root page never asks the server**; searching is a destination owning its own query,
  debounce and abort. Rows are data, not JSX, and cmdk's own filter is off.
- **A thread's flags are tags, not booleans** (`thread_tags`, `docs/thread-tags.md`): one
  vocabulary — builtins the server ships beside the person's custom tags, each with a title, a
  description and an icon. `deleted`/`hidden`/`closed` are **derived** from the row's
  timestamps (`deleted_at`/`hidden_at`/`closed_at`), never stored; `done`, `signal`, `github`
  and `bugsnag` are stored builtins. Assignments live in `sessions.tag_ids`; `closed` stops
  the process and leaves the open lists without trashing (sending reopens). Signals tag
  their threads (`signal` + the subject's source) automatically, and make them open like
  any other; a thread a person closes stays closed, as what the harness says to a thread
  passes `keepClosed`. A board task entering done tags its threads `done`.
- Device-local state lives in tiny stores (`lib/drafts.ts`, `lib/view-options.ts`,
  `lib/keybindings.ts`) — how a transcript is drawn is the reader's property, not the
  conversation's. **A pin is not one of them**: it is a fact about the thread
  (`sessions.pinned_at`, `PATCH /api/sessions/:id {pinned}`), so it follows the thread to
  every device, and its timestamp is the order the pinned group is drawn in.
- **"New thread" is a quick action; "New tab" is the gesture.** ⌘N, the sidebar row, the strip's +
  and the palette open a New tab (see the tab rule above). A thread itself is begun from the New tab
  page, ⌘K's ask row or a project's + — every one mints a draft through the one
  `actions.startThreadIn`. **No list draws a draft** — `isListed`, not `isTopLevel`, is what the
  sidebar, Recents, the project page, the palette and the schedule form filter by. **A draft's tab
  survives a reload** (`lib/draft-sessions.ts`): the row is persisted per server and re-minted on
  boot only for the tabs the saved layout still names, so a closed tab stays closed and a sent
  thread comes from the server. **It takes the caret itself** — a draft's composer is focused when
  it is the routed thread or when the caller says so (`autoFocus`, which the New tab page's is);
  never on touch.
- **Every route is a tab, and the dock is the main area on every route.** A thread is a
  `chat` panel; everything else — settings, a project's page, the inbox, schedules, signals,
  the board route, a trace, the landing console — is a `page` panel whose descriptor is its
  path, rendered through the app's one route table against *that* path
  (`workspace/page-panel.tsx`, `<Routes location>`). **The URL points the tab, and focusing a
  tab writes the URL** — the same pair chats had, with `location.key` in the deps so a sidebar
  row for a tab just closed opens it again. **A page is a place you visit, not a thing you
  keep, so the dock holds one browsing tab** (`openPage`): a tab already standing for the
  place (`pageKey` — every settings section is one tab whose path moves, a project's page and
  a trace are places of their own) is pointed at the new path, else the *unpinned* page tab is
  repointed, else one opens beside what you are looking at. **A pin is how a page is kept** —
  a pinned page tab is never repointed to another place. A tab per place was the first
  version, and reading settings, then the schedules, then a project left three tabs beside a
  chat none of them were about. Inside a page tab `--app-header-h` is the measured overlap,
  so no route pads for a header that is not over it; the title is written forward only,
  never "Page". The tab wears the mark its sidebar row wears (`PageIcon`).
- **The New tab page is spent by what it opens**: navigating a New tab page (`/`) always lands
  in that tab and is never put on its Back. Closing the last tab lands on it. (Tab history,
  `tabNavigation` and the rest of the tab rules: `CLAUDE.md`.)
- **A tab is an isolated outlet, like a browser's, and "New tab" is the front door.** It shows whatever it
  is navigated to and can show anything — **including what another tab is already showing**: the same
  thread, settings section or project page may stand in as many tabs as you open, so a tab is never
  found by what it holds and its id is unique (`tabId` on a chat descriptor, a counter on a page's).
  Two doors in `dock.tsx`: **`navigateActive(path)`** is what the address bar does (a sidebar row, ⌘K,
  a link, a notification) — the tab in front *becomes* that place, in the same spot, and does nothing
  when it is already there (which is what makes switching tabs idempotent: the dock writes the
  focused tab's path to the URL and the URL writes it back); a pinned tab, or none, gets a new tab
  instead. **`openTab(path)`** is a new tab, always — ⌘N, the sidebar's "New tab" row, the palette —
  and the strip's + is the same thing said with its own strip (`openRoute("/", { group })`, the only
  tab opener that names where it lands); all of them open on the **New tab page** (`/`,
  `landing/landing-page.tsx`): the composer to
  start a thread in that tab, and quick actions (New thread, Tasks, Signals, Inbox,
  Settings, the first projects) that each navigate *that* tab. A thread started from a project's +
  or ⌘K's ask row mints a draft and opens it in a tab of its own (`startThread`, `openInNewTab`).
  Several mounted views of one thread share its connection: exactly one holder opens it
  (`useThreadConnection`). **`openRoute(path, {group, side})` is the same door generalized**, and
  `openTab` is it with nothing said about where it lands: `side` is the only thing in the app that
  puts a route in a new column or row instead of a tab (a drop on a group's edge; the phone's fold
  takes it back).
- **A place outside the dock is opened from its menu, or dragged in.** Clicking a sidebar row still
  navigates the tab in front — that is what a tab is for — so the other two shapes are rows in its
  context menu: **Open in new tab** and **Open to the side**, written once in
  `components/open-in-menu.tsx` and used by every place-shaped row (a thread, a project folder, a
  settings section, a nav destination). `lib/workspace/open-threads.ts` is how a surface outside the
  dock's tree reaches it, so a surface added tomorrow gets both for one import and cannot spell them
  differently. The same row is **draggable**: `application/x-daedalus-route` carries the route
  (`lib/workspace/route-drag.ts`) and `components/workspace/dock-drop.tsx` hit-tests the grid group
  under the pointer — a strip's band is a tab there, an edge is a split. Never on a phone, where the
  press is the long press that opens the menu — and a preview's iframe stops taking the pointer while
  one of these drags is in flight (`html[data-route-drag]`, `index.css`), or the drop fell through it.
- **Sidebar order and the period a row is filed under are `activityAt` — the last turn, never
  `createdAt`. Reading is not activity.** Pinned and Recents are shortcuts, not places.
- **The shell's arrangement is a frame, picked by the reader; the dock is one instance above
  it.** `layoutOptions.shellLayout` (device-local, Settings > Appearance > Interface > Shell)
  picks a frame from `SHELL_LAYOUTS` (`lib/shell-layouts.ts`: classic, rail, stage). A
  frame is **pure arrangement over shared parts** (`components/shell/`: `BrandRow`,
  `NavContent`, `FooterIcons`, `HeaderBand`/`HeaderControls`, `DockSlot`) fed one bound
  `ShellFrameProps`; `AppShell` keeps every effect, the provider, the palette and the dialogs.
  **The dock is never a frame's child**: `AppShell` portals the one `WorkspaceDock` into a host
  element that is *moved* into whichever `DockSlot` is mounted, so a swap keeps every tab,
  connection and scroll. A frame renders exactly one `DockSlot` and one `HeaderBand` in the
  slot's positioned box, keeps the navigation reachable on a phone, and toggles it only through
  the provider (`toggleSidebar`, on the rebindable `sidebar` chord; a drawer claims the desktop
  state with `useTransientSidebar` rather than writing the persisted column). **Wherever a
  frame draws navigation it has the same two contents**, the thread list or the settings
  sections (`sidebar/settings-nav.tsx`), and **the reader picks, never the route or the active
  panel**: the gear swaps in the sections and "Back to threads" swaps them out (stepping a
  settings tab Back, `dock.goBack`), held once in `AppShell` (`settingsNav`), so every frame
  shows the same choice and a layout switch keeps it. A section row is what opens a page, in
  the tab in front. Settings carries **no second sidebar of its own**; the in-page
  `SectionPicker` survives for a phone, gated on `isMobile` (the device), never the panel's
  width. See `docs/client.md` "Shell layouts".
- **A settings group is a card, and a box inside one is `INSET`** (`settings/primitives.tsx`):
  a caption in small caps above a bordered, filled, `shadow-sm` box whose rows are divided by
  hairlines. The inset is the **card's**, not the row's — pages put raw elements into a `Group`
  as often as `Row`s — and it steps 16px → 12px below `@panel-sm` so a 320px panel keeps its
  reading width; a child that must bleed reaches out with `-mx-3 @panel-sm:-mx-4`. A nested
  list or inline form wears `INSET` (a recessed ground, a lighter hairline) and never a second
  `rounded-lg border`, which on a card's own ground is two identical frames one inside the
  other. `primitives.tsx` is shared past settings — signals, schedules, the inbox, the theme
  studio — so the look is one file's edit for all of them.
- **Everything with a face is drawn by `components/entity-icon.tsx`.** No component draws a
  folder for a project, and **an agent's mark is the server's** (`AgentDef.icon`, `"app"` =
  the harness's own) — the client holds no table of which runtimes exist. A **kind** wears the
  kind's glyph (`PANEL_ICONS`, for the menu that opens one); an **open panel** wears
  `PanelIcon`, and a chat's is its thread's agent — four threads used to be four identical
  speech bubbles.
- **The composer is `components/composer/composer.tsx`: one card, two rows** — what *adds to* the
  message behind "+", what governs *how it sends* behind the chevron beside Send. Touch
  targets follow `useCoarsePointer` (the device); what Enter means follows `useIsMobile`
  (the width).
- **The composer is one width, and it does not move.** Narrowing it while unfocused and
  giving the width back on `:focus-within` was tried and removed: every box in the unit —
  the shelf, the card, the notices, the scope row — measures against
  `--harness-composer-width`, so the whole unit breathes on every click in and out of the
  textarea, which is motion the reader did not ask for at the exact moment they are aiming
  at something.
- **The composer has one form, the full card, on every thread.** The mini composer (a one-line
  capsule after the first message, its advanced-form toggle, `miniComposer` in View options, and
  the `compact`/`collapsed` props `ThreadView` handed it) was removed: every control and the
  readings are always drawn, and scrolling off the tail changes nothing. **The scope row is a
  draft's only** (the project is still a choice there); on a started thread its readings ride
  the send row and the shelf holds only what is about the message being typed. A composer that
  collapsed *itself* — on a narrow panel or a short
  window — was tried and removed: it took the box away from someone who was typing, on no gesture
  at all.
- **The shelf has a surface of its own** (`--shelf`, `bg-shelf`), derived from `--composer`
  and **darker than it in both modes — which is two declarations, not one**: darker is toward
  the foreground in a light palette and toward the *background* in a dark one, where
  `--composer` is already the lighter of the two tones. It wore `--surface`, which is the
  *page's* ground and resolves to the same thing `--composer` does in a light palette, so the
  shelf, the composer and the page were one flat band with an invisible tuck between them.
  Derived, never picked, so every generated palette gets it for nothing. **The composer is a flat card**: a solid `bg-composer` ground with no
  glass or blur, a `ring-edge` hairline that steps to `ring-focus-soft` while the editor has the
  caret (the destructive ring while voice is listening), and a Send key the row's own size in
  the theme's `rounded-key`, set apart by its fill, never by being bigger. The shelf draws no ring: its seam with the page is
  the two grounds meeting.
- **The shelf has a floor and a pile, and the floor is what is permanently true.** Project,
  tools and the context ring are `ComposerStrip`'s `footer` (`DraftScopeRow`) — always drawn,
  never a card, on **both** sides of the first message: a started thread's project only stops
  being *editable*, it never stops being *said*, and the tab does not repeat it. It wears the
  shelf's `--shelf`, never the composer's `--composer`: the strip and the box below it are two
  surfaces, and giving the floor the composer's ground made them one flat band.
  **The tuck is worn by whoever is last** — the footer when there is one, the cards when there
  is not, never both. **A tools menu's side is the caller's, never inferred from `editable`.**
- **The pile is only what is about the message being typed** — attachments, the history
  notice, the two completers, the archive notice.
- **The box is a Tiptap view of a plain string, never a markdown document**
  (`composer/composer-editor.tsx`, `editor-text.ts`): `text` stays the exact message sent, and a
  `[pasted text #n]` token, a finished `@path` mention and a run of `> ` lines all draw as the
  one inline chip (no card, no border) and serialise back to the same characters. The ref is a `TextSurface` (a textarea's
  `value`/`selectionStart`/`setSelectionRange`/`focus`), so the completers and the history walk
  never learn the editor exists. Markdown WYSIWYG escapes what was typed (`snake\_case`), which
  breaks `/`, `!`, `@` and history recall. **A completion model may draw ghost text at the caret and
  it is never part of `text`**: `composer/fim-completion.ts` asks the install's completion lane after
  a pause, the editor draws the gap as a widget decoration (`ComposerGhost`), **Tab inserts it as an
  ordinary edit through `setText` + `requestCaret`**, Escape drops it, and any keystroke retires it
  because it was drawn for other text. A `!` line is prefix-only and single-line and belongs to the
  ghost only once the command name is finished (a lone `!token` is the project menu's); prose is
  whatever sits either side of the caret. It is ambient, so a failure is **one quiet line beside Send**
  (`status`: asking → a spinner, failed → the message in its title), never a toast per pause, and
  the settings row is where a broken lane is proved. **The redraw must never move the reader's
  caret**: it dispatches only when the ghost actually changed, and restates the offset it held on
  the next frame (guarded by comparing offsets, so a keystroke in between wins) — a widget landing
  *at* the caret is exactly where Chrome re-guesses a contenteditable selection around a
  non-editable node, and a drifting caret makes the box feel like it is fighting the reader. The
  ghost is also clamped (`PROSE_MAX_LINES`/`CHAR`) because a suggestion that grows the box reflows
  the page under a thumb. Keys are taken in the capture phase and ProseMirror
  honours their `preventDefault`. "Ask about this" on a transcript selection is `ComposerHandle.quote`.
  **A DOM node the view's desc no longer matches is guarded, not thrown on**:
  `Selection.collapse` in `prosemirror-view` throws `IndexSizeError` when the offset runs past a
  text node one character shorter than the state believes (`The offset N is larger than the node's
  length`), and it took the whole selection update — the caret and the completer both — down with
  it. `deprecated/client/patches/prosemirror-view@1.42.3.patch` (wired through `deprecated/client/pnpm-workspace.yaml`,
  same mechanism as the scroller patch) clamps the offset to the node's real length and wraps the
  call; the range fallback below it still places the selection. Re-cut on an upgrade.
- **A reading of the thread is a 24px trigger over a popover, in the footer's end cluster** —
  the checklist's progress, the running-subagent count, what the last turn wrote, the context
  ring (`TodoIndicator`, `AgentsIndicator`, `ChangesIndicator`, `PlanIndicator`,
  `ContextIndicator`), **and the
  tools the thread carries** (`ThreadToolsMenu`). One kind of question, one shape, one place;
  each draws nothing when it has nothing to say. **The tools menu belongs in the cluster, not
  on the row's start** — what a thread carries is the same kind of fact as how full its window
  is, and a picker with a divider in front of it was the one thing in the row pretending not to
  be a reading. A popover is a fixed surface, so those lists scroll
  without taking room from the transcript. **A floating summary pill over the composer was
  tried and removed** — see `docs/client.md`.
- **A reading's words are its own dress, and which dress is named once** — from
  `components/composer/indicator.tsx`, never per component: `ReadingBadge` is the value in words
  where the *panel* has room (`@panel-sm`, never the viewport — a chat squeezed beside a terminal
  is narrow for the same reason a phone is) and `ReadingBubble` is the same number riding the
  mark where it does not, **never both**. The tools menu is a reading too: a **menu** where the
  others have a popover, and the count in the same two dresses. **The project is the one control
  that keeps its words on every width** — it names where the work lands, so its badge is
  `always` and it truncates rather than going quiet. Whether a reading draws at all stays each
  one's own answer (`total === 0` renders nothing on a started thread; a draft still draws the
  picker, its bubble withheld at zero).
- **The queue is drawn as the user messages it is**, dashed, at the very **end** of the flow —
  after the approval and the question, because a queued message is the conversation's future.
  **Editing one takes it back to the composer** (`queueRemove`, then `fill`, and only on
  success): there is no second editor in the transcript, and cancelling is the same gesture.
  **A scroller item that renders nothing still reserves its intrinsic size**, so the caller
  gates (`thread.queue.length`) and the component only draws.
- **A slash command is either the agent's or the harness's and the composer draws one list**;
  the agent's shadows the harness's, and a draft is offered no harness commands. An `@`
  mention is text *and* a `resource_link`, added server-side for any `~`/absolute/relative
  path that exists — the scope is the person's, never only the cwd. A typed `@kind:ref` (`thread`, `commit`, `branch`, `tag`, `git`, `run`, `kb`, `term`, `mcp`, and `@path:40-80` for lines) is expanded at send into a `<context>` block by `POST /api/mentions/context`; sources are one file each on both halves (`deprecated/client/src/lib/mentions/`, `server/src/mentions/`) and the kind list is copied in both, `test:mentions` failing on drift. → `docs/mention-sources.md`.
  A `!` line is a **shell command and the composer's third completer**: the project's helpers
  **and the scripts its `package.json` files declare** (root and one directory deep,
  `GET /api/projects/:id/scripts`, read off the disk and never stored — helpers first, a row
  the person wrote outranks one the package shipped) **and what the project keeps running**
  (`shell_history`, a per-project tally the shell route itself bumps — never the browser —
  read back through `GET /api/projects/:id/shell-history`; **server-side, not device-local**,
  because the line you build with belongs to the workspace, and it orders the other two lists
  as well as filling its own "Recent" one) are suggested, picking one fills its
  *command* into the box, and the send path *consumes* the
  line rather than prompting (`shellLineFor`) so it never reaches the agent — **send and
  forget, like a prompt**: the box clears on the send, and the running row is where the line
  and any failure are said. It runs on the
  server against the project, and the result is **journaled as a `_daedalus/shell` row** — two
  updates, `running` then `done`, under one caller-minted `shellId` — part of the transcript,
  replayed on reload, no turn and no prompt; the one route that takes a command up from the
  browser (`POST /api/sessions/:id/shell`). A line that IS a saved helper's command runs as that
  helper (its cwd and env); anything else runs as itself — including a nested package's script,
  whose suggested line carries its own `cd`. It draws as a **Bash step** — the same
  icon, heading rule (`toolHeading`) and `ShellPane` as an `execute` tool call, open by default
  and from the moment it starts — because that is what it is; only the agent's absence differs.
- **Every surface a caret can land in clears the soft keyboard.** The page does not resize
  when one opens (`overlays-content`), so a fixed surface at the bottom is a surface
  *behind* the keys. Ride it with a named recipe from `lib/keyboard-inset.ts` —
  `KEYBOARD_LIFT`, `KEYBOARD_CENTER`, `KEYBOARD_RISE`, `cn`'d last — never a fresh calc.
  **Edge-to-edge is cleared at the portal, never in a `ui/` component** (shadcn's, which a
  reinstall reverts): every Base UI surface lands in `[data-base-ui-portal]`, and
  index.css makes that wrapper the **float box** — the viewport less the status bar, a
  landscape notch, and the home indicator *or* the keyboard. A flyout's wrapper *clips*,
  which is what floating-ui collides against and sizes `--available-height` to (no
  `collisionPadding` anywhere); a dialog's is its containing block, floored above the
  indicator but not the keyboard, which the dialog rides itself; sheets, drawers and toasts
  are edge surfaces that pad themselves and are not boxed. Anything sized by hand reads
  `--float-h`/`--float-w`/`--float-bottom`, never `100dvh`/`100vw`. A
  field on an ordinary form is `lib/keyboard-caret.ts`'s, because the browser's own
  scroll-into-view is the thing `overlays-content` turned off.
- **The phone has no bottom navigation bar**: the header's sidebar trigger opens the mobile
  thread drawer, and every bottom-anchored surface pads by `--safe-bottom` for the home
  indicator. **The strip's one gesture is a downward drag for the tab overview** (`useTabSwipe` in
  `dock-surface.tsx`); there is no sideways swipe on the strip or on a thread, and walking the tabs
  is `cycleTab` from the chords and the palette. → `docs/client.md` "The phone".
- **"Mobile" is two questions: width is the panel's, the pointer is the device's.** Layout
  uses the `@panel-*` container queries; touch targets and centred surfaces stay on media
  queries.
- **A key that is bound is a key that is listed and a key that can be moved.** Nothing reads
  `KEYS` to bind — use `useShortcut(id, handler)`; chords print through
  `components/shortcut.tsx` and nowhere else.
- **The tab strip's keys all act on the group you are looking at** — digits jump, Alt+↓/↑ walk
  it wrapping, Alt+W closes the tab in front through the guarded door its ✕ uses
  (`setTabIndex`/`cycleTab`/`closeActiveTab`, which the palette's rows call too); ⌘Tab is the
  browser's own, so it rides `RESERVED` to the desktop shell like ⌘1…9 and ⌘⇧T, and **⌘W is
  never the close chord** because Electron gives it to close-window. **The panes have a family too**: ⌥←/→ walks them, ⌥⇧+arrows resizes the divider, ⌘⌥+arrows
  *sends the tab in front* to the pane that way (or splits one off; a lone tab stays put), ⌘⇧PgUp/PgDn
  reorders it within its strip (a pin never crosses the unpinned), ⌘⌥0 evens the row and column
  (`moveTab`/`sendTab`/`equalizePanes` on the dock; the palette and the tab's menu call the same).
- **The desktop shell names a shortcut, never an action** (`lib/desktop.ts`): the native
  menu, the tray and the quick-entry hotkey send a `ShortcutId` and the renderer runs
  `runShortcut(id)` — the chord's own handler. **A thread popout is one transcript and no
  shell** (`lib/popout.ts`): it never saves a layout, never restores or prunes drafts, and
  never notifies — it shares the main window's origin, so every store is the main window's.
- **A restart the user asked for is not a thread coming back from the dead**, and the wait
  says which (`ConnPhase.reviving.because`): one paragraph explaining idle-retirement used to
  be shown to someone who had just picked a persona. **A wait in front of a transcript that
  is staying put is not drawn until it lasts** (`waitDelayMs`) — a respawn usually beats it,
  and a headline plus a paragraph that appears and vanishes is flicker announcing a wait
  nobody waited for. The gate is the caller's, because a scroller item that renders nothing
  still reserves its size.
- **No native tooltip is ever drawn**: `components/title-tooltips.tsx` lifts every `title`
  attribute on hover/focus-visible (dockview's and xterm's included) and draws it as the app's
  tooltip, moving it to `aria-label`/`aria-description`. Write `title="…"`; never wrap a
  control in a `Tooltip` just to label it.
- **Errors are never `String(err)`** — normalize through `lib/errors.ts`. A failure belonging
  to a thread goes IN that thread; a surface with the user's attention holds its own; toasts
  are for failures with no surface to go back to. **An error a surface could render as
  emptiness must be rendered as an error.** Toasts only through `lib/toast.ts`.
- **Every drawn error carries a Copy, and it is never gated on having a detail** — a failure
  with only a headline is the one with the *least* to select by hand, having no well under it
  to open. `components/ui/copy-button.tsx` is the one button, and its tick is the feedback, not
  a toast: these sit *inside* the thing that failed, where a toast about a copy competes with
  the failure being read and on a dialog lands behind it. A failed **tool call** gets its copy
  from `CodeBlock`, the one place all four `SmartBlock tone="error"` call sites land.
- **One dockview instance; the tab strip is a flat list of tabs.** A dock inside a tab (`group`
  panels) was the first version — every question had to be asked of two instances and a drag
  between them was never accepted — and dockview's tab groups were removed after it (the
  harness's own tab-group chip, menu and colours, the `autoGroupTabs` option, and the group
  model). **A layout that still holds a group tab is unpacked on load** (`unpackGroupPanels` in
  `layout.ts`, checked by `layout.check.mjs`): each group tab becomes its tabs, in place, and
  old `tabGroups` entries are dropped on read. **The bottom panel is dockview's edge group**,
  reached only by a tab's "Move to the bottom panel" (`revealEdgeGroupWithData`, which removes it
  with its last panel) — nothing *opens* there. Pinning, layout undo, keyboard docking,
  searchable overflow and the drop compass are dockview **enterprise** modules, inert in this
  build: ours stay ours.
- **The outer dock holds five panel kinds: chat, terminal, web, tasks, page** (a thread's own
  terminal, preview and board live in its thread dock). **There is no IDE** — no editor panel,
  no file explorer, no code-server; the preview is the project's window, and a file a transcript
  names **outside** it opens there read-only through `file-outside*` (`previewOutside`): an
  agent's tools run as this same user, so drawing a file it read is not new reach, and nothing
  outside the project is written through these routes. **Monaco is the
  diff and nothing else** — the official `monaco-editor`, so there is no
  workbench and no "initialize once per page" rule.
- **Source control starts from `GET …/git/repos`, never from "the project's git"**, and every
  read and write names its `repo`. **Status paths are repository-relative** —
  `projectPath(repo, path)` is the one join back to the file routes. **A comparison names both
  its sides**, never just the left: a fully staged row is HEAD ↔ index and anything with work
  on disk is index ↔ worktree, or staging shows edits made after it. **Branches, stashes and
  the log are read when asked for** — the branch list on the picker's open, the stash and
  history lists on their tab's first open — never with the status, which the watch stream
  re-reads.
- **The working set is drawn as VS Code draws it: Merge Changes, Staged Changes, Changes**
  (`scmGroups` in `lib/workspace/working-set.ts`), the verb on the row (+ / − / ↺) and on
  each header and folder for everything under it; the commit box above the scroller, stashes
  and history folded and capped at the foot. A path staged *and* edited again is a row in each
  group — accepted on purpose, because each row opens its own half (HEAD ↔ index above, index
  ↔ disk below). It replaced one ticked list with a tri-state (`workingSet`), which still
  answers the **counts**, where a path is one path. A conflicted file is never "staged"; its
  + is "mark resolved".
- **Monaco's workers are wired by `?worker` import, never by path**, and
  `MonacoEnvironment.getWorker` answers for **every** label while `getWorkerUrl` is never
  defined — a `?worker` import makes a stale path a build error instead of a blank editor.
  **A worker entry is the module that installs `self.onmessage`** (`editor.worker.js`), never
  the library beside it that only exports `start` (`editor.worker.start.js`): pointed at the
  latter the worker boots, answers nothing, and every worker-backed feature dies quietly —
  the visible one being the diff, which drew both files whole with nothing marked changed.
- **A tab is one slab, rounded on all four sides** (`.dock-tab`, `index.css`), and
  **every tab has a ground** — three weights of one material: the tab you are on, the one you
  are pointing at, the rest. A surface that only appears on click reads as the selection
  rather than as the shape a tab has. (A browser's shape — top-rounded, flared into the panel
  — was tried and removed: the flare only reads against a filled toolbar, and everything under
  these tabs is transparent by design.) Three weights of one material, and **no colour on any
  of them**: resting is a 4% wash of the foreground, hover the same wash at 8%, and the active
  tab the card's own ground and its `shadow-sm`. Hover sits *between* the two weights rather
  than on top of the active one — pointing must not look like selecting — and the resting wash
  is what makes a row of six tabs something to aim at rather than six pieces of text; it is
  deliberately under the 7% that is a full step of the page's ramp (`--app-ground-step`).
  If a tab should ever be marked the way an active tab in a *browser* is marked, it is the
  ground that says it, because **no tab wears a colour**: the reading is `PanelStatusDot`'s,
  which is a *state* and stays a dot. Corners are `--radius` less the cell's 2px inset, so the
  tab's corner sits just inside the card's `--radius-xl` instead of colliding with it. It
  carries the **panel's own mark** (`PanelIcon` — a chat's is its agent's), its title and its
  **reading** (`PanelStatusDot`) as one box, and the ⋮ and close **floating over that box's end**
  — **not** the thread's context reading, which the composer's footer says once. **The controls
  are an overlay and reserve no room**: absolutely positioned against the chip's trailing inset,
  so a title owns the whole of the tab's width and the strip pays no gutter for a pair of things
  that exist only while you point at one tab. What they cover when they appear, the title has
  already stopped saying — it fades under them (`--tab-fade-w`, a registered length declared on
  the **chip**, which is what knows whether it is hovered, focused or holding the ⋮'s menu open;
  the transition rides the title's mask alone, because a registered property every element
  inherits would invalidate style for the whole app), and the fade is the width of what is
  actually there, the pin included. **The pin is a `[data-tab-action]` too**, which is what lets
  it be the one control drawn before you point. The ⋮ and the right-click menu render one `items`
  array, so they cannot drift. Sizing is a browser's — one width whether it is alone or one of nine, so
  **no `singleTabMode`** — but wider than a browser's, because a thread is named after what it
  is doing, and the emptiness beside a lone tab is the void container's to drag the window by.
  **That width is a `width`, never a `flex-basis`**: reordering is dockview's own
  (`theme.tabAnimation: "smooth"` — the dragged tab collapses, the strip slides apart around
  the gap, everything FLIPs home on drop) and it collapses the tab with `width: 0`, which a
  basis outranks. `dndTabIndicator: "line"` is the other half — the default is a half-width
  fill over every tab, which is a row of slabs the size of half a tab, not an insertion point.
- **Dockview owns the tab's ARIA and the strip's keyboard; the tab owns its face.** The Tabs
  pattern — `role="tablist"`/`tab`/`tabpanel`, `aria-selected`, `aria-controls`, a roving
  tabindex, arrows/Home/End/Enter — is dockview-core's and is already correct, on one
  condition: **nothing rendered inside `role="tab"` may be focusable**, or the arrow keys go
  dead (dockview matches `event.target` against the tab element) and the strip stops being one
  tab stop. So the ⋮ and the close are `tabIndex={-1}`, `Delete` closes and `Shift`+`F10`
  opens the menu on the tab itself, and the tab draws a focus ring. What dockview cannot know
  is what the panel is doing, so `useTabLabel` folds the reading and the pin into its
  `aria-label`. **Dockview's own overflow list is off** — `TabActions` draws the better one.
  A narrow strip **keeps the tab and nothing else** (`index.css`): every other one is in
  `TabActions`' list, so nothing is collapsed, swapped or picked by viewport — one tab is laid
  out where four marks used to be, and hiding one is `display`.
- **Every strip is the app header's own row** (`--dv-tabs-and-actions-container-height`): a
  strip in the band and a strip docked under it are the same bar, and a shorter one below
  reads as a lesser thing rather than as another group of the same kind. **The sidebar has two layouts, and the reader picks** (Settings › Appearance › Sidebar
  layout, `lib/sidebar-layout.ts` `variant`, device-local). **Flush** (default,
  `Sidebar variant="sidebar"`): a rail with no border, the content filling the rest, a top group's
  strip an overlay on its content under a progressive blur (panels pad by the measured
  `--dock-content-overlap`). **Inset** (`variant="inset"`, `p-0` on the container): the shell stands on
  `--app-ground`, the rail is transparent over it, the strip is in the row on the ground with the
  card below it (no blur at `md`+), and each group's content a rounded shadowed
  card with `--app-frame-gap` of air. Every inset rule in `index.css` is keyed on
  `html[data-sidebar-layout="inset"]`, written by the shell and by `index.html` before first paint, so
  the two never mix; the arrangement is the same on a phone (strip in the row, card below, no blur). What separates two groups is a hairline (flush) or the
  gutter between their cards (inset); `--dv-separator-border` is transparent, because dockview's line
  runs the full view height, through the band.
- **A tab strip carries what is about its own group** — the **+**, the layout presets
  (`LAYOUT_PRESETS`, applied to the strip's own instance, never on a phone) and the tab list, **against
  the last tab and not at the strip's end** (`.dv-void-container { order: 1 }`, which moves
  the one flex item that has to move and leaves dockview's tree alone). The + is the browser's
  affordance and opens into *this* group, which is what makes a per-group copy unambiguous; its rows are `WorkspacePanelItems`, the same array the header menu rendered,
  passed `flat` because the button already asked the submenu's question. **The openers come
  down through `useDockOpeners`**, never re-derived in the strip: which project a panel
  belongs to is `app-shell`'s answer, and every surface calls the one `openWorkspacePanel`.
  The bell and the palette trigger stay in the sidebar header, which does not split and is on
  every route.
- **On a narrow screen only the tab you are on is drawn** — every other tab is in the strip's
  list (`TabActions`, the switcher from two tabs up), because a row of marks is a second thing
  to read beside the list that already names every tab. It is entirely `index.css`, keyed on
  dockview's `dv-active-tab`/`dv-inactive-tab`: **a hide and not a collapse** (`display: none`,
  the class it already toggles), so there is no width or opacity to interpolate and a tab
  switch is one frame — the instant a browser gives a tab switch. Nothing is picked by
  viewport either: the mark is the panel's own (`PanelIcon`) on every strip, and `initialsOf`
  is the assignee avatar's again. What is *not* hidden keeps the wide strip's one-column title
  container, whose `transition` was for a collapse that no longer happens; dockview's own
  reorder is the strip's only motion (`--dock-tab-duration`).
- **The app header's controls are the tab's material *and its height*** (`.header-chip` beside
  `.panel-tab-chip` in `index.css`; `HEADER_CHIP` carries `size-8`, the tab's `h-8`): the
  sidebar toggle's cluster and that group's tabs are one row whenever a group joins the band, so
  a pill of `--background` at 24px next to a rounded rectangle of `--composer` at 32px is two
  bars pretending to be one. **There is no ⋯ menu**, and **the header holds one control** —
  the sidebar toggle. The strip's + opens a tab and nothing else (**no menu behind it** — a +
  that asks "open what?" is a second face for the panel rows); what the app can search and
  which notifications have arrived are rows in the sidebar, which is where a place you go is
  named, and **how transcripts are drawn is Settings › Appearance › Transcript**
  (`ViewSettings`, ⌥V goes there). The space switch is the sidebar footer's icon, not a header chip. The header is the band the *tabs* join, so what stands in it
  is the tab's own material and height and nothing that is about the app rather than this group.
- **Under Electron the header band clears the OS's own controls, measured.** Windows/Linux pad
  the band's right by the caption overlay (`env(titlebar-area-width)` + 12px, 148px fallback);
  macOS pads its left by 80px for the traffic lights whenever the sidebar is collapsed or a
  sheet (`index.css`). The strip pads by the header's content box, so it follows both.
  **The window material is the reader's** (Settings › Appearance › Desktop window,
  `window-translucent.json`, read by preload synchronously): off means no vibrancy/acrylic/mica,
  an opaque window colour and no `data-desktop-vibrancy`, so the page paints its own grounds.
  A creation-time option — a change needs a restart.
- **A chat tab's second row carries the project, the model and the thread's age** (`relativeAge`
  in `lib/settings.ts`, re-rendered by the minute); the title mask fades both rows under the
  hover controls. "Duplicate tab" is the menu's way to a second outlet on the same place.
- **The composer's MCP picker is a popover of switches, not a menu** (`composer/mcp-picker.tsx`):
  header with "N of M" and the staged note, a filter past five servers, Library and Built-in
  groups of rows (mark, name, a status dot — connected / needs authorization / error / not checked, from the stored catalog and never a fresh connect — transport or the failure, tool count, switch), and
  Clear / Manage in the footer. Profile-linked rows are locked.
- **Opening a panel never splits the dock** — every kind arrives the way a new thread does, a
  tab beside what you are looking at, and `OpenPanelOptions.direction` is read as "do not
  replace what is in front of me" and nothing more. It used to split when the window was wide
  and no group of that kind existed yet, so the same click cut the dock in half the first time
  and opened a tab the second, rearranging a layout the reader had built. **Splitting is asked
  for by name**: `splitActive` (the chord, the palette row), which says which panel it moves.
- **A panel kind is a surface, and a surface that reads the URL cannot be one** — the board
  panel keeps "which board, which task" in its descriptor (`lib/tasks-location.ts`), never in
  the route. **What a panel is doing is data the panel publishes and the tab draws**
  (`lib/workspace/panel-status.ts`), never a glyph in its title. **A pinned tab is one every
  bulk close steps over** — its own Close still names it. **A preset rearranges what is open;
  a saved layout carries its contents**, which is why it is asked for by name. **A float is
  restored whole or not at all and a popout is never reopened**: its panels come home to the
  grid before the layout is counted.
- **The terminal panel's chrome is the product**: scrollback search, copy/paste, clear, type
  size and the key row. **Ctrl+C copies with a selection, interrupts without one**; **clear is
  the view, never the server's scrollback**; **an exited shell gets a new one, never a
  reconnect**. The bell and the shell's OSC title are how a terminal nobody is watching
  speaks — status and tab title.
- **Every colour handed to xterm is a hex, and its background is opaque**: the palettes are
  `oklch` (which xterm's parser drops) and `transparent` without `allowTransparency` is black
  — the two halves of "the terminal has no light mode". Re-read on the mode *and* the colour
  theme. **A keycap's label is its content, and an icon-only control carries a `title`.**
- **The helper key row follows the soft keyboard** (`--keyboard-inset`; the page does not
  resize, so a row at the bottom is a row *behind* the keyboard). It **wraps and stops at two
  rows** rather than scrolling sideways, with compact 28px caps — under the app's 44px touch
  target on purpose, because a keyboard of 44px keys covers the terminal it drives. **How a
  terminal is drawn is the device's** (`lib/workspace/terminal-prefs.ts`), and `keyRow: "auto"`
  asks the pointer, never the width.
- **How much of a panel the app header covers is measured, never assumed.** The dock sets
  `--dock-header-overlap` on each group for its tab strip; **a panel measures its own**
  `--dock-content-overlap` (`lib/workspace/panel-overlap.ts`), because `defaultRenderer="always"`
  renders panel content outside the group element, where nothing the dock sets can reach it.
  The old constant reserved the header's height in every group, including the ones nowhere near
  it — twice, in the strip's margin and the panel's own padding.
- **A turn's changes are measured by git, never read off the transcript** — tree snapshots at
  `turn_started`/`turn_ended` through a scratch index; **the real index is never touched**.
  **What git measures is a window, not an author**, so the *reading* is gated on the transcript
  (`couldTouchFiles`, ACP `kind` and no vendor name): a turn that only read, searched,
  fetched or thought draws nothing, because in a cwd shared with another thread, an editor or
  a build it would otherwise claim their diff. The gate is a **read-only allowlist** — an
  unrecognised kind still draws — and it decides only what is drawn, never what is recorded.
  **Two threads in one repository are told apart while the window is open, never after**: the
  recorder watches the project for as long as a turn runs, and a path written while another
  *owner* (a child thread's owner is its parent) had a turn running is `shared`, naming them.
  The server reads no transcript; the client clears `shared` for a path its own tool calls name
  (`claimShared`). A child thread's turns are listed and nudged to its parent.
  **It is drawn in the footer's end cluster, not under the turn** (`ChangesIndicator`): it is
  the newest gated turn's, which is a reading of the thread and belongs where the other three
  are, and the file list a chip could never hold is what its popover is for. `ThreadView` picks
  the turn (the last value of `withTurnChanges`) — the composer holds no opinion about which.
  **Reviewing a turn is the Source Control panel's Review half** (the turn timeline, below); its Git half is `thread-view/source-control.tsx` (on the `workspace/scm/` pieces: commit box, branch picker, commit graph and detail) — grouped working set with line counts, stage, commit/amend/undo, branch, fetch/pull/push, stashes, history that opens a commit to its files and diffs.
- **A chat tab on a wide screen is a thread dock** (`workspace/thread-dock.tsx`): a nested
  dockview holding the transcript and the panels about *that* thread — Source Control, Plan, Agents,
  Details (`ThreadSection`, the inspector's readings one panel each), Terminal, Preview —
  **never the board**, which is the server's and not a thread's, so it always opens in the outer dock.
  **It opens as the transcript alone, and the transcript wears no strip** (`syncStrips`: a
  group holding only it has its header hidden); **every other panel comes from the + floating
  over it, and lands at its kind's own place** (`SLOT`: readings a column at the right edge,
  preview beside the transcript, a shell under it — later ones join that group).
  **It is one surface, not a dock of cards**: panes are flush and meet at a hairline, and the
  other panes' strips are title bars — bare tabs, an underline in front (`.dock-nested`).
  Each thread keeps its arrangement on this device (`lib/workspace/thread-docks.ts`).
  **A closed world**: nothing crosses between it and the outer dock (dockview refuses a
  foreign drop by default), which is what the removed group panel lacked. **A hidden chat tab
  is `display: none`** (`ChatPanel`), because the inner dock's `always` overlays escape the
  outer's `visibility` and drew over every other tab. Its panels get a `DockContext` of the
  thread dock's own, so a terminal's restart, close guard and a preview's helper land inside.
  **A thread's shell starts in `threadCwd` and dies with the thread** (`sessionId` on the
  terminal, `killSessionTerminals` on trash and purge). With a thread in front, every opener —
  the outer +, ⌃`, the palette — routes terminal and preview into its dock
  (`threadDock`); the outer kinds remain for a page in front. **On a phone
  it is the same dock, stacked**: every panel is a tab in the transcript's group, nothing
  splits or drags, and a wide layout folds on the way in (`stack`). "Open in inspector"
  opens the reading's panel (`InspectorContext`).
- **A review is drafts on this device, sent as ONE ordinary message through `actions.send`**
  (`lib/review-comments.ts`): it queues behind a running turn and never steers, and the drafts
  are cleared only once the send resolves. **Hunk actions reuse the existing doors** — stage
  is the `apply` git route (`cached`, patch cut by `lib/workspace/hunks.ts`, context from the
  index), revert is the file route at the version the diff was read at — and are offered only
  where the right side is the disk (or a scope's "after" tree that still reads as it) and the
  left the index or a scope tree, with a named `repo`; git's preimage check refuses the rest.
  "Ask to review" and "Fix flagged" are the same one-message door. **Viewed and flagged marks
  are device-local** (`lib/changes-marks.ts`), and a viewed mark is keyed on the file's
  fingerprint, so a file that moved comes back unread.
- **Reverting a turn restores exactly its paths to its start tree, in the working tree only**
  (`git.revertTurn`, `POST …/turn-changes/:turnId/revert`): written out of a scratch index,
  **never the real one**, never another path. It **refuses (409 with the paths) when any of
  them changed since the turn's end tree** unless `force`, and refuses while a turn runs.
- **The agents dashboard (`/agents`) fetches nothing of its own**: the session list and
  `agentState` over `threadStatus`. **A list's live state for a thread with no socket is the
  server's snapshot of its bridge** — `waiting`/`held`/`context` on `GET /api/sessions`,
  derived in `list()` and never stored — and **the live thread outranks it** wherever a tab
  holds one. The snapshot moves only when the list is re-read, so the page re-reads it while
  visible.
- A project's own page reads its settled half from one `/stats` call, on mount and by Refresh
  and **never on a timer**. **Turns, not events**, are counted; a tile skeletons rather than
  zeroes. **Header carries a "Run" dropdown** for the project's custom helper commands
  (`project_helpers`). **A helper runs in a terminal panel, never in a dialog** — a saved
  shell line asks things, and only a PTY can be answered — so it has no timeout, its stored
  `cwd`/`env` are read server-side and never sent up, and `confirm` asks before the terminal
  exists.
- **A message the app draws is one of two boxes, never a bespoke one.** `Notice`
  (`components/notice.tsx`) is every alert — four semantic tones, two densities, glyph and
  `role` derived from the tone. `Empty` (`components/empty.tsx`) is the dashed box for "there is
  nothing here" (`sm` inline, `lg` page — what `EmptyCard` used to re-spell). Absence and news
  never share a component.
- **The composer is about what you type; everything about the state of the thread is at the
  foot of the transcript.** The wait, the working line, the workflow the agent left running
  (a run outlives its turn, so that line is what keeps a thread from reading done), a held
  turn, an approval, a question, the queue — and **this device's connection** — are all at
  the foot of the transcript (`thread-view.tsx`), where the next thing happens. The
  connection is a `Notice`
  (`components/connection-card.tsx`), not a reading: it is a sentence with a button, readable
  in place, and it used to be one on the shelf's floor, where it took the shelf's own ground
  with it. **So nothing on the shelf is ever wrong** — no `tone` prop, no `--shelf-*` token,
  one `GROUND` — and the shelf holds only facts about the thread (`footer`) or about the
  message being typed (the pile). **A footer reading is a mark that grows words**: icon
  always, label `@panel-sm` only, and its count as a text badge where the label shows and a
  bubble on the mark where it does not.
- **A thread that is not ready or has stopped always says which, and always has a control.**
  A reconnect is calm (`info`) and an error only once parked; a failed revive, a failed
  restart and a parked ladder each name themselves, with the cause folded and Copy on the card.
  A wait that lasts (`CLOCK_MS`) shows its clock and a Cancel (`actions.cancelWait`, which
  abandons the request — the words go back to the box, the server finishes what it began). A
  missing agent (424) is a setup step: the install line, Settings › Agents, and a mark in the
  draft's agent picker from `useAgentsStatus`. A turn the process ended under is "The agent
  stopped during this turn" with Continue/Retry. **A failure recorded in the thread is never
  toasted as well** — `resume` and `reconnectThread` record, their callers stay silent.

## Signals → `docs/signals.md`

- **Two ways to start agent work from a trigger**: a **workflow** (the `agent` tool) is an
  agent fanning work out now; a **signal** is per-subject, durable and event-driven — a graph
  whose runs wait on the world. Routines (Automations) were removed and became signals
  (`signals/from-routine.ts`, also what a backup import uses).
- **The engine is a port and keeps its vocabulary inside `server/src/signals/`** (mawared
  `026da07`): definition, version, run (`instance`), port, wait, mailbox, resource. Runs read a
  **published version**, never the draft. One active run per (signal, subject) is a **partial
  unique index**, not a check. Its own tick (`SignalService`), started after adoption and
  stopped without finishing runs — leases expire and the next boot recovers.
- **Reserved event prefixes are the platform's** (`turn.` `thread.` `ask.` `git.`
  `board.` `pending.` …); the API and `signals_emit` refuse them. Harness events carry ids and
  facts, never transcript content — the server does not interpret a `session/update`.
- **`agent.run` makes threads** (the signal row's profile, agent, links,
  autonomy; no parent) and parks on `turn.completed` keyed by turn id, addressed to the run.
  **Every turn holds `signal:threads`** and queues there beyond the cap. **A dry run denies
  writes, it does not force `ask`**, and a blanket `allow` needs one completed dry run.
  Restart = reconcile from the journal / an adopted turn / "server restarted".
- **An Agent turn is unattended, so it never parks on a person**: `signalPolicy`
  (`server/src/autonomy.ts`) resolves the row's policy per turn — `ask` becomes `allow`, an
  elicitation `ask` becomes `decline`, a per-kind `deny` the author set stays a deny — which is
  the harness's answer at `AcpBridge.park` and holds for every runtime. A `session` turn
  borrows the thread's policy and restores it on settle (taking no run deadline), and a turn
  re-adopted after a restart is given it back (`Session.autonomy` is in memory only).
- **The `signals` MCP server is a thread's because a signal spawned it** (`sessions.extraMcp`,
  key `derive("sx", sessionId)`); `emit_event` accepts only events the step declared.
- **Asks are not in `/api/pending`** (which reads `bridge.pending` and nothing else).
- **Webhooks**: `/sg/<signal>/<trigger>`, token (hashed) or HMAC (stored, never read back);
  every refusal of identity is a 404. **Backup carries definitions, never live state.**
- **A simulation is the real engine with only the outside replaced, and what a step's outside
  is, is the step type's** (`NodeTypeSpec.simulate.kind`) — the simulator and the builder's
  forms match on the kind, never on a step type. A script is per step (`results`, `error`,
  `visits`); a waiting step's `results` do not repeat, so a list that runs out is the wait's
  own timeout. **A scenario is `input` + `setup` + `overrides`** (`signals/scenarios.ts`;
  `scenarioRun` is the one place it becomes a simulate call), a signal keeps as many as it
  needs, and a template ships its own — each with a named check, or the suite fails.
- **A flow split across signals is still generic**: a `subflow` with `state: "share"` hands
  the child a copy of the run's state and, on completion only, **merges back the keys the
  child changed — never a replace**, because the parent's handlers still write while it waits; a template's
  `requires` installs the parts together. Nothing in the engine knows a CRM, a dialer or the
  SDR pack (`templates-sdr.ts`) — servers and cadences are settings.
- **A step's failure is a throw or an error-kind port, and its policy is the step's**:
  `retry`, then `onError` `fail`/`continue`/`ignore`; `continue` and `ignore` raise the
  **run-local** `step.error` to the run's own handlers (`step.` is reserved). The retry counter
  resets once the step moves on, either way. `assign` writes state only when a step
  **completes**, through `signals/stateOps.ts` — the `set` step's code, never a second copy. An
  End's `outcome` is what a parent's subflow routes on (`outcomes`) or ends with (`return`).

## Tasks → `docs/tasks.md`

- **A board is a project of work, not a kanban**: it owns its key, columns, sprints, saved
  views and custom fields. **A column's `category` is what the harness knows** — everything
  counting "done" reads `completed_at`, never the column name. `wip_limit` is advisory.
- **The tree is `parent_id`**, same board only, never a descendant; deleting a parent
  *detaches*. Every change is written to `task_activity` — **history is recorded, not
  diffed**. **No foreign keys**; every cascade is by hand.
- `lib/tasks-view.ts` is the pure half; how a board is *read* is device-local, a *saved* view
  is the server's. Every view takes the one `ViewProps` contract and never touches the cache.

## PWA and notifications → `docs/pwa-and-notifications.md`

- **One service worker (`deprecated/client/src/sw.ts`), and no Firebase inside it** — the browser
  restarts the worker per event, so only top-level code is guaranteed to have run. **The push
  payload is a contract: data-only**, carrying `title`/`body`/`sessionId`.
- Updates are `registerType: "prompt"`: the new worker only `skipWaiting()`s on the user's
  Reload.
- **A notification click steers the open window in the page, never reloads it**: the
  worker posts `OPEN_PATH` to the window it controls and the route effect opens the tab;
  `navigate()`/`openWindow` are only for a window it does not control, or none.
- **Registering for push is reversible and the reverse must reach the server.**
- `new Notification()` is not available everywhere and push does not cover the gap; both paths
  build their options in `lib/notification-shape.ts`. In Electron the OS layer is Electron's
  own `Notification`, preferred with **no permission check**.
- **A backgrounded page is not a detached one, and only the page can say which it is**: only
  the turn-end push gate reads `watchers(session)` — fan-out, idle sweep and peer counts still
  count sockets. It is `freeze`/`resume`, not `visibilitychange`.

## Ops: git, quota → `docs/ops.md`

- **A project is a directory, and a directory is not one git repository.** `server/src/git.ts`
  addresses a `RepoContext`, never "the project's git".
- **An isolated thread runs in its own worktree, and where a thread runs is `threadCwd`**
  (`sessions.worktree`, project-relative `.daedalus/worktrees/<id>` on branch
  `daedalus/<id>`): spawn, bridge cwd, snapshots, `!` lines and materialisation (unioned per
  *thread* cwd) all ask it, never `project.cwd`. Made before the thread exists, only at a
  repository root, ignored via `.git/info/exclude` — **never the user's `.gitignore`**. The
  column never moves; archiving leaves the checkout, removing it is its own route and refuses
  uncommitted work unless forced.
- **Subscription quota is read by asking the runtime's own CLI, out of band**, naming the
  plain CLI and never the ACP binary. **"No quota" is an answer, not a failure** — never a
  zeroed bar.
- **The provider's plan is read from the profile, which outranks the agent's probe.** The
  adapter owns the endpoint; an unknown `kind` throws rather than falling through. Settings ›
  Usage is the only surface that lists plans.
- **A profile preset is a starting point, never a stored kind**: nothing about it is saved on
  the profile.

## Changelog → `CHANGELOG.md`

- **Nothing is committed without its changelog line.** Before every commit, add each
  user- or developer-visible feature, change, removal or fix the commit carries to
  `CHANGELOG.md`, under `## [Unreleased]` (create it above the newest release if absent),
  in a `### YYYY-MM-DD` section for the day the work was done, newest day first. Check the
  diff, not your memory of the session: work from other threads in the tree goes in too.
- **One line per bullet** — `server/src/meta.ts` parses the file line by line for
  `GET /api/meta` — led by a bold sentence stating the new behaviour, then what it does
  and how. Name removals as removals; skip pure churn (formatting, lockfiles, test drift).
- **A release** renames `[Unreleased]` to `[x.y.z] - date` and bumps the root
  `package.json` in the same commit; the day sections stay as they are.

## Testing

- **No visual testing**: don't drive the UI with Playwright/browser automation or take
  screenshots to check work. Verify with the type-check (`cargo check` in `client-rust/`, after
  the user's yes to the build; `tsc -b` in `deprecated/client/`) and reasoning about the code; the user
  checks the UI.

## Where the detail lives

| File | Covers |
| --- | --- |
| `docs/architecture.md` | server, storage, the Daedalus agent, agent registry/seeding, deploy, schema push, dev tunnel |
| `docs/protocol.md` | ACP bridge, thread open, replay/windowing, session ids, import, capabilities, subagents |
| `docs/profiles-and-config.md` | profiles, models, live reconfiguration, queue, gateway shim, personas, option probe |
| `docs/mcp-and-workflows.md` | built-in MCP rows, the MCP OAuth shim, workflows, link ownership |
| `client-rust/README.md` | the frontend: running and checking it, where things are, the rules that are easy to break, what it does not have yet |
| `docs/client.md` | the deprecated React client: state ownership, theming, palette, sidebar, tool views, shortcuts, errors, toasts, dock, project page |
| `docs/pwa-and-notifications.md` | service worker, FCM, notification shape, backgrounded pages |
| `docs/tasks.md` | boards, keys, columns and categories, the parent tree, activity, sprints, links, custom fields, views |
| `docs/ops.md` | git, agent quota, provider plan usage |
| `deprecated/agent/docs/` | the Daedalus Agent runtime: prompting, managing it from the harness, standalone use |
