# Signals: durable, event-driven automations per subject

_Status: built (phases 0-8), and as of 2026-12-07 signals replaced routines, which are removed
("Replaced routines" in `docs/signals.md`); the reference is `docs/signals.md`.
Builder: mawared's full builder is vendored at `client/src/components/signals/mawared/`
(ELK layout, expression autocomplete and AI-suggested simulation values included); only presets,
workflow groups and built-in reset are cut. A port of the mawared workflow engine
(`/var/www/mawared-off/social-live-agent/ai-agent-server/src/workflows/`, pinned at `026da07`).
Its references are `docs/workflow-engine.md` and `docs/workflow-engine-v2-plan.md` in that repo;
read both first. Related here: `docs/workflow-engine-v2.md`
(the agent workflow engine, which this is not). This file replaces the earlier signals plan (routing
polled GitHub and Gmail events to routine runs); see "What the earlier signals plan becomes"._

## Why a second engine, and why another name

The harness has one engine called "workflows" (`server/src/workflows/`): an agent hands work to
other agents through the `agent` tool, a script is replayed from a journal, every step is a child
thread, and the run lives as long as that job. It answers "do this job now, fanned out over agents".

A signal answers "whenever this happens to this subject, do this, and keep doing it as the
subject changes". That is the mawared model:

- a versioned graph of typed steps, drawn and edited on a canvas, published as versions;
- one run per **subject** (a PR, an issue, a mail thread, a project, a thread), started by a
  trigger: manual, event, schedule/cron, poll, webhook;
- a run is durable state in Postgres and **parks for free**: waiting for an event, a timer, a
  person, a scheduled job, a child run or a resource holds no process, no thread and no token;
- events reach runs through an inbox: they resume a waiting run, interrupt it (cancel / goto), run
  its handlers beside the main flow, or start a new run;
- most steps spend nothing (`if`, `switch`, `set`, `wait`, `tool`, `http`, `notify`, `ask`).
  `agent.run` is the step that spends an agent turn.

Different lifecycle, authoring and UI, so a different noun: `WorkflowDefinition` already exists in
`server/src/workflows/types.ts`. **Name: Signals.** A *signal* is one definition (the graph, its
triggers, its versions); what reaches it is an *event*; what it makes is a *run*. "Events" was
rejected: `/events` is the server-events socket (`server-events.ts`, feature `serverEvents`),
`wf_events` is the agent workflow journal, and inside this engine an event is a first-class thing
(event triggers, handlers, the `emit` step, the event log).

Known overlap: the agent workflow engine already says "signal" for a value delivered to a script's
`waitFor` (`POST /api/sessions/:id/workflows/:runId/signal`, the `agent_control` action
`signal`). That word stays on the workflow side. Here the module, tables, routes and UI say
`signal`; the trigger policy `onExisting: "signal"` keeps the upstream word because it means the same
thing (hand the event to the subject's live run).

## What is ported, adapted, left

Theirs is about 16.7k server lines in `workflows/`, 5k lines of tests and 12.8k builder lines.
About 11.3k of the server is generic; 5.5k is their product (calls, channels, chat, SDR).

| Disposition | Their code | Here |
| --- | --- | --- |
| **Port** (renamed, harness conventions, behaviour unchanged) | `runtime/{base,services,run,emit,scheduler}.ts`, `store.ts`, `memoryStore.ts`, `pgStore.ts`, `types.ts`, `expr.ts`, `calendar.ts`, `cron.ts`, `events.ts`, `bus.ts`, `validate.ts`, `settingsSchema.ts`, `simulate.ts`, `edits.ts`, `references.ts`, `priority.ts`, `webhooks.ts`, `schemas.ts`, `functionDocs.ts`, `nodes/{types,registry,guide,outputs,operation,flow,control,cadence,schedule,time}.ts` | `server/src/signals/` |
| **Adapt** (rewritten against harness modules) | `tool` (MCP client), `ai.generate`, `ai.classify`, `notify`, `task`, `agent.reply`, `capabilities.ts` / `service.ts` binding, `routes/workflows.ts` + `routes/hooks.ts` (Express), `timezones.ts` | `invokeMcp`, `ai.ts` + side lane, `decide()`, `notifications.ts` + `Push`, `ask`, `agent.run`, `SignalService`, Hono routes, tz without phone codes |
| **Leave** | `calls.ts`, `ai.call`, `call.answer`, `call.ring_agents`, `channels.ts`, `channelTools.ts`, `channelSpec.ts`, `conversation.ts`, `ingress.ts`, `agentEvents.ts` (rebuilt as MCP, below), `templates/*` (conversation, call, SDR), `groups.ts` (projects scope instead), `protected.ts`, `migrations.ts` (built-in fingerprints), `definitionFormat.ts` upgrade chain (start at `schemaVersion` 1), `sequence.step`, `schedule.ensureDefault`, `copilot.ts` (rebuilt as an MCP op) | stays in mawared |

## Vocabulary

- Every `workflow` / `Workflow` identifier, table, route and UI word becomes `signal` /
  `Signal`.
- Their `task` (a person's approval or form) becomes **`ask`** (`ask` step, `signal_asks`, event
  `ask.answered`): a task here is a board card (`tasks-board.ts`).
- Their Inbox (failed runs, Notify) is the harness's notifications (`notifications.ts`) plus push.
- Everything else keeps their word: node, instance (drawn as "run"), wait, inbox, job, cadence,
  resource, interrupt, handler, outbox. Their two docs then still read as a map of this code.
- The module header names the upstream commit, so later mawared fixes can be diffed and
  hand-ported.

## Data model

Edit `server/src/db/schema.ts`, back up, `pnpm db:push`. New tables only. Text ids (theirs are
integer identities), bigint ms everywhere (theirs mixes `timestamp` columns in).

| Table | From | Notes |
| --- | --- | --- |
| `signals` | `workflows` | `status` draft / active / dry_run / draining / paused, `draft` jsonb, `settings`, `activeVersionId`, `description`, `details`. Plus what a spawned thread needs, as a routine row holds it: `projectId`, `profileId`, `agentId`, `model`, `effort`, `configChoices`, `autonomy`, `dryRunCompleted` |
| `signal_versions` | `workflow_versions` | definition + settings snapshot, note; unique `(signal, version)` |
| `signal_runs` | `workflow_instances` | subject, status, current node, state, context, wait columns, `nextRunAt`, resource / priority / queuedAt, parent, `exclusive` + the partial unique index, lease token + `lockedUntil`, recovery count |
| `signal_timeline` | `workflow_events` | one row per step, wait and delivery; rows over 4 KB truncated |
| `signal_inbox` | `workflow_mailbox` | |
| `signal_jobs` | `workflow_schedule` | |
| `signal_outbox` | `workflow_outbox` | |
| `signal_counters` | `workflow_counters` | |
| `signal_resources`, `signal_resource_holders` | same | |
| `signal_trigger_state` | `workflow_trigger_state` | plus the webhook token hash or HMAC secret, never in the definition |
| `signal_asks` | `workflow_tasks` | |
| `signal_event_log` | `event_log` | |
| `signal_threads` | new | `(runId, nodeId, sessionId, turnId, startedAt)`: which thread a run's `agent.run` uses and the turn an operation waits on; what reconcile reads after a restart. `sessionId` is not a foreign key, as `routine_runs.session_id` is not |
| `signal_mcp_servers`, `signal_skills`, `signal_commands` | new | the fourth owner in `db/links.ts` (`SIGNAL_LINKS`), cascades as routine links |

Backup (`backup.ts`): signals, versions and links go in the bundle with `.default([])`; trigger
secrets only with `includeSecrets`. Runs, timeline, inbox, jobs, outbox, asks and the event log stay
out: live state with leases does not move between servers, and the log holds third-party payloads.

## Runtime (the ported core)

Their v2 guarantees are the reason to port rather than rewrite, and they stay as they are:

- a lease token per drive, every save fenced on it, heartbeat on long steps;
- everything reaches a run through the inbox, applied at safe points between steps (cancel first,
  then interrupts, handlers, then mail for the wait about to park);
- a recovery sweep: a `running` run with an expired lease replays its current step; after three
  recoveries it fails with a notification;
- exclusive runs by partial unique index and one `createOrGet` path;
- the outbox `once(key)`: a write happens once per step visit, an unknown outcome fails the step
  unless the step says it is safe to repeat;
- the status table, settings versioned with each publish, publish that can migrate waiting runs;
- the event registry: zod payload, `claim` or `broadcast` delivery, `system` or `any` owner,
  reserved prefixes; retention windows per table.

Harness conventions applied during the port:

- Express to Hono; every route throw becomes `{ error }`.
- drizzle on postgres-js to node-postgres: the three `db.execute` calls in `pgStore.ts` read
  `.rows`.
- `erasableSyntaxOnly`: the three constructor parameter properties (`expr.ts` twice, `types.ts`
  once) become fields.
- **Its own tick.** `SignalService` runs the runtime's loop (`SIGNAL_TICK_MS`, default 5000;
  `SIGNAL_CONCURRENCY`, default 8), started in `index.ts` after agent adoption (reconcile needs
  the adopted processes) and stopped on shutdown without finishing runs: leases expire and the next
  boot recovers. `SIGNALS_ENABLED=0` disables it.
- **No invented clocks for what parks.** `agent.run` and `ask` wait as long as it takes unless the
  step names a timeout (theirs defaulted to 10 minutes and 7 days), as `docs/mcp-and-workflows.md`
  rules for the workflow engine. In-process steps (`tool`, `http`, `ai.*`) keep a default step
  timeout because they hold a scheduler slot and a lease while they run; `invokeMcp` has its own.
- Timezones: explicit `tz`, then the signal's setting, then config. Dial-code inference and the
  phone functions (`phoneTriple`, phone-based `tzFor`) leave with the phone code.

## Steps

| Category | Steps | State |
| --- | --- | --- |
| flow | `if`, `switch`, `wait.event`, `emit`, `raise`, `respond`, `end`, `note`, `subflow`, `foreach`, `parallel` | port |
| data | `set`, `compute`, `counter`, `subject.link` | port |
| time | `wait`, `time.next`, `cadence.plan` / `reset` / `record`, `schedule.add` / `cancel` / `next` / `done` | port |
| resources | `resource.acquire` / `release` / `pause` | port |
| integration | `tool`, `http` | `tool` over library MCP rows through `invokeMcp`; a tool's `isError` is the error port, not a throw |
| ai | `ai.generate`, `ai.classify` | side lane (`sideTarget`) and `decide()` |
| people | `ask`, `notify`, `select` | `ask` is their `task`; `notify` writes a notification and pushes |
| agent | `agent.run`, `routine.run` | new |

### `agent.run`

Spends one agent turn in a real harness thread and parks until it settles. Built on their
`runOperation`: start once per visit, park on `turn.completed` keyed by the turn id, map the
result to a port.

- **Which thread.** `thread: "run"` (default) creates one thread on the run's first `agent.run` and
  continues it in every later one, so a subject's work is one conversation. `"new"` makes a fresh
  thread per step. `"session"` names an existing thread by expression, such as the thread a
  `thread.*` event came from. Threads are made with `SessionManager.create` on the signal's
  profile, agent, model, effort, `configChoices` and links, as `RoutineEngine` makes them. Each is
  titled `<signal> · <subject>`, has no `parent_session_id`, and is linked from `signal_threads`.
- **Unattended.** `DAEDALUS_AGENT_HOLD_ON_ERROR` is off (a thread nobody watches never holds), and
  autonomy is the signal row's. A permission question parks in `/api/pending` like any thread's.
  Widening to blanket `allow` needs one completed dry run, as routines need (`dryRunCompleted`).
- **Prompt and data.** `prompt` is the author's template. `context` is data rendered inside the
  `FIRE_PAYLOAD_OPEN` / `_CLOSE` wrapper as untrusted. Publish warns when `prompt` reads `event.*`
  or `input.*` directly, because that is text a stranger wrote landing in the instruction.
- **Ports.** `completed` (output: the final prose, or the parsed object when the step declares an
  output schema, with one repair turn through `validateOutput` from `workflows/graph.ts`),
  `failed`, `cancelled`.
- **Cap.** Live signal threads are capped (`SIGNAL_LIMITS.liveThreads`, default 4). Beyond the
  cap, `agent.run` queues on the built-in resource `signal:threads`, so the queue is visible,
  ordered by priority and pausable.
- **Restart.** Their `reconcile`, run after adoption. If the thread journaled a `turn_ended` after
  the operation started, the operation settles from that turn. A live adopted turn is waited on.
  Anything else fails with "server restarted", so the failed port runs.
- **Dry run.** Their shadow session is replaced by a thread spawned with every write kind denied
  (edit, delete, move, execute, fetch) and reads allowed. The agent works for real and cannot
  touch anything. Forcing `ask` instead would park every dry run on a person.
- **Agent to signal** (phase 4). The thread gets the builtin MCP server `builtin:signals`:
  `emit_event` for the events the step declares (their agent events, delivered to the run's
  handlers as `agent.<name>`) and `plan_job` for the run's schedule (their `follow_up_later`). Both
  are scoped by the loopback key to the run that spawned the thread.

### `routine.run`

Fires a routine (`RoutineEngine.fire`, source `"signal"`) and parks until its run settles, with
ports `completed`, `failed`, `blocked` and `skipped`. In the other direction, a routine gets the
`onFinish` action `{ kind: "signal", event }`, which emits an event. Neither engine learns the
other's internals.

## Events and triggers

Triggers live in the definition and are versioned with publish: `manual` (`inputSchema`), `event`,
`schedule` (cron + tz, `everyMinutes`, window), `poll` (MCP tool + `items` expression), `webhook`.

Events come from:

- signals (`emit`), under the owner and reserved-prefix rules;
- the API: `POST /api/signals/events` (bearer) and the harness MCP op `signals_emit`, for
  non-reserved names only;
- webhooks: `/sg/<signalId>/<triggerId>`, outside the bearer check like `/rt`. Authenticated by
  a per-trigger token (sha-256 at rest, shown once, as routine `api` triggers do) or an HMAC over
  the raw body (`X-Signature: sha256=...` or GitHub's `X-Hub-Signature-256`). An HMAC secret has
  to be held to verify, so it lives on `signal_trigger_state`, is never in the definition or
  settings, and is never read back;
- the harness itself (phase 4), registered with owner `system`:

| Event | Emitted by | Subject |
| --- | --- | --- |
| `thread.turn_ended` | the turn settle in `sessions.ts`, top-level threads only | `thread:<id>` |
| `thread.created`, `thread.trashed` | session routes | `thread:<id>` |
| `routine.run_finished` | `RoutineEngine` close | `routine:<id>` |
| `git.head_moved` | the git watcher (`signals/git-watch.ts`, which replaced the routine one) | `project:<id>` |
| `board.task_created`, `board.task_moved` | `tasks-board.ts` | `task:<id>` |
| `pending.asked` | `AcpBridge.park` | `thread:<id>` |

Reserved prefixes: theirs minus `call.`, `message.`, `voice.`, `conversation.` and `session.`,
plus `thread.`, `routine.`, `git.`, `board.`, `pending.`, `ask.` and `signal.`. A thread event
carries the turn id, stop reason and usage the bridge already has, never transcript content: the
server never interprets a `session/update`.

## API, MCP, client

- **Routes** (`server/src/signals/routes.ts`, Hono): CRUD, validate, publish, versions and
  restore, status, start, `triggers/:id/run`, simulate, `edits/apply`, `node-types`; runs (list,
  detail, timeline), `runs/:id/{cancel,wake,goto}`, `runs/:id/jobs`, `jobs/pending`; asks (list,
  answer); events (emit, log); `operations/:id/complete`; resources; trigger secrets (mint,
  revoke); health.
- **Harness MCP ops** `signals_*` beside `routines_*` in `harness-tools.ts`: list, get, create,
  update, publish, status, start, runs, cancel, emit, answer an ask.
- **compat**: `signals` (phases 1-3), `signalEvents` (phase 4), `signalBuilder` (phase 6).
  Additive, no `API` bump.
- **`/events`**: `invalidate` hints for signals, runs, asks and jobs; never data.
- **Pages**: a sidebar row "Signals" (page panel, `PageIcon`, palette pages). `/signals` has
  tabs Signals, Runs, Scheduled, Asks, Event log, Resources; `/signals/:id` is the builder;
  `/signals/:id/runs/:runId` is a run (timeline, state, jobs, the threads it spawned, openable).
  Every slice is route-owned TanStack Query in `lib/queries/signals.ts`; nothing in the reducer.
- **Builder**: their `WorkflowBuilderPage` and `components/workflows/*` moved onto harness
  primitives. Base UI, not Radix: their code mixes both, so every `asChild` becomes `render`. Also
  settings `Group`/`INSET`, `entity-icon`, `@panel-sm`, and on a phone a read-only canvas with the
  inspector as a sheet. Pure logic moves as it is (`completion.ts`, `simulation.ts`,
  `elk-layout.ts`, `layout-check.ts`, the schema walking in `schema-form.tsx`, `workflow-edits`).
  Palette, inspector, summaries, icons, ports and simulator kinds come from `GET node-types`; the
  client keeps no per-step code. Adds `elkjs`: their editor routes edges with ELK, and
  `lib/openui/flow-layout` lays out read-only flowcharts, not an editor. A lazy chunk, like
  `workflow-graph.tsx`.
- **Copilot**: their edit ops (`add_node` ... `set_options`) as the harness MCP op
  `signals_propose`. The builder opens an aside thread on the signal with that op linked and
  shows proposals as a card that applies into the editor (undo works), never a save.

## Phases

0. **Core on MemoryStore.** Codemod rename and strip; types, expressions, calendar, cron, tz,
   events, store, `MemoryStore`, `runtime/*`, generic nodes, validate, settings schema, simulate.
   Port their tests for core (T-R1..T-R6), engine, control, triggers, claims, dedupe, lifecycle,
   dryRun, operations, schedule, time, nodeContract, eventlog and the store contract. Nothing exposed.
1. **Postgres and the service.** Tables, `PgStore` on node-postgres, the store contract, pgCore and
   kill-and-restart against the scratch database (`scripts/test-db.mjs`); tick, recovery and
   retention in `index.ts`; backup.
2. **Harness capabilities.** `tool`, `http`, `ai.generate`, `ai.classify`, `notify`, `ask`,
   `agent.run` (with `signal_threads`, the cap, reconcile, the dry-run policy), `routine.run` and
   the routine `onFinish` action.
3. **API and doors.** Routes, the webhook door, trigger secrets, `signals_*` MCP ops, feature
   `signals`, `/events` hints. Usable end to end from an agent or curl.
4. **Harness events.** The emitters in the table above, the git watcher generalised,
   `builtin:signals` (`emit_event`, `plan_job`), feature `signalEvents`.
5. **Client, read side.** List, runs, timeline, scheduled, asks (answering), event log, resources.
6. **Builder.** Canvas, palette and inspector, trigger / interrupt / handler / on-failure editors,
   settings form, publish and versions, issues on nodes, Start with an input form. Feature
   `signalBuilder`.
7. **Simulate, dry run and copilot** in the builder.
8. **Templates.** "PR review" (GitHub webhook, `agent.run` review, wait for new commits, interrupt
   on close), "Bug triage" (issue opened, `ai.classify`, `agent.run` fix in a worktree, `ask`
   before the PR), "Inbox reply" (poll, classify, draft, `ask`, send). Each is a definition plus a
   gallery tile.

Test scripts: `test:signal-core`, `-engine`, `-nodes`, `-triggers`, `-time`, `-store`, `-pg`,
`-capabilities`, `-routes`, `-webhook`, `-events`, each added to the server's `test`. Their files
use `node:test`, which runs when tsx executes the file directly, so they fit the harness's
one-script-per-suite shape.

## What the earlier signals plan becomes

The earlier plan in this file routed polled GitHub and Gmail items to routine runs by subject,
modelled on this same engine but rebuilt on routines. It is replaced, not kept beside:

- **Routing** (rules by priority, `onExisting`, `cancelOn`, one run per subject, a mailbox into a
  live run) is what this engine's triggers, interrupts and inbox already do, durably.
- **Sources** are `poll` and `webhook` triggers, and its GitHub presets become the phase 8
  templates. The poll trigger gains the one thing that plan had and mawared lacks: an optional
  `revision` expression over `item`, remembered per `(trigger, subject)` in
  `signal_trigger_state`, so an unchanged item never starts or signals a run twice.
- **Triage** is an `ai.classify` step in the graph, on the decision lane.
- **The feed** is the event log tab.
- The Gmail preset waits for a Gmail MCP server in the library, as it did.

## Docs this changes, when built

- `AGENT.md`: a "Signals" rules section linking `docs/signals.md`, and one line telling the
  three apart: a routine is a prompt on a trigger, a new thread per fire; a workflow is an agent
  fanning work out now; a signal is per-subject, durable and event-driven.
- `docs/signals.md`, written from the code (their `workflow-engine.md` is the starting point).
- This plan's status line; `CHANGELOG.md` with each commit.

## Risks

- **Size.** About 11k server lines and 10k client lines. The server port is mostly mechanical
  (rename, Express to Hono, postgres-js to node-postgres, integer to text ids, three constructor
  properties). The builder is most of the work.
- **Upstream drift.** The rename means mawared fixes are hand-ported; the pinned commit keeps that
  diffable.
- **Three ways to start agent work from a trigger** (routines, signals, the agent tool's
  workflows). The UI copy and the `AGENT.md` line must say which is for what.
- **Restarts mid-turn**, under both sandboxes: reconcile reads the adopted thread before failing
  an operation, and `agent.run` gets no `onRestart: rerun` until a test shows a turn is never
  doubled.
- **The public webhook door.** Token or HMAC per trigger, constant-time compare, a payload schema
  (422 on mismatch), a body size cap.
- **Prompt injection** through event payloads: the `context` wrapper and the publish warning.
- **Cost of an event storm**: the thread cap, exclusive runs, `onExisting`, and `dry_run` before
  `active`.
- **`db:push` takes no backup.** The phases add tables only, but back up before each.

## Decisions (defaults chosen)

1. **Name: Signals**, for the reasons at the top.
2. **Port the runtime, do not rewrite it**, keeping their vocabulary inside the module.
3. **Its own tick**, not the routines' 15s sweep: 5s precision, recovery and bounded concurrency
   belong to the engine.
4. **A signal belongs to one project** and carries profile, agent, links and autonomy, as a
   routine does; a step may override model, effort and agent. Their groups are dropped.
5. **`task` becomes `ask`; Inbox becomes notifications.**
6. **Asks are not in `/api/pending`**, which reads `bridge.pending` and nothing else (`AGENT.md`).
   They get their own tab, a notification and a push. A permission an `agent.run` thread asks for
   is in `/api/pending`, as any thread's is.
7. **Dry run denies writes** on spawned threads.
8. **Webhooks take a token or an HMAC.**
9. **Backup: definitions in, live state out.**
10. **The earlier signals plan is replaced**, and its poll dedup becomes the `revision` expression.
11. **No definition upgrade chain** until a second `schemaVersion` exists.
12. **`thread.turn_ended` is emitted for every top-level thread**, broadcast. "When any thread
    finishes, file a card" is a real use, and their trigger index makes a non-match cheap.
