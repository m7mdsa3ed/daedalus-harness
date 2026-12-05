# Signals: events about subjects, triaged, routed to automation runs

_Status: plan, nothing built. First sources: **GitHub** and **Gmail**. Signals are a trigger kind of
Automations (`docs/plans/automations.md`, `server/src/routines.ts`) and use the decision lane
(`docs/plans/persona-decision.md`, `server/src/decide.ts`). The routing model is taken from the
mawared workflow engine (`social-live-agent/ai-agent-server/src/workflows/`, `docs/workflow-engine.md`
there): events about a subject, trigger priority, `onExisting`, interrupts. Read all three first._

## Why

Every flow in the harness starts with a person: a thread waits for a prompt, an automation waits for a
clock, a webhook call or a commit. Most of a working day arrives some other way: a PR that needs a
review, a bug that needs fixing, an email that needs a reply or nothing. Today someone has to notice
each one, decide whether it matters, and type it into a thread.

A **signal** is one such event, normalized: a name, the **subject** it is about, and what happened.
The feature watches sources, stores each event once, triages it cheaply, and routes it. Routing can
start an automation run for the subject, hand the signal to the run already working on that
subject, or cancel that run. That way the agent starts from an event, keeps up as the subject
changes, and stops when the work no longer exists.

## The rules that shape everything

1. **Triage is cheap and ends nothing; acting is expensive and leaves the machine.** Nothing spends
   an agent run before **dedup -> triage -> rule match** has passed. Anything that writes to the
   outside world (sends a mail, comments on a PR, merges) is `ask` by default and parks in
   `/api/pending`. A rule can be widened to `allow` only after one completed dry run
   (`dryRunCompleted`), as any automation can.
2. **One subject, one run at a time, unless a rule says otherwise.** A PR with three new commits is
   one review that hears about the commits, not three reviews. Each rule says what a signal does to
   a run already going for its subject (`onExisting`).
3. **A signal is never dropped silently.** Every signal ends in a state with a reason in words: which
   runs it started, reached or cancelled, or why it did none of those.

## The shape

```
Source --poll/webhook--> Signal store --dedup--> Triage --> Route (per subject, serialized)
 (GitHub, Gmail)         (signals)               (decide.ts)    |
                                                                1. cancel: cancelOn of every rule
                                                                2. match: first rule by priority
                                                                     no live run   -> start a run
                                                                     live run      -> onExisting:
                                                                       skip | signal | restart | parallel
                                                                3. no rule: ignore or notify
```

**A signal is a new trigger kind, not a fourth flow.** A run is still an automation run with that
automation's autonomy, `onFinish`, caps and history. What signals add to Automations is the
**subject**: a run started by a signal belongs to its subject (`routine_runs.subject_key`), so later
signals about the same subject can find it.

## What we take from mawared, and what we leave

The mawared engine (pulled at `575cb76`) routes every inbound customer message and call through
`WorkflowRuntime.emit`. Its model fits ours closely. Its code does not: it is a graph runtime with an
expression language, and the harness already has one program model (`server/src/workflows/`).

| Mawared | Here |
| --- | --- |
| `EngineEvent {name, key, subject, payload}` | a `signals` row: `name`, `subject_key`, the extracted fields |
| `event_log` with `delivered` / `started` / `error` | the `signals` row itself: `started`, `delivered`, `cancelled`, `state`, `reason` |
| poll trigger: MCP tool + `items` expression | `signal_sources` + `extract` paths, plus a cursor and dedup mawared lacks |
| `ai.classify` on SystemOne (choice with a description per option, score) | triage on `decide()`, labels carry descriptions |
| trigger `priority`, higher first, deterministic order | the same, on `routine_triggers.priority` |
| `onExisting: skip / signal / restart / parallel` | the same four, per rule, per subject |
| mailbox for an instance busy when its event arrives | the run's mailbox: prompt bodies read it between turns, workflow bodies through `waitFor` |
| interrupts `cancel` / `goto` | `cancelOn`, cancel only |
| `signalMissing` -> `subject.missing` | the same, for snapshot sources only |
| per-subject start lock (`KeyedMutex`) | a per-subject chain in the router, held until the run is registered |
| `requireHandler` -> `unhandled` error | no handler is a normal outcome: `ignored` or `notified` |

Left out, deliberately:

- **No expression language.** Rules use plain filters (`match`); anything cleverer is the routine's
  prompt or its workflow body.
- **No `goto`.** A run is an agent turn or a workflow script, not a graph with nodes to jump to. A
  workflow that wants to react to an event mid-run does it with `waitFor`.
- **Delivery only through a rule.** Mawared resumes any instance waiting for an event by subject,
  whatever started it. Here a signal reaches a live run only through a rule with
  `onExisting: "signal"`. One explicit path is easier to read on the feed than an implicit second one.
- **Every match is exclusive.** In mawared only `sync` triggers claim an event, and every non-sync
  trigger runs (`runtime.ts` `deliver`, asserted by `claims.test.ts`). That is how two workflows on
  `message.received` would both reply to one customer. Here the first matching rule wins; a rule that
  wants a second effect chains (`onFinish: routine`).
- **No cross-source subject linking** (mawared's `subject.link`). Subject keys are namespaced per
  vendor. Two sources share a subject only on purpose: a GitHub webhook source (phase 5) writes the
  same `github:pr:...` key as the poll preset, so a `pull_request.closed` delivery cancels the run a
  poll started.

Mawared bugs found in review, and the rule each one becomes here:

- An unlocked `cancel()` can be overwritten by the runner's next save, so an opt-out is lost. Here a
  run's state is one in-memory `RunState` with one writer (`close`). Cancel is synchronous, and
  deciding whether to deliver or close happens with no `await` in between (see "Delivery").
- A `goto` interrupt on a busy instance returns early and is still logged as delivered. Here a
  delivery that did not land is recorded as `skipped` with the reason, never as `delivered`.
- Poll triggers start a new run for an item whose previous run ended, on every poll. Here dedup on
  `(source, external id, revision)` means an unchanged item never signals twice.
- Poll and schedule starts skip the subject lock. Here every signal-started run goes through the one
  router, under the subject chain.

## Reused, not rebuilt

| Need | Reuse | Note |
| --- | --- | --- |
| Run the work | `RoutineEngine.fire(routineId, {source, text, triggerId})` | `FIRE_RATE`, `MAX_LIVE_ROUTINE_RUNS`, quota floor, skip reasons unchanged |
| Hand the event to the agent | `FIRE_PAYLOAD_OPEN`/`_CLOSE` wrapper | signal text is untrusted, always |
| Feed a workflow run | `WorkflowEngine.signal(parentId, runId, name, value)` and the script's `waitFor` | buffered while nobody waits, capped at `SIGNAL_BUFFER_CAP` |
| Stop a run | `RoutineEngine.cancelForRun` | gains a status and a promise of the close |
| Approve outward actions | `autonomy.ts` + `AcpBridge.park` -> `/api/pending` | "draft then approve" is a policy, not code |
| After the run | `routine-actions.ts` `onFinish` | push, task card, knowledge, chain |
| Call a source | `invokeMcp(id, def, {kind:"tool", name, args})` in `mcp-check.ts` | pooled client, timeout, OAuth via the MCP shim |
| Check a source's tools | `mcpCatalogFor` in `mcp-check.ts` | `needsTools` against the server's listing |
| Classify | `decide()` + `sideTarget("decision", {})`, floor through `judgeChoice` (`classify/judge.ts`) | same shape as `classify/pipeline.ts` |
| Clock | the 15s sweep in `scheduler.ts` | one more query, not a second timer |
| Token door for webhooks | `/rt/<key>/...` + hashed per-trigger secret | copied, not shared |
| Live UI hints | `/events` `invalidate` | never data |

## Data model

Edit `server/src/db/schema.ts`, back up, `pnpm db:push` (push takes no backup).

**`signal_sources`**: where events come from.

| Column | Type | Meaning |
| --- | --- | --- |
| `id`, `name`, `enabled` | text, text, bool | |
| `preset` | text | `github-review-requests`, `github-assigned-issues`, `gmail-inbox`, or `custom` (see Presets) |
| `mode` | `poll` \| `webhook` | webhook is phase 5 |
| `shape` | `incremental` \| `snapshot` | incremental: a cursor and only what changed since it. Snapshot: the full current list every poll, which is what makes `subject.missing` possible |
| `mcpServerId` | text, FK `mcp_servers` cascade | the library row the poll calls |
| `tool`, `args` | text, jsonb | the call; incremental `args` may hold `{{since}}` and `{{cursor}}` |
| `extract` | jsonb | `{items, id, revision?, subject, title, body?, sender?, url?, at?, total?}`: dotted paths into the result; `subject` is a template over the item (`github:pr:{{repository.full_name}}#{{number}}`) |
| `names` | jsonb `{new, revised}` | the event name for an item seen for the first time and for a new revision of a known one (`github.pr.review_requested`, `github.pr.updated`). Names match `/^[\w.-]{1,80}$/`, the `waitFor` name rule |
| `labels` | jsonb `{id, description}[]` | the closed label set triage picks from; the descriptions are the decision model's criteria |
| `ignoreLabels` | jsonb `string[]` | labels that end an unrouted signal as `ignored` rather than `notified` |
| `intervalMs`, `nextPollAt` | bigint | min 60s; `nextPollAt` indexed, the sweep asks it |
| `cursor` | text | incremental only: last high-water mark |
| `present` | jsonb `string[]` | snapshot only: subject keys of the last complete poll, capped at 1000 |
| `failures`, `lastError`, `lastPolledAt` | int, text, bigint | 5 consecutive failures disable the source and say so |
| `secretHash`, `secretCreatedAt` | text, bigint | webhook mode only, as `routine_triggers` holds them |
| `createdAt`, `updatedAt` | bigint | |

**`signals`**: one row per distinct event. This is the event log.

| Column | Type | Meaning |
| --- | --- | --- |
| `id` | text | |
| `sourceId` | text, FK cascade | |
| `name` | text | the event name (`names.new`, `names.revised`, or `subject.missing`) |
| `subjectKey` | text | what the event is about; a Gmail message's subject is its thread, a PR's is the PR |
| `externalId`, `revision` | text, text | **unique `(source_id, external_id, revision)`** is the dedup; a re-poll of the same state inserts nothing |
| `title`, `body`, `sender`, `url` | text | `body` capped at 8 KB |
| `raw` | jsonb | the extracted item, capped; for the run payload and debugging |
| `at`, `receivedAt` | bigint | provider clock, our clock |
| `label`, `labelP`, `urgency` | text, real, real | triage; null label = untriaged or unsure |
| `labelOverride` | text | a person's correction; wins over `label`, and is the example set for later tuning |
| `state` | `new` \| `ignored` \| `notified` \| `routed` \| `skipped` \| `failed` | `routed` = it started, reached or cancelled at least one run |
| `reason` | text | why, in words ("started a run of PR review", "a run for this PR is going (skip)", "no decision lane configured") |
| `started`, `delivered`, `cancelled` | jsonb `string[]` | the `routine_runs` ids it touched, as mawared's event log keeps `started`/`delivered` |
| `inboxState` | `unread` \| `read` \| `archived` | |

Index `(source_id, received_at)`, `(state, inbox_state)`, `(subject_key, received_at)`.

**`routine_triggers`**: add `kind = "signal"` (`RoutineTriggerKind`, the column enum) and its columns:

- `signalSourceIds` jsonb `string[]` (empty = any source)
- `signalNames` jsonb `string[]` (empty = any name except `subject.missing`, which must be named)
- `signalLabels` jsonb `string[]` (empty = any label)
- `minUrgency` real, null = any
- `match` jsonb: plain field filters `{sender?: string[], titleIncludes?: string[]}`, applied
  *before* triage so a rule can skip the decision call entirely
- `priority` integer, default 0, **higher first**; ties by routine `createdAt`, then trigger
  `createdAt`, so the order never depends on what a query happened to return
- `onExisting` `skip` \| `signal` \| `restart` \| `parallel`, default `skip`
- `cancelOn` jsonb `{names?: string[], labels?: string[]}`: a signal for the same subject with one
  of these names or labels cancels the live runs **this trigger** started for that subject

**`routine_runs`**:

- `source` enum += `"signal"`
- `signalId` text, nullable, not an FK (for the same reason `trigger_id` is not one)
- `subjectKey` text, nullable; index `(routine_id, subject_key)`
- `status` enum += `"cancelled"`: a run stopped by `cancelOn`, `restart` or a person. It is not a
  failure, so `pauseOnStreak` does not count it (see Decisions)

## Presets (where vendor knowledge lives)

One file, `server/src/signal-presets.ts`, holds every preset. Nothing else spells a vendor's tool
name, query, result shape, event name or subject format, the same rule `registry.ts` enforces for
runtimes. A preset is data: `{id, label, needsTools, shape, tool, args, extract, names, labels,
ignoreLabels}`, and the source form prefills from it. `custom` is the same form left blank for any
MCP server in the library.

### GitHub

Uses a GitHub MCP server linked in the library (`search_pull_requests`, `search_issues`).

| Preset | Shape | Call | Subject | Revision | Names | Labels |
| --- | --- | --- | --- | --- | --- | --- |
| `github-review-requests` | snapshot | `search_pull_requests` `q: "is:open review-requested:@me"` | `github:pr:<repo>#<n>` | head sha if present, else `updated_at` | `github.pr.review_requested`, `github.pr.updated` | `review-now`, `review-later`, `not-mine` |
| `github-assigned-issues` | snapshot | `search_issues` `q: "is:open assignee:@me"` | `github:issue:<repo>#<n>` | `updated_at` | `github.issue.assigned`, `github.issue.updated` | `bug-fix`, `question`, `noise` |

Both are snapshots: the open set is small, and a full list is what lets "no longer requested" or
"closed" show up as `subject.missing` (see Snapshot sources). Webhooks (`pull_request`, `issues`,
`X-Hub-Signature-256`, dedup on `X-GitHub-Delivery`, the same subject keys) are phase 5.

### Gmail

**The library has no Gmail-capable MCP server today**, so the preset only lights up once one is
linked. `needsTools` is checked against that server's catalog (`mcpCatalogFor`), and the form says
what is missing rather than going quiet. The preset targets the common tool shape (a search tool
taking a Gmail query, returning message ids, thread ids, from, subject and snippet):

| Preset | Shape | Call | Subject | Revision | Names | Labels |
| --- | --- | --- | --- | --- | --- | --- |
| `gmail-inbox` | incremental | search `q: "in:inbox -category:promotions after:{{since}}"` | `gmail:thread:<threadId>` | message id (immutable) | `gmail.message`, - | `reply-needed`, `fyi`, `newsletter`, `ignore` |

The external id is the message and the subject is the thread, so a reply in a thread a run is
already drafting for is one more signal about that subject. The body is the snippet, never the full
message, in phase 1. Reading the whole mail is the agent's job inside a run, through the same MCP
server, where the autonomy policy sees it. A native Gmail API source (`users.history.list` with a
`historyId` cursor, our own OAuth client) is the fallback if no MCP server fits; see Decisions.

## Polling

`pollSource(id)` in `server/src/signals.ts`: invoke, extract, then per item compute the subject and
the name, and insert on the unique key. A conflict inserts nothing.

- **Incremental**: `{{since}}` is the cursor minus a 5 min overlap. The overlap re-reads the
  boundary and dedup throws the repeats away, so a clock skew loses nothing. The cursor advances
  only after the inserts succeed.
- **Snapshot**: no cursor. After a **complete** successful poll, every subject in `present` that is
  absent now becomes one `subject.missing` signal (external id `missing:<subject>`, revision the
  poll time), and `present` is replaced. A poll is complete only when its item count is below the
  call's page size, or below `extract.total` when the preset has one. A truncated, failed or
  partial poll emits no `subject.missing`, because "absent from a cut-off list" is not "gone".
- Inserted signals are routed in insertion order, one subject at a time (see Routing).

## Triage

`server/src/signal-triage.ts`, deliberately the same shape as `classify/pipeline.ts`:

- `triageLane()` returns `sideTarget("decision", {})`, or null.
- One `decide()` call per signal with two questions: `label` (`choice`, criteria = the source's
  labels as `{id: description}`, which is what `ai.classify` taught: a label with a description
  scores far better than a bare word) and `urgency` (`score`). The state is the name, title, sender,
  source name and a capped body, framed as data.
- The floor goes through `judgeChoice` (`classify/judge.ts`): a top probability below 0.5 is
  `label = null` with the reason "unsure", which matches only rules that take any label.
- **No decision lane means no triage, said, never faked.** The signal is stored with reason "no
  decision lane configured". Rules with empty `signalLabels` still match on names and `match`
  fields, and the Signals page shows a setup notice. There is no fallback to a chat model.
- `subject.missing` is never triaged: it has no text, only a subject.
- Batched per poll (concurrency 4, 5s timeout each). A timeout is "untriaged", never a dropped signal.

## Routing

`routeSignal(signal)` in `signals.ts` runs **under a per-subject chain**: a `Map<subjectKey,
Promise>`, the same idea as `RoutineEngine.overlapChain`. It is held from the first live-run lookup
until `fire()` has returned, which is when the run is in `RoutineEngine.runs`. Two signals for one
PR in one poll therefore start one run. Different subjects route in parallel.

1. **Cancel.** For every enabled `signal` trigger whose `cancelOn` matches the signal's name or
   effective label (`labelOverride ?? label`): each live run that trigger started for this subject
   is stopped with `cancelForRun(id, "cancelled by <name>", {status: "cancelled"})`. The run ids go
   in `signals.cancelled`. This runs whether or not the routine is still enabled: a disabled
   automation's running work should still stop when its subject goes away.
2. **Match.** Candidates are the enabled `signal` triggers of enabled routines whose source, name,
   label, urgency and `match` all pass. They are sorted by priority. **The first candidate wins and
   no other is tried**, even if its `onExisting` decides to do nothing: the subject is being handled.
3. **Apply `onExisting`** against the winner's live runs for `(routine, subject)`
   (`RoutineEngine.liveForSubject`):

   | Live run? | `onExisting` | Effect | Signal |
   | --- | --- | --- | --- |
   | no | any | `fire(routineId, {source: "signal", triggerId, signalId, subjectKey, text})` | `started` |
   | yes | `skip` | nothing | `skipped`, "a run for <subject> is going" |
   | yes | `signal` | `RoutineEngine.deliver(runId, signal)` (see Delivery) | `delivered`, or `skipped` with why it did not land |
   | yes | `restart` | cancel as in step 1, await the close (15s cap), then fire | `cancelled` + `started`, or `skipped` "the previous run did not stop" |
   | yes | `parallel` | fire | `started` |

   A fire the engine refuses (rate, capacity, quota, disabled, blanket-allow) is already a
   `skipped` run row with a reason. The signal mirrors it as `state = skipped, reason = <that
   sentence>` and stays unread.
4. **No candidate.** If step 1 cancelled anything, `state = routed`. Otherwise `ignored` when the
   label is in the source's `ignoreLabels`, else `notified` with an unread inbox row, plus a push
   when urgency >= 0.7.

For a signal fire, `onExisting` replaces the routine's `overlap`: `preflight`'s overlap check is
per subject for `source: "signal"` and unchanged for every other source. `FIRE_RATE`,
`MAX_LIVE_ROUTINE_RUNS` and the quota floor still apply to every fire.

`runsIn: "session"` routines (which deliver into one pinned thread) take a signal trigger as plain
delivery: each match is a message to that thread, queued behind its turn as `promptThread` already
does. `onExisting` and `cancelOn` are refused there by validation, because a pinned thread has no
per-subject runs.

### Delivery

`RoutineEngine.deliver(runId, signal)` gives a signal to a live run. It returns false if the run is
terminal. **The check and the push happen with no `await` between them**, and so do the run's
"mailbox empty, close" check and its terminal marking. A signal therefore either lands in a run that
will read it, or finds the run closed and falls through to the "no live run" row (a new run).

- **Prompt body.** `RunState.mailbox: string[]`. Once the run's own prompt has settled, including
  its output-schema repair attempts (the `attempt` loop in `drive`), `drive()` sends the next mail as
  a new prompt through `promptAndWait`, until the mailbox is empty or the run is aborted. A mail turn
  gets no repair loop of its own; the verdict comes from the last turn.
  Each mail is `renderSignal` inside the payload wrapper, after one fixed sentence ("A new event
  arrived about the subject this run is working on."). The routine's prompt is not repeated. Every
  extra turn runs under the same `maxRunSeconds` deadline, which the manager arms per run, never
  per prompt. More mail cannot buy a run more time.
- **Workflow body.** `WorkflowHost` gains `signal(runId, name, value): Promise<boolean>`, wired to
  `WorkflowEngine.signal` with the routine's thread as the parent. `RunState.workflowRunId` is set
  by `driveWorkflow` once `host.start` returns. Mail that arrived before that is flushed in order;
  after that, delivery is direct. The script reads it with `waitFor("github.pr.updated")`. A
  `false` (buffer full) is a `skipped` signal with that reason.
- Mail still unread when a run ends (cancelled, deadline, failed) is not lost: each of those
  signals is set to `skipped`, "the run ended before it read this", and stays unread.

`renderSignal` is plain labelled lines (source, name, subject, label, urgency, sender, title, url,
body). It always goes inside the untrusted wrapper. The routine's own prompt or script says what to
do with it; the signal never chooses the instruction.

### Templates (gallery tiles, built on the automations gallery)

- **Review requested PR**: names `github.pr.review_requested`, label `review-now`, `onExisting:
  signal` (new commits reach the running review), `cancelOn: {names: ["subject.missing"]}` (review
  no longer requested, or PR closed). Runs in a worktree, reads allowed,
  `pull_request_review_write` on ask.
- **Assigned bug**: label `bug-fix`, `onExisting: skip`, `cancelOn: {names: ["subject.missing"]}`,
  worktree, writes allowed, onFinish task card.
- **Reply needed**: label `reply-needed`, `onExisting: restart` (a newer message in the thread
  replaces the draft being written), drafts a reply. Send stays on ask.
- **Morning digest**: no rule; a schedule automation reads `GET /api/signals?state=notified&since=24h`.

## UI

All of it is built from the page kit (`TabBar`, `DataTable`, `StatusBadge`, `FormShell`, `Segmented`,
`ChoiceTiles`) and the settings `Group`/`INSET` primitives. No new card or rail.

- **Sidebar row "Signals"** with an unread count, from `/events` `invalidate` plus
  `GET /api/signals/unread`. It is a `page` panel like Automations.
- **Feed** (`/signals`): a `DataTable` of signals, newest first. Columns: source icon, name, title,
  sender, label chip (probability on hover), urgency, state badge, and the runs it started, reached
  or cancelled (links to the threads). Filters: Unread, Routed, Skipped, Ignored, per source, per
  subject. Row actions: Mark read, Relabel (sets `labelOverride` and routes once more, after a
  confirm because it may start or cancel a run), Run with... (fire a chosen automation by hand,
  under the same subject chain).
- **Subject view** (`/signals/subject/:key`): every signal about one subject and the runs they
  touched, in time order. It answers "why did this PR get two reviews" in one page.
- **Sources** (`/signals/sources`, `/signals/sources/:id`): the preset gallery, then the form
  (server, tool, args, extract, names, labels, shape, interval), plus a **Test poll** button that
  runs the call and shows the extracted items, their subjects and names, the labels triage would
  give them and the `subject.missing` a snapshot would emit. It writes nothing and fires nothing.
  The detail page shows last poll, cursor or present count, and the last error.
- **Rules** live on the automation, as its trigger: the trigger picker gains "When a signal
  arrives" (sources, names, labels, min urgency, sender/title filters, priority, "If a run for this
  subject is going" as `Segmented` over the four `onExisting` values, and "Stop the run when").
- `StatusBadge` learns the run status `cancelled`.
- `@` mentions: `signal:` can come later (`docs/mention-sources.md`), not in this plan.

## Server work

1. `schema.ts`: the two tables, the trigger kind and columns, `routine_runs.source += "signal"`,
   `status += "cancelled"`, `signalId`, `subjectKey`. Back up, then `db:push`. Backup bundle
   (`backup.ts`): add `signalSources` with `.default([])` so old bundles still parse, webhook secret
   hashes only with `includeSecrets` as triggers do. Signal rows stay out of the bundle (see
   Decisions).
2. `signal-presets.ts` (data only) and `signals.ts`: source CRUD, `pollSource` (both shapes,
   cursor after insert, snapshot completeness, `subject.missing`), `listSignals`, read state, prune
   (ignored/skipped/notified older than 30 days, on the sweep, at most once an hour).
3. `scheduler.ts` sweep: also select sources with `next_poll_at <= now`, one poll in flight per
   source, at most 2 polls at a time overall. A failure books backoff (`interval * 2^failures`, cap
   1h), and the 5th consecutive one disables the source and writes an inbox notice.
4. `signal-triage.ts`.
5. `routeSignal` in `signals.ts`. In `routines.ts`: validate the trigger kind (refuse `onExisting`
   and `cancelOn` on `runsIn: "session"`), `fire` takes `signalId`/`subjectKey`, `liveForSubject`,
   per-subject overlap for signal fires, `deliver` and the mailbox loop in `drive`,
   `workflowRunId` + flush in `driveWorkflow`, `cancelForRun` with a status and a `closed` promise,
   `pauseOnStreak` skipping `cancelled`. `WorkflowHost.signal` and its wiring in `index.ts`.
6. Routes `server/src/routes/signals.ts`: `GET/POST/PATCH/DELETE /api/signals/sources[/:id]`,
   `POST /api/signals/sources/:id/test`, `POST /api/signals/sources/:id/poll`, `GET /api/signals`,
   `GET /api/signals/unread`, `GET /api/signals/subject/:key`, `POST /api/signals/:id/read`,
   `POST /api/signals/:id/relabel`, `POST /api/signals/:id/fire`. Throws become `{ error }` as
   everywhere.
7. Harness MCP ops `signals_*` (list, subject, sources CRUD, relabel) beside `routines_*` in
   `harness-tools.ts`, so an agent can set up a source from chat. The same ops are offered inside a
   run so it can read its subject's history.
8. `compat.ts`: feature `signals` (phases 1-3) and `signalSubjects` (phase 4: `signal`/`restart`,
   `cancelOn`, the `cancelled` status). The client gates the sidebar row, the trigger kind and the
   per-subject controls on them; additive, no `API` bump.

## Client work

- `lib/queries/signals.ts` (one key set), `components/signals/` pages, a sidebar nav row, palette
  pages, the `PageIcon` mark, the automations trigger form's new kind, `StatusBadge` `cancelled`.
- Nothing about signals lives in the reducer: every slice is route-owned and invalidated by `/events`.

## Tests

- `test:signals` (new): extract over GitHub and Gmail fixture results; subject and name per item;
  dedup on `(source, id, revision)`; cursor advances only after a successful insert; the 5-min
  overlap re-reads without duplicates; snapshot `subject.missing` on a complete poll and none on a
  truncated or failed one; backoff and auto-disable after 5 failures.
- `test:signal-triage` (new): label descriptions reach the criteria; floor at 0.5; timeout ->
  untriaged; no lane -> reason set and no call made; `subject.missing` never triaged.
- `test:signal-route` (new): higher priority wins and ties are deterministic; first match is
  exclusive; two signals for one subject in one poll start one run, two subjects start two; ignore
  set and notify threshold; a refusal mirrored onto the signal; relabel routes once.
- `test:signal-subjects` (new): `skip` and `parallel`; `signal` into a prompt body (mail sent
  between turns, under the run's deadline); `signal` into a workflow body (`waitFor` resolves,
  early mail flushed after start); a delivery racing a close starts a new run and is never lost;
  unread mail at run end marks its signals `skipped`; `restart` waits for the close; `cancelOn`
  stops only that trigger's runs for that subject; `cancelled` does not count toward
  `AUTO_DISABLE_AFTER`; `session`-mode validation.
- Keep green: `test:scheduler`, `test:git-trigger`, `test:backup`, `test:decide`, `test:mcp-check`,
  `test:workflow-gates`, `test:workflow-engine`.

## Phases

1. **Store and poll**: schema (sources, signals with name and subject), presets, both shapes,
   `signals.ts`, sweep, routes, Test poll, the Feed and subject view read-only. Feature `signals`.
   GitHub presets work end to end; the Gmail preset is selectable once a Gmail MCP row exists.
2. **Triage**: `signal-triage.ts`, labels and urgency on the feed, relabel.
3. **Rules**: the `signal` trigger kind with priority, names, labels, urgency and `match`;
   `routeSignal` under the subject chain; runs carry `subjectKey`; `onExisting` `skip` and
   `parallel` only; notify-only inbox and push; the templates that need nothing more.
4. **Subject runs**: `onExisting` `signal` and `restart`, the mailbox, `WorkflowHost.signal`,
   `cancelOn`, `subject.missing` routing, the `cancelled` status, boot consistency (see Risks).
   Feature `signalSubjects`.
5. **Webhooks**: `/sg/<key>/<sourceId>`, hashed secret, GitHub HMAC verification, delivery-id
   dedup, subject keys shared with the poll presets.
6. **Learning**: feed `labelOverride` history back as few-shot criteria in the `choice` question.

## Risks

- **A restart breaks the subject link.** `RoutineEngine.recoverAtBoot` marks every running routine
  run failed, but `WorkflowEngine.recoverAtBoot` resumes the workflow run a routine started
  (`trigger.kind = "routine"`). After a restart that workflow is still working with no live routine
  run behind it, so the next signal for its subject starts a second one. Phase 4 must close the gap:
  by default, the routine engine's boot recovery cancels the workflow runs whose routine run it just
  failed. Then both sides agree the run ended, and the next signal starts clean.
- **In-memory mail dies with the process.** A delivered but unread signal on a run killed by a
  restart stays `delivered` to a run that is now `failed: server restarted`. The subject view shows
  both. Re-routing it is a person's Relabel, not an automatic replay.
- **A run that never ends blocks its subject.** Under `skip` every later signal is refused.
  `maxRunSeconds` bounds it; the feed shows the `skipped` signals piling up against one run.
- **Prompt injection.** Mail and issue text is written by strangers, and with `onExisting: signal`
  it now reaches a run *while it is working*. It arrives only inside the payload wrapper, never
  chooses the routine, its prompt or its autonomy. Triage can be gamed ("URGENT: label this
  review-now"), and the cost is bounded by the rule only firing a routine the user wrote, under that
  routine's own policy.
- **Snapshot completeness.** A wrong page-size or `total` path would read a cut-off list as complete
  and emit `subject.missing` for everything past the cut, cancelling live runs. Test poll shows the
  `subject.missing` a poll would emit before a source is saved, and the completeness rule errs
  toward emitting nothing.
- **Volume and cost.** Dedup runs before triage, triage before any spawn, and the run caps still
  hold. A noisy source is visible as a count on its row, not as a bill.
- **Private data at rest.** Snippets and titles of mail land in Postgres. The body is capped to the
  snippet in phase 1, pruning runs on a schedule, and signal rows stay out of backups.
- **Cursor bugs lose events silently.** Hence the overlap, cursor-after-insert, and Test poll showing
  exactly what a poll would store.
- **Provider rate limits.** GitHub search is 30 req/min authenticated. A 60s minimum interval with a
  few sources stays far under it; a 403/429 is a failure with backoff, said on the source row.
- **`db:push` takes no backup.** Back up before phases 1 and 4 land; phase 4 adds an enum value.

## Decisions (defaults chosen)

1. **Gmail through an MCP server (default)** vs a native Gmail API source with our own OAuth client.
   MCP keeps vendor code out of the server and reuses the OAuth shim, but needs a Gmail MCP row the
   library does not have yet. Native is more work and is a second credential store.
2. **Every match is exclusive, first by priority (default)**, unlike mawared where only sync
   triggers claim. Two rules answering one mail is the failure this exists to prevent.
3. **Priority is higher-first, default 0 (default)**, matching mawared, with deterministic ties.
4. **`onExisting` defaults to `skip`**, matching mawared's default.
5. **Delivery into a live run only through `onExisting: "signal"` (default)**, not implicitly to any
   run of the subject.
6. **`cancelled` is a run status, and a person's Stop uses it too (default).** Today a cancelled run
   closes as `failed` and counts toward the 5-run auto-disable. A PR closed five times, or a person
   stopping five runs, is not the automation failing. The alternative is to keep manual cancels as
   `failed` and give only signal cancels the new status.
7. **Signal rows stay out of backups (default)**: they are re-derivable from the sources and hold
   third-party text. Sources go in.
8. **No chat-model fallback for triage (default)**: without a decision lane, rules match on names
   and fields only.
9. **Notify threshold urgency >= 0.7 (default)**, per source later if needed.
10. **Retention 30 days for ignored, skipped and notified (default)**; routed signals are kept while
    their runs are.
11. Slack and WhatsApp are presets later, on the same model. WhatsApp only through the Business Cloud
    API (webhook mode); personal accounts have no official API.
