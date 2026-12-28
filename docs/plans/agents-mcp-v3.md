# The `agents` MCP, v3: background work, live children, worker types, jobs and tasks (plan)

**Built 2026-12-27:** Phase 0 (0.2, 0.7's effort and model check, 0.8, 0.12, 0.13 with a transition
for adopted agents only), 1.4 (`notifyOn`: `gate` and `failure`), 1.5 (8 KB for a workflow, 16 KB for a
one-step answer, whose median was already over 4 KB), 2.1 (always a steer or the next prompt, never the
queue: the step retires the child when its turn ends), 2.3 as `lastActivity`, 2.5, 6.1's `dryRun`, 6.2
as `agent({resumeFrom})`, and 7. **Stale:** 1.1, because a notice now joins a running turn
(`deliver.ts`), and 4.5, because signals replaced `scheduler.ts`. **Open:** 0.7's picker half, 1.2, 1.3,
2.2, 2.4, 3 (types, enforced tools, step options on `prompt`), 4, 5, `get_workflow`, 6.3, 8. Phase 7's
ten-prompt eval was not run.

Follows `docs/plans/agent-tool-v2.md`. Every phase ships alone,
leaves the tree green, carries its `CHANGELOG.md` line, and rewrites the sentences it changes in
`docs/mcp-and-workflows.md` and the rules file.

## Where the code is today (read 2026-12-07)

The engine is strong: a journal (`wf_events`) that resumes runs across restarts, gates,
budgets, priority and `concurrencyKey`, and script primitives (`parallel map vote refine route race
approve sleep waitFor sh artifact state`). The **tool surface lags the engine**, and most of the
v2 plan is still open:

| v2 item | State |
|---|---|
| 0.1 projectId, 0.3 script flow fields, 0.5 named profile, 0.6 `agent_list runs`, 0.10 unnamed graph | shipped (CHANGELOG) |
| 0.2 abandoned wait loses the answer | **open**: no `c.req.raw.signal` in `workflows/routes.ts`, no `extra.signal` in `agents-mcp.ts call()` |
| 0.7 one `resolvePair` | **open**: `pickPair` (MCP side) and `engine.ask` each implement the rule |
| 0.8 one role resolver | **open**: `agents-mcp.ts:224` and `engine.ts:653` both resolve roles |
| 0.12 effort follows the target model | **open** |
| 0.13 per-thread loopback key | **open**: `engine.ts:286` `derive("wf")` is global |
| Phases 1-5 (step options on prompt, progress, `notifyOn`, context, fork, read-only, worktree results, multi-pair ask, schedule) | **none shipped** |

Gaps v2 does not cover, found while reading:

1. **Notifications are one turn each.** `finalize` → `fire` → `promptThread` (`scheduler.ts:179`)
   queues every `<task-notification>` as its own prompt. Eight subagents finishing during one
   turn cost eight more parent turns, each paying the full context again.
2. **Caps refuse, they never queue.** `CAPS[kind]` (`engine.ts:743`) answers 409 at 8
   subagents, 4 asks or 3 workflows, and the model has to retry by hand.
3. **A running child cannot be talked to.** `agent_message` refuses a running run. Codex
   (`send_message`, `followup_task`, `interrupt_agent`) and Claude Code (`SendMessage`, teams)
   both allow it.
4. **No reusable worker definitions.** `agentType` puts a slash command's text in front of the
   prompt and does nothing else. Claude Code (`.claude/agents/*.md`) and Codex
   (`.codex/agents/*.toml`) define a worker as name, description, instructions, tools, model,
   effort, sandbox/read-only and isolation.
5. **No background jobs.** `sh` only runs inside a script. There is no token-free long command,
   no "tell me when this log line appears" (Claude Code's `Bash run_in_background` + `Monitor`),
   and the Daedalus agent's `bash` cannot background at all.
6. **Runs and the task board do not know about each other** (`tasks.ts`, `tasks-board.ts`).
7. **The tool description is the whole manual.** `manual.ts` (~19 KB of source) is inlined into
   `agent`'s description, so every turn on a runtime without deferred tool loading pays for it.
8. **Big results go straight into the parent.** `NOTIFY_BYTES` is 32 KB of `<result>` per
   notification.

## Outside reference points

- **Claude Code**: background is an execution *mode* passed as an argument
  (`run_in_background` on Bash and Agent), not a separate tool. Every background thing has an
  id, `TaskStop` kills any id, and completion is pushed back, never polled. Custom subagents are
  Markdown with frontmatter (`tools`, `model`, `isolation: worktree`, `omitClaudeMd`). Agent
  teams add a shared task list and teammate-to-teammate messages.
- **Codex**: `spawn_agent / send_message / followup_task / wait_agent / interrupt_agent /
  list_agents`, a mailbox per agent, TOML agents with `sandbox_mode = "read-only"`, and a
  concurrency default of 3.
- **MCP Tasks**: experimental in spec 2025-11-25 (`tasks/get`, blocking `tasks/result`,
  `tasks/cancel`). Our pinned `@modelcontextprotocol/sdk` 1.30.0 ships this version. In
  2026-07-28 it became the `io.modelcontextprotocol/tasks` extension: `tasks/result` and
  `tasks/list` are gone, results come inline in `tasks/get`, and `tasks/update` answers
  `input_required`. **The two generations are not wire-compatible.**
- **Durable engines** (Temporal, Restate, Inngest): we already have the replay journal. The
  idea worth taking is **step-level result caching plus a signal/query interface onto a running
  workflow**. Our `waitFor`/`signal` is the signal half. A query half (read a live run's `state`
  without waiting) is cheap to add.
- **LangGraph**: a checkpoint is taken per batch of tool calls, so a parallel batch with one
  interrupted call replays the whole batch on resume. Our journal is keyed per call, which avoids
  this; keep it that way (the reason is recorded in Risks).

## Ground rules (v2's, plus two)

- Refuse, never drop. One resolver per rule, on the server. Runtime facts are `AgentDef`
  columns. Client additions are a `FEATURES` entry, with no `API` bump.
- **One tool for handing work on stays one tool.** New shapes are arguments of `agent`; new
  verbs go into `agent_control`. A fifth tool needs a reason the description cannot carry.
- **Background is a mode, not a kind.** Whether a call blocks is `waitSec`. What it makes is the
  arguments. Every background thing gets a run id, a notification, `agent_status`, and
  `agent_control cancel`, including jobs.

## Phase 0: finish v2's correctness and security (server only, M)

v2 0.2, 0.7, 0.8, 0.11, 0.12 and 0.13 as written there. This is first because every later phase
builds on `resolvePair`, the abort-aware wait and the per-thread key.

## Phase 1: background as a first-class mode (server only, M)

| # | Change | How |
|---|---|---|
| 1.1 | **Coalesce notifications.** Runs that finish while the parent's turn is running (or within a short window of each other) become one prompt holding several `<task-notification>` blocks. | `finalize` hands the text to a per-parent `NotificationInbox` instead of calling `fire` directly. The inbox flushes when the parent's turn ends (`whenTurnSettled`) or after `NOTIFY_COALESCE_MS` (~1.5 s) while the parent is idle. It goes through the server's own queue, so a person's queued message keeps its order. Notifications are never dropped, only grouped. |
| 1.2 | **Admission queue instead of 409.** Over the cap, a run is accepted as `queued` and starts when a slot frees. | `CAPS` becomes a per-parent semaphore inside `limits.ts`, next to the global one. Opt out with `queue: false` to keep today's refusal. A queued run is a run: it has an id, it is cancellable, and it shows in `agent_list runs` with its position. A hard ceiling (`queuedPerParent`, e.g. 32) still refuses. |
| 1.3 | **Progress while blocking** (v2 2.1). | The MCP side waits in 5 s slices and sends `notifications/progress` when the request carried a `progressToken`. The Daedalus agent's MCP client already passes `onprogress` (`agent/src/mcp.ts:234`). |
| 1.4 | **Opt-in mid-run notices** (v2 2.2): `notifyOn: ["gate","failure","phase","step"]`. | Read where gates open, steps fail and phases advance. Each notice says it is not the end. Notices go through the inbox from 1.1, so a burst of them is one turn. |
| 1.5 | **Bounded results.** The notification carries a `<summary>` (the step's last paragraph, or the schema'd object) capped at 4 KB. The full output goes into an artifact, with `agent_status` pointing at it. | `NOTIFY_BYTES` drops to the summary cap. Today's 32 KB stays available as `resultMode: "full"`. |

Tests: workflow-engine (three runs ending in one parent turn produce one prompt with three blocks;
over-cap run starts after a slot frees), workflow-routes (progress token, `queue:false` keeps 409).

## Phase 2: live children (server, S-M each)

| # | Change | How |
|---|---|---|
| 2.1 | **Message a running child.** `agent_message` on a running one-step run is **queued into the child's own thread**, the same server queue a person's typed message uses, and runs when the child's turn ends. `steer: true` uses the bridge's steer door instead. | `bridge.prompt({steer})` and the queue already exist. Today's refusal becomes the `steer` path or the queue. This sends a message into the conversation; it does not race the in-flight request, which is why the rule could be kept narrow. |
| 2.2 | **Interrupt without losing context** (Codex `interrupt_agent`): `agent_control({action:"interrupt"})` cancels the child's current turn and leaves the run resumable with `agent_message`. | `bridge.cancel` on the child; the run settles as `stopped`, not `cancelled`. |
| 2.3 | **Read a live child**: `agent_status({id, tail: n})` returns the child's last n transcript items (tool titles and the last prose), plus `lastActivity`. | Read from the child's journal through the same coalesced read the client uses. Covers v2 2.3. |
| 2.4 | **Fork a child** (v2 3.2). | Spike first; gated on `rewindVia` per runtime. |
| 2.5 | **Query a running workflow**: `agent_status` includes the run's `state` and open gates whether or not it is waiting. | The fold already has them; only the view filter changes. |

Tests: workflow-engine (a message to a running child lands after its turn; `steer` lands
mid-turn on a runtime that steers; interrupt then continue keeps the conversation).

## Phase 3: worker types (server + seeds + settings, M-L)

A **worker type** is a library row: `name, description, instructions, model | role, effort,
tools {allow, deny}, readOnly, isolation, output (JSON Schema), retry, timeoutSec`.

| # | Change | How |
|---|---|---|
| 3.1 | `agent({type: "reviewer", prompt})` and `agent(prompt, {type})` in scripts and steps. | New `worker_types` table (schema.ts + `db:push`), library CRUD over `/api/worker-types`, exposed through the harness MCP's `library_*` tools. A type sets **defaults**; explicit arguments win. `agentType` (a slash command) stays as is, for old scripts. |
| 3.2 | **Import, not invent.** Read `.claude/agents/*.md` and `.codex/agents/*.toml` from the project and personal dirs as read-only types, mirrored the way `.claude/workflows/` already is in `saved.ts`. | A file type and a DB type with the same name: the project's DB row wins, as with saved workflows. |
| 3.3 | **Enforced tools and read-only** (v2 4.1, 4.2): `AgentDef.toolScopeVia`, `AgentDef.readOnlyMode`. | Where a runtime has no door, `readOnly` is refused and `tools` is advisory, **and the answer says `toolsEnforced: false`**. |
| 3.4 | **Step options on `prompt`** (v2 1.1, 1.2): `output`, `retry`, `isolation`, `budgets` on a one-step run. | They become `launchOneStep` options. A schema'd answer comes back parsed. |
| 3.5 | The `agent` description lists the thread's types in one line each, like `rolesClause()`. | The list is generated per spawn (`AGENTS_TYPES`), so a type the thread cannot run is never advertised. |

Tests: agent-seeds (columns backfilled, user fields untouched), workflow-step (a type's tools and
read-only reach the child; an argument overrides the type), a parser test for both file formats.

## Phase 4: background jobs (server, M-L)

A **job** is a run kind with no model in it: a command, its log and its exit code.

| # | Change | How |
|---|---|---|
| 4.1 | `agent({command, cwd?, timeoutSec?, waitSec?})` starts a token-free background command as a run (`kind: "job"`). | The engine's `sh` runner, lifted out of the sandbox into `workflows/jobs.ts`. The log streams into the run dir as an artifact. It is **permission-gated through the parent's bridge** (`AcpBridge.park`, the same autonomy policy a shell tool call meets), so a job is never a way around a denied command. Its process group is killed on cancel. |
| 4.2 | **Watch for a pattern** (Claude Code's `Monitor`): `agent({command, until: "regex"})` notifies when a log line matches, and keeps running unless `stopOnMatch`. | A line reader on the log; the match is a mid-run notice (1.4) or the end. |
| 4.3 | `agent_status({id, tail})` on a job returns the last n log lines and the exit code. | Same `tail` field as 2.3. |
| 4.4 | **Restart behaviour**: a job's process is not adopted across a server restart (it is not an agent host). At boot the run ends `failed: interrupted by restart` and says so in its notification, unless `onRestart: "rerun"`. | Stated in the manual and the run view. |
| 4.5 | **Scheduled runs** (v2 5.2): `agent({name | command, at | cron})`. | Writes a schedule through `scheduler.ts`. Refused unless the person's autonomy policy enables scheduling (a new key, off by default). |

Tests: a jobs test (start, tail, match, cancel kills the group, permission denial refuses the run).

## Phase 5: tasks (server + client, M)

| # | Change | How |
|---|---|---|
| 5.1 | **Link a run to a board task**: `agent({taskId, ...})`. The task card shows the run and moves with it (running → review on completion, blocked on failure, with the notification's summary as a comment). | `tasks.ts` gains `runId`. The engine calls one hook on start and finalize. Feature `taskRuns`. |
| 5.2 | **A shared task list for a workflow** (the team pattern without peer chat): script primitives `tasks.add/claim/done/list`, journaled like `state`, with every step able to claim the next open item. | Lives in the journal (deterministic on replay), drawn on the run card. Steps still cannot spawn (one level holds). This replaces fixed `forEach` partitioning when the work list grows while the run is going. |
| 5.3 | **Worktree results and merge behind a gate** (v2 4.3, 4.4). | As written in v2. |

## Phase 6: dynamic workflows (server, M)

| # | Change | How |
|---|---|---|
| 6.1 | `dryRun` (v2 1.3) and `get_workflow` (v2 1.4). | As written. |
| 6.2 | **Edit and resume**: `agent_message({id, script | steps})` relaunches a finished or failed run with a new definition. Calls whose key (`hash(site, prompt, options)`) is unchanged answer from the journal; only the changed or new ones run. | The replay key already makes this safe. The work is in the route and a diff in the view ("4 steps reused, 2 new"). |
| 6.3 | **Ask several pairs at once** (v2 5.1). | As written; each pair goes through `resolvePair`. |

## Phase 7: description diet (server, S)

Keep `WHICH_SHAPE` and a 10-line summary of the step and script options in the description. Move
`STEP_RULES` and `SCRIPT_RULES` to an MCP resource (`agents://manual/steps`,
`agents://manual/script`) and attach the relevant section to the first validation error a bad
graph or script returns. Measure before and after with `test:workflow-routes` snapshots of the
description length. **Revert if the scripts models write get worse**; the eval is a fixed set of
10 delegation prompts run against two runtimes.

## Phase 8: MCP Tasks protocol (spike, then decide)

Do not build on 2025-11-25 tasks, because the 2026-07-28 extension replaced it with an
incompatible protocol. Spike: check which of our runtimes' MCP clients advertise
`io.modelcontextprotocol/tasks` once their SDKs ship it. Where one does, `agent` can return a
`CreateTaskResult` keyed on the run id, and `tasks/get` / `tasks/cancel` map onto the existing
routes. `<task-notification>` stays the path for every runtime that does not advertise it.

## Delivery order

| Phase | Size | Depends on |
|---|---|---|
| 0 | M | none |
| 1 | M | 0.2 (abort-aware wait) |
| 2 | S-M each | 1.1 (notices go through the inbox) |
| 3 | M-L | 0.7, 0.8 |
| 4 | M-L | 1.4 (match notices), 2.3 (`tail`) |
| 5 | M | 3.1 for 5.2's typed workers; 5.1 alone needs none |
| 6 | M | 0 |
| 7 | S | 3.5 (the type list goes in the short description) |
| 8 | spike | outside SDKs |

Test commands: `pnpm test:workflow-{routes,engine,step,graph,gates,limits,journal}`,
`pnpm test:loopback-secret`, `pnpm test:agent-seeds`, `pnpm test:worktree`, a new
`test:workflow-jobs`; `pnpm exec tsc --noEmit` (server) and `pnpm exec tsc -b` (client, phases 3
and 5).

## Risks

- **Coalescing changes timing the model may lean on.** Mitigation: the window is short, a
  notification is never dropped, and each block keeps its own `<task-id>`.
- **Queued admission can hide a runaway fan-out.** Mitigation: `queuedPerParent` ceiling, and
  the run view shows the queue.
- **Jobs are a new way to run commands.** They must meet the same permission path as a shell
  tool call, or they become a bypass. Refuse on a runtime whose bridge cannot park.
- **Messaging a running child** must not break "first answer wins" or the queue's ordering.
  Reuse the person's queue; never write a second one.
- **Worker types from files** are repo content: treat the instructions as text for the child,
  never as harness configuration. A type cannot widen `tools` past what the thread's own
  policy allows.
- **Per-call journal keys** are what make 6.2 and restart-safe parallelism work (LangGraph's
  per-batch checkpoint is the failure mode). Never key by batch.

## Open questions

1. **2.1 default**: should a message to a running child queue (proposed) or steer?
2. **4.1 gating**: should a job always ask for permission, or follow the thread's autonomy
   policy like a shell call (proposed)?
3. **3.2 precedence**: when a file type and a DB type share a name, should the DB row win
   (proposed, as with saved workflows)?
4. **0.13 transition**: v2's option A (accept the legacy key for adopted processes, and log it)
   or B?
5. **7**: acceptable to move the manual out of the description, given the eval gate?
