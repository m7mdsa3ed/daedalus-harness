import { test } from "node:test";
import assert from "node:assert/strict";
import { checkScenario, localLabel, matches, scenarioExpectSchema, scenarioSetupSchema, unknownMatchers } from "../../src/signals/scenarios.js";
import { simulate, type SimulationResult } from "../../src/signals/simulate.js";
import { SIGNAL_TEMPLATES } from "../../src/signals/templates.js";
import { readDefinition } from "../../src/signals/types.js";
import { scenarioRun } from "../../src/signals/scenarios.js";

/** What a scenario says must come out of its run: the matchers, each statement of `expect`, and that a wrong expectation fails. */

const env = { tz: "Africa/Cairo", view: { result: { id: "x" }, tools: { place_call: [{ args: { n: 1 } }, { args: { n: 2 } }] } } };
const m = (expected: unknown, actual: unknown) => matches(expected, actual, env);

test("a matcher: values equal, objects are subsets, lists are item by item and in full", () => {
  assert.equal(m("a", "a"), true);
  assert.equal(m("a", "b"), false);
  assert.equal(m(5, 5), true);
  assert.equal(m(5, "5"), false, "no coercion");
  assert.equal(m(null, null), true);
  assert.equal(m(null, undefined), false, "an absent key is not null");
  assert.equal(m({ a: 1 }, { a: 1, b: 2 }), true, "the run may carry more");
  assert.equal(m({ a: 1, c: 3 }, { a: 1 }), false);
  assert.equal(m({ a: { b: 2 } }, { a: { b: 2, c: 3 } }), true);
  assert.equal(m({ a: 1 }, null), false);
  assert.equal(m([1, 2], [1, 2]), true);
  assert.equal(m([1, 2], [1, 2, 3]), false, "a list is matched in full");
  assert.equal(m([{ a: 1 }, {}], [{ a: 1, b: 1 }, { z: 1 }]), true, "its items are matchers too; {} is anything");
  assert.equal(m("*", "x"), true);
  assert.equal(m("*", 0), true);
  assert.equal(m("*", undefined), false, "any value that is set");
  assert.equal(m("*", null), false);
});

test("the $ matchers", () => {
  assert.equal(m({ $in: ["a", "b"] }, "b"), true);
  assert.equal(m({ $in: ["a", "b"] }, "c"), false);
  assert.equal(m({ $in: [{ k: 1 }] }, { k: 1 }), true, "by content");
  assert.equal(m({ $match: "^15 busy" }, "15 busy or not"), true);
  assert.equal(m({ $match: "^15 busy" }, "x 15 busy"), false);
  assert.equal(m({ $match: "x" }, 5), false, "only a text is matched");
  assert.equal(m({ $equals: { a: 1 } }, { a: 1 }), true);
  assert.equal(m({ $equals: { a: 1 } }, { a: 1, b: 2 }), false, "exactly, not a subset");
  assert.equal(m({ $equals: { a: 1, b: 2 } }, { b: 2, a: 1 }), true, "whatever the key order");
  assert.equal(m({ $keys: ["b", "a"] }, { a: 1, b: 2 }), true);
  assert.equal(m({ $keys: ["a"] }, { a: 1, b: 2 }), false);
  assert.equal(m({ $absent: true }, undefined), true);
  assert.equal(m({ $absent: true }, null), false);
  assert.equal(m({ $local: "12-02 11:00" }, "2026-12-02T11:00:00+02:00"), true);
  assert.equal(m({ $local: "12-02 11:00" }, "2026-12-02T10:00:00+02:00"), false);
  assert.equal(m({ $local: "12-02 12:00", tz: "Asia/Riyadh" }, "2026-12-02T11:00:00+02:00"), true, "11:00 in Cairo is 12:00 in Riyadh: the instant is read in the zone named beside it");
  assert.equal(m({ $local: "12-02 12:00", tz: "Asia/Riyadh" }, "2026-12-02T11:00:00+03:00"), false);
  assert.equal(m({ $same: "result.id" }, "x"), true);
  assert.equal(m({ $same: "tools.place_call.-1.args.n" }, 2), true, "a negative index counts from the end");
  assert.equal(m({ $same: "tools.place_call.0.args.n" }, 2), false);
  assert.equal(m({ $same: "nowhere.at.all" }, undefined), true, "two absences are the same");
  assert.equal(m({ $nope: 1 }, 1), false, "an unknown matcher never matches");
  assert.deepEqual(unknownMatchers({ a: [{ $in: [1] }, { $nope: 1 }], $local: "x", b: { $equals: { $inside: 1 } } }), ["expect.a[1].$nope"], "a typo is found without a run; the contents of $equals are data");
});

test("localLabel reads an instant in a zone, as the flow's documents write times", () => {
  assert.equal(localLabel("2026-12-01T10:00:00Z", "Africa/Cairo"), "12-01 12:00");
  assert.equal(localLabel("2026-12-01T10:00:00Z", "Asia/Riyadh"), "12-01 13:00");
  assert.equal(localLabel("2026-12-01T23:30:00Z", "Africa/Cairo"), "12-02 01:30");
});

// ─── checkScenario over a made-up run ────────────────────────────────────────

const call = (at: string, tool: string, args: Record<string, unknown> = {}, server = "crm") => ({ at, server, tool, args });
const run = {
  instance: { status: "completed", error: null, state: { tier: 3, lead: { phone: "+20" } }, context: { outcome: "booked", result: { next: "call", dueAt: "2026-12-02T13:00:00+02:00" }, response: { mode: "continue" } } },
  steps: [
    { signal: "simulated", nodeId: "first", kind: "done" },
    { signal: "sdr-handoff", nodeId: "pool", kind: "end" },
    { signal: "simulated", nodeId: "boom", kind: "error" },
  ],
  toolCalls: [
    call("2026-12-01T12:00:00+02:00", "place_call", { n: 1 }),
    call("2026-12-01T12:05:00+02:00", "update_lead", { id: "L", status: "Follow Up" }),
    call("2026-12-02T11:00:00+02:00", "place_call", { n: 2 }),
    call("2026-12-02T11:01:00+02:00", "update_lead", { id: "L", nextAttemptAt: "x" }),
  ],
  endedAt: "2026-12-02T15:00:00+02:00",
} as unknown as SimulationResult;

const verdict = (expectation: unknown, over: Partial<SimulationResult> = {}) => checkScenario(scenarioExpectSchema.parse(expectation), { ...run, ...over });
const failing = (expectation: unknown, over?: Partial<SimulationResult>) => verdict(expectation, over).filter((c) => !c.ok).map((c) => c.label);

test("no expectation, no checks; any expectation first says the run started", () => {
  assert.deepEqual(checkScenario(undefined, run), []);
  assert.deepEqual(checkScenario(null, run), []);
  assert.deepEqual(verdict({}).map((c) => [c.label, c.ok]), [["the run started", true]]);
  assert.deepEqual(failing({}, { notStarted: "no trigger took the event" }), ["the run started"]);
  assert.equal(verdict({}, { notStarted: "no trigger took the event" })[0].actual, "no trigger took the event");
});

test("status, outcome, result, response and state", () => {
  assert.deepEqual(failing({ status: "completed", outcome: "booked", result: { next: "call", dueAt: { $local: "12-02 13:00" } }, response: { mode: "continue" }, state: { tier: 3, "lead.phone": "+20" } }), []);
  assert.deepEqual(failing({ status: "cancelled" }), ["the run cancelled"]);
  assert.deepEqual(failing({ outcome: "lost" }), ["the outcome is lost"]);
  assert.deepEqual(failing({ result: { next: "end" } }), ["the result"]);
  assert.deepEqual(failing({ response: { mode: "x" } }), ["the answer to the trigger"]);
  assert.deepEqual(failing({ state: { tier: 4, "lead.phone": "+20", "lead.nope": "*" } }), ["state.tier", "state.lead.nope"]);
  const failed = verdict({ status: "completed" }, { instance: { ...run.instance!, status: "failed", error: "boom" } });
  assert.equal(failed[1].actual, "failed: boom", "a failed run says why");
});

test("visits and skips: a step that ran, by id or slug/id, and one that did not", () => {
  assert.deepEqual(failing({ visits: ["first", "pool", "sdr-handoff/pool", "simulated/first"], skips: ["never"] }), []);
  assert.deepEqual(failing({ visits: ["nope", "other/pool"], skips: ["first"] }), ["nope ran", "other/pool ran", "first did not run"]);
  assert.deepEqual(failing({ visits: ["boom"] }), ["boom ran"], "a step that failed did not run to its end");
});

test("when it ended and the order of the tools", () => {
  assert.deepEqual(failing({ ended: "12-02 15:00", order: ["place_call", "update_lead", "place_call", "update_lead"] }), []);
  assert.deepEqual(failing({ ended: "12-02 14:00", order: ["place_call"] }), ["the simulation ended at", "the tools were called in this order"]);
  assert.deepEqual(failing({ tz: "Asia/Riyadh", ended: "12-02 16:00" }), [], "the expectation's zone");
});

test("a tool: how many, when, which arguments", () => {
  assert.deepEqual(failing({ tools: [{ tool: "place_call", count: 2, at: ["12-01 12:00", "12-02 11:00"] }] }), []);
  assert.deepEqual(failing({ tools: [{ tool: "place_call", count: 3 }] }), ["place_call: 3 calls"]);
  assert.deepEqual(failing({ tools: [{ tool: "place_call", count: 1 }] }), ["place_call: 1 call"]);
  assert.deepEqual(failing({ tools: [{ tool: "place_call", at: ["12-01 12:00"] }] }), ["place_call: made at"], "the list is in full");
  assert.deepEqual(failing({ tools: [{ tool: "place_call", tz: "Asia/Riyadh", at: ["12-01 13:00", "12-02 12:00"] }] }), []);
  assert.deepEqual(failing({ tools: [{ tool: "crm.place_call", count: 2 }, { tool: "other.place_call", count: 0 }] }), [], "bare or with its server");
  // nth: the first by default, from the end when negative.
  assert.deepEqual(failing({ tools: [{ tool: "place_call", args: { n: 1 } }, { tool: "place_call", nth: -1, args: { n: 2 } }, { tool: "update_lead", nth: 1, args: { nextAttemptAt: "x" } }] }), []);
  assert.deepEqual(failing({ tools: [{ tool: "place_call", nth: 5, args: { n: 1 } }] }), ["place_call: call 6"], "a call that is not there matches nothing");
  assert.deepEqual(failing({ tools: [{ tool: "update_lead", nth: -2, args: { n: 1 } }] }), ["update_lead: call 2 from the end"]);
  // calls: every call, one matcher each, in full; where narrows first.
  assert.deepEqual(failing({ tools: [{ tool: "update_lead", calls: [{ status: "Follow Up" }, { $keys: ["id", "nextAttemptAt"] }] }] }), []);
  assert.deepEqual(failing({ tools: [{ tool: "update_lead", calls: [{ status: "Follow Up" }] }] }), ["update_lead: the calls"]);
  assert.deepEqual(failing({ tools: [{ tool: "update_lead", where: { status: "*" }, calls: [{ status: "Follow Up" }], count: 1 }] }), []);
  assert.deepEqual(failing({ tools: [{ tool: "update_lead", where: { status: "Gone" }, count: 0 }, { tool: "never_called", count: 0 }] }), []);
  // $same reads the run: the second place_call's number is the one the last update's... a made-up tie.
  assert.deepEqual(failing({ tools: [{ tool: "place_call", nth: -1, args: { n: { $same: "tools.place_call.1.args.n" } } }] }), []);
});

test("the expectation's format is strict: an unknown key is refused, not left unchecked", () => {
  assert.equal(scenarioExpectSchema.safeParse({ status: "completed", tools: [{ tool: "x", count: 1 }] }).success, true);
  assert.equal(scenarioExpectSchema.safeParse({ statuss: "completed" }).success, false);
  assert.equal(scenarioExpectSchema.safeParse({ status: "done" }).success, false);
  assert.equal(scenarioExpectSchema.safeParse({ tools: [{ tool: "x", cuont: 1 }] }).success, false);
  assert.equal(scenarioExpectSchema.safeParse({ tools: [{ count: 1 }] }).success, false, "a tool needs a name");
  assert.equal(scenarioExpectSchema.safeParse({ tools: [{ tool: "x", count: -1 }] }).success, false);
  // It travels inside the setup, which the routes already store as one column.
  const setup = scenarioSetupSchema.parse({ startAt: "2026-12-01T09:00:00+02:00", expect: { status: "completed" } });
  assert.deepEqual(setup.expect, { status: "completed" });
  assert.equal(scenarioSetupSchema.safeParse({ expect: { status: "nope" } }).success, false);
});

// ─── A wrong expectation fails on a real run ─────────────────────────────────

test("a template scenario fails when its expectation is moved by one thing", async () => {
  const template = SIGNAL_TEMPLATES.find((t) => t.slug === "sdr-call-attempt")!;
  const scenario = template.scenarios!.find((s) => s.name === "Queued at night: waits for 11:00")!;
  const res = await simulate({
    definition: readDefinition(template.definition),
    settings: template.settings ?? {},
    subflows: SIGNAL_TEMPLATES.filter((t) => t.slug !== template.slug).map((t) => ({ slug: t.slug, definition: readDefinition(t.definition), settings: t.settings ?? {} })),
    ...scenarioRun(scenario),
  });
  const expectation = scenarioSetupSchema.parse(scenario.setup).expect!;
  assert.deepEqual(checkScenario(expectation, res).filter((c) => !c.ok), [], "as shipped it passes");
  const later = { ...expectation, tools: [{ tool: "place_call", at: ["12-02 11:30"] }] };
  const [bad] = checkScenario(later, res).filter((c) => !c.ok);
  assert.equal(bad.label, "place_call: made at");
  assert.deepEqual([bad.expected, bad.actual], [["12-02 11:30"], ["12-02 11:00"]], "it says what it wanted and what it got");
  assert.equal(checkScenario({ ...expectation, status: "cancelled" }, res).filter((c) => !c.ok).length, 1);
  assert.equal(checkScenario({ ...expectation, result: { result: "answered" } }, res).filter((c) => !c.ok).length, 1, "the run's result is checked too");
});
