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
| `server/src/signals/walk.ts`, `fromRun.ts`, `simLive.ts` | A walk saved as a scenario, a real run saved as one, and a walk's effects run for real (`LiveRuns`, on `SignalService.live`) |
| `server/src/routes/signals.ts` | `/api/signals/*` and the `/sg` webhook door |
| `deprecated/client/src/components/signals/` | The page (six tabs), the vendored builder (`mawared/`), the run page; `lib/queries/signals.ts` is the query family |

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

## What any step carries beside its config

- **A failure is a throw or an error-kind port** (an HTTP 5xx, a tool's error port). `retry`
  runs first (`on: ["throw", "errorPort"]`), and the counter is reset once the step moves on,
  either way, so a step a loop comes back to gets its retries again. Then `onError` decides:
  `fail` (default; a throw ends the run, an error port is followed as wired), `continue` (the
  `error` port), or `ignore` (the step's first non-error port, with `{ error, failed: true }`
  as its output; validation refuses it on a step that has no such port).
- **`continue` and `ignore` raise `step.error` to the run's own handlers**, inline, before the
  run moves on: `{ node: { id, name, type }, error, ignored, info }`, where `info` is the
  step's `errorInfo` resolved in the run's scope plus `error`. It is **run-local**: never
  delivered to another run, and `step.` is a reserved prefix, so nothing outside can raise it.
  One handler can report every failure the flow chose to live with.
- **`assign`** is a list of `set` ops applied when the step **completes** (its next port, or
  an End), never when it failed or parks: a subflow that waits assigns when the child is done.
  Its expressions also see `output` / `last` (this step's output) and `port`. It works in
  handler and on-failure steps, and the timeline's `node.done` names the paths it wrote. The
  ops are `signals/stateOps.ts`, the same module the `set` step runs.
- **An End step may name an `outcome`**; the run keeps it (`context.outcome`, and on the
  `completed` timeline row), and a parent's subflow routes on it.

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
  titled `<signal> · <subject>`, no parent. `signal_threads` links them to the run. They are
  born **open**, like any other; a thread a person closes stays closed, as the signal's later
  turns pass `keepClosed` (`docs/thread-tags.md`). A turn in an existing thread (`session`)
  reopens it if it was closed.
- **Prompt and data**: `prompt` is the author's; `context` is rendered inside the
  fire-payload wrapper (`signals/fire-payload.ts`) as untrusted data. Publish warns when the prompt reads `event.`/`input.`.
- **Schema**: an output schema is told to the agent and checked with one repair turn
  (`validateOutput`), exactly as a workflow step is.
- **Cap**: every turn holds the engine resource `signal:threads` (capacity
  `SIGNAL_LIVE_THREADS`, default 4); beyond it the step queues there — visible on the Resources
  tab, ordered by priority, pausable.
- **Unattended**: a signal is started by a schedule, a webhook or an event and has no reader, so
  an `ask` stance is not one it can honour — `signalPolicy` (`autonomy.ts`) resolves the row's
  policy for every turn: `ask` becomes `allow`, an elicitation `ask` becomes `decline` (the
  answer that lets the turn carry on), and a per-kind `deny` the author set stays a deny. It is
  the harness's answer at `AcpBridge.park`, so it holds for every runtime. A `session` turn
  borrows a thread's policy for the turn and restores it when the turn settles — and takes no
  run deadline with it — while a thread the signal made keeps it; a turn re-adopted after a
  restart (`reconcile`) gets the policy back the same way, because `Session.autonomy` is in
  memory only.
- **Dry run**: the thread is spawned with every write kind denied and reads allowed, no
  question asked; the agent works for real and touches nothing. A dry run that completes is what
  sets `dryRunCompleted`, and **a blanket `allow` cannot be activated or run before one**.
- **Restart**: `SignalThreads.reconcile` reads each open turn: settled from the journal when it
  ended, followed when an adopted process still runs it, failed (`server restarted`) otherwise.
- **Agent to run**: the thread gets the `signals` MCP server (`sessions.extraMcp`), keyed per
  thread (`derive("sx", sessionId)`). `emit_event` accepts only the events the step declared,
  checks the payload against the declared schema and delivers `agent.<name>` to the run;
  `plan_job` adds a job to the run's schedule (not in a dry run).

## Reports

`report.write` (`notifications.ts` `addOrUpdateReport`) writes **one durable inbox row per
report key** into `notifications` under `source: "report"`, `kind: "report"`, addressed by
`ref.reportKey` and carrying its document in `data` (`{ schema?, view?, rows?, version?, ... }`).
The partial unique index `notifications_report_key` on `(ref->>'reportKey') where source = 'report'`
is what the upsert conflicts on, so a scheduled signal rewrites one dashboard rather than leaving
a stack of snapshots; a report row is born `read: true` (a place you visit, not a badge), and
**retention and the inbox's clear leave it alone** (`clearNotifications` and the signal prune
both exclude `source = 'report'`). `/reports/<key>` draws `data.view` through the lazy OpenUI
renderer with `rows = [...]` (the document's own rows) prepended as a statement, and falls back
to the raw document when there is no view. The "GitHub issues report" template
(`github-issues-report`) is the worked example: schedule trigger → `http` GET of open issues →
`script` shaping the rows → `report.write`.

## People

`ask` (approval or form) opens a row in `signal_asks`, a notification and an Asks-tab card. The
notification is always pushed and fills a locked Android phone's screen, as a thread's permission does
(not in a dry run) unless the step's `fullScreen` is false, which leaves an ordinary push; a tap opens the Asks tab, where it is answered;
an absent `fullScreen` is on, which the field's `default` tells the builder;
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
because there is no thread to open. A Notify step with `push` is pushed at info too, and one with
`fullScreen` always is, with `urgent: "1"` in its data: the Android app then fills a locked phone's
screen with it (`Notice.java`, `docs/pwa-and-notifications.md`); every other device shows it as usual.
Deleting a signal deletes its notices, so a signal that ends itself after telling somebody is set to
`draining`, not deleted and not `paused`, which would hold its run before the step. **Opening a notice shows the message, not the run**: the
React client routes a signal notice to `/notifications/:id` (`notice-page.tsx`), its title and its
body drawn, with View run beside it; `sw.ts` maps a push to the same page from its
`notificationId`, `client-rust` does the same (`signals/notice.rs`, `Notice.java`), and `path` stays the run for a client without that page. Retention stays the engine's
(`SIGNAL_RETENTION_NOTIFICATIONS_DAYS`) and a deleted signal takes its notices with it. The
simulator still collects notices in memory and writes nothing.

## Templates and what install asks for

**Templates use the builder's newer parts.** Every template of seven steps or more is drawn in
sections (`templates-sections.ts`, keyed by slug and merged after the failure step is added, so
the graphs stay as written): the 23 larger ones read as a few named parts, each step in exactly
one, and `template-sections.test.ts` requires it of any template that grows to seven. Where a flow
is a table it is a `decision` step: `sdr-line-drop` (how far the call got x how the callback
ended), `sdr-inbound-call` (caller x what they asked for x owner free x demo booked x asked about
the system, which replaced five steps) and `social-daily-post` (platform x lane on, which replaced
four). The scenarios pin the SDR ones; the daily post's lanes have their own test. Installing
copies the definition, so a signal installed earlier keeps the graph it was installed with; there
is no sync from the template to an installed copy.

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
parent's state, and when it **completes** the top-level keys it changed (set or removed,
against that copy, which the wait keeps as `data.base`) are applied to the parent's. **Never a
replace**: the parent's own handlers still run while it waits, and a key one of them wrote
survives. A failed or cancelled child changes nothing. A run parked before the copy was kept
has no `base` and is replaced, as it was then. Sharing needs the parent to wait and one child,
so validation refuses it with `wait: false` or `items`.

**Outcomes**: with `outcomes: ["call_again", "closed"]` the step has one port per name and
continues on the one the child's End step named; any other outcome, or none, takes `error`.
`return` ends the parent on some outcomes instead: a list keeps the name, a map renames it
(`{ "booked": "handed_off" }`), and the parent completes with the child's result as its output,
after shared state is merged and the step's `assign` applied. A returned outcome is not a
port, an outcome may not be in both, and both need the one child waited for. With neither, the
ports are `out` and `error`, as before.

## Cadences, counters and picks

- **A cadence item** may carry a `label` (returned as the attempt's name) and `when.day`: a
  slot rule on that day counted from the first attempt, so a late attempt does not push the
  days after it. Used slots are kept per local day (14 days), so `slot: "unused"` rotates
  within each day on its own.
- **A stop rule** (`stop: { total, distinctDays }`, every given number reached) sends
  `cadence.record` out of its `stop` port, ahead of `exhausted`. It compares *counted*
  attempts, `total - discounted`. **`cadence.adjust`** discounts attempts that should not count
  (a fault on our side) or adds to the total, without recording one; `seed: { total }` on
  `cadence.record` starts a new or reset cursor from a count another system keeps.
- **`counter`** takes a `period` (`hour`/`day`/`month`, local to `tz`), stored as
  `<key>:<period>` with `resetAt` in the output; a `limit` makes add-unless-capped one atomic
  step with a `limit` port; `keys` reads several at once (`{ values, total }`).
- **`select`** takes `exclude` (ids never picked) and `tiers`: tried in order, a tier's
  `when` and `filter` narrow the list, the first with a candidate picks with its own or the
  step's strategy, only its counter moves, and the output says `tier` and adds its `output`.

## Decision tables

**`decision`** (`nodes/decision.ts`, flow) is a table written as one step: `inputs` are named
expressions (`[{ id, label?, value }]`), each worked out once; `rules` are rows
(`[{ label?, when: { <inputId>: cell }, port, output? }]`). A cell is a value (equal as JSON), a
list (any of), `*` / `-` / empty or missing (anything), or `=expression` over `value` (that
input) and the run's scope. **The first row whose cells all match wins** and its `port` is
taken; none takes `default`. The output is the row's `output` (expressions also see `inputs`)
plus `rule` (its label, else `row N`), `row` (its number) and `inputs`, so the trace says why;
a row's own output may not use those three names (publish refuses it). A row may not lead to
`error`; rows may share a port, which is drawn once. It never waits, so it is handler-safe, and
it has no outside effect, so it has no simulate kind: a scenario can still pin its port and
output like any step. The canvas draws the rows on the card (`node-meta.ts` `ruleRows`, at most
eight lines then "+N more rows"), the step's sentence says it ("Decides on ... first match
wins") and the simulator says which row matched. The inspector draws it as a grid
(`mawared/DecisionTable.tsx`, pure half `decision-table.ts`): a column per input (its heading,
id and expression in a popover), a row per rule with its name, one cell per input, the port it
goes to and its optional output, and arrows to reorder rows, which is the table's priority. A
cell is one line of text: empty is any value, `pass` that value, `a, b` any of, `=value >= 15`
an expression, `"5"` the text rather than the number, JSON for what the rest cannot say; it is
shown back in the same form (a list of one as `["a"]`, so it never reads as a value).
Renaming an input moves its cells with it. The grid owns both `inputs` and `rules`; the plain
`rules` field is not listed beside it.

Two expression functions exist for flows that call people: `tzOfCountry(country)` (an ISO
code, or the English or Arabic name) and `tzOfPhone(number)` (an international number, by
its dial code), each answering an IANA zone or null. They are `signals/timezones.ts`.

## Sections and the State panel

**`definition.sections`** (`[{ id, title, description?, color? }]`) and a step's **`section`**
are names the builder gives parts of a signal. **The runtime ignores both.** Publish warns on a
step naming a section the signal does not have and refuses a duplicate or empty section id; the
copilot reads and sets them (`set_options { sections }`, `section` on `add_node` / `update_node`).
In the builder (`mawared/structure.ts`, pure): a step wears its section as a chip beside its kind;
the canvas draws a titled dashed frame behind each section's steps, **only where it can do so
honestly** (a frame that would run into another section's, or hold a step that is not its own, is
left out, as is one with no laid-out step); a frame's title or the canvas's **Sections** menu
puts one section in focus (its cards and the trigger and interrupt cards leading into them stay
lit, the rest and their links recede, `spotlight` on the canvas). The tidy layout lays sections
out as consecutive ELK partitions in the order of `sections`. Sections are edited in the
Settings panel (add, rename, recolour, reorder, delete; deleting keeps the steps, ungrouped) and a
step is placed from its inspector. The **Outline** panel groups under the same sections when a signal has any: what starts it, each
section in order with its step count and a **Focus** button (the canvas's own focus), the steps in
none, then the events (`outline.ts` `groupOutline`). The numbers are still the flow's, so a section
reads 2, 3, 7 when the flow leaves and comes back; each branch, stop and jump stays under the step
that makes it. Both editors need the server feature `signalSections`, since
an older server drops `sections` on save; a definition that has them is drawn either way.

The **State** panel lists every state key the draft uses, with the steps that write it (`set`
ops, any step's `assign`, cadence cursors under `cadences.<key>`) and the steps that read it
(`state.<path>` in a step's config, `assign` or `errorInfo`, a handler's or interrupt's `when`,
on-failure steps). Picking a key spotlights those steps on the canvas; a key nothing writes says
so, and a step that runs another signal with shared state is named, because that child may write
any key. It is a reading of text, so a `state.x` inside prose counts as a read.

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

**An expectation** (`setup.expect`, `scenarioExpectSchema`) says what must come out of a run, so a
scenario is a check as well as an example. It is strict (an unknown key is a 400) and inside `setup`,
which is one jsonb column, so it needs no migration. `checkScenario` turns it into one check per
statement (`{ label, ok, expected, actual }`) and the run route answers them beside the run as
`checks`. It can say `status`, `outcome`, `result`, `response` (the answer to a trigger), `state`
(dotted paths), `visits` / `skips` (step ids, `slug/id` for another signal's), `ended` (local time),
`order` (every tool call, in full) and `tools`: per tool, `count`, `at` (local times, in full), `args`
of the nth call and `calls` (a matcher per call, in full), narrowed first by `where`. A matcher is a
value (equal), an object (a subset), a list (item by item and in full), `"*"` (any value that is set)
or one of `$in`, `$match`, `$equals`, `$keys`, `$absent`, `$local` and `$same` (equal to another value
of the run, `tools.<tool>.<n>.args.<key>`). The shipped SDR scenarios carry theirs
(`templates-sdr-expect.ts`, merged by `withExpect`), and `template-scenarios.test.ts` runs every one
through `checkScenario`; what a statement cannot say, such as the ghosted run's day sequence and slot
rotation, stays in that test as a rule. The panel does not edit expectations yet (it keeps them
through an edit); feature `signalScenarioChecks`.

**A walk** drives a simulation by hand (`SimulationInput.drive: { answers, steps?, skipSteps? }`,
`POST /api/signals/:id/simulate` with `drive`). Every outside effect takes the next answer, and the
run **halts at the first one with none** and answers it as `question: { index, kind, at, instanceId,
signal, nodeId, nodeName, nodeType, visit, request, diverged? }`, where `request` is the exact input
the effect got: `tool` `{ server, tool, args }`, `http` / `ai` / `classify` their input, `reply` the
`StartAgentTurnInput`, and the waits `event` (a Wait for event), `person` (an Ask) and `operation`
(a tool step's job) `{ event, key, timeoutAt }`. Halting is a never-settling promise from the
adapter (or the step) raced against the run loop; the abandoned chain is cut off from the answer.
With `steps` every step entry (not a resume, not a retry of the same visit) is a `step` question,
`request` = `{ visit, config, last, event, state, scripted? }` (`config` resolved as `node.start`
records it, `error` when it does not resolve), answered with a `visits` entry (`{}` runs it as it is,
`input` sets what it reads, `port`/`output` pin it) applied exactly as `visits` are; an `error` fails
the step. `skipSteps` answers step questions past the given answers with `{}`, recorded. A wait's
answer is its payload (an outcome or `{ outcome, values }` for a person, the job's output for an
operation), delivered a minute later as a scripted result is, or `{ "timeout": true }` (that key
alone) to leave it to its timeout; an event or a person cannot fail, an operation's `error` fails
the job. The run's `answers` come back with `visit`, `at` and `on` (waits) filled in: send them
back with the next one to go on, drop the last to undo. An answer whose kind, step or signal does
not fit the question at its index is `diverged` and it and the rest are dropped. Driven, the
script's answers are ignored; its per-visit `visits` and the timed `events` (setup) still apply, so
`/simulate` also takes `scenario: { input, setup, overrides }` to start a walk like a saved
scenario (and answers `checks` once a scenario run ends).

`POST /api/signals/:id/simulate/save-walk` (`walk.ts`, `scenarioFromWalk`) replays a walk to read
each answer's visit and time (409 when it no longer fits the draft), maps it onto the format (step
answers are `visits[visit-1]`, null where nothing was set, trailing nulls dropped; effect and wait
answers are `results` in order, so a timed-out wait is the end of the list; an effect error is
`error` only when every answer of the step failed, since `error` is whole-step), saves it, runs it
as a scenario and answers `{ simulation, notes, checks, reproduces }`, `reproduces` comparing
`runPath` (`key:kind:port` per step; a walk that stopped at a question is a prefix). With `expect`
a walk that ended adds `setup.expect: { status, outcome?, visits }`. What the format cannot say
(a step failed by hand, a timed-out wait followed by a delivered one, a mixed failure) is a note.

`POST /api/signals/:id/simulate/live { kind, request, allowWrites? }` (`simLive.ts`, `LiveRuns`) runs the
effect a walk stopped at **for real** on the server's own adapters (`tool`, `http`, `classify`, `ai`,
`reply`) as a job (202 `{ job }`; `GET` / `DELETE …/live/:jobId` read and cancel it; in memory for an hour
after it ends), whose `value` is shaped as that kind's answer. An agent turn runs as a **dry run** in
a thread of its own under the signal's dry-run policy; a step that continues an existing thread
(`thread: "session"`) cannot be dry, says so in the job's `detail` and runs only with `allowWrites`.
A tool call and a non-GET HTTP request may write, so they too run only with `allowWrites` (the builder
sends it after its confirm). A live turn carries `simulation: true`, so its dry run never sets the signal's
`dryRunCompleted` (one tried step does not lift the blanket-`allow` gate).
Its completion is the job's: the service keeps it from the runtime by its `simlive_<job>` run id.
`POST /api/signals/:id/simulate/suggest { target: "input" | "event" | "answer", brief, question?, steps? }`
asks the builder's helper model (helper `simulation-answer`) for the start input, the start
event's payload or the answer to a question, with the answer's shape per kind, and answers
`{ value, reason }` or `{ error, reason }`.

**A real run becomes a scenario** (`POST /api/signals/runs/:runId/scenario { name, description?, expect }`,
`fromRun.ts`): the run and every run below it are read with their versions and timelines; each
visit of a step whose type calls out (simulate kind `tool`, `http`, `classify`, `reply`) is pinned to
the port and output it really gave (an output the timeline cut to a preview is pinned only from the
run's last output of that step, else a note), a step that failed on every visit gets that `error`,
a step that parked on an event and resumed gives what it resumed with as `results`, and the run
starts from its `started` entry (entry, subject, input), whose `event` (recorded since this, because a
later wait overwrites `context.event`) is pinned as the entry step's `visits[0].input.event`. Only
the first run of each signal below it is kept. It is saved, replayed on the version and settings
the run ran, and answers `{ simulation, notes, checks, reproduces }` (`comparablePath`: waits and
retries dropped, since a pinned step does neither). Features `signalSimulationWalk` and
`signalScenarioFromRun`.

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
  `/:id/simulate/save-walk`, `/:id/simulate/live` (+ `GET|DELETE …/live/:jobId`), `/:id/simulate/suggest`,
  `/:id/simulations` (saved scenarios: list, create, `:simId` patch/delete, `:simId/run`,
  `generate` for an AI-drafted one on the builder's helper model; table `signal_simulations`,
  in backups),
  `versions/:v/restore`, `triggers/:t/run|secret`), `runs`, `runs/:id/cancel|wake|goto|jobs|scenario`,
  `jobs/pending`, `asks`, `asks/:id/answer`, `events`, `events/log`,
  `operations/:id/complete`, `resources`, `node-types`, `catalog`, (notifications: the shared `/api/notifications?source=signal`)
  `edits/apply`, `templates`, `templates/:slug/install`, `health`.
- **Harness MCP**: `signals_list|get|node_types|create|update|propose|publish|status|delete|start|simulate|simulations|simulation_create|simulation_run|simulation_generate|simulation_update|simulation_delete|runs|run|cancel|emit|asks|answer`.
- **compat**: `signals`, `signalEvents`, `signalBuilder`, `signalStepScripts`, `signalSections`, `signalScenarioChecks`, `signalSimulationWalk`, `signalScenarioFromRun`, `signalSimulationRuns` (a simulation run kept on `save`, listed and reopened from the Runs panel as a flagged simulation; newest 30 per signal). `/events` sends one `signals`
  invalidate hint; every client key hangs off `signalsKey`.
- **Client**: sidebar row and New tab destination "Signals"; `/signals?tab=` (Signals, Runs,
  Scheduled, Asks, Event log, Resources); `/signals/:id/settings` a signal's settings **outside
  the builder** (`components/signals/settings-page.tsx`): the same form the builder's Settings
  panel draws, from `definition.settingsSchema` through the vendored `SchemaValueEditor`, saved
  onto the draft and — one button — published as a new version so live runs pick it up. The draft
  settings and the version's are shown apart when they differ, because a run reads its version's.
  `/signals/:id` the builder, which is mawared's builder vendored
  whole in `deprecated/client/src/components/signals/mawared/` (lazy-loaded): `workflows-api.ts` maps its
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
| `onFinish` `push` / `knowledge` / `task` / `signal` | `notify` (`push: true`) / `knowledge.add` / `task.create` / `emit`, in order, after every settled turn, each `onError: ignore` (a failed one is reported to `step.error` and the next still runs; the last no longer fails the run) |
| `onFinish` `routine` (chain) | dropped |

Every dropped or approximated field is listed in the conversion's `unsupported`.

## Tests

`pnpm test:signal-core|engine|nodes|triggers|time|store` (MemoryStore; the script step is `test/signals/script.test.ts` in `nodes`),
`test:signal-pg` (store contract, concurrency, kill-and-restart on the scratch database),
`test:signal-routes` (the HTTP surface and the webhook door). All in `pnpm test`. The simulator's
step scripts are `test/signals/simulate-steps.test.ts` (in `engine`), walks, saved walks and live jobs `walk.test.ts`, a real run made into a scenario `from-run.test.ts` (both in `engine`), the step policy, outcomes and
shared-state merge are `test/signals/stepPolicy.test.ts` (in `engine`), cadence rules are
`test/signals/cadenceRules.test.ts` (in `time`), counter and select are
`test/signals/selectCounter.test.ts` (in `nodes`), the decision table and sections are
`test/signals/decision.test.ts`, `sections.test.ts`, `scenario-checks.test.ts` and `template-sections.test.ts` (in `nodes`), and every shipped template
scenario is `test/signals/template-scenarios.test.ts` (in `nodes`). Client: `pnpm
test:signal-scenario`, `test:signal-outline` and `test:signal-structure` and `test:signal-decision-table` (the pure halves of the
Simulate and Outline panels, of sections, state usage and the decision card, and of the decision grid; the first also reads the server's step files, so a simulate kind the form cannot
script fails it).
