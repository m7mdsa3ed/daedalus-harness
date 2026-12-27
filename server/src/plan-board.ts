/*
 * A thread's plan, kept on the task board (`docs/plans/plan-mcp.md`).
 *
 * The plan is ONE task — the thread's anchor — and nothing new is stored: the
 * todos are the task's checklist (`ChecklistItem.status`), the plan's prose is
 * a `## Plan` section of its description, and every write is an ordinary task
 * write, so the activity log and the comments already say who did what.
 *
 *  - A thread started on a task (`sessions.taskId`) plans on that card: the
 *    plan is the work on something a person already wrote.
 *  - Any other thread gets an anchor the first time it writes a plan — never
 *    for a draft, and never for a thread that makes no plan — and adopts it
 *    through `adopt`, so the next spawn, "Work on this" and the task's Threads
 *    section see it like a hand-made card.
 *
 * `tasks-board.ts` stays standalone: this file is the only one that holds both
 * ends of the thread/plan seam, beside `task-threads.ts`'s own.
 */
import { createHash, randomUUID } from "node:crypto";
import type { ChecklistItem, ChecklistStatus } from "./db/index.js";
import { DEFAULT_BOARD_ID, createList, getBoard, getStatus, listBoards, listLists, listStatuses } from "./boards.js";
import { HttpError } from "./http-error.js";
import type { Session } from "./sessions.js";
import { noteThreadLinked } from "./task-threads.js";
import { addComment, checklistStatus, createTask, getTask, record, updateTask, type Task } from "./tasks-board.js";

/** The label an agent-made anchor carries: what the board filters the plans out
    by, and what says a person did not write this card. */
export const PLAN_LABEL = "plan";
/** The list an agent-made anchor is filed in, on its board. */
const PLAN_LIST = "Plans";
/** The description's section the plan's prose lives in. */
const PLAN_HEADING = "## Plan";

/** What a plan needs to know about the thread it is for. */
export type PlanThread = Pick<Session, "id" | "agentId" | "title" | "taskId" | "projectId">;

export interface PlanStep {
  id: string;
  text: string;
  status: ChecklistStatus;
}

/** A todo, with its sub-steps when it has any — one level, never deeper. */
export interface PlanTodo extends PlanStep {
  steps?: PlanStep[];
}

export interface Plan {
  /** The anchor, or null when the thread has none yet. */
  task: { id: string; key: string; title: string; status: string } | null;
  /** The plan's prose; empty when there is none. */
  markdown: string;
  todos: PlanTodo[];
  /** A version of the plan itself — the todos and the prose, nothing else — so a
      comment on the card, or a move to another column, does not make a write
      that was read before it stale. */
  rev: string;
  /** Counts todos and sub-steps alike, as the card does. */
  progress: { done: number; total: number };
}

export interface PlanInput {
  todos: { text: string; status: ChecklistStatus; steps?: { text: string; status: ChecklistStatus }[] }[];
  markdown?: string;
  /** Renames the anchor, but only one an agent made (`PLAN_LABEL`). */
  title?: string;
  /** The `rev` this write was made from. A different current one refuses it. */
  expectedRev?: string;
}

/** A write that was refused is an answer, not an error: the caller reads the
    plan it was refused against and writes again. */
export type PlanWrite = { applied: true; plan: Plan } | { applied: false; reason: "stale"; plan: Plan };

export interface StepInput {
  /** A todo's id, or its 1-based position in the list. */
  id?: string;
  index?: number;
  /** With `index`: the 1-based position of a sub-step inside that todo. */
  sub?: number;
  status: ChecklistStatus;
  note?: string;
}

/** Called once, with the id, when a thread is given an anchor it did not have. */
export type AdoptAnchor = (taskId: string) => void | Promise<void>;

// ---- the description's plan section ----

const isFence = (line: string): boolean => /^\s*(```|~~~)/.test(line);
/** A heading that closes the plan section: level 1 or 2, outside a code fence. */
const closesSection = (line: string): boolean => /^#{1,2}\s/.test(line);

function splitDescription(description: string | null): { before: string; body: string; after: string } | null {
  const lines = (description ?? "").split("\n");
  const start = lines.findIndex((l) => l.trim() === PLAN_HEADING);
  if (start === -1) return null;
  let end = lines.length;
  let fenced = false;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (isFence(line)) fenced = !fenced;
    else if (!fenced && closesSection(line)) {
      end = i;
      break;
    }
  }
  return {
    before: lines.slice(0, start).join("\n"),
    body: lines.slice(start + 1, end).join("\n"),
    after: lines.slice(end).join("\n"),
  };
}

/** The plan's prose. */
export function planMarkdown(description: string | null): string {
  return splitDescription(description)?.body.trim() ?? "";
}

/** Level 1 and 2 headings become level 3 outside code, so the plan can never
    contain the heading that would end its own section. */
function demoted(markdown: string): string {
  let fenced = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (isFence(line)) {
        fenced = !fenced;
        return line;
      }
      return fenced ? line : line.replace(/^#{1,2}(\s)/, "###$1");
    })
    .join("\n");
}

/** `description` with the plan section replaced (or appended), the person's own
    text above and below it untouched. */
export function withPlanMarkdown(description: string | null, markdown: string): string {
  const section = `${PLAN_HEADING}\n\n${demoted(markdown).trim()}`;
  const parts = splitDescription(description);
  if (!parts) return [(description ?? "").trimEnd(), section].filter(Boolean).join("\n\n");
  return [parts.before.trimEnd(), section, parts.after.trim()].filter(Boolean).join("\n\n");
}

// ---- reading ----

const planRev = (checklist: ChecklistItem[], markdown: string): string =>
  createHash("sha1")
    .update(JSON.stringify([checklist.map((i) => [i.id, i.text, checklistStatus(i), i.parentId ?? null]), markdown]))
    .digest("hex")
    .slice(0, 12);

async function describe(task: Task): Promise<Plan> {
  const [board, status] = await Promise.all([getBoard(task.boardId), getStatus(task.statusId)]);
  const markdown = planMarkdown(task.description);
  const row = (i: ChecklistItem): PlanStep => ({ id: i.id, text: i.text, status: checklistStatus(i) });
  const todos = task.checklist
    .filter((i) => !i.parentId)
    .map((i): PlanTodo => {
      const steps = task.checklist.filter((s) => s.parentId === i.id).map(row);
      return steps.length ? { ...row(i), steps } : row(i);
    });
  return {
    task: {
      id: task.id,
      key: board && task.number ? `${board.key}-${task.number}` : task.id,
      title: task.title,
      status: status?.name ?? task.statusId,
    },
    markdown,
    todos,
    rev: planRev(task.checklist, markdown),
    progress: counts(task.checklist),
  };
}

const EMPTY: Plan = { task: null, markdown: "", todos: [], rev: planRev([], ""), progress: { done: 0, total: 0 } };

/** The thread's anchor, or undefined: a thread that never made a plan, or one
    whose task has since been deleted (`sessions.taskId` is a plain pointer). */
const anchorOf = async (thread: PlanThread): Promise<Task | undefined> => (thread.taskId ? getTask(thread.taskId) : undefined);

/** The thread's plan. Creates nothing. */
export async function getPlan(thread: PlanThread): Promise<Plan> {
  const task = await anchorOf(thread);
  return task ? describe(task) : EMPTY;
}

// ---- writing ----

/** The board an agent-made anchor goes on: the thread's project's own, else the
    default one. */
async function anchorBoard(thread: PlanThread) {
  const boards = await listBoards();
  const board = boards.find((b) => b.projectId === thread.projectId) ?? (await getBoard(DEFAULT_BOARD_ID)) ?? boards[0];
  if (!board) throw new HttpError("there is no board to keep a plan on", 409);
  return board;
}

async function createAnchor(thread: PlanThread, actor: string | undefined, adopt: AdoptAnchor): Promise<Task> {
  const board = await anchorBoard(thread);
  const list = (await listLists(board.id)).find((l) => l.name === PLAN_LIST) ?? (await createList(board.id, { name: PLAN_LIST }));
  /* The thread is already working, so the card starts where work is: the board's
     first in-progress column, else its first. `noteTurnStarted` only ever moves
     a card that is waiting in a to-do one, and this turn has started. */
  const columns = await listStatuses(board.id);
  const status = columns.find((c) => c.category === "in_progress") ?? columns[0];
  const task = await createTask(
    {
      title: thread.title.trim().slice(0, 500) || "Plan",
      boardId: board.id,
      listId: list.id,
      ...(status ? { statusId: status.id } : {}),
      labels: [PLAN_LABEL],
    },
    actor,
  );
  await adopt(task.id);
  await noteThreadLinked({ ...thread, taskId: task.id });
  return task;
}

const counts = (checklist: ChecklistItem[]) => ({
  done: checklist.filter((i) => checklistStatus(i) === "completed").length,
  total: checklist.length,
});

/** Replace the plan wholesale, as `write_todos` does. An item that keeps its
    text keeps its id, so the history reads as edits and not as a delete and a
    re-add. */
export async function setPlan(
  thread: PlanThread,
  input: PlanInput,
  actor: string | undefined,
  adopt: AdoptAnchor,
): Promise<PlanWrite> {
  let task = await anchorOf(thread);
  if (task && input.expectedRev !== undefined) {
    const current = await describe(task);
    if (current.rev !== input.expectedRev) return { applied: false, reason: "stale", plan: current };
  }
  task ??= await createAnchor(thread, actor, adopt);

  const previous = [...task.checklist];
  /* Matched among siblings only: two todos may each have an "Add tests". */
  const idFor = (text: string, parentId?: string) => {
    const at = previous.findIndex((p) => p.text === text && p.parentId === parentId);
    return (at === -1 ? undefined : previous.splice(at, 1)[0])?.id ?? randomUUID();
  };
  const checklist = input.todos.flatMap((todo) => {
    const id = idFor(todo.text);
    return [
      { id, text: todo.text, status: todo.status },
      ...(todo.steps ?? []).map((step) => ({ id: idFor(step.text, id), text: step.text, status: step.status, parentId: id })),
    ];
  });
  const agentMade = task.labels.includes(PLAN_LABEL);
  const updated = await updateTask(
    task.id,
    {
      checklist,
      ...(input.markdown !== undefined ? { description: withPlanMarkdown(task.description, input.markdown) } : {}),
      ...(input.title && agentMade ? { title: input.title } : {}),
    },
    actor,
  );
  if (!updated) throw new HttpError("the plan's task is gone", 404);
  /* `updateTask` does not track the checklist, so the plan says its own change. */
  await record(updated.id, Date.now(), "plan", counts(task.checklist), counts(updated.checklist), actor);
  return { applied: true, plan: await describe(updated) };
}

const requireAnchor = async (thread: PlanThread): Promise<Task> => {
  const task = await anchorOf(thread);
  if (!task) throw new HttpError("this thread has no plan yet — write one with plan_set first", 409);
  return task;
};

/** Move one todo to a new state. */
export async function stepPlan(thread: PlanThread, input: StepInput, actor: string | undefined): Promise<Plan> {
  const task = await requireAnchor(thread);
  const top = task.checklist.filter((i) => !i.parentId)[(input.index ?? 0) - 1];
  const item =
    input.id !== undefined
      ? task.checklist.find((i) => i.id === input.id)
      : input.sub === undefined
        ? top
        : top && task.checklist.filter((i) => i.parentId === top.id)[input.sub - 1];
  if (!item) {
    const where = input.sub === undefined ? `${input.index}` : `${input.index}.${input.sub}`;
    throw new HttpError(input.id !== undefined ? `no todo with id ${input.id}` : `no todo at position ${where}`, 404);
  }
  const checklist = task.checklist.map((i) => (i === item ? { ...i, status: input.status } : i));
  const updated = await updateTask(task.id, { checklist }, actor);
  if (!updated) throw new HttpError("the plan's task is gone", 404);
  await record(updated.id, Date.now(), "plan", counts(task.checklist), counts(updated.checklist), actor);
  if (input.note) await addComment(task.id, { body: `${item.text} — ${input.note}` }, actor);
  return describe((await getTask(task.id)) ?? updated);
}

/** A comment on the anchor, its author said by the harness. */
export async function notePlan(thread: PlanThread, body: string, actor: string | undefined): Promise<Plan> {
  const task = await requireAnchor(thread);
  await addComment(task.id, { body }, actor);
  return describe((await getTask(task.id)) ?? task);
}
