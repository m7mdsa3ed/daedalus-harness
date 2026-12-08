import { test } from "node:test";
import assert from "node:assert/strict";
import { applyRule, localParts, nextInWindow, zonedTimeToUtc, type SlotDef, type WindowDef } from "../../src/signals/calendar.js";
import { evaluate, resolveValue } from "../../src/signals/expr.js";
import { resolveTimezone } from "../../src/signals/timezones.js";
import { stepSequence, type Sequence, type SequenceState } from "../../src/signals/nodes/time.js";
import { comparePriority } from "../../src/signals/priority.js";
import { simulate } from "../../src/signals/simulate.js";
import { validateDefinition } from "../../src/signals/validate.js";
import type { SignalDefinition } from "../../src/signals/types.js";

const TZ = "Africa/Cairo";
const WINDOW: WindowDef = { start: "11:00", end: "19:00" };
const SLOTS: SlotDef[] = [
  { id: "S1", start: "11:00", end: "13:00" },
  { id: "S2", start: "13:00", end: "16:00" },
  { id: "S3", start: "16:00", end: "19:00" },
];
const CAL = { window: WINDOW, slots: SLOTS };

/** Epoch ms of a Cairo wall-clock time. */
function cairo(day: string, hm: string): number {
  const [h, m] = hm.split(":").map(Number);
  return zonedTimeToUtc(day, h * 60 + m, TZ);
}

function hm(ms: number): string {
  const p = localParts(ms, TZ);
  return `${p.dateKey} ${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}`;
}

// ─── Calendar ────────────────────────────────────────────────────────────────

test("zonedTimeToUtc round-trips local wall time", () => {
  const ms = cairo("2026-12-01", "16:00");
  assert.equal(hm(ms), "2026-12-01 16:00");
});

test("nextInWindow moves out-of-hours times to the next opening", () => {
  assert.equal(hm(nextInWindow(cairo("2026-12-01", "09:30"), TZ, WINDOW)), "2026-12-01 11:00");
  assert.equal(hm(nextInWindow(cairo("2026-12-01", "19:00"), TZ, WINDOW)), "2026-12-02 11:00");
  assert.equal(hm(nextInWindow(cairo("2026-12-01", "14:10"), TZ, WINDOW)), "2026-12-01 14:10");
});

test("slot rule rotates S1 -> S2 -> S3 -> S1 and moves days", () => {
  const base = cairo("2026-12-01", "11:30");
  const next = applyRule({ kind: "slot", slot: "next", dayOffset: 1 }, { base, tz: TZ, ...CAL, fromSlot: "S1" });
  assert.equal(hm(next.at), "2026-12-02 13:00");
  assert.equal(next.slot, "S2");
  const wrap = applyRule({ kind: "slot", slot: "next", dayOffset: 3 }, { base, tz: TZ, ...CAL, fromSlot: "S3" });
  assert.equal(hm(wrap.at), "2026-12-04 11:00");
});

test("same-day slot rule picks a slot later today, else tomorrow", () => {
  const base = cairo("2026-12-01", "11:30");
  const later = applyRule({ kind: "slot", slot: "next" }, { base, tz: TZ, ...CAL, fromSlot: "S1" });
  assert.equal(hm(later.at), "2026-12-01 13:00");
  const late = cairo("2026-12-01", "17:00");
  const wrapped = applyRule({ kind: "slot", slot: "next" }, { base: late, tz: TZ, ...CAL, fromSlot: "S3" });
  assert.equal(hm(wrapped.at), "2026-12-02 11:00");
});

test("line drop retry follows the spec's examples (D7)", () => {
  const rule = { kind: "sameDayRetry" as const, preferredMinutes: 120, minMinutes: 15, lateAfter: "18:45" };
  const at = (t: string) => hm(applyRule(rule, { base: cairo("2026-12-01", t), tz: TZ, ...CAL }).at);
  assert.equal(at("14:00"), "2026-12-01 16:00");
  assert.equal(at("17:30"), "2026-12-01 18:15");
  assert.equal(at("18:50"), "2026-12-01 19:05");
  assert.equal(at("18:40"), "2026-12-01 18:55");
});

// ─── Cadence tables ──────────────────────────────────────────────────────────

const BUSY: Sequence = {
  perDay: 5,
  // items[i].when is the rule for attempt i+1, measured from attempt i.
  items: [
    { when: { kind: "offset", minutes: 0 } },
    { when: { kind: "offset", minutes: 5 } },
    { when: { kind: "offset", minutes: 10 } },
    { when: { kind: "offset", minutes: 20 } },
    { when: { kind: "prefer", rules: [{ kind: "offset", hours: 3 }, { kind: "slot", slot: "unused" }] } },
  ],
  after: "repeat",
};

test("busy cadence: +5, +10, +20, ~3h, then the next day in the next slot (B4)", () => {
  let state: SequenceState | null = null;
  let t = cairo("2026-12-01", "11:10");
  const seen: string[] = [];
  for (let i = 0; i < 6; i++) {
    const out = stepSequence(BUSY, state, "recordAndNext", t, TZ, CAL);
    state = out.state;
    assert.ok(out.at);
    seen.push(hm(Date.parse(out.at!)));
    t = Date.parse(out.at!);
  }
  assert.deepEqual(seen, [
    "2026-12-01 11:15",
    "2026-12-01 11:25",
    "2026-12-01 11:45",
    "2026-12-01 14:45",
    // day budget spent (5 attempts): day 2 starts in the slot after S1
    "2026-12-02 13:00",
    "2026-12-02 13:05",
  ]);
  assert.equal(state!.total, 6);
  assert.equal(state!.days.length, 2);
});

test("busy attempts after 19:00 move to the next day", () => {
  const start = cairo("2026-12-01", "18:50");
  const out = stepSequence(BUSY, null, "recordAndNext", start, TZ, CAL);
  assert.equal(hm(Date.parse(out.at!)), "2026-12-01 18:55");
  const second = stepSequence(BUSY, out.state, "recordAndNext", Date.parse(out.at!), TZ, CAL);
  // 18:55 + 10 = 19:05 is outside the window: next day, slot after S3 = S1
  assert.equal(hm(Date.parse(second.at!)), "2026-12-02 11:00");
});

const FOLLOW_UP: Sequence = {
  items: [
    // attempt 1 is the agreed follow-up time (scheduled by the conversation)
    { when: { kind: "offset", minutes: 0 } },
    { when: { kind: "prefer", rules: [{ kind: "slot", slot: "next" }, { kind: "sameDayRetry", preferredMinutes: 120, minMinutes: 15, lateAfter: "18:45" }] } },
    { when: { kind: "slot", slot: "unused", dayOffset: 1 } },
    { when: { kind: "slot", slot: "next" } },
    { when: { kind: "slot", slot: "next", dayOffset: 1 } },
    { when: { kind: "slot", slot: "next", dayOffset: 1 } },
    { when: { kind: "slot", slot: "next", dayOffset: 2 } },
    { when: { kind: "slot", slot: "next", dayOffset: 2 } },
    { when: { kind: "slot", slot: "next", dayOffset: 3 } },
    { when: { kind: "slot", slot: "next", dayOffset: 3 } },
  ],
  after: "exhausted",
};

test("follow-up table: 10 attempts over days 1, 2, 3, 4, 6, 8, 11, 14 with slot changes (B2)", () => {
  let state: SequenceState | null = null;
  let t = cairo("2026-12-01", "11:30"); // attempt 1 at the agreed time (day 1, S1)
  const days: string[] = [localParts(t, TZ).dateKey];
  const slots: string[] = ["S1"];
  for (let i = 0; i < 9; i++) {
    const out = stepSequence(FOLLOW_UP, state, "recordAndNext", t, TZ, CAL);
    state = out.state;
    assert.equal(out.exhausted, false, `attempt ${i + 2} should exist`);
    t = Date.parse(out.at!);
    days.push(localParts(t, TZ).dateKey);
    slots.push(out.slot ?? "?");
  }
  const dayNumbers = days.map((d) => Math.round((Date.parse(d) - Date.parse("2026-12-01")) / 86_400_000) + 1);
  assert.deepEqual(dayNumbers, [1, 1, 2, 2, 3, 4, 6, 8, 11, 14]);
  for (let i = 1; i < slots.length; i++) assert.notEqual(slots[i], slots[i - 1], `attempt ${i + 1} must change slot`);
  const done = stepSequence(FOLLOW_UP, state, "recordAndNext", t, TZ, CAL);
  assert.equal(done.exhausted, true);
});

// ─── Expressions ─────────────────────────────────────────────────────────────

test("expressions: operators, functions, templates, safety", () => {
  const scope = { state: { attempts: 9, tz: TZ }, settings: { ghostedAfter: 10 }, last: { bucket: "busy" }, $now: cairo("2026-12-01", "12:00") };
  assert.equal(evaluate("state.attempts + 1 >= settings.ghostedAfter", scope), true);
  assert.equal(evaluate('last.bucket == "busy" ? "retry" : "done"', scope), "retry");
  assert.equal(evaluate("localTime(now(), state.tz)", scope), "12:00");
  assert.equal(evaluate("includes(['busy','didnt_ring'], last.bucket)", scope), true);
  assert.equal(resolveValue("Attempt {{state.attempts}}", scope), "Attempt 9");
  // Several placeholders at both ends stay a template, not one expression.
  assert.equal(resolveValue("{{state.attempts}}#{{state.attempts}}", scope), "9#9");
  assert.equal(resolveValue("{{state.attempts}}", scope), 9, "a lone placeholder keeps its type");
  assert.equal(resolveValue("={ a: 1, b: [state.attempts] }", scope) instanceof Object, true);
  assert.equal(evaluate("state.constructor", scope), null);
  assert.equal(evaluate("state.__proto__", scope), null);
  assert.throws(() => evaluate("process.exit()", scope));
});

test("timezones: an explicit valid zone, else SIGNAL_DEFAULT_TZ, else the process zone", () => {
  assert.equal(resolveTimezone("Asia/Riyadh"), "Asia/Riyadh");
  const before = process.env.SIGNAL_DEFAULT_TZ;
  process.env.SIGNAL_DEFAULT_TZ = "Europe/Berlin";
  try {
    assert.equal(resolveTimezone(null), "Europe/Berlin");
    assert.equal(resolveTimezone("Not/AZone"), "Europe/Berlin");
    process.env.SIGNAL_DEFAULT_TZ = "Not/AZone";
    assert.equal(resolveTimezone(null), Intl.DateTimeFormat().resolvedOptions().timeZone);
  } finally {
    if (before === undefined) delete process.env.SIGNAL_DEFAULT_TZ;
    else process.env.SIGNAL_DEFAULT_TZ = before;
  }
});

test("priorities compare as lists, lower first", () => {
  assert.ok(comparePriority([1, -90], [1, -50]) < 0);
  assert.ok(comparePriority([2, -99], [3, -1]) < 0);
  assert.ok(comparePriority([3], [3, 0]) > 0);
});

// ─── Runtime (simulated) ─────────────────────────────────────────────────────

const RETRY_FLOW: SignalDefinition = {
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "init", type: "set", config: { ops: [{ path: "tz", value: "Africa/Cairo" }, { path: "tries", value: 0 }] } },
    {
      id: "line",
      type: "resource.acquire",
      config: { resource: "line:test", priority: "=[1]", window: '={ start: "11:00", end: "19:00", tz: state.tz }' },
    },
    {
      id: "call",
      type: "agent.run",
      config: { prompt: "Try the deploy", thread: "run", schema: { type: "object" } },
    },
    { id: "release", type: "resource.release", config: { resource: "line:test" } },
    { id: "count", type: "set", config: { ops: [{ path: "tries", op: "inc", value: 1 }] } },
    { id: "check", type: "if", config: { condition: "state.tries >= 3" } },
    { id: "next", type: "time.next", config: { rule: { kind: "offset", minutes: 30 }, tz: "=state.tz", calendar: "=settings.calendar" } },
    { id: "wait", type: "wait", config: { until: "=last.at" } },
    { id: "done", type: "end", config: { status: "completed", output: "={ tries: state.tries }" } },
    { id: "branch", type: "if", config: { condition: "last.object.ok == true" } },
    { id: "won", type: "end", config: { status: "completed", output: "={ ok: true, note: nodes.call.object.note }" } },
  ],
  edges: [
    { id: "e1", source: "init", target: "line" },
    { id: "e2", source: "line", target: "call" },
    { id: "e3", source: "call", sourcePort: "completed", target: "branch" },
    { id: "e3b", source: "call", sourcePort: "failed", target: "release" },
    { id: "e3c", source: "branch", sourcePort: "true", target: "won" },
    { id: "e3d", source: "branch", sourcePort: "false", target: "release" },
    { id: "e4", source: "release", target: "count" },
    { id: "e5", source: "count", target: "check" },
    { id: "e6", source: "check", sourcePort: "true", target: "done" },
    { id: "e7", source: "check", sourcePort: "false", target: "next" },
    { id: "e8", source: "next", target: "wait" },
    { id: "e9", source: "wait", target: "line" },
  ],
};

test("validation accepts a well-formed graph and flags bad ports", () => {
  assert.deepEqual(validateDefinition(RETRY_FLOW).filter((i) => i.level === "error"), []);
  const bad: SignalDefinition = { ...RETRY_FLOW, edges: [...RETRY_FLOW.edges, { id: "x", source: "call", sourcePort: "nope", target: "done" }] };
  assert.ok(validateDefinition(bad).some((i) => i.message.includes('no port "nope"')));
});

test("simulation: queue waits for the window, retries, ends after 3 tries", async () => {
  const res = await simulate({
    definition: RETRY_FLOW,
    settings: { calendar: CAL },
    subject: { type: "lead", id: "1" },
    startAt: new Date(cairo("2026-12-01", "08:00")).toISOString(),
    script: { replies: [{ object: { ok: false }, durationSeconds: 60 }] },
  });
  assert.equal(res.instance?.status, "completed", res.instance?.error ?? "");
  assert.deepEqual(res.turns.map((c) => hm(Date.parse(c.at))), ["2026-12-01 11:00", "2026-12-01 11:31", "2026-12-01 12:02"]);
  assert.deepEqual(new Set(res.turns.map((t) => t.thread)).size, 1, "every turn of the run continues its one thread");
  assert.deepEqual(res.instance?.context.result, { tries: 3 });
});

test("simulation: an agent turn routes on its structured reply", async () => {
  const res = await simulate({
    definition: RETRY_FLOW,
    settings: { calendar: CAL },
    subject: { type: "lead", id: "1" },
    startAt: new Date(cairo("2026-12-01", "12:00")).toISOString(),
    script: { replies: [{ status: "failed", error: "rate limited" }, { object: { ok: true, note: "deployed" } }] },
  });
  assert.equal(res.instance?.status, "completed");
  assert.deepEqual(res.instance?.context.result, { ok: true, note: "deployed" });
  assert.equal(res.turns.length, 2);
});

test("simulation: one line serves the highest priority first", async () => {
  const PRIO: SignalDefinition = {
    triggers: [{ id: "manual", type: "manual" }],
    nodes: [
      { id: "line", type: "resource.acquire", config: { resource: "line:p", priority: "=input.priority" } },
      { id: "call", type: "agent.run", config: { prompt: "=input.number", thread: "new" } },
      { id: "end", type: "end", config: {} },
    ],
    edges: [
      { id: "a", source: "line", target: "call" },
      { id: "b", source: "call", sourcePort: "completed", target: "end" },
    ],
  };
  // Parent fans out three children with different priorities onto one line.
  const PARENT: SignalDefinition = {
    triggers: [{ id: "manual", type: "manual" }],
    nodes: [
      {
        id: "fan",
        type: "subflow",
        config: {
          signal: "child",
          items: "=[{ n: \"low\", p: [3] }, { n: \"high\", p: [1] }, { n: \"mid\", p: [2] }]",
          subject: '={ type: "lead", id: item.n }',
          input: "={ number: item.n, priority: item.p }",
        },
      },
      { id: "hold", type: "wait", config: { minutes: 120 } },
      { id: "end", type: "end", config: {} },
    ],
    edges: [
      { id: "a", source: "fan", target: "hold" },
      { id: "b", source: "hold", target: "end" },
    ],
  };
  const res = await simulate({
    definition: PARENT,
    settings: {},
    subflows: [{ slug: "child", definition: PRIO }],
    subject: { type: "batch", id: "1" },
    startAt: "2026-12-01T10:00:00Z",
    script: { replies: [{ text: "done", durationSeconds: 180 }] },
  });
  // "low" grabs the free line first (it queued first); afterwards priority decides.
  assert.deepEqual(res.turns.map((c) => c.prompt), ["low", "high", "mid"]);
});

test("simulation: per-step scripts drive tool, classify and HTTP steps without agent turns", async () => {
  const FLOW: SignalDefinition = {
    triggers: [{ id: "manual", type: "manual" }],
    nodes: [
      { id: "lookup", type: "tool", config: { server: "crm", tool: "find", args: {} } },
      { id: "found", type: "if", config: { condition: "last.id != null" } },
      { id: "classify", type: "ai.classify", config: { state: "x", questions: [{ id: "kind", type: "choice", question: "Which kind?", options: [{ value: "hot" }, { value: "cold" }] }] } },
      { id: "push", type: "http", config: { url: "https://example.test" } },
      { id: "write", type: "tool", onError: "continue", config: { server: "crm", tool: "update", args: {} } },
      { id: "ok", type: "end", config: { output: "={ kind: nodes.classify.kind.value, push: nodes.push.status }" } },
      { id: "missing", type: "end", config: { output: "={ missing: true }" } },
      { id: "failed", type: "end", config: { output: "={ failed: last.error }" } },
    ],
    edges: [
      { id: "a", source: "lookup", target: "found" },
      { id: "b", source: "found", sourcePort: "true", target: "classify" },
      { id: "c", source: "found", sourcePort: "false", target: "missing" },
      { id: "d", source: "classify", target: "push" },
      { id: "e", source: "push", sourcePort: "out", target: "write" },
      { id: "f", source: "push", sourcePort: "error", target: "failed" },
      { id: "g", source: "write", target: "ok" },
      { id: "h", source: "write", sourcePort: "error", target: "failed" },
    ],
  };
  const run = (nodes: Record<string, { results?: unknown[]; error?: string }>) =>
    simulate({ definition: FLOW, settings: {}, subject: { type: "t", id: "1" }, startAt: "2026-12-01T10:00:00Z", script: { tools: { "crm.find": { id: 7 } }, nodes } });

  const found = await run({ classify: { results: [{ kind: "hot" }] }, push: { results: [{ status: 201 }] } });
  assert.deepEqual(found.instance?.context.result, { kind: "hot", push: 201 });
  assert.equal(found.turns.length, 0);

  const missing = await run({ lookup: { results: [{ id: null }] } });
  assert.deepEqual(missing.instance?.context.result, { missing: true });

  const writeFails = await run({ write: { error: "CRM down" } });
  assert.deepEqual(writeFails.instance?.context.result, { failed: "CRM down" });

  const pushFails = await run({ push: { results: [{ status: 500 }] } });
  assert.equal(pushFails.steps.find((s) => s.nodeId === "push")?.port, "error");
});

test("simulation: unscripted effects answer with dummy data", async () => {
  const FLOW: SignalDefinition = {
    triggers: [{ id: "manual", type: "manual" }],
    nodes: [
      { id: "lookup", type: "tool", config: { server: "crm", tool: "find", args: { phone: "=input.phone" } } },
      { id: "call", type: "agent.run", config: { prompt: "Call {{input.phone}}", thread: "run" } },
      { id: "done", type: "end", config: { output: "={ reply: last }" } },
    ],
    edges: [
      { id: "a", source: "lookup", target: "call" },
      { id: "b", source: "call", sourcePort: "completed", target: "done" },
    ],
  };
  const res = await simulate({ definition: FLOW, settings: {}, subject: { type: "lead", id: "1" }, input: { phone: "+20100" }, startAt: "2026-12-01T10:00:00Z", script: {} });
  assert.equal(res.instance?.status, "completed");
  assert.deepEqual(res.toolCalls.map((c) => c.args), [{ phone: "+20100" }]);
  assert.equal(res.turns[0]?.prompt, "Call +20100");
  assert.equal(res.turns[0]?.reply, "(simulated reply)");
});

test("simulation: starts from an event through the draft's event trigger", async () => {
  const FLOW: SignalDefinition = {
    triggers: [{ id: "t", type: "event", event: "lead.created", when: "event.country == 'EG'", subject: { type: "lead", id: "=event.id" } }],
    nodes: [{ id: "done", type: "end", config: { output: "={ who: input.id, subject: subject.id }" } }],
    edges: [],
  };
  const run = (payload: unknown) =>
    simulate({ definition: FLOW, settings: {}, subject: { type: "test", id: "1" }, startAt: "2026-12-01T10:00:00Z", script: {}, startEvent: { name: "lead.created", payload } });
  const hit = await run({ id: 42, country: "EG" });
  assert.deepEqual(hit.instance?.context.result, { who: 42, subject: "42" });
  const miss = await run({ id: 43, country: "SA" });
  assert.equal(miss.instance, null);
  assert.match(miss.notStarted ?? "", /No trigger started/);
});
