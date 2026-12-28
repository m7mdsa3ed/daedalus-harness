// Self-check for plan-board.ts: a thread's plan is one task — its checklist for
// the todos (with the third state), a `## Plan` section of its description for
// the prose — and nothing new is stored.
//
// Runs against a real (temp) database. Run: pnpm test:plan-board
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import {
  boardLists as boardListsTable,
  boardStatuses as boardStatusesTable,
  boards as boardsTable,
  db,
  sprints as sprintsTable,
  taskActivity as taskActivityTable,
  taskComments as taskCommentsTable,
  taskLinks as taskLinksTable,
  tasks as tasksTable,
} from "../src/db/index.js";
import { createBoard, ensureDefaultBoard } from "../src/boards.js";
import { HttpError } from "../src/http-error.js";
import { planInstructions, replacedTools, withInstructionTrailers } from "../src/personas.js";
import type { TaskBrief } from "../src/task-threads.js";
import {
  getPlan,
  notePlan,
  planMarkdown,
  setPlan,
  stepPlan,
  withPlanMarkdown,
  type PlanThread,
} from "../src/plan-board.js";
import { addComment, createTask, deleteTask, getTask, getTaskDetail, updateTask } from "../src/tasks-board.js";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push(`${name}\n    ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

async function reset() {
  await db.delete(tasksTable);
  await db.delete(boardListsTable);
  await db.delete(boardStatusesTable);
  await db.delete(boardsTable);
  await db.delete(sprintsTable);
  await db.delete(taskActivityTable);
  await db.delete(taskCommentsTable);
  await db.delete(taskLinksTable);
  await ensureDefaultBoard();
}

const thread = (over: Partial<PlanThread> = {}): PlanThread => ({
  id: "thread-1",
  agentId: "claude-code",
  title: "Fix the flaky login test",
  taskId: null,
  projectId: "project-1",
  ...over,
});

const ACTOR = "Claude Code · Fix the flaky login test";
const todo = (text: string, status: "pending" | "in_progress" | "completed" = "pending") => ({ text, status });

/** A thread whose adoption is written back to it, as `SessionManager.setTaskId` does. */
function adopting(t: PlanThread) {
  const adopted: string[] = [];
  return {
    adopted,
    adopt: (taskId: string) => {
      adopted.push(taskId);
      t.taskId = taskId;
    },
  };
}

console.log("plan-board");

await test("a checklist item has three states, and done is derived from them", async () => {
  await reset();
  const task = await createTask({
    title: "T",
    checklist: [
      { text: "old style done", done: true },
      { text: "old style open" },
      { text: "working", status: "in_progress" },
      { text: "status wins over done", done: true, status: "pending" },
      { text: "finished", status: "completed" },
    ],
  });
  assert.deepEqual(
    task.checklist.map((i) => [i.status, i.done]),
    [
      ["completed", true],
      ["pending", false],
      ["in_progress", false],
      ["pending", false],
      ["completed", true],
    ],
  );
});

await test("a row written before status existed reads as its done", async () => {
  await reset();
  const task = await createTask({ title: "T" });
  await db.update(tasksTable).set({ checklist: [{ id: "a", text: "x", done: true }, { id: "b", text: "y", done: false }] }).where(eq(tasksTable.id, task.id));
  const plan = await getPlan(thread({ taskId: task.id }));
  assert.deepEqual(plan.todos.map((t) => t.status), ["completed", "pending"]);
  assert.deepEqual(plan.progress, { done: 1, total: 2 });
});

await test("sub-steps: written nested, stored flat, moved by position, and kept by a sender that drops them", async () => {
  await reset();
  const t = thread();
  const { adopt } = adopting(t);
  const todos = [
    { ...todo("server", "in_progress"), steps: [todo("Add tests", "in_progress"), todo("docs")] },
    { ...todo("client"), steps: [todo("Add tests")] },
  ];
  const first = await setPlan(t, { todos }, ACTOR, adopt);
  assert.deepEqual(first.plan.todos.map((x) => [x.text, x.steps?.map((s) => s.text)]), [["server", ["Add tests", "docs"]], ["client", ["Add tests"]]]);
  assert.deepEqual(first.plan.progress, { done: 0, total: 5 });

  const again = await setPlan(t, { todos }, ACTOR, adopt);
  assert.deepEqual(again.plan.todos, first.plan.todos, "an unchanged write keeps every id");

  const stepped = await stepPlan(t, { index: 2, sub: 1, status: "completed" }, ACTOR);
  assert.deepEqual([stepped.todos[0]!.steps![0]!.status, stepped.todos[1]!.steps![0]!.status], ["in_progress", "completed"]);
  await assert.rejects(stepPlan(t, { index: 1, sub: 3, status: "completed" }, ACTOR), /no todo at position 1\.3/);
  assert.equal((await stepPlan(t, { index: 2, status: "in_progress" }, ACTOR)).todos[1]!.status, "in_progress", "index counts todos only");

  const stored = (await getTask(t.taskId!))!.checklist;
  await updateTask(t.taskId!, { checklist: stored.map(({ parentId: _, ...item }) => item) });
  assert.deepEqual((await getPlan(t)).todos.map((x) => x.steps?.length), [2, 1], "a sender that knows nothing of steps");

  await updateTask(t.taskId!, { checklist: stored.filter((i) => i.text !== "server") });
  assert.deepEqual((await getPlan(t)).todos.map((x) => [x.text, x.steps?.length]), [["Add tests", undefined], ["docs", undefined], ["client", 1]], "orphans are lifted");
});

await test("no plan: reading creates nothing", async () => {
  await reset();
  const plan = await getPlan(thread());
  assert.equal(plan.task, null);
  assert.deepEqual(plan.todos, []);
  assert.equal((await db.select().from(tasksTable)).length, 0);
});

await test("the first plan_set makes an anchor the thread adopts", async () => {
  await reset();
  const t = thread();
  const { adopted, adopt } = adopting(t);
  const out = await setPlan(t, { todos: [todo("read the test", "in_progress"), todo("fix it")], markdown: "Find the race." }, ACTOR, adopt);
  assert.ok(out.applied);
  assert.equal(adopted.length, 1);
  const task = (await getTask(adopted[0]!))!;
  assert.equal(task.title, "Fix the flaky login test");
  assert.deepEqual(task.labels, ["plan"]);
  assert.equal(task.boardId, "default", "no board of the project's, so the default one");
  assert.equal(task.statusId, "in_progress", "the thread is already working, so the card starts in progress");
  assert.ok(task.listId, "filed in a list");
  const list = (await db.select().from(boardListsTable).where(eq(boardListsTable.id, task.listId!)))[0]!;
  assert.equal(list.name, "Plans");
  assert.deepEqual(out.plan.todos.map((x) => [x.text, x.status]), [["read the test", "in_progress"], ["fix it", "pending"]]);
  assert.equal(out.plan.markdown, "Find the race.");
  assert.match(out.plan.task!.key, /-\d+$/);
  const activity = (await getTaskDetail(task.id))!.activity;
  assert.ok(activity.some((a) => a.field === "created" && a.actor === ACTOR));
  assert.ok(activity.some((a) => a.field === "thread"), "the thread is marked in the card's history");
  assert.ok(activity.some((a) => a.field === "plan" && a.actor === ACTOR));
});

await test("a second plan_set reuses the anchor, and a todo that keeps its words keeps its id", async () => {
  await reset();
  const t = thread();
  const { adopted, adopt } = adopting(t);
  const first = await setPlan(t, { todos: [todo("a"), todo("b"), todo("a")] }, ACTOR, adopt);
  const second = await setPlan(t, { todos: [todo("a", "completed"), todo("b", "in_progress"), todo("c"), todo("a")] }, ACTOR, adopt);
  assert.equal(adopted.length, 1, "adopted once");
  assert.equal((await db.select().from(tasksTable)).length, 1);
  assert.ok(first.applied && second.applied);
  const [a1, b, a2] = first.plan.todos;
  const ids = second.plan.todos.map((x) => x.id);
  assert.equal(ids[0], a1!.id);
  assert.equal(ids[1], b!.id);
  assert.equal(ids[3], a2!.id, "duplicates pair off one to one");
  assert.notEqual(ids[2], a1!.id);
});

await test("a thread started on a task plans on that card, and adopts nothing", async () => {
  await reset();
  const card = await createTask({ title: "Ship the feature", description: "The brief a person wrote." });
  const t = thread({ taskId: card.id });
  const { adopted, adopt } = adopting(t);
  const out = await setPlan(t, { todos: [todo("one")], markdown: "Step by step." }, ACTOR, adopt);
  assert.ok(out.applied);
  assert.equal(adopted.length, 0);
  assert.equal((await db.select().from(tasksTable)).length, 1);
  const task = (await getTask(card.id))!;
  assert.equal(task.title, "Ship the feature");
  assert.match(task.description!, /^The brief a person wrote\.\n\n## Plan\n\nStep by step\.$/);
  const renamed = await setPlan(t, { todos: [todo("one")], title: "Renamed" }, ACTOR, adopt);
  assert.ok(renamed.applied);
  assert.equal((await getTask(card.id))!.title, "Ship the feature", "a person's card is never renamed by the plan");
});

await test("the project's own board is preferred", async () => {
  await reset();
  const board = await createBoard({ name: "Web", projectId: "project-1" });
  const t = thread();
  const { adopted, adopt } = adopting(t);
  await setPlan(t, { todos: [todo("x")] }, ACTOR, adopt);
  assert.equal((await getTask(adopted[0]!))!.boardId, board.id);
});

await test("a stale write is an answer, and nothing is written", async () => {
  await reset();
  const t = thread();
  const { adopt } = adopting(t);
  const first = await setPlan(t, { todos: [todo("a")] }, ACTOR, adopt);
  assert.ok(first.applied);
  const other = await setPlan(t, { todos: [todo("a"), todo("b")], expectedRev: first.plan.rev }, "Codex · other", adopt);
  assert.ok(other.applied, "the rev it was read at is current");
  const stale = await setPlan(t, { todos: [todo("zzz")], expectedRev: first.plan.rev }, ACTOR, adopt);
  assert.equal(stale.applied, false);
  assert.deepEqual(stale.plan.todos.map((x) => x.text), ["a", "b"], "it carries the plan it was refused against");
  assert.deepEqual((await getPlan(t)).todos.map((x) => x.text), ["a", "b"]);
});

await test("a comment does not make a plan stale, a step does", async () => {
  await reset();
  const t = thread();
  const { adopt } = adopting(t);
  const set = await setPlan(t, { todos: [todo("a"), todo("b")] }, ACTOR, adopt);
  assert.ok(set.applied);
  const noted = await notePlan(t, "found something", ACTOR);
  assert.equal(noted.rev, set.plan.rev);
  const stepped = await stepPlan(t, { index: 1, status: "completed" }, ACTOR);
  assert.notEqual(stepped.rev, set.plan.rev);
});

await test("a step names a todo by id or by position, and a note becomes a comment under the actor", async () => {
  await reset();
  const t = thread();
  const { adopted, adopt } = adopting(t);
  const set = await setPlan(t, { todos: [todo("a"), todo("b"), todo("c")] }, ACTOR, adopt);
  assert.ok(set.applied);
  await stepPlan(t, { index: 1, status: "completed" }, ACTOR);
  const byId = await stepPlan(t, { id: set.plan.todos[1]!.id, status: "in_progress", note: "half way" }, ACTOR);
  assert.deepEqual(byId.todos.map((x) => x.status), ["completed", "in_progress", "pending"]);
  assert.deepEqual(byId.progress, { done: 1, total: 3 });
  const stored = (await getTask(adopted[0]!))!.checklist;
  assert.deepEqual(stored.map((i) => [i.status, i.done]), [["completed", true], ["in_progress", false], ["pending", false]]);
  const comments = (await getTaskDetail(adopted[0]!))!.comments;
  assert.equal(comments.length, 1);
  assert.equal(comments[0]!.body, "b — half way");
  assert.equal(comments[0]!.author, ACTOR);
  await assert.rejects(stepPlan(t, { index: 9, status: "completed" }, ACTOR), (e: unknown) => e instanceof HttpError && e.status === 404);
  await assert.rejects(stepPlan(t, { id: "nope", status: "completed" }, ACTOR), (e: unknown) => e instanceof HttpError && e.status === 404);
});

await test("stepping or noting a thread with no plan is a 409 that names the way out", async () => {
  await reset();
  const t = thread();
  for (const run of [() => stepPlan(t, { index: 1, status: "completed" }, ACTOR), () => notePlan(t, "hi", ACTOR)]) {
    await assert.rejects(run(), (e: unknown) => e instanceof HttpError && e.status === 409 && /plan_set/.test(e.message));
  }
  assert.equal((await db.select().from(tasksTable)).length, 0, "and neither made a card");
});

await test("an anchor that was deleted is no plan, and the next plan_set makes a fresh one", async () => {
  await reset();
  const t = thread();
  const { adopted, adopt } = adopting(t);
  await setPlan(t, { todos: [todo("a")] }, ACTOR, adopt);
  await deleteTask(adopted[0]!);
  assert.equal((await getPlan(t)).task, null);
  await setPlan(t, { todos: [todo("b")] }, ACTOR, adopt);
  assert.equal(adopted.length, 2);
  assert.equal(t.taskId, adopted[1]);
});

await test("the plan's prose is one section: the person's text above and below it is kept", async () => {
  await reset();
  const card = await createTask({ title: "T", description: "Brief.\n\n## Plan\n\nold plan\n\n## Notes\n\nkeep me" });
  assert.equal(planMarkdown(card.description), "old plan");
  const t = thread({ taskId: card.id });
  const { adopt } = adopting(t);
  await setPlan(t, { todos: [todo("x")], markdown: "# Big\n\nnew plan\n\n## Steps\n\n```sh\n# a comment, not a heading\nls\n```\n\n### Fine" }, ACTOR, adopt);
  const description = (await getTask(card.id))!.description!;
  assert.ok(description.startsWith("Brief.\n\n## Plan\n\n### Big\n\nnew plan\n\n### Steps\n\n```sh\n# a comment, not a heading\nls\n```\n\n### Fine"));
  assert.ok(description.endsWith("## Notes\n\nkeep me"));
  assert.equal(planMarkdown(description).includes("keep me"), false, "the section ends at the person's next heading");
  assert.ok(planMarkdown(description).includes("# a comment, not a heading"), "a # inside a fence does not end it");
});

await test("a plan_set without markdown leaves the prose alone, and one with it appends when there was none", async () => {
  await reset();
  const card = await createTask({ title: "T", description: "Just a brief." });
  const t = thread({ taskId: card.id });
  const { adopt } = adopting(t);
  await setPlan(t, { todos: [todo("x")] }, ACTOR, adopt);
  assert.equal((await getTask(card.id))!.description, "Just a brief.");
  await setPlan(t, { todos: [todo("x")], markdown: "Plan." }, ACTOR, adopt);
  assert.equal((await getTask(card.id))!.description, "Just a brief.\n\n## Plan\n\nPlan.");
  assert.equal(withPlanMarkdown(null, "Only."), "## Plan\n\nOnly.");
});

await test("a person's own edits to the card are the plan too", async () => {
  await reset();
  const t = thread();
  const { adopted, adopt } = adopting(t);
  await setPlan(t, { todos: [todo("a")] }, ACTOR, adopt);
  await updateTask(adopted[0]!, { checklist: [{ id: (await getTask(adopted[0]!))!.checklist[0]!.id, text: "a", status: "in_progress" }] });
  assert.equal((await getPlan(t)).todos[0]!.status, "in_progress");
  await addComment(adopted[0]!, { body: "from a person" });
  assert.equal((await getPlan(t)).todos.length, 1);
});

const brief: TaskBrief = {
  id: "t1",
  key: "WEB-12",
  title: "Ship it",
  status: "In progress",
  columns: [{ id: "done", name: "Done", category: "done" }],
};

await test("the plan trailer says where the plan is, what is on it, and the rules", async () => {
  await reset();
  const t = thread();
  const { adopt } = adopting(t);
  assert.match(planInstructions(await getPlan(t), null), /You have no plan yet; the first plan_set makes the task card/);
  const set = await setPlan(t, { todos: [todo("one", "completed"), todo("two", "in_progress"), todo("three")] }, ACTOR, adopt);
  assert.ok(set.applied);
  const text = planInstructions(set.plan, null);
  assert.match(text, new RegExp(`task ${set.plan.task!.key}, "Fix the flaky login test" \\(now in "In progress"\\), 1 of 3 todos done`));
  assert.match(text, /- \[x\] one \(id /);
  assert.match(text, /- \[~\] two \(id /);
  assert.match(text, /- \[ \] three \(id /);
  assert.match(text, /expectedRev/);
  assert.doesNotMatch(text, /Your task on the board/, "no card of a person's to finish, so no task paragraph");
  assert.match(planInstructions(set.plan, brief), /## Your task on the board[\s\S]*WEB-12/, "a card it can reach keeps its paragraph");
});

await test("a runtime whose own tools stay on is told which are replaced, by name, and only by a server it has", async () => {
  const all = { webSearch: ["search_web"], workflow: ["run_workflow"], subagent: ["invoke_subagent"], plan: ["update_steps"] };
  const on = (flags: Partial<Record<"websearchViaMcp" | "workflowViaMcp" | "planViaMcp", boolean>>) =>
    ({ websearchViaMcp: false, workflowViaMcp: false, planViaMcp: false, ...flags });
  const agy = { via: "acp-permission" as const, tools: all };
  assert.deepEqual(replacedTools(agy, on({ planViaMcp: true })).map((r) => r.tools), [["update_steps"]]);
  assert.deepEqual(replacedTools(agy, on({ workflowViaMcp: true, websearchViaMcp: true })).map((r) => r.tools), [["invoke_subagent", "run_workflow"], ["search_web"]]);
  assert.deepEqual(replacedTools(agy, on({})), []);
  const every = on({ planViaMcp: true, workflowViaMcp: true, websearchViaMcp: true });
  assert.deepEqual(replacedTools({ via: "acp-meta", tools: all }, every), [], "one that is told to close them needs no words");
  assert.deepEqual(replacedTools(null, every), []);
  const said = withInstructionTrailers(undefined, { replaced: replacedTools(agy, on({ planViaMcp: true })) })!.prompt;
  assert.match(said, /- `update_steps`: call plan_set/);
  assert.equal(withInstructionTrailers(undefined, { replaced: [] }), undefined);
});

await test("the plan trailer replaces the task trailer; without a plan the task trailer is as it was", async () => {
  await reset();
  const plan = await getPlan(thread());
  const withPlan = withInstructionTrailers(undefined, { plan, task: brief });
  assert.equal(withPlan!.id, "plan");
  assert.equal(withPlan!.prompt.match(/## Your task on the board/g)!.length, 1);
  assert.match(withPlan!.prompt, /## Your plan/);
  const taskOnly = withInstructionTrailers(undefined, { task: brief });
  assert.equal(taskOnly!.id, "task");
  assert.doesNotMatch(taskOnly!.prompt, /## Your plan/);
  assert.equal(withInstructionTrailers(undefined, { plan: null, task: null }), undefined);
  const again = withInstructionTrailers(withPlan, { plan, task: brief });
  assert.equal(again!.prompt, withPlan!.prompt, "a respawn does not say it twice");
});

if (failures.length) {
  console.error(`\nplan-board: ${passed} passed, ${failures.length} failed\n`);
  for (const failure of failures) console.error(`FAIL ${failure}\n`);
  process.exit(1);
}
console.log(`\nplan-board: ${passed} passed, 0 failed`);
process.exit(0);
