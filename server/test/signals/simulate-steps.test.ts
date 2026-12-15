import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../../src/signals/expr.js";
import { scenarioRun, scenarioSetupSchema } from "../../src/signals/scenarios.js";
import { simulate, type SimulationInput, type SimulationResult } from "../../src/signals/simulate.js";
import { SIGNAL_TEMPLATES, templateClosure } from "../../src/signals/templates.js";
import { regionOf, timezoneOfCountry, timezoneOfPhone } from "../../src/signals/timezones.js";
import { validateDefinition } from "../../src/signals/validate.js";
import type { SignalDefinition } from "../../src/signals/types.js";

/*
 * What a scenario can say about a step (simulate.ts): what a waiting step
 * resumes with, what a step reads, and a port and output it leaves with
 * instead of running. Plus the two engine pieces the same work added: a
 * subflow sharing its parent's state, and a person's time zone by lookup.
 */

const START = "2026-12-01T10:00:00Z";
const run = (definition: SignalDefinition, over: Partial<SimulationInput> = {}): Promise<SimulationResult> =>
  simulate({ definition, settings: {}, subject: { type: "test", id: "1" }, startAt: START, script: {}, ...over });
const path = (res: SimulationResult) => res.steps.filter((s) => s.kind === "done" || s.kind === "end").map((s) => `${s.nodeId}:${s.port}`);
const minutesIn = (res: SimulationResult) => Math.round((Date.parse(res.endedAt) - Date.parse(START)) / 60_000);

// ─── Waiting steps ───────────────────────────────────────────────────────────

const REVIEW_LOOP: SignalDefinition = {
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "wait", type: "wait.event", config: { event: "pr.updated", timeoutMinutes: 60 } },
    { id: "count", type: "set", config: { ops: [{ path: "seen", op: "append", value: "=event.action" }] } },
    { id: "closed", type: "if", config: { condition: 'event.action == "closed"' } },
    { id: "done", type: "end", config: { output: "={ seen: state.seen }" } },
    { id: "silent", type: "end", config: { output: "={ seen: state.seen, silent: true }" } },
  ],
  edges: [
    { id: "a", source: "wait", target: "count" },
    { id: "b", source: "wait", sourcePort: "timeout", target: "silent" },
    { id: "c", source: "count", target: "closed" },
    { id: "d", source: "closed", sourcePort: "true", target: "done" },
    { id: "e", source: "closed", sourcePort: "false", target: "wait" },
  ],
};

test("a waiting step resumes with its results in order, each wait once", async () => {
  const res = await run(REVIEW_LOOP, { script: { nodes: { wait: { results: [{ action: "synchronize" }, { action: "labeled" }, { action: "closed" }] } } } });
  assert.equal(res.instance?.status, "completed");
  assert.deepEqual(res.instance?.context.result, { seen: ["synchronize", "labeled", "closed"] });
  // Each answer arrives a simulated minute after the step parked.
  assert.equal(minutesIn(res), 3);
  assert.ok(res.steps.some((s) => s.nodeId === "wait" && s.kind === "done" && s.scripted));
});

test("when the results run out nobody answers: the wait's own timeout decides", async () => {
  const res = await run(REVIEW_LOOP, { script: { nodes: { wait: { afterMinutes: 10, results: [{ action: "synchronize" }] } } } });
  assert.deepEqual(res.instance?.context.result, { seen: ["synchronize"], silent: true });
  assert.equal(minutesIn(res), 70, "10 minutes to the event, then the full hour of silence");
});

test("an unscripted wait stays parked, as it always did", async () => {
  const noTimeout: SignalDefinition = { ...REVIEW_LOOP, nodes: REVIEW_LOOP.nodes.map((n) => (n.id === "wait" ? { ...n, config: { event: "pr.updated" } } : n)) };
  const res = await run(noTimeout);
  assert.equal(res.instance?.status, "waiting");
});

const APPROVAL: SignalDefinition = {
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "ask", type: "ask", config: { kind: "approval", title: "Ship it?", timeoutMinutes: 30 } },
    { id: "yes", type: "end", config: { output: "={ outcome: last.outcome, by: last.by, values: last.values }" } },
    { id: "no", type: "end", config: { output: "={ outcome: last.outcome }" } },
    { id: "late", type: "end", config: { output: "={ expired: true }" } },
  ],
  edges: [
    { id: "a", source: "ask", sourcePort: "approve", target: "yes" },
    { id: "b", source: "ask", sourcePort: "reject", target: "no" },
    { id: "c", source: "ask", sourcePort: "timeout", target: "late" },
  ],
};

test("an ask is answered by an outcome, or by an outcome with values", async () => {
  const approved = await run(APPROVAL, { script: { nodes: { ask: { results: ["approve"] } } } });
  assert.deepEqual(approved.instance?.context.result, { outcome: "approve", by: "simulation", values: null });
  const rejected = await run(APPROVAL, { script: { nodes: { ask: { results: [{ outcome: "reject", values: { why: "too late" } }] } } } });
  assert.deepEqual(rejected.instance?.context.result, { outcome: "reject" });
  const nobody = await run(APPROVAL);
  assert.deepEqual(nobody.instance?.context.result, { expired: true });
});

// ─── A tool that starts a job ────────────────────────────────────────────────

const JOB: SignalDefinition = {
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "dial", type: "tool", onError: "continue", config: { server: "voice", tool: "place_call", args: { to: "=input.to" }, async: { idPath: "call.id", timeoutMinutes: 30 } } },
    { id: "tries", type: "set", config: { ops: [{ path: "tries", op: "inc", value: 1 }] } },
    { id: "busy", type: "if", config: { condition: 'nodes.dial.result == "busy" && state.tries < 3' } },
    { id: "done", type: "end", config: { output: "={ result: nodes.dial.result, tries: state.tries }" } },
    { id: "failed", type: "end", config: { output: "={ failed: last.error }" } },
  ],
  edges: [
    { id: "a", source: "dial", target: "tries" },
    { id: "b", source: "dial", sourcePort: "error", target: "failed" },
    { id: "c", source: "tries", target: "busy" },
    { id: "d", source: "busy", sourcePort: "true", target: "dial" },
    { id: "e", source: "busy", sourcePort: "false", target: "done" },
  ],
};

test("a job's result is the step's output, per call, the last repeating", async () => {
  const res = await run(JOB, { input: { to: "+20100" }, script: { nodes: { dial: { results: [{ result: "busy" }, { result: "answered" }] } } } });
  assert.deepEqual(res.instance?.context.result, { result: "answered", tries: 2 });
  assert.equal(res.toolCalls.length, 2, "the tool is called once per visit; the job's id is made up");
  const always = await run(JOB, { input: { to: "+20100" }, script: { nodes: { dial: { results: [{ result: "busy" }] } } } });
  assert.deepEqual(always.instance?.context.result, { result: "busy", tries: 3 });
});

test("an unscripted job still finishes, and a scripted error fails the step", async () => {
  const dummy = await run(JOB, { input: { to: "+20100" } });
  assert.equal(dummy.instance?.status, "completed", "it used to fail on a dummy answer with no job id");
  assert.deepEqual(dummy.instance?.context.result, { result: null, tries: 1 });
  const down = await run(JOB, { input: { to: "+20100" }, script: { nodes: { dial: { error: "gateway down" } } } });
  assert.deepEqual(down.instance?.context.result, { failed: "gateway down" });
});

// ─── What a step reads, and replacing a step ─────────────────────────────────

const BRANCHY: SignalDefinition = {
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "lookup", type: "tool", config: { server: "crm", tool: "find", args: { id: "=input.id" } } },
    { id: "hot", type: "if", config: { condition: "state.score >= 80" } },
    { id: "nurture", type: "wait", config: { minutes: 1440 } },
    { id: "again", type: "set", config: { ops: [{ path: "rounds", op: "inc", value: 1 }] } },
    { id: "call", type: "end", config: { output: "={ call: true, rounds: state.rounds, name: last.name, tags: state.tags }" } },
  ],
  edges: [
    { id: "a", source: "lookup", target: "hot" },
    { id: "b", source: "hot", sourcePort: "true", target: "call" },
    { id: "c", source: "hot", sourcePort: "false", target: "nurture" },
    { id: "d", source: "nurture", target: "again" },
    { id: "e", source: "again", target: "hot" },
  ],
};

test("a visit's input is what the step reads: state merged, last and event replaced", async () => {
  const res = await run(BRANCHY, {
    state: { tags: { source: "web" }, score: 10 },
    script: { nodes: { hot: { visits: [{ input: { state: { score: 90, tags: { vip: true } }, last: { name: "Mona" } } }] } } },
  });
  assert.deepEqual(res.instance?.context.result, { call: true, rounds: null, name: "Mona", tags: { source: "web", vip: true } });
  const hot = res.steps.find((s) => s.nodeId === "hot");
  assert.equal(hot?.scripted, true);
});

test("visits are per visit: one past the list runs as usual", async () => {
  // The first visit reads a cold score, the second is not scripted and reads what the run holds.
  const res = await run(BRANCHY, {
    state: { score: 85 },
    script: { nodes: { hot: { visits: [{ input: { state: { score: 10 } } }, null, { input: { state: { score: 95 } } }] } } },
  });
  assert.deepEqual(path(res).slice(0, 6), ["lookup:out", "hot:false", "nurture:out", "again:out", "hot:false", "nurture:out"]);
  assert.equal((res.instance?.context.result as { rounds: number }).rounds, 2);
});

test("a step given a port or an output does not run: it leaves with them", async () => {
  const res = await run(BRANCHY, {
    script: { nodes: { lookup: { visits: [{ output: { name: "Skipped" } }] }, hot: { visits: [{ port: "false" }, { port: "true", output: { name: "Forced" } }] }, nurture: { visits: [{ output: null, afterMinutes: 5 }] } } },
  });
  assert.equal(res.toolCalls.length, 0, "the replaced tool step called nothing");
  assert.deepEqual(res.instance?.context.result, { call: true, rounds: 1, name: "Forced", tags: null });
  assert.equal(minutesIn(res), 5, "the replaced day-long wait took the five minutes it was given");
  assert.ok(res.steps.filter((s) => ["lookup", "hot", "nurture"].includes(s.nodeId) && s.kind === "done").every((s) => s.scripted));
});

test("each step carries what it was handed and what it gave back", async () => {
  const res = await run(BRANCHY, { input: { id: 7 }, state: { score: 99 }, script: { nodes: { lookup: { results: [{ name: "Mona" }] } } } });
  const lookup = res.steps.find((s) => s.nodeId === "lookup");
  assert.deepEqual(lookup?.input, { server: "crm", tool: "find", args: { id: 7 } });
  assert.deepEqual(lookup?.output, { name: "Mona" });
  assert.equal(lookup?.scripted, true);
  assert.equal(res.steps.find((s) => s.nodeId === "hot")?.scripted, undefined);
});

// ─── Shared state ────────────────────────────────────────────────────────────

const COUNTER_PART: SignalDefinition = {
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "bump", type: "set", config: { ops: [{ path: "count", op: "inc", value: "=input.by" }, { path: "scratch", op: "unset" }, { path: "seenBy", value: "child" }] } },
    { id: "fail", type: "if", config: { condition: "input.fail == true" } },
    { id: "boom", type: "end", config: { status: "failed", reason: "asked to fail" } },
    { id: "ok", type: "end", config: { output: "={ count: state.count }" } },
  ],
  edges: [
    { id: "a", source: "bump", target: "fail" },
    { id: "b", source: "fail", sourcePort: "true", target: "boom" },
    { id: "c", source: "fail", sourcePort: "false", target: "ok" },
  ],
};

function parent(state: "share" | "own" | undefined, fail = false): SignalDefinition {
  return {
    triggers: [{ id: "manual", type: "manual" }],
    nodes: [
      { id: "init", type: "set", config: { ops: [{ path: "count", value: 10 }, { path: "scratch", value: "temp" }] } },
      { id: "part", type: "subflow", config: { signal: "part", wait: true, ...(state ? { state } : {}), input: { by: 5, fail } } },
      { id: "done", type: "end", config: { output: "={ count: state.count, scratch: state.scratch, seenBy: state.seenBy, child: last.count }" } },
      { id: "failed", type: "end", config: { output: "={ count: state.count, scratch: state.scratch, failed: true }" } },
    ],
    edges: [
      { id: "a", source: "init", target: "part" },
      { id: "b", source: "part", target: "done" },
      { id: "c", source: "part", sourcePort: "error", target: "failed" },
    ],
  };
}

test("a subflow with shared state reads the parent's state and gives its own back", async () => {
  const shared = await run(parent("share"), { subflows: [{ slug: "part", definition: COUNTER_PART }] });
  assert.deepEqual(shared.instance?.context.result, { count: 15, scratch: null, seenBy: "child", child: 15 });
  const own = await run(parent(undefined), { subflows: [{ slug: "part", definition: COUNTER_PART }] });
  assert.deepEqual(own.instance?.context.result, { count: 10, scratch: "temp", seenBy: null, child: 5 });
});

test("a shared-state child that fails leaves the parent's state as it was", async () => {
  const res = await run(parent("share", true), { subflows: [{ slug: "part", definition: COUNTER_PART }] });
  assert.deepEqual(res.instance?.context.result, { count: 10, scratch: "temp", failed: true });
});

test("shared state needs the one child waited for", () => {
  const noWait: SignalDefinition = { ...parent("share"), nodes: parent("share").nodes.map((n) => (n.id === "part" ? { ...n, config: { ...n.config, wait: false } } : n)) };
  assert.ok(validateDefinition(noWait).some((i) => i.level === "error" && /Shared state needs/.test(i.message)));
  assert.deepEqual(validateDefinition(parent("share")).filter((i) => i.level === "error"), []);
});

// ─── A run's starting state, and a saved scenario as a run ────────────────────

test("a simulation can start from a state: a part of a flow tried on its own", async () => {
  const res = await run(COUNTER_PART, { input: { by: 2 }, state: { count: 40, scratch: "x" } });
  assert.deepEqual(res.instance?.context.result, { count: 42 });
});

test("a scenario is one simulate call: start, subject, state, events and step scripts", () => {
  const setup = scenarioSetupSchema.parse({ startAt: "2026-12-01T12:00:00+02:00", subject: { type: "lead", id: 42 }, state: { tz: "Africa/Cairo" }, maxDays: 3, events: [{ at: "2026-12-01T13:00:00+02:00", event: { name: "lead.replied" } }] });
  const call = scenarioRun({ input: { id: 1 }, setup, overrides: { wait: { results: [1] } } });
  assert.deepEqual(call.subject, { type: "lead", id: "42" });
  assert.equal(call.startAt, "2026-12-01T12:00:00+02:00");
  assert.deepEqual(call.state, { tz: "Africa/Cairo" });
  assert.equal(call.maxDays, 3);
  assert.deepEqual(call.script.nodes, { wait: { results: [1] } });
  assert.equal(call.script.events?.[0].event.name, "lead.replied");
  // Nothing set: now, the default subject, the input alone.
  const bare = scenarioRun({ input: null, setup: null }, () => "2026-01-01T00:00:00Z");
  assert.deepEqual({ subject: bare.subject, startAt: bare.startAt, nodes: bare.script.nodes }, { subject: { type: "test", id: "1" }, startAt: "2026-01-01T00:00:00Z", nodes: {} });
  assert.equal(scenarioSetupSchema.safeParse({ startAt: "tomorrow at nine" }).success, false);
});

// ─── A person's time zone ────────────────────────────────────────────────────

test("a country is read by code or by its English or Arabic name", () => {
  assert.equal(regionOf("EG"), "EG");
  assert.equal(regionOf("Saudi Arabia"), "SA");
  assert.equal(timezoneOfCountry("Egypt"), "Africa/Cairo");
  assert.equal(timezoneOfCountry("مصر"), "Africa/Cairo");
  assert.equal(timezoneOfCountry("السعودية"), "Asia/Riyadh");
  assert.equal(timezoneOfCountry("UAE"), "Asia/Dubai");
  assert.equal(timezoneOfCountry("United States"), "America/New_York", "several zones: the most populous");
  assert.equal(timezoneOfCountry("Narnia"), null);
  assert.equal(timezoneOfCountry(""), null);
});

test("a phone says its country only when it is international", () => {
  assert.equal(timezoneOfPhone("+201001234567"), "Africa/Cairo");
  assert.equal(timezoneOfPhone("00966 50 123 4567"), "Asia/Riyadh");
  assert.equal(timezoneOfPhone("+7 701 000 0000"), "Asia/Almaty", "76 and 77 are read before 7");
  assert.equal(timezoneOfPhone("+7 495 000 0000"), "Europe/Moscow");
  assert.equal(timezoneOfPhone("01001234567"), null, "a local number names no country");
  assert.equal(timezoneOfPhone(null), null);
});

test("expressions: the country first, then the phone, then the default", () => {
  const zone = (lead: Record<string, unknown>) => evaluate("tzFor(coalesce(tzOfCountry(lead.country), tzOfPhone(lead.phone), settings.tz))", { lead, settings: { tz: "Africa/Cairo" } });
  assert.equal(zone({ country: "Saudi Arabia", phone: "+201001234567" }), "Asia/Riyadh");
  assert.equal(zone({ country: "", phone: "+971501234567" }), "Asia/Dubai");
  assert.equal(zone({ country: null, phone: "0100" }), "Africa/Cairo");
});

// ─── Templates that arrive as a set ──────────────────────────────────────────

test("a template's closure is itself and everything it requires, each once", () => {
  const slugs = templateClosure("sdr-lead-outreach").map((t) => t.slug);
  assert.equal(slugs[0], "sdr-lead-outreach");
  assert.equal(new Set(slugs).size, slugs.length);
  assert.ok(slugs.includes("sdr-handoff") && slugs.includes("sdr-missed-call"));
  assert.deepEqual(templateClosure("pr-review").map((t) => t.slug), ["pr-review"]);
});

test("every required template exists, and every subflow a template runs is one it requires", () => {
  const known = new Set(SIGNAL_TEMPLATES.map((t) => t.slug));
  for (const template of SIGNAL_TEMPLATES) {
    for (const slug of template.requires ?? []) assert.ok(known.has(slug), `${template.slug} requires unknown template ${slug}`);
    const reach = new Set(templateClosure(template.slug).map((t) => t.slug));
    for (const node of template.definition.nodes) {
      if (node.type === "subflow" && typeof node.config.signal === "string") assert.ok(reach.has(node.config.signal), `${template.slug}/${node.id} runs ${node.config.signal}, which install would not bring`);
    }
  }
});
