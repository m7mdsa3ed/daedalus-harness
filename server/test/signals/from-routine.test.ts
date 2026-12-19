import { test } from "node:test";
import assert from "node:assert/strict";
import { ASK_EVERYTHING } from "../../src/autonomy.js";
import { evaluate } from "../../src/signals/expr.js";
import { routineToSignal, type RoutineLike, type RoutineTriggerLike } from "../../src/signals/from-routine.js";
import { validateDefinition } from "../../src/signals/validate.js";

const ROUTINE: RoutineLike = {
  id: "abcdef1234567890",
  name: "Morning brief",
  description: "Daily",
  enabled: true,
  projectId: "p1",
  profileId: "prof",
  agentId: "claude-code",
  model: "m1",
  effort: "high",
  configChoices: { fast: true },
  body: { kind: "prompt", text: "Brief me" },
  output: null,
  onFinish: [],
  overlap: "skip",
  autonomy: ASK_EVERYTHING,
  dryRunCompleted: true,
  runsIn: "thread",
  sessionId: null,
  continueThread: false,
  catchup: "once",
  ephemeral: false,
  worktree: false,
  links: { mcpServerIds: ["m"], skillIds: ["s"], commandIds: [] },
};

const trig = (t: Partial<RoutineTriggerLike>): RoutineTriggerLike => ({
  id: "tr1",
  kind: "schedule",
  enabled: true,
  cron: null,
  tz: null,
  atMs: null,
  intervalMs: null,
  condition: null,
  branch: null,
  paths: [],
  ...t,
});

const errors = (def: Parameters<typeof validateDefinition>[0]) => validateDefinition(def).filter((i) => i.level === "error");

test("cron schedule, row fields and the fixed subject", () => {
  const c = routineToSignal(ROUTINE, [trig({ cron: "0 9 * * 0-4", tz: "Africa/Cairo" })], null);
  assert.equal(c.slug, "routine-abcdef12");
  assert.equal(c.status, "active");
  assert.equal(c.dryRunCompleted, true);
  assert.deepEqual(c.links, ROUTINE.links);
  assert.deepEqual(c.definition.triggers[0], { id: "t-tr1", type: "schedule", cron: "0 9 * * 0-4", tz: "Africa/Cairo", catchup: "once", subject: { type: "routine", id: ROUTINE.id } });
  const agent = c.definition.nodes.find((n) => n.id === "agent")!;
  assert.equal(agent.config.prompt, "Brief me");
  assert.equal(agent.config.thread, "new");
  assert.equal(agent.config.model, "m1");
  assert.deepEqual(agent.config.configChoices, { fast: true });
  assert.deepEqual(errors(c.definition), []);
});

test("interval, one-off and gitChangedSince", () => {
  const c = routineToSignal(ROUTINE, [trig({ id: "a", intervalMs: 900_000 }), trig({ id: "b", intervalMs: 90_000 }), trig({ id: "c", atMs: 1 }), trig({ id: "d", cron: "* * * * *", condition: { gitChangedSince: "lastRun" } })], null);
  const sched = c.definition.triggers.filter((t) => t.type === "schedule");
  assert.equal((sched[0] as { everyMinutes: number }).everyMinutes, 15);
  assert.equal((sched[1] as { everyMinutes: number }).everyMinutes, 2);
  assert.equal(sched.length, 3);
  assert.ok(c.unsupported.some((u) => u.includes("not a whole minute")));
  assert.ok(c.unsupported.some((u) => u.includes("one-off")));
  assert.ok(c.unsupported.some((u) => u.includes("gitChangedSince")));
  assert.deepEqual(errors(c.definition), []);
});

test("api, git and manual triggers", () => {
  const c = routineToSignal(ROUTINE, [trig({ id: "a", kind: "api" }), trig({ id: "g", kind: "git", branch: "main", paths: ["src/**"] }), trig({ id: "m", kind: "manual" })], null);
  const [api, git, manual] = c.definition.triggers;
  assert.equal(api!.type, "webhook");
  assert.ok(c.unsupported.some((u) => u.includes("a new token must be minted")));
  assert.equal(git!.type, "event");
  const when = (git as { when: string }).when;
  assert.equal(evaluate(when, { event: { projectId: "p1", branch: "main", paths: ["src/a.ts"] } }), true);
  assert.equal(evaluate(when, { event: { projectId: "p1", branch: "dev", paths: ["src/a.ts"] } }), false);
  assert.equal(evaluate(when, { event: { projectId: "p1", branch: "main", paths: ["README.md"] } }), false);
  assert.equal(evaluate(when, { event: { projectId: "p2", branch: "main", paths: ["src/a.ts"] } }), false);
  assert.equal(manual!.type, "manual");
  assert.equal(c.definition.triggers.length, 3);
  assert.deepEqual(errors(c.definition), []);
});

test("overlap queue wraps the turn in a resource", () => {
  const c = routineToSignal({ ...ROUTINE, overlap: "queue" }, [trig({ kind: "manual" })], null);
  const ids = c.definition.nodes.map((n) => n.id);
  assert.deepEqual(ids, ["acquire", "agent", "release"]);
  assert.equal(c.definition.nodes[0]!.config.resource, `routine:${ROUTINE.id}`);
  assert.equal(c.definition.edges.filter((e) => e.target === "release").length, 3);
  assert.deepEqual(errors(c.definition), []);
});

test("threads: session, continueThread with and without a last run", () => {
  const s = routineToSignal({ ...ROUTINE, runsIn: "session", sessionId: "sess1" }, [], null);
  let agent = s.definition.nodes.find((n) => n.id === "agent")!.config;
  assert.equal(agent.thread, "session");
  assert.equal(agent.sessionId, "sess1");
  assert.equal(agent.agentId, undefined);
  assert.deepEqual(errors(s.definition), []);
  const k = routineToSignal({ ...ROUTINE, continueThread: true }, [], "last1");
  agent = k.definition.nodes.find((n) => n.id === "agent")!.config;
  assert.equal(agent.sessionId, "last1");
  const n = routineToSignal({ ...ROUTINE, continueThread: true }, [], null);
  assert.equal(n.definition.nodes.find((x) => x.id === "agent")!.config.thread, "new");
  assert.ok(n.unsupported.some((u) => u.includes("no earlier run")));
});

test("output schema, every onFinish action, disabled and ephemeral", () => {
  const c = routineToSignal(
    {
      ...ROUTINE,
      enabled: false,
      ephemeral: true,
      output: { type: "object" },
      onFinish: [{ kind: "push" }, { kind: "knowledge" }, { kind: "task", boardId: "b1", statusId: "s1" }, { kind: "signal", event: "brief.done" }, { kind: "routine", routineId: "x" }],
    },
    [],
    null,
  );
  assert.equal(c.status, "paused");
  assert.ok(c.unsupported.some((u) => u.includes("ephemeral")));
  assert.ok(c.unsupported.some((u) => u.includes("chain")));
  const byType = Object.fromEntries(c.definition.nodes.map((n) => [n.type, n]));
  assert.deepEqual(byType["agent.run"]!.config.schema, { type: "object" });
  assert.equal(byType.notify!.config.push, true);
  assert.equal(byType.notify!.config.title, "Morning brief finished");
  const body = String(byType.notify!.config.body).slice(1);
  assert.equal(evaluate(body, { nodes: { agent: { text: "\n  First line \nsecond", status: "completed" } } }), "First line");
  assert.equal(evaluate(body, { nodes: { agent: { status: "failed" } } }), "the run failed");
  assert.equal(byType["knowledge.add"]!.config.title, "Morning brief");
  assert.deepEqual(byType["knowledge.add"]!.config.tags, ["routine"]);
  assert.equal(byType["task.create"]!.config.boardId, "b1");
  assert.deepEqual(byType["task.create"]!.config.labels, ["routine"]);
  assert.equal(byType.emit!.config.event, "brief.done");
  // Actions run after any settled turn, and after an action that failed.
  assert.equal(c.definition.edges.filter((e) => e.source === "agent").length, 3);
  // A failed finish action is ignored (reported to step.error) and the chain goes on by its one exit.
  assert.deepEqual(c.definition.edges.filter((e) => e.source === "finish-1").map((e) => e.sourcePort ?? "out"), ["out"]);
  assert.equal(c.definition.nodes.find((n) => n.id === "finish-1")!.onError, "ignore");
  assert.deepEqual(errors(c.definition), []);
});

test("a workflow body is skipped", () => {
  const c = routineToSignal({ ...ROUTINE, body: { kind: "workflow", ref: { name: "x" } } }, [], null);
  assert.ok(c.skip);
  assert.equal(c.definition.nodes.length, 0);
});
