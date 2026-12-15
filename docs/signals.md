# Signals

A **signal** is a durable flow that runs **per subject**: one run for a pull request, an issue,
a mail thread or a board card, started by an event, a webhook, a schedule or a poll, that can
wait — for an agent turn, a person, a timer, the next push — as long as the work takes, and
survives restarts doing it. It is a port of the mawared workflow engine (pinned at `026da07`;
the plan and the decisions are `docs/plans/signals.md`).

## Two ways to start agent work, and which is which

| | What it is | Lives |
| --- | --- | --- |
| **Workflow** (`agent` tool) | An agent fanning work out *now*: steps are child threads of the caller | `workflows/` |
| **Signal** | Per-subject, durable, event-driven: a graph of steps whose runs wait on the world | `signals/` |

Routines (Automations) were the third way; they are removed and became signals (see
"Replaced routines").

## Pieces

| Where | What |
| --- | --- |
| `server/src/signals/runtime/` | The engine: start, drive, park, wake, leases, recovery, the inbox, emit and delivery, the scheduler pass |
| `server/src/signals/pgStore.ts` | The store on Postgres (`signal_*` tables); `memoryStore.ts` is the same contract for tests and simulation |
| `server/src/signals/nodes/` | The steps, each a `NodeTypeSpec` (fields, ports, guide, execute). `describeNodeTypes()` is what the builder reads |
| `server/src/signals/service.ts` | `SignalService`: the runtime wired to the harness (adapters, capabilities), the tick, schedule and poll triggers |
| `server/src/signals/threads.ts` | The `thread` capability: `agent.run`'s turn in a real harness thread |
| `server/src/signals/harness-events.ts` | The harness's own events (`thread.*`, `pending.asked`, `board.*`, `git.head_moved`) |
| `server/src/signals/git-watch.ts` | The one git watcher: raises `git.head_moved` (head, previous, branch, the paths written with it) for the projects a runnable signal triggers on |
| `server/src/signals/fire-payload.ts`, `git-head.ts`, `glob.ts` | The untrusted-payload wrapper (`firePrompt`), a project's HEAD oid, path globs (the `globAny` expression) |
| `server/src/signals/agent-door.ts` + `signals-mcp.ts` | `builtin` `signals` MCP server for an Agent turn's thread: `emit_event`, `plan_job` |
| `server/src/signals/templates.ts` | The gallery: PR review, bug triage, inbox reply; `templates-sdr.ts` is the AI SDR pack (eleven signals, one flow) |
| `server/src/signals/simulate.ts`, `scenarios.ts` | The simulator (the real engine on a fake clock and a memory store) and a saved scenario's shape; `scenarioRun` is the one place a scenario becomes a simulate call |
| `server/src/routes/signals.ts` | `/api/signals/*` and the `/sg` webhook door |
| `client/src/components/signals/` | The page (six tabs), the vendored builder (`mawared/`), the run page; `lib/queries/signals.ts` is the query family |

## The model

- **Definition**: `{ nodes, edges, triggers, interrupts?, on?, onFailure?, settingsSchema? }`.
  An edge leaves a node through a **port** (`sourcePort`, `"out"` when omitted). The draft is
  edited; **runs read a published version** (`signal_versions`, settings snapshotted with it).
  `DEFINITION_SCHEMA_VERSION` is 1 and there is no upgrade chain until a second exists.
- **Status**: `draft` (nothing starts it), `active`, `dry_run` (runs for real with writes
  denied), `paused` (triggers off, runs held), `draining` (no new runs, live ones finish).
- **Run** (`signal_instances`): a subject, the current node, `state`, `context` (outputs, last,
  wait bookkeeping) and a `wait`. One active run per (signal, subject) unless a trigger says
  `onExisting: "parallel"` — a partial unique index, not a check.
- **Expressions**: a string starting `=` is an expression; `{{path}}` interpolates inside a plain
  string. Roots: `input`, `state`, `settings`, `subject`, `nodes`, `last`, `event`, `instance`.
- **Script** (`script` step, `signals/script.ts`): for logic one expression cannot hold. A
  JavaScript function body that reads the same roots plus `now` and `return`s the step's output
  (`last` for the next step, `nodes.<id>` after). **Ask an agent step for an Output schema
  first**: `last.object` needs no searching and survives a change of wording. Reach for a script
  when the text is not yours to shape (a reply without a schema, a tool's prose, a webhook body):
  a regex over `last.text`, a JSON fence, a loop over rows. It runs in a fresh `node:vm` context
  per visit, **pure and synchronous**: a JSON copy of the run in, the JSON return value out, no
  I/O and no state writes (a `set` step writes what it returns), `eval`/`Function` off,
  `Math.random()` refused. `now`, `Date.now()` and `new Date()` are the run's clock, so a
  simulation sees simulated time. Limits: 32 KB of source, **500 ms** (the timeout covers
  microtasks, and is what stops a regex that backtracks forever), a **64 KB** result.
  `console.log` lines (up to 20) go to the timeline as `log.info`. A throw, a timeout, a
  promise or an oversized result takes the `error` port with `{ error }` (line number
  included), and an unwired error port fails the run. Publish compiles the source, and a code
  field's `{{ }}` and leading `=` are JavaScript, never expressions. Like the workflow
  sandbox this is not a security boundary: the author can already run commands here.

## Triggers

`manual` (`inputSchema`, checked on start), `event` (`event`, `when`, subject and input over
`event`, `onExisting`), `schedule` (cron + tz, or `everyMinutes`, optional window, and
`jitterMinutes` on a cron: the slot lands a random 0..N-1 minutes after its own minute — a daily
`0 12 * * *` with `60` is once a day somewhere in 12:00-12:59). **The draw is per occurrence, not
per day or per run**: each firing of the slot takes its own number, keyed by `signalId:triggerId`
and the slot itself, so consecutive days land at unrelated minutes while a scheduler pass that
looks at a slot before it lands, or a restart, still finds the same one), `poll` (an
MCP tool, `items` over `result`, subject over `item`, and **`revision`** over `item`: an item
whose revision is unchanged since the last poll starts and signals nothing; a known subject
whose revision moved is sent `poll.<triggerId>`), `webhook` (below).

## Events

Every event goes through `runtime.emit`, is written to `signal_event_log` with its source and
what it reached, and is delivered to: runs waiting on it (by key, else by subject), runs whose
interrupts or `on` handlers listen for it, then event triggers.

- **Reserved prefixes** are platform events and only the platform raises them: `turn.`
  `schedule.` `subject.` `operation.` `ask.` `webhook.` `thread.` `git.` `board.`
  `pending.` `signal.`. The API (`POST /api/signals/events`, `signals_emit`) refuses them (422).
- The harness raises, owner `system`, broadcast, ids and facts only (never transcript):

| Event | From | Subject |
| --- | --- | --- |
| `thread.turn_ended` | every top-level thread's turn settle (`SessionManager.sayHarness`) | `thread:<id>` |
| `thread.created`, `thread.trashed` | the manager's create / trash | `thread:<id>` |
| `pending.asked` | a permission or question parked for the user | `thread:<id>` |
| `board.task_created`, `board.task_moved` | `tasks-board.ts` (`onBoardChange`) | `task:<id>` |
| `git.head_moved` | a watched project's HEAD moved to a new commit (only projects some runnable signal triggers on); filter with `when`, e.g. `event.branch == "main" && globAny(event.paths, ["src/**"])` | `project:<id>` |
| `turn.completed` | an Agent turn step's turn (keyed by turn id, addressed to the run) | — |

## `agent.run` — the step that spends an agent

Built on `runOperation`: start once per visit, park on `turn.completed` keyed by the turn id,
route on the result (`completed`, `failed`, `cancelled`). No default timeout.

- **Pair**: the (profile, agent) a turn runs on is the **step's**, never the signal's — a signal
  may hand work to several agents. `agentId`/`profileId` (set together) plus model, effort,
  mode, persona, options and worktree are `agent.run` config; both empty is the project's
  default pair (`projects.default_*`), whose model/effort/options apply only when the pair is
  the project's. A step that names nothing in a project with no default pair is skipped.
  The signal row keeps the project, links and autonomy. Old backups carry the pair on the row;
  import writes it onto the steps (`signals/legacy-pair.ts`).
- **Thread**: `run` (default) makes the run's own thread **for the step's pair** on first use and
  continues it after (revived under the signal's policy) — one per pair, so two steps on two
  agents keep two conversations; `new` makes one per step; `session` names an existing
  thread, keeps its pair, and never writes into one mid-turn or in a dry run. Threads are made
  titled `<signal> · <subject>`, no parent. `signal_threads` links them to the run.
- **Prompt and data**: `prompt` is the author's; `context` is rendered inside the
  fire-payload wrapper (`signals/fire-payload.ts`) as untrusted data. Publish warns when the prompt reads `event.`/`input.`.
- **Schema**: an output schema is told to the agent and checked with one repair turn
  (`validateOutput`), exactly as a workflow step is.
- **Cap**: every turn holds the engine resource `signal:threads` (capacity
  `SIGNAL_LIVE_THREADS`, default 4); beyond it the step queues there — visible on the Resources
  tab, ordered by priority, pausable.
- **Dry run**: the thread is spawned with every write kind denied and reads allowed, no
  question asked; the agent works for real and touches nothing. A dry run that completes is what
  sets `dryRunCompleted`, and **a blanket `allow` cannot be activated or run before one**.
- **Restart**: `SignalThreads.reconcile` reads each open turn: settled from the journal when it
  ended, followed when an adopted process still runs it, failed (`server restarted`) otherwise.
- **Agent to run**: the thread gets the `signals` MCP server (`sessions.extraMcp`), keyed per
  thread (`derive("sx", sessionId)`). `emit_event` accepts only the events the step declared,
  checks the payload against the declared schema and delivers `agent.<name>` to the run;
  `plan_job` adds a job to the run's schedule (not in a dry run).

## People

`ask` (approval or form) opens a row in `signal_asks`, a notification and an Asks-tab card;
answering emits `ask.answered` to the run. **Asks are not in `/api/pending`**, which reads
`bridge.pending` and nothing else; a permission an Agent turn's thread asks for *is* there, as
any thread's is.

**Notify writes the app's one inbox, not a table of its own.** `notifications` is polymorphic
on `source` (`server/src/notifications.ts`): `thread` rows are the four session events
linked by `sessionId`; `signal` rows (Notify steps and asks) carry `level`, their own
`title`, `ref` = `{ signalId, signalName, runId, nodeId, askId?, dryRun? }` (`NotificationRef`
in `protocol.ts`) and the step's `data`. A new producer is a new `source` and `ref` arm, never
a second table. Every insert, read and clear sends the `notifications` invalidate hint, so
the bell, `/inbox` (Signals filter) and the Signals page's Inbox tab (`?source=signal`) move
without a poll. `PgStore.onNotified` is the push door (`index.ts`): **warn and error from a
live run are pushed; info and every dry run are not**, and the push carries `path` (the run)
because there is no thread to open. Retention stays the engine's
(`SIGNAL_RETENTION_NOTIFICATIONS_DAYS`) and a deleted signal takes its notices with it. The
simulator still collects notices in memory and writes nothing.

## Templates and what install asks for

A template declares what a working copy needs, and the New signal dialog asks for it at
install — nothing is left to discover after publishing. **Settings**: the template's
`settingsSchema` required fields are prompted (and checked against the schema at install);
a field whose name or title reads like a base URL is prefilled from the connected server's
URL, which the person edits to their public one. **Trigger secrets**: a template lists
`askSecrets: [triggerId, …]` for hmac webhook triggers whose secret the sender generates
(Zoom's Secret Token) or the installer invents (a GitHub webhook secret); each trigger
carries a `secretPrompt { label, hint }`, the dialog collects password fields, and install
stores each given value in `signal_trigger_state` under the mint route's rules (hmac only,
16–512 chars, no whitespace, never echoed). An empty secret field installs without one —
the Triggers tab mints it later. A template that asks for nothing installs exactly as before.

**A template may be one part of a flow.** `requires: [slug, ...]` names the templates it runs
as subflows; install adds the ones the workspace does not have yet (`templateClosure`,
transitive), on the same project, under their own slugs and default settings, and answers
them as `alongside`. **`scenarios`** are saved simulations installed with the signal
(`signal_simulations`), so its Simulate panel has them from the first open; the gallery
lists them and says what else arrives. `test/signals/template-scenarios.test.ts` runs every
shipped scenario and refuses one without a named check.

**The AI SDR pack** (`templates-sdr.ts`, category `sales`) is the worked example of both, and
of a flow split by case: *lead outreach* owns the per-lead memory and the loop (wait for the
next call time, place one call, route on the outcome), and each case is its own signal run as
a **shared-state** subflow: *place a call*, *rang, no answer*, *busy or didn't ring*,
*conversation outcome*, *line drop*, *wrong contact*, *handoff*, *demo booking*, plus
*inbound call* and *missed call*, which start on their own events. Nothing in the engine is
CRM-shaped: the CRM and the telephony are MCP servers named in settings (`settings.crmServer`,
`settings.voiceServer`), a call is a `tool` step that starts a job (`async: { idPath }`), and
every cadence is a setting.

## Subflows and whose state it is

A `subflow` step runs another signal as a child run. By default the child's state is its own
(`state: "own"`): it reads its `input` and the parent reads its result. **`state: "share"`**
is for a part of one flow drawn on its own canvas: the child starts with a copy of the
parent's state, and when it **completes** its state replaces the parent's. A failed or
cancelled child leaves the parent's state as it was. Sharing needs the parent to wait and one
child, so validation refuses it with `wait: false` or `items`.

Two expression functions exist for flows that call people: `tzOfCountry(country)` (an ISO
code, or the English or Arabic name) and `tzOfPhone(number)` (an international number, by
its dial code), each answering an IANA zone or null. They are `signals/timezones.ts`.

## Simulation and scenarios

`simulate()` runs the **real engine** on a fake clock and a memory store; only the outside is
replaced. A step type says what its outside is (`NodeTypeSpec.simulate.kind`: `tool`, `http`,
`classify`, `reply`, `event`, `person`), and unscripted it gets dummy data. The script is
per step, `script.nodes[<step id>]` (`<slug>/<step id>` for a step of a subflow):

- **`results`**: what the step's outside answers, in order. A step that **calls out** (tool,
  HTTP, AI, agent turn) takes one per call and the last repeats; a tool that starts a job
  gets a fake job id and `results` is the job's output. A step that **waits** (`wait.event`:
  the event's payload; `ask`: the outcome, or `{ outcome, values }`) takes one per wait,
  `afterMinutes` later (default 1), and the list does **not** repeat: when it runs out nobody
  answers and the wait's own timeout decides.
- **`error`**: the step fails with it (tool, AI and HTTP steps).
- **`visits`**: one entry per visit of the step, first to last; a visit past the list, or a
  `null`, runs as usual. `input: { state, last, event }` is set on the run right before the
  step runs (`state` merged key by key, the other two replaced). With `port` or `output` the
  step is **replaced**: it does not run and leaves on that port with that output. This is how
  any step's input and output are set by hand, including one with no outside at all.

Each simulated step answers what it was handed (`input`), what it left with, and `scripted`
when the scenario answered or replaced it.

**A scenario** (`signal_simulations`, `signals/scenarios.ts`) is one named run: `input`,
`overrides` (the script's `nodes`) and **`setup`**, which is everything about a run that is
not a step's script: `startAt` (a flow with calling hours or a cadence is only repeatable
with one), `subject`, `state` (a part of a larger flow tried on its own), `entry`,
`startEvent` (so the draft's event triggers decide, and `input` is unused), `maxDays` and
timed `events`. A signal has as many as it needs. `POST /api/signals/:id/simulations/:simId/run`
runs one against the draft, or against `{ definition, settings }` for the one on screen.

In the builder the Simulate panel edits all three as forms (`mawared/scenario.ts` is the pure
half, `ScenarioEditor.tsx` the forms): how the run starts, then each step's results, error
and per-visit input and output, with a JSON toggle for what a form cannot say. It needs the
server feature `signalStepScripts`, and falls back to the old JSON box without it. The
**Outline** panel (`mawared/outline.ts`, pure) is the same draft read top to bottom: each
trigger, the steps it reaches numbered in order, every branch named and indented under the
step that makes it, a loop said as "back to step N", and interrupts and handlers after.

## Webhooks

`POST /sg/<signal slug or id>/<trigger id>`, outside the bearer check like `/rt`. A trigger
authenticates by a **token** (sha-256 at rest; `Authorization: Bearer` or `?token=`) or an
**HMAC** over the raw body (`X-Signature: sha256=…` or GitHub's `X-Hub-Signature-256`; the
secret is stored because verifying needs it, and never read back). Mint, rotate and revoke on
the builder's Triggers rail (`POST|DELETE /api/signals/:id/triggers/:triggerId/secret`, shown
once). An HMAC trigger may be **given** its secret instead (`{kind: "hmac", secret}`, 16-512
chars, never echoed) for a sender that generates its own — ClickUp answers webhook creation
with the secret it signs `X-Signature` with, as bare hex, which the verifier already takes. A bad credential, an unknown signal and an unknown trigger all answer 404; a paused
signal 409; over 1 MB 413; a body failing `payloadSchema` 422.

Two sender shapes are trigger configuration, not new doors. **`signature: "timestamp-body"`**
signs `v0:{timestamp}:{raw body}` instead of the bare body — the header names are the route's
business (`x-zm-signature` + `x-zm-request-timestamp` for Zoom, whose app generates the webhook
Secret Token the trigger is *given*). And **`validationChallenge: { whenEvent, tokenField,
responseField }`** answers a sender's registration handshake — a body whose `event` is
`whenEvent` gets `{ [tokenField]: token, [responseField]: HMAC-SHA256(secret, token) }` (the
token read at the top level or inside `payload`) and starts no run, which is how Zoom's
`endpoint.url_validation` (`plainToken` → `encryptedToken`) is passed before any event flows.
Everything past the door is the definition's: subject and input expressions over `body`, and a
`script` step to parse what expressions cannot (the **Zoom Team Chat** template is the worked
example — one run per channel, body parsed in the script step, nothing Zoom-shaped in the
engine).

## The tick

`SignalService` runs its own loop (`SIGNAL_TICK_MS`, default 5000; `SIGNAL_CONCURRENCY`,
default 8): recover runs a dead process left mid-step, fire due jobs, resume due timers and
event timeouts, drive runs with unread mail, dispatch resources, expire old runs, then schedule
and poll triggers; reconcile every 5 minutes, prune every 6 hours. Started in `index.ts` after
agent adoption, stopped on shutdown **without finishing runs** — leases expire and the next
boot recovers. `SIGNALS_ENABLED=0` turns it off.

## Surfaces

- **HTTP**: `/api/signals` (CRUD, `/:id/validate|publish|status|start|simulate`,
  `/:id/simulations` (saved scenarios: list, create, `:simId` patch/delete, `:simId/run`,
  `generate` for an AI-drafted one on the builder's helper model; table `signal_simulations`,
  in backups),
  `versions/:v/restore`, `triggers/:t/run|secret`), `runs`, `runs/:id/cancel|wake|goto|jobs`,
  `jobs/pending`, `asks`, `asks/:id/answer`, `events`, `events/log`,
  `operations/:id/complete`, `resources`, `node-types`, `catalog`, (notifications: the shared `/api/notifications?source=signal`)
  `edits/apply`, `templates`, `templates/:slug/install`, `health`.
- **Harness MCP**: `signals_list|get|node_types|create|update|propose|publish|status|start|simulate|simulations|simulation_create|simulation_run|simulation_generate|simulation_update|simulation_delete|runs|run|cancel|emit|asks|answer`.
- **compat**: `signals`, `signalEvents`, `signalBuilder`, `signalStepScripts`. `/events` sends one `signals`
  invalidate hint; every client key hangs off `signalsKey`.
- **Client**: sidebar row and New tab destination "Signals"; `/signals?tab=` (Signals, Runs,
  Scheduled, Asks, Event log, Resources); `/signals/:id/settings` a signal's settings **outside
  the builder** (`components/signals/settings-page.tsx`): the same form the builder's Settings
  panel draws, from `definition.settingsSchema` through the vendored `SchemaValueEditor`, saved
  onto the draft and — one button — published as a new version so live runs pick it up. The draft
  settings and the version's are shown apart when they differ, because a run reads its version's.
  `/signals/:id` the builder, which is mawared's builder vendored
  whole in `client/src/components/signals/mawared/` (lazy-loaded): `workflows-api.ts` maps its
  calls onto `/api/signals/*` (ids are strings), `meta.ts` reads `/api/signals/meta`,
  `ui-compat.tsx` gives it the Radix-shaped Button/Popover/Menu/Tooltip/ToggleGroup API on Base
  UI, and `AssistantPanel.tsx` is the copilot as a helper conversation (`server/src/helpers/signal-copilot.ts`) drawn exactly as a thread is: `lib/helper-transcript.ts` reads its `UIMessage`s into `ThreadItem`s for the transcript's own `buildRows` → `RowView` under the reader's View options, beside the thread's status line, empty state, follow-up cards and `Composer` (with `conversation`, which hands send/stop to the helper and closes the thread-only doors); only the proposal card is its own, and the transcript draws it inline through `lib/tool-cards.ts`. The header lists the signal's conversations (`signal:<id>` scope, newest 20) to continue or delete; a fresh conversation gets its row from its first message. The builder is full-bleed and its panels are a nested dockview (`BuilderDock.tsx`) beside the canvas rather than upstream's floating sheet. Presets, groups and built-in
  reset are cut; keep the rest close to upstream so a re-sync stays a diff;
  `/signals/:id/runs/:runId` a run.
- **Copilot**: `copilot.ts` holds, in memory, which thread edits which signal, the builder's
  live draft (`PUT /api/signals/:id/copilot/draft`) and the proposals. The thread's `signals`
  server runs in copilot mode (`get_draft`, `reference`, `propose_changes`); proposals stack on
  a working copy and are applied by the person through `edits/apply`, never saved for them.
- **Backup** carries signals, their links and versions — **definitions in, live state out**:
  runs, mailbox, jobs, asks, the event log and webhook credentials do not travel.

## Replaced routines

Routines were removed; `signals/from-routine.ts` (`routineToSignal`, pure) converts one, and the
backup import uses it for an old bundle's `routines`. Each routine field became:

| Routine | Signal |
| --- | --- |
| `id` | slug `routine-<id prefix>`; subject `routine:<id>` |
| `name`, `description` | the same; `name` is also the `agent.run` title |
| `enabled` | status `active`, else `paused` |
| `projectId`, `autonomy`, `dryRunCompleted`, links | the signal row's, unchanged |
| `body.kind: "prompt"` | an `agent.run` step's `prompt` (`context` = `input.text`) |
| `body.kind: "workflow"` | **not converted** — the routine is skipped |
| `output` | the step's `schema` |
| `runsIn: "session"` + `sessionId` (+ `worktree`) | `thread: "session"` on that id |
| `continueThread` | `thread: "session"` on the newest run's thread (one fixed thread, not each run's own) |
| `overlap: "queue"` | `resource.acquire`/`release` on `routine:<id>`, triggers `onExisting: parallel`; `skip` stays skip |
| `catchup` | the cron trigger's `catchup` |
| `ephemeral` | dropped (the signal is listed) |
| trigger `schedule` cron/tz | a `schedule` trigger; `intervalMs` rounds to whole minutes; one-off `atMs` is dropped; `gitChangedSince` is dropped |
| trigger `git` branch/paths | an event trigger on `git.head_moved`, `when` on `projectId`, `branch` and `globAny(event.paths, …)` |
| trigger `api` | a webhook trigger; the token must be minted again |
| trigger `manual` | a `manual` trigger (one is always added) |
| a disabled trigger | dropped |
| `onFinish` `push` / `knowledge` / `task` / `signal` | `notify` (`push: true`) / `knowledge.add` / `task.create` / `emit`, in order, after every settled turn, each `onError: continue` |
| `onFinish` `routine` (chain) | dropped |

Every dropped or approximated field is listed in the conversion's `unsupported`.

## Tests

`pnpm test:signal-core|engine|nodes|triggers|time|store` (MemoryStore; the script step is `test/signals/script.test.ts` in `nodes`),
`test:signal-pg` (store contract, concurrency, kill-and-restart on the scratch database),
`test:signal-routes` (the HTTP surface and the webhook door). All in `pnpm test`. The simulator's
step scripts are `test/signals/simulate-steps.test.ts` (in `engine`) and every shipped template
scenario is `test/signals/template-scenarios.test.ts` (in `nodes`). Client: `pnpm
test:signal-scenario` and `test:signal-outline` (the pure halves of the Simulate and Outline
panels; the first also reads the server's step files, so a simulate kind the form cannot
script fails it).
