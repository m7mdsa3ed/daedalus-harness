import { test } from "node:test";
import assert from "node:assert/strict";
import { checkScenario, scenarioRun } from "../../src/signals/scenarios.js";
import { simulate, type DriveAnswer, type DriveQuestion, type SimulationInput, type SimulationResult, type StepPreview } from "../../src/signals/simulate.js";
import { LiveRuns, type LiveDeps, type LiveJob } from "../../src/signals/simLive.js";
import { runPath, scenarioFromWalk } from "../../src/signals/walk.js";
import type { AgentTurnCompleted } from "../../src/signals/capabilities.js";
import type { SignalDefinition } from "../../src/signals/types.js";
import { sleep, unused } from "./helpers/harness.js";

/*
 * A walked simulation (simulate.ts `drive`): the run halts at each question,
 * a step entry or an outside effect, and goes on with the answers given; a
 * walk saved as a scenario (walk.ts) replays the same path. And the live
 * jobs that answer a question for real (simLive.ts), on fake adapters.
 */

const START = "2026-12-01T10:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(START) + minutes * 60_000).toISOString();

const FLOW: SignalDefinition = {
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "lookup", type: "tool", config: { server: "crm", tool: "find", args: { id: "=input.id" } } },
    { id: "hot", type: "if", config: { condition: "last.score >= 80" } },
    { id: "won", type: "end", config: { output: "={ won: true, name: nodes.lookup.name }" } },
    { id: "wait", type: "wait.event", config: { event: "lead.replied", timeoutMinutes: 60 } },
    { id: "replied", type: "end", config: { output: "={ replied: last.text }" } },
    { id: "silent", type: "end", config: { output: "={ silent: true }" } },
  ],
  edges: [
    { id: "a", source: "lookup", target: "hot" },
    { id: "b", source: "hot", sourcePort: "true", target: "won" },
    { id: "c", source: "hot", sourcePort: "false", target: "wait" },
    { id: "d", source: "wait", target: "replied" },
    { id: "e", source: "wait", sourcePort: "timeout", target: "silent" },
  ],
};

const drive = (definition: SignalDefinition, d: NonNullable<SimulationInput["drive"]>, over: Partial<SimulationInput> = {}): Promise<SimulationResult> =>
  simulate({ definition, settings: {}, subject: { type: "test", id: "1" }, input: { id: 7 }, startAt: START, script: {}, drive: d, ...over });

/** Walk to the end: each question takes the next answer `pick` gives it, the run's own answers sent back each time. */
async function walk(definition: SignalDefinition, flags: { steps?: boolean; skipSteps?: boolean }, pick: (q: DriveQuestion) => Omit<DriveAnswer, "kind" | "nodeId">, over: Partial<SimulationInput> = {}) {
  let answers: DriveAnswer[] = [];
  for (let i = 0; i < 50; i++) {
    const res = await drive(definition, { answers, ...flags }, over);
    if (!res.question) return res;
    answers = [...(res.answers ?? []), { kind: res.question.kind, nodeId: res.question.nodeId, ...(res.question.signal !== "simulated" ? { signal: res.question.signal } : {}), ...pick(res.question) }];
  }
  throw new Error("the walk did not end");
}

test("a walk stops at the first step with what it would be handed", async () => {
  const res = await drive(FLOW, { answers: [], steps: true });
  assert.equal(res.question?.kind, "step");
  assert.equal(res.question?.nodeId, "lookup");
  assert.equal(res.question?.index, 0);
  assert.equal(res.question?.visit, 1);
  const preview = res.question?.request as StepPreview;
  assert.deepEqual(preview.config, { server: "crm", tool: "find", args: { id: 7 } });
  assert.deepEqual(preview.last, { id: 7 });
  assert.deepEqual(preview.state, {});
  assert.equal(res.answered, 0);
  assert.deepEqual(res.toolCalls, [], "nothing ran");
});

test("after a step answer the step's effect is the next question, with the exact request", async () => {
  const res = await drive(FLOW, { answers: [{ kind: "step", nodeId: "lookup", value: {} }], steps: true });
  assert.equal(res.question?.kind, "tool");
  assert.equal(res.question?.index, 1);
  assert.deepEqual(res.question?.request, { server: "crm", tool: "find", args: { id: 7 } });
  assert.deepEqual(res.answers, [{ kind: "step", nodeId: "lookup", value: {}, visit: 1, at: START }]);
  assert.deepEqual(res.toolCalls, [], "a halted call never happened");
});

test("skipSteps runs the steps past the answers as they are, and records them", async () => {
  const res = await drive(FLOW, { answers: [], steps: true, skipSteps: true });
  assert.equal(res.question?.kind, "tool");
  assert.equal(res.question?.index, 1);
  assert.deepEqual(res.answers, [{ kind: "step", nodeId: "lookup", value: {}, visit: 1, at: START }]);
  const done = await drive(FLOW, { answers: [...res.answers!, { kind: "tool", nodeId: "lookup", value: { score: 90, name: "Mona" } }], steps: true, skipSteps: true });
  assert.equal(done.question, null);
  assert.equal(done.instance?.status, "completed");
  assert.deepEqual(done.instance?.context.result, { won: true, name: "Mona" });
  assert.deepEqual(done.answers?.map((a) => `${a.kind}:${a.nodeId}`), ["step:lookup", "tool:lookup", "step:hot", "step:won"]);
  assert.equal(done.toolCalls.length, 1);
});

test("a step answer with a port or an output pins the step: it does not run", async () => {
  const res = await drive(FLOW, { answers: [{ kind: "step", nodeId: "lookup", value: { output: { score: 95, name: "Pinned" } } }], steps: true, skipSteps: true });
  assert.equal(res.instance?.status, "completed");
  assert.deepEqual(res.instance?.context.result, { won: true, name: "Pinned" });
  assert.deepEqual(res.toolCalls, [], "the pinned tool step called nothing");
  assert.equal(res.steps.find((s) => s.nodeId === "lookup")?.scripted, true);
});

test("an error on a step question fails the step", async () => {
  const res = await drive(FLOW, { answers: [{ kind: "step", nodeId: "lookup", error: "crm is down" }], steps: true, skipSteps: true });
  assert.equal(res.question, null);
  assert.equal(res.instance?.status, "failed");
  assert.match(String(res.instance?.error), /crm is down/);
});

test("a wait is a question: a delivered payload resumes it a minute later", async () => {
  const asked = await drive(FLOW, { answers: [{ kind: "tool", nodeId: "lookup", value: { score: 10 } }] });
  assert.equal(asked.question?.kind, "event");
  assert.deepEqual(asked.question?.request, { event: "lead.replied", key: null, timeoutAt: at(60) });
  const res = await drive(FLOW, { answers: [...asked.answers!, { kind: "event", nodeId: "wait", value: { text: "yes please" } }] });
  assert.equal(res.question, null);
  assert.deepEqual(res.instance?.context.result, { replied: "yes please" });
  assert.equal(res.endedAt, at(1));
  assert.deepEqual(res.answers?.[1], { kind: "event", nodeId: "wait", value: { text: "yes please" }, visit: 1, at: START, on: { event: "lead.replied", key: null } });
});

test("a wait answered { timeout: true } is left to its own timeout", async () => {
  const res = await drive(FLOW, { answers: [{ kind: "tool", nodeId: "lookup", value: { score: 10 } }, { kind: "event", nodeId: "wait", value: { timeout: true } }] });
  assert.equal(res.question, null);
  assert.deepEqual(res.instance?.context.result, { silent: true });
  assert.equal(res.endedAt, at(60));
});

test("an answer for another question diverges: it and the rest are dropped", async () => {
  const res = await drive(FLOW, { answers: [{ kind: "tool", nodeId: "gone", value: {} }, { kind: "event", nodeId: "wait", value: {} }] });
  assert.equal(res.question?.diverged, true);
  assert.equal(res.question?.index, 0);
  assert.equal(res.question?.nodeId, "lookup");
  assert.equal(res.answered, 0);
});

test("a person, a job and an agent reply are questions too", async () => {
  const def: SignalDefinition = {
    triggers: [{ id: "manual", type: "manual" }],
    nodes: [
      { id: "ask", type: "ask", config: { kind: "approval", title: "Dial?" } },
      { id: "dial", type: "tool", config: { server: "voice", tool: "place_call", args: {}, async: { idPath: "call.id", timeoutMinutes: 30 } } },
      { id: "agent", type: "agent.run", config: { thread: "new", prompt: "Summarise the call" } },
      { id: "done", type: "end", config: { output: "={ call: nodes.dial.result, summary: last.text }" } },
      { id: "no", type: "end", config: { output: "={ rejected: true }" } },
    ],
    edges: [
      { id: "a", source: "ask", sourcePort: "approve", target: "dial" },
      { id: "b", source: "ask", sourcePort: "reject", target: "no" },
      { id: "c", source: "dial", target: "agent" },
      { id: "d", source: "agent", sourcePort: "completed", target: "done" },
    ],
  };
  const kinds: string[] = [];
  const res = await walk(def, {}, (q) => {
    kinds.push(q.kind);
    if (q.kind === "person") return { value: "approve" };
    if (q.kind === "operation") {
      assert.deepEqual(q.request, { event: "operation.completed", key: "sim-job-1", timeoutAt: at(1 + 30) });
      return { value: { result: "answered" } };
    }
    assert.equal((q.request as { prompt: string }).prompt, "Summarise the call");
    return { value: "All good" };
  });
  assert.deepEqual(kinds, ["person", "operation", "reply"]);
  assert.deepEqual(res.instance?.context.result, { call: "answered", summary: "All good" });
  assert.equal(res.toolCalls.length, 1, "the job's start is recorded; the job itself was the question");
});

test("a walk saved as a scenario replays the same path", async () => {
  const walked = await walk(FLOW, { steps: true, skipSteps: true }, (q) => (q.kind === "tool" ? { value: { score: 10, name: "Ann" } } : q.kind === "event" ? { value: { text: "hi" } } : { value: {} }));
  assert.deepEqual(walked.instance?.context.result, { replied: "hi" });
  const { scenario, notes } = scenarioFromWalk({ name: "replied", input: { id: 7 }, setup: { startAt: START } }, walked.answers!, walked, true);
  assert.deepEqual(notes, []);
  assert.deepEqual(scenario.overrides, { lookup: { results: [{ score: 10, name: "Ann" }] }, wait: { results: [{ text: "hi" }] } });
  assert.deepEqual(scenario.setup?.expect, { status: "completed", visits: ["lookup", "hot", "wait", "replied"] });
  const replay = await simulate({ definition: FLOW, settings: {}, ...scenarioRun(scenario) });
  assert.deepEqual(runPath(replay), runPath(walked));
  assert.equal(replay.endedAt, walked.endedAt);
  assert.ok(checkScenario(scenario.setup?.expect, replay).every((c) => c.ok));
});

const LOOP: SignalDefinition = {
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "inc", type: "set", config: { ops: [{ path: "n", op: "inc", value: 1 }] } },
    { id: "more", type: "if", config: { condition: "state.n < 3" } },
    { id: "done", type: "end", config: { output: "={ n: state.n }" } },
  ],
  edges: [
    { id: "a", source: "inc", target: "more" },
    { id: "b", source: "more", sourcePort: "true", target: "inc" },
    { id: "c", source: "more", sourcePort: "false", target: "done" },
  ],
};

test("a pin on one visit of a loop is saved per visit, null where nothing was set", async () => {
  const walked = await walk(LOOP, { steps: true }, (q) => (q.nodeId === "more" && q.visit === 2 ? { value: { port: "false" } } : { value: {} }));
  assert.deepEqual(walked.instance?.context.result, { n: 2 }, "the second check was pinned to leave the loop");
  assert.deepEqual(walked.answers?.filter((a) => a.nodeId === "more").map((a) => a.visit), [1, 2]);
  const { scenario } = scenarioFromWalk({ name: "loop", setup: { startAt: START } }, walked.answers!, walked, false);
  assert.deepEqual(scenario.overrides, { more: { visits: [null, { port: "false" }] } });
  const replay = await simulate({ definition: LOOP, settings: {}, ...scenarioRun(scenario) });
  assert.deepEqual(runPath(replay), runPath(walked));
  assert.deepEqual(replay.instance?.context.result, { n: 2 });
});

test("an effect error is the step's error only when every answer of it failed", async () => {
  const failed = await walk(FLOW, {}, () => ({ error: "crm is down" }));
  assert.equal(failed.instance?.status, "failed");
  const all = scenarioFromWalk({ name: "down" }, failed.answers!, failed, true);
  assert.deepEqual(all.scenario.overrides, { lookup: { error: "crm is down" } });
  assert.equal(all.scenario.setup?.expect?.status, "failed");
  const mixed = scenarioFromWalk({ name: "mixed" }, [{ kind: "tool", nodeId: "lookup", error: "x", visit: 1 }, { kind: "tool", nodeId: "lookup", value: { score: 1 }, visit: 2 }], null, false);
  assert.deepEqual(mixed.scenario.overrides, { lookup: { results: [{ score: 1 }] } });
  assert.equal(mixed.notes.length, 1);
});

test("non-driven runs carry no drive fields", async () => {
  const res = await simulate({ definition: FLOW, settings: {}, subject: { type: "test", id: "1" }, input: { id: 7 }, startAt: START, script: {} });
  assert.equal("question" in res, false);
  assert.equal("answers" in res, false);
});

// ─── Live jobs ───────────────────────────────────────────────────────────────

async function settled(live: LiveRuns, id: string, signalId = "s1"): Promise<LiveJob> {
  for (let i = 0; i < 100; i++) {
    const job = live.get(id, signalId)!;
    if (job.status !== "running") return job;
    await sleep(5);
  }
  throw new Error("the job did not settle");
}

function fakeDeps(over: Partial<LiveDeps> = {}): LiveDeps & { turns: Array<Record<string, unknown>> } {
  const turns: Array<Record<string, unknown>> = [];
  return {
    turns,
    callTool: async (_server, _tool, args) => JSON.stringify({ found: true, args }),
    generate: async () => ({ text: '{"tone":"warm"}', object: { tone: "warm" } }),
    classify: async (input) => ({ model: "m", answers: Object.fromEntries(input.questions.map((q) => [q.id, { type: "noul", value: 0.9, flag: true }])), usage: { inputTokens: 0, outputTokens: 0, cost: 0 } }),
    http: async () => ({ status: 201, body: { ok: true } }),
    startTurn: async (input, _caller, onCompleted: (done: AgentTurnCompleted) => void) => {
      turns.push(input as unknown as Record<string, unknown>);
      setTimeout(() => onCompleted({ turnId: "t1", sessionId: "s-1", status: "completed", text: "Hello", error: null }), 5);
      return { turnId: "t1", sessionId: "s-1" };
    },
    ...over,
  };
}

test("live jobs answer in the shape the simulator takes for their kind", async () => {
  const deps = fakeDeps();
  const live = new LiveRuns(deps);
  const refusedTool = await settled(live, live.start("tool", { server: "crm", tool: "find", args: { id: 7 } }, { signalId: "s1" }).id);
  assert.equal(refusedTool.status, "failed", "a tool may write: it needs allowWrites");
  assert.match(String(refusedTool.error), /allowWrites/);
  const refusedPost = await settled(live, live.start("http", { method: "POST", url: "https://example.com" }, { signalId: "s1" }).id);
  assert.match(String(refusedPost.error), /allowWrites/);
  const tool = await settled(live, live.start("tool", { server: "crm", tool: "find", args: { id: 7 } }, { signalId: "s1", allowWrites: true }).id);
  assert.deepEqual(tool.value, { found: true, args: { id: 7 } });
  const http = await settled(live, live.start("http", { method: "GET", url: "https://example.com" }, { signalId: "s1" }).id);
  assert.deepEqual(http.value, { status: 201, body: { ok: true } });
  const ai = await settled(live, live.start("ai", { prompt: "tone?" }, { signalId: "s1" }).id);
  assert.deepEqual(ai.value, { tone: "warm" });
  const classify = await settled(live, live.start("classify", { state: {}, questions: [{ id: "hot", type: "noul", question: "Hot?" }] }, { signalId: "s1" }).id);
  assert.deepEqual(classify.value, { hot: { type: "noul", value: 0.9, flag: true } });
  const reply = await settled(live, live.start("reply", { instanceId: "wfi_sim", nodeId: "agent", thread: "new", prompt: "Hi" }, { signalId: "s1" }).id);
  assert.equal(reply.status, "done");
  assert.deepEqual({ ...(reply.value as object), durationSeconds: 1 }, { text: "Hello", durationSeconds: 1 });
  assert.equal(deps.turns[0].dryRun, true, "a turn in a thread of its own runs dry");
  assert.equal(deps.turns[0].simulation, true, "and is marked, so it never counts as the signal's dry run");
  assert.match(String(deps.turns[0].instanceId), /^simlive_/, "never the simulated run's id");
  assert.match(String(reply.detail), /dry run/);
  assert.equal(live.get(reply.id, "another-signal"), null, "a job is its signal's");
  const bad = await settled(live, live.start("tool", { args: {} }, { signalId: "s1" }).id);
  assert.equal(bad.status, "failed");
});

test("a reply that continues an existing thread cannot run dry: it needs allowWrites", async () => {
  const deps = fakeDeps();
  const live = new LiveRuns(deps);
  const refused = await settled(live, live.start("reply", { instanceId: "x", nodeId: "agent", thread: "session", sessionId: "s-9", prompt: "Hi" }, { signalId: "s1" }).id);
  assert.equal(refused.status, "failed");
  assert.match(String(refused.error), /allowWrites/);
  assert.match(String(refused.detail), /s-9/);
  assert.equal(deps.turns.length, 0, "nothing was started");
  const allowed = await settled(live, live.start("reply", { instanceId: "x", nodeId: "agent", thread: "session", sessionId: "s-9", prompt: "Hi" }, { signalId: "s1", allowWrites: true }).id);
  assert.equal(allowed.status, "done");
  assert.equal(deps.turns[0].dryRun, false);
  assert.match(String(allowed.detail), /not dry/);
});

test("a cancelled job stays cancelled when its effect ends later", async () => {
  let finish: (done: AgentTurnCompleted) => void = () => {};
  const live = new LiveRuns(
    fakeDeps({
      startTurn: async (_input, _caller, onCompleted) => {
        finish = onCompleted;
        return { turnId: "t2", sessionId: "s-2" };
      },
      callTool: unused,
    }),
  );
  const job = live.start("reply", { instanceId: "x", nodeId: "agent", thread: "run", prompt: "Hi" }, { signalId: "s1" });
  await sleep(5);
  assert.equal(live.cancel(job.id, "s1")?.status, "cancelled");
  finish({ turnId: "t2", sessionId: "s-2", status: "completed", text: "late", error: null });
  await sleep(5);
  const after = live.get(job.id, "s1")!;
  assert.equal(after.status, "cancelled");
  assert.equal(after.value, undefined);
  assert.equal(live.cancel(job.id, "other"), null);
});
