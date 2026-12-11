import { test } from "node:test";
import assert from "node:assert/strict";
import { cronDue, jitterOffset, nextCronTime, parseCron } from "../../src/signals/cron.js";
import { validateDefinition } from "../../src/signals/validate.js";
import { defaultTimezone, triggerTimezone } from "../../src/signals/timezones.js";
import { zonedTimeToUtc } from "../../src/signals/calendar.js";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import type { SignalDefinition } from "../../src/signals/types.js";
import { withRuntime } from "./helpers/harness.js";

/** Time model (mawared docs/signal-engine-v2-plan.md, WS6): cron triggers, cadences, subject timezones. */

const TZ = "Africa/Cairo";
const cairo = (day: string, hm: string) => {
  const [h, m] = hm.split(":").map(Number);
  return zonedTimeToUtc(day, h * 60 + m, TZ);
};

test("cron: next time in the trigger's timezone, weekdays, steps and lists", () => {
  assert.equal(nextCronTime("0 19 * * *", cairo("2026-12-01", "18:59"), TZ), cairo("2026-12-01", "19:00"));
  assert.equal(nextCronTime("0 19 * * *", cairo("2026-12-01", "19:00"), TZ), cairo("2026-12-02", "19:00"));
  // 2026-12-05 is a Saturday: weekdays skip to Monday the 7th.
  assert.equal(nextCronTime("30 9 * * 1-5", cairo("2026-12-05", "08:00"), TZ), cairo("2026-12-07", "09:30"));
  assert.equal(nextCronTime("*/15 * * * *", cairo("2026-12-01", "10:01"), TZ), cairo("2026-12-01", "10:15"));
  assert.equal(nextCronTime("0 8,12 1 * *", cairo("2026-12-01", "09:00"), TZ), cairo("2026-12-01", "12:00"));
  assert.throws(() => parseCron("61 * * * *"), /allowed 0-59/);
  assert.throws(() => parseCron("* * *"), /5 fields/);
});

test("cron: due once per matching minute since the last run", () => {
  const at = cairo("2026-12-01", "19:00");
  assert.equal(cronDue("0 19 * * *", cairo("2026-12-01", "18:00"), at, TZ), true);
  assert.equal(cronDue("0 19 * * *", at, at + 5 * 60_000, TZ), false, "already ran at 19:00");
  assert.equal(cronDue("0 19 * * *", null, at + 30_000, TZ), true, "first run inside the minute");
});

test("cron catchup: absent runs any missed minute, once within a week, none only on time", () => {
  const at = cairo("2026-12-01", "19:00");
  const tenDaysBefore = at - 10 * 86_400_000;
  // Off since ten days before; now an hour after today's slot.
  assert.equal(cronDue("0 19 * * *", tenDaysBefore, at + 3_600_000, TZ), true, "absent: runs the missed slot");
  assert.equal(cronDue("0 19 * * *", tenDaysBefore, at + 3_600_000, TZ, "once"), true, "once: today's slot is within a week");
  assert.equal(cronDue("0 19 * * *", tenDaysBefore, at + 3_600_000, TZ, "none"), false, "none: an hour late is missed");
  assert.equal(cronDue("0 19 * * *", tenDaysBefore, at + 60_000, TZ, "none"), true, "none: on time still fires");
  // A monthly slot (1 Nov) missed nine days ago, nothing since.
  const monthly = "0 19 1 * *";
  const lastRun = cairo("2026-10-31", "12:00");
  const now = cairo("2026-11-10", "12:00");
  assert.equal(cronDue(monthly, lastRun, now, TZ), true, "absent: still due");
  assert.equal(cronDue(monthly, lastRun, now, TZ, "once"), false, "once: older than a week is dropped");
});

test("cron jitter: a slot lands once, at a random minute inside the span, and not before", () => {
  const jitter = { minutes: 60, seed: "sg1:daily" };
  const slot = cairo("2026-12-01", "12:00");
  const offset = jitterOffset(slot, jitter);
  assert.ok(offset >= 0 && offset < 60, `offset ${offset} inside 0..59`);
  assert.equal(jitterOffset(slot, jitter), offset, "the same slot keeps the offset it drew, through every pass and a restart");
  const lands = slot + offset * 60_000;

  // Nothing fires on the cron's own minute when the offset is later.
  assert.equal(cronDue("0 12 * * *", cairo("2026-12-01", "11:00"), slot, TZ, undefined, jitter), offset === 0);
  assert.equal(cronDue("0 12 * * *", cairo("2026-12-01", "11:00"), lands, TZ, undefined, jitter), true, "due when the slot lands");
  assert.equal(cronDue("0 12 * * *", lands, lands + 5 * 60_000, TZ, undefined, jitter), false, "once, not every tick after");
  assert.equal(cronDue("0 12 * * *", cairo("2026-12-01", "12:59"), cairo("2026-12-01", "13:00"), TZ, undefined, jitter), false, "the next day is a new slot");
  // A late slot is late by the same test without jitter: catchup none still drops an hour.
  assert.equal(cronDue("0 12 * * *", null, lands + 3_600_000, TZ, "none", jitter), false);
  // A different seed draws independently.
  const other = jitterOffset(slot, { minutes: 60, seed: "sg2:daily" });
  assert.ok(other >= 0 && other < 60);
});

test("cron jitter: every occurrence draws its own minute, not one per day or per run", () => {
  const jitter = { minutes: 120, seed: "sg1:daily" };
  // Twenty consecutive days of one daily slot: each is a fresh draw, so the
  // sequence moves instead of repeating whatever the day hashed to.
  const days = Array.from({ length: 20 }, (_, i) => jitterOffset(cairo(`2026-12-${String(i + 1).padStart(2, "0")}`, "12:00"), jitter));
  assert.ok(days.every((d) => d >= 0 && d < 120));
  assert.ok(new Set(days).size >= 10, `20 days inside a 120-minute span should spread out, got ${JSON.stringify(days)}`);
  assert.ok(new Set(days).size > 1, "not the same minute every day");
  // Every minute of the span is reachable, so the span really is the window.
  const seen = new Set(Array.from({ length: 200 }, (_, i) => jitterOffset(cairo("2027-01-01", "12:00") + i * 86_400_000, jitter)));
  assert.ok(seen.size >= 60, `a 120-minute span over 200 days should cover most of it, covered ${seen.size}`);
});

test("cron jitter: a span outside 1..1440 minutes is refused", () => {
  const definition = (jitterMinutes: unknown): SignalDefinition =>
    ({
      triggers: [{ id: "daily", type: "schedule", cron: "0 12 * * *", jitterMinutes }],
      nodes: [{ id: "done", type: "end", config: {} }],
      edges: [],
    }) as unknown as SignalDefinition;
  assert.deepEqual(validateDefinition(definition(60)).filter((i) => i.level === "error"), []);
  assert.equal(validateDefinition(definition(0)).some((i) => /jitterMinutes/.test(i.message)), true);
  assert.equal(validateDefinition(definition(1441)).some((i) => /jitterMinutes/.test(i.message)), true);
  assert.equal(validateDefinition(definition(1.5)).some((i) => /jitterMinutes/.test(i.message)), true);
});

test("schedule triggers validate their cron expression", () => {
  const def = (cron: string): SignalDefinition => ({ nodes: [{ id: "a", type: "end", config: {} }], edges: [], triggers: [{ id: "t", type: "schedule", cron }] });
  assert.equal(validateDefinition(def("0 19 * * *")).filter((i) => i.level === "error").length, 0);
  assert.match(validateDefinition(def("0 25 * * *"))[0].message, /hour/);
});

test("schedule trigger tz: =settings.tz resolves, a bad literal is refused, junk falls back", () => {
  const scope = { settings: { tz: "Africa/Cairo" }, $now: cairo("2026-12-01", "10:00") };
  assert.equal(triggerTimezone("=settings.tz", scope), "Africa/Cairo", "the template's spelling resolves against settings");
  assert.equal(triggerTimezone("{{settings.tz}}", scope), "Africa/Cairo");
  assert.equal(triggerTimezone("UTC", scope), "UTC", "a literal stands");
  assert.equal(triggerTimezone(undefined, scope), defaultTimezone(), "absent is the server default");
  assert.equal(triggerTimezone("=settings.missing", scope), defaultTimezone(), "unresolved is the default, never Intl's ear");
  assert.equal(triggerTimezone("=settings.tz", { settings: { tz: "Mars/Olympus" } }), defaultTimezone(), "a bogus setting is the default");

  const withTz = (tz: unknown, windowTz?: unknown): SignalDefinition =>
    ({
      nodes: [{ id: "a", type: "end", config: {} }],
      edges: [],
      triggers: [{ id: "t", type: "schedule", cron: "0 12 * * *", tz, ...(windowTz !== undefined ? { window: { start: "09:00", end: "18:00", tz: windowTz } } : {}) }],
    }) as unknown as SignalDefinition;
  const errors = (d: SignalDefinition) => validateDefinition(d).filter((i) => i.level === "error");
  assert.equal(errors(withTz("Africa/Cairo")).length, 0);
  assert.equal(errors(withTz("=settings.tz")).length, 0, "an expression is resolved at due-time");
  assert.equal(errors(withTz("{{settings.tz}}")).length, 0);
  assert.equal(errors(withTz(undefined)).length, 0, "absent: the default");
  assert.equal(errors(withTz("Mars/Olympus")).some((i) => /tz/.test(i.message)), true, "a literal Intl cannot read is refused at publish");
  assert.equal(errors(withTz("=settings.tz", "Mars/Olympus")).some((i) => /window tz/.test(i.message)), true, "the window's literal zone is refused too");
  assert.equal(errors(withTz("UTC", "=settings.tz")).length, 0, "the window's expression resolves at fire-time");
  assert.equal(errors(withTz("=settings.")).length > 0, true, "a broken expression is still refused");
});

test("schedule trigger: cronDue never sees the raw =settings.tz (the reported log line)", () => {
  // The bug: trigger.tz was handed to Intl verbatim. Through triggerTimezone
  // the same trigger is due in Cairo time whether tz comes from settings or
  // is spelled literally.
  const at = cairo("2026-12-01", "19:00");
  const scope = { settings: { tz: "Africa/Cairo" }, $now: at };
  assert.equal(cronDue("0 19 * * *", cairo("2026-12-01", "18:00"), at, triggerTimezone("=settings.tz", scope)), true);
  assert.throws(() => cronDue("0 19 * * *", null, at, "=settings.tz"), /Invalid time zone/, "the raw expression is what Intl choked on");
});

test("cadence: counts fired jobs whoever planned them, restarts on reset, uses the contact's timezone", async () => {
  const def: SignalDefinition = {
    nodes: [
      { id: "plan", type: "cadence.plan", config: { cadence: [{ when: { kind: "offset", minutes: 60 } }, { when: { kind: "offset", minutes: 120 } }], key: "nudge", action: "nudge" } },
      { id: "wait", type: "wait.event", config: { event: "pr.updated", schedule: true } },
      { id: "reset", type: "cadence.reset", config: { key: "nudge" } },
      { id: "fired", type: "set", config: { ops: [{ path: "fired", op: "append", value: "=event.data.index" }] } },
      { id: "end", type: "end", config: {} },
    ],
    edges: [
      { id: "a", source: "plan", target: "wait" },
      { id: "x", source: "plan", sourcePort: "exhausted", target: "end" },
      { id: "b", source: "wait", sourcePort: "due", target: "fired" },
      { id: "c", source: "fired", target: "plan" },
      { id: "d", source: "wait", target: "reset" },
      { id: "e", source: "reset", target: "plan" },
    ],
    triggers: [{ id: "m", type: "manual", entry: "plan" }],
  };
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "w", name: "w", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition: def });
  const clock = { now: cairo("2026-12-01", "10:00") };
  const { runtime } = withRuntime(store, { clock });
  const inst = await runtime.start({ signal: "w", subject: { type: "pr", id: "+201001112233" } });
  const tick = async (minutes: number) => {
    clock.now += minutes * 60_000;
    await runtime.tick();
  };
  await tick(61);
  assert.deepEqual(store.instances.get(inst.id)!.state.fired, [0]);
  // The customer writes: the cadence starts over at item 0 (the pending second job is cancelled).
  await runtime.emit({ name: "pr.updated", subject: { type: "pr", id: "+201001112233" }, payload: { from: "+201001112233", sessionId: "s", channel: "web", subjectType: "phone", subjectId: "+201001112233", text: "hi" } });
  await tick(61);
  assert.deepEqual(store.instances.get(inst.id)!.state.fired, [0, 0]);
  await tick(121);
  assert.deepEqual(store.instances.get(inst.id)!.state.fired, [0, 0, 1]);
  await tick(500);
  assert.equal(store.instances.get(inst.id)!.status, "completed", "both items used: exhausted ends the run");
});

test("cadence.record: counts attempts at their time, gives the next one, and cadence.reset starts over", async () => {
  const busy = { items: [{ when: { kind: "offset", minutes: 0 } }, { when: { kind: "offset", minutes: 5 } }, { when: { kind: "offset", minutes: 10 } }], after: "exhausted" };
  const def: SignalDefinition = {
    nodes: [
      { id: "a", type: "cadence.record", config: { cadence: busy, key: "busy", at: "=input.at" } },
      { id: "b", type: "cadence.record", config: { cadence: busy, key: "busy", at: "=input.at" } },
      { id: "save", type: "set", config: { ops: [{ path: "next", value: "=nodes.b.at" }, { path: "total", value: "=state.cadences.busy.total" }] } },
      { id: "reset", type: "cadence.reset", config: { key: "busy" } },
      { id: "end", type: "end", config: {} },
    ],
    edges: [
      { id: "1", source: "a", target: "b" },
      { id: "2", source: "b", target: "save" },
      { id: "3", source: "save", target: "reset" },
      { id: "4", source: "reset", target: "end" },
    ],
    triggers: [{ id: "m", type: "manual", entry: "a" }],
  };
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "w", name: "w", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition: def });
  const { runtime } = withRuntime(store, { clock: { now: cairo("2026-12-01", "12:00") } });
  const at = cairo("2026-12-01", "11:00");
  const inst = await runtime.start({ signal: "w", subject: { type: "lead", id: "1" }, input: { at } });
  const done = store.instances.get(inst.id)!;
  assert.equal(done.state.total, 2);
  assert.equal(done.state.next, new Date(at + 10 * 60_000).toISOString(), "two attempts at 11:00: the third item is due 10 min later");
  assert.equal((done.state.cadences as Record<string, { total: number }>).busy.total, 0, "reset");
});

