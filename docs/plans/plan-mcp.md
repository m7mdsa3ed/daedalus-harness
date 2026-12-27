# Plan: working plans and todos live on board tasks

Status: **shipped** (steps 1-7 below; step 0's Codex/OpenCode question is still open and
step 8's real-thread check per runtime has not been run). Built in `server/src/plan-board.ts`
(the anchor, the four writes, the `## Plan` section, the `rev`), `server/src/plan-mcp.ts` (the
stdio server), `server/src/routes/plan.ts` (`/api/sessions/:id/plan`), `builtin:plan` in
`server/src/library.ts` and `db/schema.ts`, `planInstructions` in `server/src/personas.ts`,
`builtinTools.plan` and seed 44 in `server/src/registry.ts`, the swap in
`agent/src/tools/index.ts`/`plan.ts`/`tool-search.ts`/`turn.ts`, and on the client
`lib/tools/plan-board.ts`, the three-state checklist and the composer ring. Tests:
`server/test/plan-board.test.ts` (17, `pnpm test:plan-board`), `plan-mcp.test.ts` (the real stdio
child through the `/hm` loopback, `pnpm test:plan-mcp`), seed 44 in `agent-seeds.test.ts`, and in
the agent `tools`, `tool-search` and `instructions`.

Deviations from the design below:

- **The race guard is `expectedRev`, not `expectedUpdatedAt`.** `rev` is a hash of the todos and
  the prose only. `updatedAt` moves on every comment (`addComment` bumps it), so a thread that
  wrote a `plan_note` between reading and writing would have refused its own write.
- **The anchor starts in the board's first in-progress column**, else its first, not the first
  to-do column: the thread is already working, and `noteTurnStarted` only moves a card waiting in
  a to-do one — this turn has already started.
- **The routes are `/api/sessions/:id/plan`**, not a loopback of their own. The `plan` server
  rides the existing `/hm` proxy (`HARNESS_URL` plus `PLAN_SESSION`), which also means the app
  reads a thread's plan from the same route. A refused write is a 200 `{applied: false, plan}`.
- **The code lives in `plan-board.ts`**, beside `task-threads.ts` rather than in it.
- **A required row is ensured.** `requiredMcp` names a library row, and a row nobody injected
  left a thread without the server; `serversFor` now `ensureBuiltin`s a required id
  (`builtinKindOfId`), which also makes `builtin:agents` independent of an injection.
- **Seed 44 does two things**: Claude Code's `builtinTools.tools.plan = ["TodoWrite"]` and
  `builtin:plan` appended once to the Daedalus agent's `requiredMcp`. `withBuiltinKeys` composes
  it with seed 41's `subagent` key, which a side-by-side spread would have undone.
- **The plan tools are never deferred in the Daedalus agent** (`tool-search.ts`), and the
  Planning section names them by their MCP names; in plan mode `write_todos` stays, because the
  board is a write.
- **No tool view of its own for `plan_set`.** Its input is a `todos` list, which the checklist
  reader already draws as one. `plan_get`/`plan_step`/`plan_note` get a heading
  (`lib/tools/plan-board.ts`), and the composer's checklist ring reads the newest plan call's
  *answer*, which carries the whole plan, so a `plan_step` moves it.
- **`plan_note` before any plan is a 409** that says to `plan_set` first, as `plan_step` is.
- **The transcript draws plan calls better than the design asked**: a `plan_set`
  diffs against the last plan state (answer-based, so a step in between counts),
  a refused write says so, `plan_step`'s row names the todo from the answer, and
  the board plan is a plan step at the transcript's tail when its own rows do not
  already end on it (restart, old journal, person-edited plan).
- **The composer reading reads the board, not the transcript** (`TodoIndicator`). It asks
  `GET /api/sessions/:id/plan` (gated on `planBoard` and a started thread) and prefers that
  plan's todos whenever there is a card; a thread with none falls back to the transcript's own
  list (a plan call's answer, a runtime's todo tool's input, or an ACP `plan`). So a thread on
  Codex or OpenCode with `builtin:plan` linked shows ONE reading — the board's — even when its
  runtime also writes its own list. Every board write emits a `tasks` invalidate hint
  (`onBoardWrite` beside `onBoardChange`), so another device's ring moves with it.

- **A todo may have sub-steps, one level** (feature `planSubsteps`). Stored flat, each sub-step
  carrying `ChecklistItem.parentId`, so counting, ticking and mentions work as before; `plan_set`
  takes and every answer gives `todos[].steps`, and `plan_step` takes `sub` beside `index`. A
  saved item that says no `parentId` keeps its own, so an older client cannot flatten the plan, and
  one whose parent is gone becomes a top-level item.

## Goal

An agent's plan and its todo list should be a durable, trackable record on the harness's own task
board, not a file under `docs/plans/` and not a list that lives and dies in one thread's journal.
Someone looking at the board should see what a thread intends to do, what it has done, and which
thread is doing it, and a respawned, rewound or handed-off thread should pick the plan up from the
task instead of from its own memory.

Two changes carry that:

1. A narrow, thread-scoped MCP server (`builtin:plan`) with four plan tools over the existing
   task board.
2. System prompts, spawn trailers and the project rules that tell agents to use it.

## What exists today

- **The board is complete.** Tasks, subtasks, checklist, comments, activity stamped with the
  writing thread, sprints and links (`docs/tasks.md`, `server/src/boards.ts`,
  `server/src/tasks-board.ts`, `server/src/routes/tasks.ts`). Nothing durable is missing there.
- **An agent reaches it only through `builtin:harness`** (`harness_help`, then `harness_run
  tasks_*`, `server/src/harness-tools.ts`). That is a two-step discovery over an admin-wide
  surface that includes deletes, which is too heavy and too broad for "tick off a todo".
- **The task trailer is narrow.** `taskInstructions` (`server/src/personas.ts:351`) is folded in
  only when a thread was started on a task (`sessions.taskId`, "Work on this").
- **Todos are ephemeral.** The Daedalus agent's `write_todos` (`agent/src/tools/plan.ts`) emits an
  ACP `plan` update that lands in that one thread's journal and is drawn as a `PlanItem`
  (`client/src/lib/store/items.ts`). Claude Code and Codex do the same with their own tools.
  The server never interprets a `session/update`, so it cannot mirror them onto a task.
- **Plans are files.** `docs/plans/*.md`, referenced from `AGENT.md`. No status, no owner, no link
  to the threads doing the work.
- **`ChecklistItem` is two-state** (`{id, text, done}`, `server/src/db/schema.ts:2032`), so there
  is no in_progress.
- **Only claude-code declares switchable built-ins** (`AgentDef.builtinTools`,
  `server/src/registry.ts:617`: `webSearch`, `workflow`, `subagent`). Codex, OpenCode and the
  Daedalus agent declare none.

## Decisions

- **It is named for the job, `plan`, not for the storage.** Kind `plan`, library row `builtin:plan`
  (name "Plan"), feature `planBoard`, Claude Code namespace `mcp__plan`. `tasks` was rejected: it
  collides with the harness server's `tasks_*` operations, with Claude Code's `Task` subagent
  launcher and with `server/src/tasks.ts` (the background-task journal tailer). `plan` is itself
  overloaded (ACP's `plan` update, plan mode, `docs/plans/`), so each tool's description says it
  writes to the task board. The board is an implementation detail the server description states
  once.
- **A new MCP server, not more prompt text and not the harness server.** A prompt alone cannot
  reach the board. `builtin:harness` can, but it is the wrong door: broad, destructive and
  discovered in two steps. `builtin:plan` is four tools with flat schemas, advertised only on a
  thread that can use them.
- **A plan is one task, called the anchor.** The plan text is its markdown `description`, the
  todos are its `checklist`. Subtasks were rejected for todos: one card per todo floods the board,
  and a todo has no title, assignee or estimate to justify a row of its own. A larger piece of
  work that deserves its own card is still `tasks_create` through the harness server.
- **Replace the runtime's todo tool, never mirror it.** Two sources of truth is worse than none,
  and the harness cannot mirror a native tool anyway. Where the runtime lets us switch its own
  tool off we do; where it does not, the prompt says which to use.
- **The thread is the actor, the harness says so.** Writes go through the existing `/hm` loopback
  and `x-harness-actor` path (`server/src/routes/harness.ts`, `threadActor`), so an agent cannot
  name itself and the activity log already shows who changed what.

## The anchor task

One anchor per thread, resolved by the harness and never named by the agent.

- **A thread started on a task** (`sessions.taskId` set): that task is the anchor. The agent's
  plan is the work on a card a person already wrote, so it extends that card rather than
  creating a second one.
- **Any other thread**: the anchor is created the first time a plan tool needs it, titled from the
  thread's title, labelled `plan`, on the project's board (`boards.projectId`) else the default
  board, in a list named `Plans` (made if absent), in the board's first in-progress column (see Deviations). Its id is
  written back to `sessions.taskId`, so the next spawn's trailer, "Work on this" and the task's
  Threads section all see it as they would a hand-made card.
- **Never created for a draft or a thread that makes no plan.** Creation is lazy, at the first
  `plan_set`. `plan_get` on a thread with no anchor answers an empty plan and creates nothing.
- **Subagents and workflow steps are not given the tools.** They have no harness MCP, and a
  subagent never owns a plan of its own: its report goes to its caller, which updates the plan.
- **Card movement is unchanged.** `noteTurnStarted` still moves a to-do card to in-progress, and
  completing is still the agent's call through `tasks_update`. The plan tools never move the card.
  A plan with every item completed does not close the task either: a turn ending, and a checklist
  ending, are not the work being accepted.

Both anchor cases live in `server/src/task-threads.ts`, the one file that already holds both ends
of the thread/task seam. `tasks-board.ts` still never learns what a thread is.

## Checklist status

`ChecklistItem` gains one optional field:

```ts
export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
  /** pending | in_progress | completed. Absent on rows written before this existed. */
  status?: "pending" | "in_progress" | "completed";
}
```

- **`done` stays and is derived.** It is `status === "completed"` on every write that carries a
  `status`, and a write that carries only `done` (the board's checkbox) sets `status` to
  `completed` or `pending`. Old readers, the client's checklist progress and sprint maths keep
  working unchanged.
- **Absent reads as `done ? "completed" : "pending"`**, in one helper, so old rows need no
  backfill.
- **It is a JSON column, so no `db:push` and no data-loss path** (the checklist is `jsonb`).
- **At most one `in_progress`** is the agent's convention, as `write_todos` already asks, not a
  constraint the server enforces. A second one is stored as sent.
- **ACP maps one to one.** `pending | in_progress | completed` are `PlanEntry.status`, so the
  client can draw a plan from a task's checklist with the component it already has.

The task detail's checklist and the board card's progress bar learn the third state (a half-filled
box, "2/5 · 1 in progress"). That is a client edit, not a protocol one.

## The four tools

A thread-scoped builtin like `agents` and `harness`: the stdio server is synthesised from the
thread's own loopback URL, so it cannot be connected to without a thread
(`isThreadScopedBuiltin`, `server/src/library.ts:74`). Flat schemas, no unions, because some
providers reject them.

| Tool | Input | Does |
| --- | --- | --- |
| `plan_get` | none | Resolves the anchor and answers `{task: {id, key, title, status}, markdown, todos: [{id, text, status}], updatedAt}`. Creates nothing. |
| `plan_set` | `todos[]` (`{text, status}`, at least one), `markdown?`, `title?`, `expectedUpdatedAt?` | Replaces the checklist wholesale, like `write_todos`. Creates the anchor if there is none. Writes `markdown` to the description only when given. Existing items keep their ids by matching `text`, so the activity log reads as edits, not as a delete and re-add. |
| `plan_step` | `id` or `index`, `status`, `note?` | Flips one item. The cheap call for "I finished step 3". `note` becomes a comment. |
| `plan_note` | `body` | A comment on the anchor, author added by the harness. For a finding that changes the plan, and the one summary when the work is finished. |

Notes:

- **`plan_set` is the replacement for `write_todos`**, with the same contract, so models already
  trained on it need no new habit: one list, one `in_progress`, rewritten whole.
- **`expectedUpdatedAt` is the race guard.** Two threads can share an anchor (a person's task with
  two threads on it). A `plan_set` carrying a stale `updatedAt` is refused with the current plan
  in the answer, never silently merged and never last-write-wins. Omitting it is allowed and
  means "I own this".
- **A refusal is an answer, not an error**: the agent reads the current plan and tries again.
- **Where the plan text goes.** `markdown` is the description, and it is what replaces a working
  `docs/plans/<name>.md`. A task's description is also the person's brief, so `plan_set` writes
  the plan under a `## Plan` heading and preserves anything above it, never replacing the
  person's text.
- **No delete, no board or column tools.** Anything beyond the plan is `builtin:harness`.
- **Registration.** `BuiltinMcp` (`server/src/db/schema.ts:684`), `BUILTIN_MCP` and
  `THREAD_SCOPED_BUILTINS` in `server/src/library.ts`, a `planBoard` entry in `FEATURES`
  (`server/src/compat.ts`, additive: no API bump), and the loopback handler beside the existing
  `/hm` routes. The handlers are thin calls into `task-threads.ts` and `tasks-board.ts`, which
  already stamp `task_activity` and `task_comments` with the actor.
- **Where it is offered.** Linked on a profile or a thread like any library row, and folded into
  every spawn as default for the Daedalus agent beside `builtin:agents` (`AgentDef.requiredMcp`),
  so its plan is always on the board. Elsewhere it is a pick, so a user who does not want a card
  per thread is not given one.

## The trailer

`taskInstructions` (`server/src/personas.ts:351`) becomes a plan trailer, folded in for **every
thread that links `builtin:plan`**, not only a thread started on a task. It is resolved at every
spawn, so a respawn, a revive and a rewind see the plan as it is now.

It carries:

- the anchor's key, title and column, or "no plan yet" and the sentence that `plan_set` makes one;
- the current todos with their status, so the agent starts from them without a call;
- the rules: use `plan_set` for the plan and todos rather than the runtime's own list; keep one
  item in progress; mark an item the moment it is done with `plan_step`; close the plan before
  the turn ends (every item completed, or blocked with a reason in `plan_note`); finish with one
  `plan_note` summary;
- for a thread started on a task, the existing paragraph kept as is: read it with `tasks_get`,
  move it to a done column when finished, never when stopped or blocked.

A thread that links only `builtin:harness` and was started on a task keeps today's trailer
unchanged, so nothing regresses where `builtin:plan` is not linked. A workflow step is told nothing, as
today.

## Runtimes

The principle from `AGENT.md` holds: what the harness believes about a runtime is a column on its
row, never a comparison against its id.

| Runtime | Its own todo tool | What we do |
| --- | --- | --- |
| Daedalus agent | `write_todos` (`agent/src/tools/plan.ts`) | When `builtin:plan` is linked, `plan_set` replaces it and the Planning section names `plan_set`. Unlinked, `write_todos` stays exactly as it is. Which of the two the section names is a property of the thread's tool set, not of the model. |
| Claude Code | `TodoWrite` | Add a `plan: ["TodoWrite"]` key to `BUILTIN_TOOLS["claude-code"].tools` (`server/src/registry.ts:617`). Linking `builtin:plan` disallows it and adds the allow rule for the `mcp__plan` namespace, because without that rule Claude Code's auto-mode classifier reads the MCP call as circumvention and blocks it. The existing seed backfill pattern (`withSubagentTools`) adds the key to a row that already has built-ins and leaves a user-edited row alone. |
| Codex | its own plan tool | Declares no `builtinTools`, so it cannot be switched off. Prompt only: the trailer says to use `plan_set`. Its native plan still draws as a `PlanItem` in that thread, so a person sees both. Whether codex-acp exposes a door to disable it is not known and is the open item below. |
| OpenCode | its own todo tool | Same as Codex: no declared built-ins, prompt only. |

`BuiltinToolOverrides` and `AgentDef.builtinTools` are descriptive columns on the row, so a user
who repoints `command` at a fork repoints the `plan` list with it, and nothing outside
`registry.ts` spells `TodoWrite`.

## Prompt and doc surfaces

- **`agent/src/turn.ts` Planning section** and **`agent/src/model-prompts.ts`** (the line that
  sends a long plan's progress to `write_todos`): name `plan_set` and `plan_step` when linked,
  `write_todos` otherwise, and tell a resumed thread to start with `plan_get`. Per-model prompts
  are the user's to override, so only the shipped defaults change.
- **`server/src/personas.ts`**: the trailer above.
- **`server/src/library.ts`**: the `plan` entry's description (name "Plan"), and the `harness` description
  reworded so plans and todos point at `plan` and the harness server stays "everything else".
- **`AGENT.md` and `CLAUDE.md`** (separate files here, not a symlink): one rule. Working plans and
  todos live on tasks. `docs/plans/` is for design docs that ship with the repo, and each cites
  the task key that tracked its build. Linked to this doc.
- **`docs/tasks.md`**: the anchor, checklist status and the four tools, in "Agents and tasks".
- **`CHANGELOG.md`**: under `[Unreleased]`, one line per user-visible change.

## Client

- **A tool view for `plan_set`, `plan_step`, `plan_get`** in `components/tool-views/`, matched on
  the tool's leaf name (the rule: no component matches a vendor tool name). It draws the same
  `PlanItem` list the agent's own plan draws, headed with the task key, which opens the task.
- **The checklist and the card** learn `in_progress` (above).
- **No new store slice.** The plan on the board is a route answer, so it is TanStack Query and is
  invalidated by the write, like every other task write.

## Risks

- **Two sources of truth where a runtime's tool cannot be switched off** (Codex, OpenCode). The
  prompt is the only guard, and a model can ignore it. Accepted for now, because the alternative
  is to leave those runtimes with no board plan at all. A native plan on those runtimes is
  visible in the transcript but not on the board.
- **A permission prompt per MCP call.** Each plan tool call may ask the person to approve. The
  namespace allow rule handles Claude Code. For the others, the plan tools should be read as
  low-risk by whatever the thread's mode does with MCP calls, and this needs confirming on each
  runtime before the default-on change.
- **Board noise.** One card per planning thread adds up. Mitigations: lazy creation, the `plan`
  label and a `Plans` list so it filters out, and archiving the anchor of a closed or deleted
  thread (a decision for the build, not for this design).
- **Shared anchors race**, handled by `expectedUpdatedAt`; the refusal path needs a test.
- **Description ownership.** A person edits the description in the detail panel while an agent
  writes `## Plan`. The write is a read-modify-write of the section only, guarded by the same
  `updatedAt`.
- **A thread whose anchor task is deleted.** `sessions.taskId` is a plain pointer, so it dangles.
  `plan_get` answers an empty plan and `plan_set` makes a new anchor and rewrites the pointer, the
  same "undefined when the task is gone" bargain `taskBrief` already makes.

## Steps

0. **Settle the open items** below, in particular what Codex and OpenCode let us switch off.
1. **Checklist status.** The optional field, the `done` derivation and the read helper, in
   `schema.ts` and `tasks-board.ts`. Extend `pnpm test:boards`. No `db:push`.
2. **The plan module.** Anchor resolution, `getPlan`, `setPlan`, `stepPlan` and `notePlan` in
   `task-threads.ts` (or a `plan-board.ts` beside it), with the description-section merge and the
   `updatedAt` guard. Tests against the temp database, as `test:boards` does.
3. **The server.** `builtin:plan` (kind `plan`, name "Plan") in `BuiltinMcp`, `BUILTIN_MCP`, `THREAD_SCOPED_BUILTINS`, the
   loopback tools, the `FEATURES` entry, and `requiredMcp` for the Daedalus agent. Test through
   the harness-MCP test (`test:harness-mcp`).
4. **The trailer.** `taskInstructions` becomes the plan trailer, fed by a plan reading resolved at
   every spawn. Extend the persona and trailer tests.
5. **Runtimes.** The `plan` key in `BUILTIN_TOOLS["claude-code"]` with its seed backfill and the
   `mcp__plan` namespace allow rule; the Daedalus agent's tool swap in `agent/src/tools/index.ts`. Agent tests.
6. **The client.** The tool view and the three-state checklist and card. `tsc -b`.
7. **Prompts and docs.** The Planning section, model prompts, library descriptions, `AGENT.md`,
   `CLAUDE.md`, `docs/tasks.md`, `CHANGELOG.md`.
8. **Verify.** `pnpm test` in `server/` and `agent/`, `pnpm exec tsc --noEmit` (server),
   `pnpm exec tsc -b` (client), then one real thread per runtime: plan, step, respawn, and read
   the plan back from the board.

## Open questions

- **Can Codex and OpenCode switch their own plan tool off?** Check `codex-acp` and OpenCode's
  config. If either can, it is a new `via` door on `BuiltinToolOverrides`; if not, they stay prompt
  only.
- **Which board does a lazily created anchor go on?** Default above: the project's board, else
  the default board, in a `Plans` list.
- **Does `write_todos` survive?** Default above: only for a thread that does not link
  `builtin:plan`.
- **Is `builtin:plan` default-on for anyone besides the Daedalus agent?** Default above: no, a
  pick, because it creates a card per thread.
- **Does closing or deleting a thread archive its anchor?** Not decided. Archiving hides the
  noise but also hides the record.
- **Does `docs/plans/` stay?** Default above: yes, for design docs that ship, citing the task key.
