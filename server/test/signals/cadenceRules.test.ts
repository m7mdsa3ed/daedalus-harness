import { test } from "node:test";
import assert from "node:assert/strict";
import { applyRule, localParts, zonedTimeToUtc, type SlotDef, type WindowDef } from "../../src/signals/calendar.js";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { handlerStepTypes } from "../../src/signals/nodes/registry.js";
import { stepSequence, type Sequence, type SequenceState } from "../../src/signals/nodes/time.js";
import type { NodeDef, SignalDefinition } from "../../src/signals/types.js";
import { withRuntime } from "./helpers/harness.js";

/** Cadence rules (docs/sdr-rebuild-plan.md, 1.6): the stop rule, seed, cadence.adjust, labels, day anchors and unused slots. */

const TZ = "Africa/Cairo";
const WINDOW: WindowDef = { start: "11:00", end: "19:00" };
const SLOTS: SlotDef[] = [
  { id: "S1", start: "11:00", end: "13:00" },
  { id: "S2", start: "13:00", end: "16:00" },
  { id: "S3", start: "16:00", end: "19:00" },
];
const CAL = { window: WINDOW, slots: SLOTS };

const cairo = (day: string, hm: string) => {
  const [h, m] = hm.split(":").map(Number);
  return zonedTimeToUtc(day, h * 60 + m, TZ);
};
const local = (iso: string | null) => {
  const p = localParts(Date.parse(iso!), TZ);
  return `${p.dateKey} ${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}`;
};

type Out = Record<string, unknown> & { total: number; counted: number; stop: boolean; exhausted: boolean; label: string | null; distinctDays: number };

/** Run the steps one after the other (whatever port each takes) and read each one's port and output. */
async function run(steps: NodeDef[], input: Record<string, unknown> = {}) {
  const nodes: NodeDef[] = [...steps, { id: "end", type: "end", config: {} }];
  const definition: SignalDefinition = {
    nodes,
    edges: steps.flatMap((s, i) => ["out", "stop", "exhausted"].map((port) => ({ id: `${s.id}-${port}`, source: s.id, sourcePort: port, target: nodes[i + 1].id }))),
    triggers: [{ id: "m", type: "manual", entry: steps[0].id }],
  };
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "w", name: "w", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition });
  const { runtime } = withRuntime(store, { clock: { now: cairo("2026-12-10", "12:00") } });
  const inst = await runtime.start({ signal: "w", subject: { type: "lead", id: "1" }, input });
  const done = store.instances.get(inst.id)!;
  assert.equal(done.status, "completed", String(done.error ?? ""));
  return {
    state: done.state,
    port: (id: string) => (store.events.find((e) => e.nodeId === id && e.type === "node.done")?.data as { port?: string } | undefined)?.port,
    out: (id: string) => done.context.outputs[id] as Out,
  };
}

const record = (id: string, cadence: Sequence, at: string, extra: Record<string, unknown> = {}): NodeDef => ({ id, type: "cadence.record", config: { cadence, key: "k", at: `=input.${at}`, tz: TZ, calendar: CAL, ...extra } });
const every5: Sequence["items"] = [{ when: { kind: "offset", minutes: 5 } }];

test("stop rule: a total alone takes the stop port, and stop wins over exhausted", async () => {
  const cadence: Sequence = { items: [{ label: "First Call", when: { kind: "offset", minutes: 5 } }, { label: "Second Call", when: { kind: "offset", minutes: 5 } }], after: "exhausted", stop: { total: 2 } };
  const r = await run([record("a", cadence, "t1"), record("b", cadence, "t2")], { t1: cairo("2026-12-01", "11:00"), t2: cairo("2026-12-01", "11:05") });
  assert.equal(r.port("a"), "out");
  assert.deepEqual([r.out("a").stop, r.out("a").counted, r.out("a").label], [false, 1, "First Call"]);
  assert.equal(r.port("b"), "stop", "both hold after the last item: stop is checked first");
  assert.deepEqual([r.out("b").stop, r.out("b").exhausted, r.out("b").counted, r.out("b").label], [true, true, 2, "Second Call"]);

  // Without a stop rule the same attempts end on exhausted, as before.
  const plain = await run([record("a", { ...cadence, stop: undefined }, "t1"), record("b", { ...cadence, stop: undefined }, "t2")], { t1: cairo("2026-12-01", "11:00"), t2: cairo("2026-12-01", "11:05") });
  assert.equal(plain.port("b"), "exhausted");
  assert.equal(plain.out("b").stop, false);
});

test("stop rule: total with distinctDays needs both", async () => {
  const cadence: Sequence = { items: every5, after: "repeat", stop: { total: 3, distinctDays: 2 } };
  const times = { t1: cairo("2026-12-01", "11:00"), t2: cairo("2026-12-01", "11:05"), t3: cairo("2026-12-01", "11:10"), t4: cairo("2026-12-02", "11:00") };
  const r = await run([record("a", cadence, "t1"), record("b", cadence, "t2"), record("c", cadence, "t3"), record("d", cadence, "t4")], times);
  assert.deepEqual(["a", "b", "c", "d"].map(r.port), ["out", "out", "out", "stop"]);
  assert.deepEqual([r.out("c").counted, r.out("c").distinctDays, r.out("c").stop], [3, 1, false], "three attempts, one day: not yet");
  assert.deepEqual([r.out("d").counted, r.out("d").distinctDays, r.out("d").stop], [4, 2, true]);

  // Two days alone are not enough either.
  const days = await run([record("a", cadence, "t1"), record("b", cadence, "t4")], times);
  assert.deepEqual([days.port("b"), days.out("b").distinctDays, days.out("b").stop], ["out", 2, false]);
});

test("cadence.adjust: a discount keeps a run below the stop; total adds and never goes below 0", async () => {
  const cadence: Sequence = { items: every5, after: "repeat", stop: { total: 3 } };
  const times = { t1: cairo("2026-12-01", "11:00"), t2: cairo("2026-12-01", "11:05"), t3: cairo("2026-12-01", "11:10"), t4: cairo("2026-12-01", "11:15") };
  const r = await run(
    [
      record("a", cadence, "t1"),
      record("b", cadence, "t2"),
      { id: "fault", type: "cadence.adjust", config: { key: "k", discount: 1 } },
      record("c", cadence, "t3"),
      record("d", cadence, "t4"),
      { id: "more", type: "cadence.adjust", config: { key: "k", total: 2 } },
      { id: "less", type: "cadence.adjust", config: { key: "k", total: -50 } },
    ],
    times,
  );
  assert.deepEqual(r.out("fault"), { key: "k", total: 2, discounted: 1, counted: 1, distinctDays: 1 });
  assert.deepEqual([r.port("c"), r.out("c").total, r.out("c").counted, r.out("c").stop], ["out", 3, 2, false], "the third attempt does not stop: one is discounted");
  assert.deepEqual([r.port("d"), r.out("d").total, r.out("d").counted], ["stop", 4, 3]);
  assert.deepEqual([r.out("more").total, r.out("more").counted], [6, 5]);
  assert.deepEqual([r.out("less").total, r.out("less").counted, r.out("less").discounted], [0, 0, 1]);
  assert.ok(handlerStepTypes().includes("cadence.adjust"), "allowed in event handlers");
});

test("seed: a new cursor and a reset one start from the seed; a running one keeps its count", async () => {
  const cadence: Sequence = { items: every5, after: "repeat", stop: { total: 5 } };
  const seed = { seed: { total: "=input.crmCount" } };
  const r = await run(
    [
      record("a", cadence, "t1", seed),
      record("b", cadence, "t2", seed),
      { id: "reset", type: "cadence.reset", config: { key: "k" } },
      record("c", cadence, "t3", seed),
    ],
    { crmCount: 3, t1: cairo("2026-12-01", "11:00"), t2: cairo("2026-12-01", "11:05"), t3: cairo("2026-12-02", "11:00") },
  );
  assert.deepEqual([r.out("a").total, r.port("a")], [4, "out"], "3 kept elsewhere + this attempt");
  assert.deepEqual([r.out("b").total, r.port("b")], [5, "stop"], "the seed is not added twice; seeded attempts count toward the stop");
  assert.deepEqual([r.out("c").total, r.out("c").distinctDays], [4, 1], "after a reset the count starts from the seed again");
  assert.equal((r.state.cadences as Record<string, SequenceState>).k.firstDay, "2026-12-02", "the reset cleared the first day");
});

test("label: the attempt just recorded is named; next and peek name the item due", () => {
  const cadence: Sequence = { items: [{ label: "First Call", when: { kind: "offset", minutes: 5 } }, { when: { kind: "offset", minutes: 5 } }, { label: "Third Call", when: { kind: "offset", minutes: 5 } }], after: "exhausted" };
  const t = cairo("2026-12-01", "11:00");
  assert.equal(stepSequence(cadence, null, "peek", t, TZ, CAL).label, "First Call");
  const first = stepSequence(cadence, null, "recordAndNext", t, TZ, CAL);
  assert.deepEqual([first.label, first.item?.label ?? null], ["First Call", null]);
  const second = stepSequence(cadence, first.state, "recordAndNext", t, TZ, CAL);
  assert.deepEqual([second.label, second.item?.label], [null, "Third Call"], "an item without a label gives null");
  const third = stepSequence(cadence, second.state, "record", t, TZ, CAL);
  assert.equal(third.label, "Third Call");
});

test("when.day: a late attempt 3 still leaves attempt 5 on day 3", () => {
  const items = (fifth: Sequence["items"][number]): Sequence => ({
    items: [
      { when: { kind: "offset", minutes: 0 } },
      { when: { kind: "slot", slot: "next" } },
      { when: { kind: "slot", slot: "unused", day: 2 } },
      { when: { kind: "slot", slot: "next", day: 2 } },
      fifth,
    ],
    after: "exhausted",
  });
  const anchored = items({ when: { kind: "slot", slot: "next", day: 3 } });
  const relative = items({ when: { kind: "slot", slot: "next", dayOffset: 1 } });
  const walk = (seq: Sequence, attempts: number[]) => {
    let state: SequenceState | null = null;
    const due: string[] = [];
    for (const t of attempts) {
      const out = stepSequence(seq, state, "recordAndNext", t, TZ, CAL);
      state = out.state;
      due.push(local(out.at));
    }
    return { due, state: state! };
  };

  // On time: day 1 twice, day 2 twice, then day 3.
  const onTime = walk(anchored, [cairo("2026-12-01", "11:30"), cairo("2026-12-01", "13:00"), cairo("2026-12-02", "11:00"), cairo("2026-12-02", "13:00")]);
  assert.deepEqual(onTime.due, ["2026-12-01 13:00", "2026-12-02 11:00", "2026-12-02 13:00", "2026-12-03 16:00"]);
  assert.equal(onTime.state.firstDay, "2026-12-01");

  // Attempt 3 was due on day 2 and happened on day 3 (the line was down): attempt 4 follows it the same day, attempt 5 stays on day 3.
  const slipped = [cairo("2026-12-01", "11:30"), cairo("2026-12-01", "13:00"), cairo("2026-12-03", "11:10"), cairo("2026-12-03", "13:00")];
  assert.deepEqual(walk(anchored, slipped).due, ["2026-12-01 13:00", "2026-12-02 11:00", "2026-12-03 13:00", "2026-12-03 16:00"]);
  assert.equal(walk(relative, slipped).due[3], "2026-12-04 16:00", "counted from the previous attempt, the slip pushes attempt 5 to day 4");

  // Before any attempt, day 1 is today.
  const first: Sequence = { items: [{ when: { kind: "slot", slot: "first", day: 2 } }] };
  assert.equal(local(stepSequence(first, null, "peek", cairo("2026-12-01", "12:00"), TZ, CAL).at), "2026-12-02 11:00");
});

test("slot unused: the slots of one day in turn, the rotation once all were used, and each day on its own", () => {
  const cadence: Sequence = { items: [{ when: { kind: "slot", slot: "unused" } }], after: "repeat" };
  let state: SequenceState | null = null;
  const due: Array<[string, string | null]> = [];
  for (const t of [cairo("2026-12-01", "11:10"), cairo("2026-12-01", "13:00"), cairo("2026-12-01", "16:00"), cairo("2026-12-02", "11:00")]) {
    const out = stepSequence(cadence, state, "recordAndNext", t, TZ, CAL);
    state = out.state;
    due.push([local(out.at), out.slot]);
  }
  assert.deepEqual(due, [
    ["2026-12-01 13:00", "S2"],
    ["2026-12-01 16:00", "S3"],
    // All three used on Dec 1: the next in rotation after S3, which is tomorrow's S1.
    ["2026-12-02 11:00", "S1"],
    // Dec 2 has only S1 used: yesterday's slots do not count today.
    ["2026-12-02 13:00", "S2"],
  ]);
  assert.deepEqual(state!.usedSlots, { "2026-12-01": ["S1", "S2", "S3"], "2026-12-02": ["S1"] });
  assert.deepEqual(stepSequence(cadence, state, "reset", cairo("2026-12-02", "12:00"), TZ, CAL).state.usedSlots, {});

  // A rule that lands on another day reads that day's slots.
  const base = cairo("2026-12-01", "12:00");
  const tomorrow = (used: string[], fromSlot: string) => {
    const res = applyRule({ kind: "slot", slot: "unused", dayOffset: 1 }, { base, tz: TZ, ...CAL, fromSlot, usedSlotsByDay: { "2026-12-01": ["S1", "S2", "S3"], "2026-12-02": used } });
    return [local(new Date(res.at).toISOString()), res.slot];
  };
  assert.deepEqual(tomorrow([], "S1"), ["2026-12-02 13:00", "S2"], "nothing used there: the earliest slot that differs from the previous attempt's");
  assert.deepEqual(tomorrow(["S2"], "S1"), ["2026-12-02 16:00", "S3"]);
  assert.deepEqual(tomorrow(["S2", "S3"], "S1"), ["2026-12-02 11:00", "S1"], "the only free slot, even if it is the previous one");
  assert.deepEqual(tomorrow(["S1", "S2", "S3"], "S2"), ["2026-12-02 16:00", "S3"], "all used: the next in rotation");

  // A cursor saved before usedSlots existed still knows its last day.
  const legacy = { index: 0, tries: 0, startedAt: new Date(cairo("2026-12-01", "11:00")).toISOString(), lastAt: new Date(cairo("2026-12-01", "11:00")).toISOString(), lastSlot: "S1", dayCount: 1, lastDay: "2026-12-01", dayStartSlot: "S1", usedSlotsToday: ["S1", "S2"], total: 1, days: ["2026-12-01"] } as unknown as SequenceState;
  const next = stepSequence(cadence, legacy, "peek", cairo("2026-12-01", "11:30"), TZ, CAL);
  assert.deepEqual([local(next.at), next.slot, next.state.firstDay], ["2026-12-01 16:00", "S3", "2026-12-01"]);
});
