# Tasks

The harness's own task workspace: `/board/<boardId>`, backed by
`server/src/boards.ts` + `server/src/tasks-board.ts` + `server/src/routes/tasks.ts`
on the server and `deprecated/client/src/components/tasks/` on the client. Standalone — no
foreign keys to sessions or agents. Two things write to it from the agent side:
a signal's `task.create` step, and a thread started on a task (below).

## Model

- **A board is a project of work, not a kanban.** It owns a `key` (`WEB`), its
  columns (`board_statuses`), lists (`board_lists`), sprints, saved views
  (`board_views`) and custom field definitions (`boards.custom_fields`).
  `projectId` is a pointer at a project and nothing more: a project's deletion
  leaves the board standing.
- **Lists group tasks within a board.** A board owns many lists; a task optionally
  belongs to one (`tasks.listId`). Lists provide collapsible sections in list
  view and tree nodes in the board rail. A list has a name, optional colour and
  an optional group heading. Deleting a list unlists its tasks rather than
  deleting them. `listId` is nullable on purpose (same reason as `number`).
- **A task's key is minted, not stored as text.** `tasks.number` is a per-board
  sequence taken from `boards.next_number` inside the create transaction, so two
  creates on one board can never share a number; the client draws `KEY-n`. A task
  moved to another board takes a fresh number from that board. Pre-key rows
  have no number and `ensureDefaultBoard` backfills them at boot, in creation
  order — the same idempotent seed that made legacy statuses legible.
- **A column has a category, and the category is what the harness knows.**
  `board_statuses.category` is `todo | in_progress | done`. Entering a `done`
  column stamps `tasks.completedAt`; leaving one clears it; recategorising a
  column re-stamps every task in it. Sprint progress, the "done this week"
  reading and the strike-through all read the stamp, never the column's name.
  `wip_limit` is advisory — the board shows a column over it, nothing refuses
  the move.
- **Multi-assignee support.** `tasks.assignees` is a JSON string-array of names.
  `tasks.assignee` is the legacy single-assignee field, kept for backward
  compatibility — the first entry in `assignees` is the primary. Both are
  writable through the API; `assignees` wins when both are set on create.
- **Time tracking.** `tasks.timeEstimate` and `tasks.timeTracked` are integer
  minutes. Null = none. Stored and writable through the API; the client draws
  neither yet.
- **The tree is one column.** `tasks.parent_id` is an epic's children or a
  task's subtasks, read either way by the parent's `type`. A parent must be on
  the same board and never a descendant (`assertParent` walks up). Deleting a
  parent *detaches* its children; a board move detaches them too.
- **Every change is written to `task_activity` by the one function that writes
  tasks** (`updateTask`, plus `created`/`commented`/`linked` markers), so the
  detail panel shows a history without diffing rows. Ids stay ids in the log;
  the client resolves names against the board it has.
- **Sprints are `planned → active → closed`, one active per board.** Starting
  a second is refused rather than silently closing the first. Completing one
  asks where the open tasks go (`backlog` or `next`, creating the next sprint
  if there is none) — the same shape as a column delete asking where its tasks
  go. Done tasks stay on the closed sprint as its record.
- **Links are directed rows** (`task_links`: `blocks | relates | duplicates`),
  read from both ends; `relates` is symmetric and de-duplicated either way.
- **Custom fields are declared on the board and valued on the task**
  (`tasks.custom`, keyed by the field's id, so a rename keeps the values).
- **`tasks.number` and `tasks.archived` are nullable, on purpose.** drizzle-kit
  reads a NOT NULL column whose default is `0`/`false` as having *no* default
  and plans a `delete from tasks` before adding it to a populated table (and a
  SQL-spelled default makes it rebuild the table on every push). A nullable
  column is a plain `ALTER TABLE … ADD` with no data-loss path. Null reads as
  "unnumbered" (boot backfills it) and "not archived".
- **No foreign keys, on purpose.** Every cascade is written out by hand in one
  transaction (`deleteBoard`, `deleteStatus`, `deleteSprint`, `deleteTask`,
  `deleteList`), because a column delete is a question ("where do its tasks
  go?") and a task delete must not take its children. `reconcileTaskStatuses`.

## Agents and tasks

`sessions.task_id` is a plain pointer (no foreign key, like everything here) set
when a thread is created on a task — the task detail's **Work on this** mints a
draft with it. Everything else is the thread's side of the seam
(`server/src/task-threads.ts`); `tasks-board.ts` still never learns what a thread
is.

- **The agent reaches the board through `builtin:harness`**, never a bespoke
  tool: `POST /api/sessions` with a `taskId` puts that row in the library if it
  never was and in the thread's own picks, because instructions naming tools the
  thread cannot call are worse than none.
- **The spawn trailer names the task** (`taskInstructions`, `personas.ts`): key,
  title, id, the column the card is in, and every column id of its board, so
  moving it costs no lookup. It is resolved at *every* spawn, so a respawn sees
  the card as it is now. A workflow step is told nothing — it has no harness MCP.
- **Who wrote it is said by the harness, never by the agent.** The `/hm` loopback
  sets `x-harness-actor` (`"<agent name> · <thread title>"`); `routes/tasks.ts`
  hands it to `createTask`/`updateTask`/`bulkUpdate`/`addComment`/`addLink`, which
  write it as `task_comments.author` (outranking a claimed `author` in the body)
  and `task_activity.actor`. The browser sends no such header, so null = a person.
- **A card moves when work starts, and not when it ends.** The first `turn_started`
  moves a to-do card to the board's first in-progress column (`noteTurnStarted`);
  anything else — already moving, done, no such column — is left where the person
  put it. Completing is the agent's call through `tasks_update`, on the trailer's
  instruction: a turn ending is not the work being done.
- The thread is marked in the task's history (`field: "thread"`, `to.sessionId`),
  and the detail's Threads section is a read of the sessions the client already
  holds.

## Plans on tasks

A thread's plan and todos are one task, kept through the `plan` MCP server
(`builtin:plan`, `server/src/plan-mcp.ts`; design and deviations in
`docs/plans/plan-mcp.md`). `server/src/plan-board.ts` is the one file that holds
both ends of the seam, beside `task-threads.ts`; `tasks-board.ts` still never
learns what a thread is.

- **The anchor.** A thread started on a task plans on that card. Any other thread
  gets one the first time it writes a plan: titled from the thread, labelled
  `plan`, in a `Plans` list on its project's board (else the default one), in the
  board's first in-progress column — the thread is already working, and
  `noteTurnStarted` only moves a card waiting in a to-do one. It is adopted into
  `sessions.taskId` (`SessionManager.setTaskId`), so the next spawn, "Work on this"
  and the Threads section treat it like a hand-made card. A deleted anchor is no
  plan, and the next write makes a new one.
- **The checklist has a third state.** `ChecklistItem.status` is `pending |
  in_progress | completed`; `done` is `status === "completed"`. Both are stored, a
  write that names `status` wins over `done`, and a row from before it reads as
  its `done`. The checkbox on the board sends both.
- **The prose is a section.** `## Plan` in the description, to the next level 1 or
  2 heading outside a code fence; the plan's own headings are lowered to level 3 so
  it cannot end itself. A person's text above and below is never replaced.
- **A plan has a `rev`** — a hash of the todos and the prose, nothing else — and a
  `plan_set` that names an `expectedRev` which is no longer current is refused as
  `{applied: false, plan}` with nothing written. A comment or a column move does
  not change it; a step does.
- **Routes.** `GET/PUT /api/sessions/:id/plan`, `POST …/plan/step` and
  `…/plan/notes` (feature `planBoard`); a subagent has no plan (409). Writes
  carry the loopback's actor like every other task write. Every board write also
  emits a `tasks` invalidate hint (`onBoardWrite`, `tasks-board.ts`), which
  refreshes the composer's checklist reading on every connected device.
- **The composer shows it.** `TodoIndicator` reads the plan from the board when a
  thread has one (the ring, the popover headed `Plan · KEY`, the prose, and
  **Open on board**) and falls back to the transcript's own list otherwise.
- **It rides every runtime, replaces the runtime's own list where it can.**
  Claude Code's `TodoWrite` is `builtinTools.tools.plan` (disallowed, with an
  allow rule for `mcp__plan`); the Daedalus agent drops `write_todos` and never
  defers the four tools. A runtime that declares no built-ins is told in the spawn
  trailer (`planInstructions`, `personas.ts`), which carries the todos as they
  stand at every spawn.

## API

`GET /api/boards` answers everything the switcher needs in one request —
boards, statuses, sprints, views, and lists. Tasks are `GET /api/tasks` (all
boards; the client filters), `GET /api/tasks/:id` for the detail (comments,
activity, links, children), `GET /api/tasks/by-key/:key` for deep links. Writes
answer with the row(s) they changed: `POST /api/tasks/reorder` the whole list,
`POST /api/tasks/bulk` the rows it touched. Comments and links hang off
`/api/tasks/:id/…` and are deleted by their own id.

Lists: `POST /api/boards/:id/lists`, `PATCH /api/lists/:id`,
`DELETE /api/lists/:id`, `POST /api/boards/:id/lists/reorder`.

## Client

- **The pure half is `lib/tasks-view.ts`**: filters, grouping, sorting, the
  derived facts (overdue, checklist progress, sprint progress) and the
  `ViewState` ↔ saved-view mapping. A saved view is exactly one `ViewState`,
  read defensively (`viewStateFrom`) because the server stores it free-form.
- **How a board is read is the reader's, not the board's.** Which board was
  last open, the layout, the live filters and which saved view they came from
  are all `localStorage` per board; a *saved* view is the deliberate exception
  and lives on the server so it can be shared.
- **One contract for every view** (`components/tasks/types.ts: ViewProps`):
  the board's rows, the visible list, the full list for parents, the lists,
  and the verbs. A view never touches the query cache; the page (`index.tsx`)
  is the one place that does. Views: board (kanban, dnd-kit, WIP limits,
  quick-add per column), list (grouped, collapsible, quick-add inherits the
  group), table (columns are the view's, every cell is a picker), calendar
  (by due date), timeline (bars from start to due, children under their
  parent), sprints (active, planned, backlog, closed).
- **The shell reflows on the workspace's width, never the window's.** The
  workspace root is the `@container`: the board rail appears from `@panel-lg`,
  labels and the count from `@panel-sm`, and `useIsNarrow(root)` picks the few
  different trees (filters as a sheet, the table's rows, the calendar agenda).
  The mode switch is the kit `TabBar`; filters are `FiltersBar`; group, sort and
  table columns share one Display popover. A selection's verbs float over the
  view's foot, which pads by `--tasks-foot` so nothing hides under them.
- **The atoms and the pickers are one file** (`fields.tsx`) so the card, the
  row, the table cell, the detail panel and the bulk bar agree on what a
  priority looks like and how a status is chosen.
- **The detail dialog is one column on a narrow panel, properties beside it from `@panel-md`,
  and the description saves itself.** Status, priority and
  assignee pickers, inline tags, then an always-on Tiptap editor (H1-H3, GFM task lists, code
  block, a markdown-source toggle) whose value stays markdown. A draft is written after a
  700ms pause and flushed on Done, close or opening another task — never on a Save button.
- **The open task is a search param** (`?task=<id>`), so a task is a URL that
  survives reload and can be copied; opening a task on another board navigates
  to that board.
- **The cache reconciles from the answer.** Create/update upsert the row (and
  patch the open detail's `task`), reorder adopts the list verbatim, bulk
  merges; the writes that rehome tasks (column delete, board delete, sprint
  close/delete, category change) invalidate the list too. A task's detail is
  its own key (`taskDetailKey`), invalidated by anything that touches it.

## Tests

`cd server && pnpm test:boards` — keys and numbering, backfill, completion
stamping, the parent rules, activity, sprints, bulk, plus the original column
and reorder contracts. Runs against a temp database; delete
`/tmp/daedalus-test-boards` after a schema change so it is re-pushed.
