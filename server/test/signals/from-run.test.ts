import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime, type RuntimeAdapters } from "../../src/signals/runtime.js";
import { checkScenario, scenarioRun } from "../../src/signals/scenarios.js";
import { simulate } from "../../src/signals/simulate.js";
import { comparablePath, scenarioFromRun } from "../../src/signals/fromRun.js";
import { runPath } from "../../src/signals/walk.js";
import type { SignalDefinition } from "../../src/signals/types.js";
import { unused } from "./helpers/harness.js";

/*
 * A real run made into a scenario (fromRun.ts): its effect steps pinned per
 * visit to what they gave, what its waits resumed with as results, its start
 * (and the event it started with) as the setup. Replayed, it takes the run's
 * path without calling anything.
 */

const START = "2026-12-01T10:00:00.000Z";

/** A real runtime on a memory store, on a clock the test moves, with tools the test answers. */
function realRun(definition: SignalDefinition, tools: Record<string, (args: Record<string, unknown>) => unknown>) {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "outreach", name: "outreach", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition });
  const clock = { now: Date.parse(START) };
  const calls: string[] = [];
  const adapters: RuntimeAdapters = {
    async callTool(_server, tool, args) {
      calls.push(tool);
      const answer = tools[tool];
      if (!answer) throw new Error(`no tool ${tool}`);
      return answer(args);
    },
    generate: unused,
    classify: unused,
    http: unused,
  };
  const runtime = new SignalRuntime(store, adapters, () => clock.now);
  const finish = async () => {
    const [inst] = [...store.instances.values()].filter((i) => !i.parentId);
    return (await store.getInstance(inst.id))!;
  };
  return { store, runtime, clock, calls, finish };
}

const OUTREACH: SignalDefinition = {
  triggers: [{ id: "created", type: "event", event: "lead.created", subject: { type: "lead", id: "=event.id" }, input: "={ id: event.id }" }],
  nodes: [
    { id: "remember", type: "set", config: { ops: [{ path: "email", value: "=event.email" }] } },
    { id: "lookup", type: "tool", config: { server: "crm", tool: "find", args: { id: "=input.id" } } },
    { id: "hot", type: "if", config: { condition: "last.score >= 80" } },
    { id: "won", type: "end", config: { output: "={ won: true, email: state.email }" } },
    { id: "wait", type: "wait.event", config: { event: "lead.replied", timeoutMinutes: 600 } },
    { id: "note", type: "tool", config: { server: "crm", tool: "note", args: { text: "=last.text" } } },
    { id: "replied", type: "end", config: { output: "={ replied: nodes.wait.text, email: state.email, noted: nodes.note.ok }" } },
  ],
  edges: [
    { id: "a", source: "remember", target: "lookup" },
    { id: "b", source: "lookup", target: "hot" },
    { id: "c", source: "hot", sourcePort: "true", target: "won" },
    { id: "d", source: "hot", sourcePort: "false", target: "wait" },
    { id: "e", source: "wait", target: "note" },
    { id: "f", source: "note", target: "replied" },
  ],
};

test("a real run replays as a scenario on the same path, calling nothing", async () => {
  const real = realRun(OUTREACH, { find: () => ({ score: 10 }), note: () => ({ ok: true }) });
  await real.runtime.emit({ name: "lead.created", payload: { id: "42", email: "a@example.com" } });
  await real.runtime.tick();
  real.clock.now += 30 * 60_000;
  await real.runtime.emit({ name: "lead.replied", subject: { type: "lead", id: "42" }, payload: { text: "yes" } });
  await real.runtime.tick();
  const inst = await real.finish();
  assert.equal(inst.status, "completed");
  assert.deepEqual(real.calls, ["find", "note"]);
  assert.deepEqual(inst.context.event, { text: "yes" }, "the wait replaced the start event in the run");
  const started = real.store.events.find((e) => e.type === "started");
  assert.deepEqual((started?.data as { event?: unknown }).event, { id: "42", email: "a@example.com" }, "the started entry keeps the start event");

  const { scenario, notes, path } = scenarioFromRun({ name: "from a run" }, { instance: inst, slug: "outreach", definition: OUTREACH }, [], real.store.events, { expect: true });
  assert.deepEqual(notes, []);
  assert.deepEqual(scenario.input, { id: "42" });
  assert.deepEqual(scenario.setup?.subject, { type: "lead", id: "42" });
  assert.equal(scenario.setup?.entry, "remember");
  assert.equal(scenario.setup?.startAt, START);
  assert.deepEqual(scenario.overrides, {
    remember: { visits: [{ input: { event: { id: "42", email: "a@example.com" } } }] },
    lookup: { visits: [{ port: "out", output: { score: 10 } }] },
    wait: { results: [{ text: "yes" }] },
    note: { visits: [{ port: "out", output: { ok: true } }] },
  });
  assert.deepEqual(scenario.setup?.expect, { status: "completed", visits: ["remember", "lookup", "hot", "wait", "note", "replied"] });

  const replay = await simulate({ definition: OUTREACH, settings: {}, ...scenarioRun(scenario) });
  assert.equal(replay.toolCalls.length, 0, "every effect was pinned");
  assert.deepEqual(comparablePath(runPath(replay)), comparablePath(path));
  assert.deepEqual(replay.instance?.context.result, inst.context.result, "the start event reached the entry step after the run's wait replaced it");
  assert.deepEqual(replay.instance?.context.result, { replied: "yes", email: "a@example.com", noted: true });
  assert.ok(checkScenario(scenario.setup?.expect, replay).every((c) => c.ok));
});

test("a path without its waits and retries", () => {
  assert.deepEqual(comparablePath(["a:done:out", "w:wait:event", "w:done:out", "t:retry:", "t:done:out"]), ["a:done:out", "w:done:out", "t:done:out"]);
});

const BIG: SignalDefinition = {
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "fetch", type: "tool", config: { server: "crm", tool: "dump", args: {} } },
    { id: "count", type: "set", config: { ops: [{ path: "n", op: "inc", value: 1 }] } },
    { id: "again", type: "if", config: { condition: "state.n < 2" } },
    { id: "done", type: "end", config: { output: "={ n: state.n }" } },
  ],
  edges: [
    { id: "a", source: "fetch", target: "count" },
    { id: "b", source: "count", target: "again" },
    { id: "c", source: "again", sourcePort: "true", target: "fetch" },
    { id: "d", source: "again", sourcePort: "false", target: "done" },
  ],
};

test("an output over 4 KB is pinned whole only where the run kept it whole", async () => {
  let n = 0;
  const real = realRun(BIG, { dump: () => ({ visit: ++n, blob: "x".repeat(5000) }) });
  await real.runtime.start({ signal: "outreach", subject: { type: "test", id: "1" } });
  await real.runtime.tick();
  const inst = await real.finish();
  assert.equal(inst.status, "completed");
  const { scenario, notes } = scenarioFromRun({ name: "big" }, { instance: inst, slug: "outreach", definition: BIG }, [], real.store.events, { expect: false });
  const visits = scenario.overrides.fetch.visits!;
  assert.equal(visits[0], null, "the first visit's output was cut to a preview in the timeline");
  assert.equal((visits[1]?.output as { visit: number; blob: string }).visit, 2, "the last is the run's own, whole");
  assert.equal((visits[1]?.output as { blob: string }).blob.length, 5000);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /fetch, visit 1: .*4 KB/);
});

test("an effect step that failed on every visit gets that error", async () => {
  const real = realRun(OUTREACH, { find: () => {
    throw new Error("crm is down");
  } });
  await real.runtime.emit({ name: "lead.created", payload: { id: "42", email: "a@example.com" } });
  await real.runtime.tick();
  const inst = await real.finish();
  assert.equal(inst.status, "failed");
  const { scenario, path } = scenarioFromRun({ name: "down" }, { instance: inst, slug: "outreach", definition: OUTREACH }, [], real.store.events, { expect: true });
  assert.deepEqual(scenario.overrides.lookup, { error: "crm is down" });
  assert.equal(scenario.setup?.expect?.status, "failed");
  const replay = await simulate({ definition: OUTREACH, settings: {}, ...scenarioRun(scenario) });
  assert.equal(replay.instance?.status, "failed");
  assert.deepEqual(comparablePath(runPath(replay)), comparablePath(path));
  assert.ok(checkScenario(scenario.setup?.expect, replay).every((c) => c.ok));
});

test("a run still going gives no expectation, and says so", async () => {
  const real = realRun(OUTREACH, { find: () => ({ score: 10 }), note: () => ({ ok: true }) });
  await real.runtime.emit({ name: "lead.created", payload: { id: "7", email: "b@example.com" } });
  await real.runtime.tick();
  const inst = await real.finish();
  assert.equal(inst.status, "waiting");
  const { scenario, notes } = scenarioFromRun({ name: "waiting" }, { instance: inst, slug: "outreach", definition: OUTREACH }, [], real.store.events, { expect: true });
  assert.equal(scenario.setup?.expect, undefined);
  assert.ok(notes.some((n) => /waiting: no expectation/.test(n)));
});
