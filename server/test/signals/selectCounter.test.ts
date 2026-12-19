import { test } from "node:test";
import assert from "node:assert/strict";
import { localPeriod, zonedTimeToUtc } from "../../src/signals/calendar.js";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { describeNodeTypes, portsOf } from "../../src/signals/nodes/registry.js";
import { resolveTimezone } from "../../src/signals/timezones.js";
import { validateDefinition } from "../../src/signals/validate.js";
import type { NodeDef, SignalDefinition } from "../../src/signals/types.js";
import { withRuntime } from "./helpers/harness.js";

/** Counter periods, limits and reads of many; select tiers and exclusions (docs/sdr-rebuild-plan.md, 1.7 and 1.8). */

const TZ = "Africa/Cairo";
const cairo = (day: string, hm: string) => {
  const [h, m] = hm.split(":").map(Number);
  return zonedTimeToUtc(day, h * 60 + m, TZ);
};
const iso = (ms: number) => new Date(ms).toISOString();

/** One step, then the end: every run of it returns the step's port and output. */
function harness(step: NodeDef, now = cairo("2026-12-01", "14:20")) {
  const definition: SignalDefinition = {
    nodes: [step, { id: "end", type: "end", config: {} }],
    edges: [],
    triggers: [{ id: "m", type: "manual", entry: step.id }],
  };
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "w", name: "w", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition });
  const { runtime, clock } = withRuntime(store, { clock: { now } });
  let runs = 0;
  const run = async (input: Record<string, unknown> = {}) => {
    const inst = await runtime.start({ signal: "w", subject: { type: "lead", id: String(++runs) }, input });
    const done = store.instances.get(inst.id)!;
    assert.equal(done.status, "completed", String(done.error ?? ""));
    const port = (store.events.find((e) => e.instanceId === inst.id && e.nodeId === step.id && e.type === "node.done")?.data as { port?: string } | undefined)?.port;
    return { port, output: done.context.outputs[step.id] as Record<string, unknown> };
  };
  return { store, clock, run };
}

// ─── Counter ─────────────────────────────────────────────────────────────────

test("local periods: key and reset time per hour, day and month", () => {
  const at = cairo("2026-12-01", "14:20");
  assert.deepEqual(localPeriod(at, TZ, "hour"), { key: "2026-12-01T14", resetAt: cairo("2026-12-01", "15:00") });
  assert.deepEqual(localPeriod(at, TZ, "day"), { key: "2026-12-01", resetAt: cairo("2026-12-02", "00:00") });
  assert.deepEqual(localPeriod(at, TZ, "month"), { key: "2026-12", resetAt: cairo("2027-01-01", "00:00") });
  // The same instant is another day in another zone; half-hour zones reset on their own hour.
  assert.equal(localPeriod(cairo("2026-12-01", "23:30"), "Asia/Tokyo", "day").key, "2026-12-02");
  assert.deepEqual(localPeriod(Date.parse("2026-12-01T10:10:00Z"), "Asia/Kolkata", "hour"), { key: "2026-12-01T15", resetAt: Date.parse("2026-12-01T10:30:00Z") });
});

test("counter period: the stored key carries the local period and the output says when it resets", async () => {
  for (const [period, suffix, resetAt] of [
    ["hour", "2026-12-01T14", cairo("2026-12-01", "15:00")],
    ["day", "2026-12-01", cairo("2026-12-02", "00:00")],
    ["month", "2026-12", cairo("2027-01-01", "00:00")],
  ] as const) {
    const h = harness({ id: "count", type: "counter", config: { key: "calls:line-1", op: "inc", period, tz: TZ } });
    assert.deepEqual((await h.run()).output, { key: `calls:line-1:${suffix}`, value: 1, resetAt: iso(resetAt) });
    assert.deepEqual([...h.store.counters.entries()], [[`calls:line-1:${suffix}`, 1]]);
  }

  // The next day is a new counter under the same configured key; reading follows the period too.
  const h = harness({ id: "count", type: "counter", config: { key: "calls", op: "=input.op", period: "day", tz: TZ } });
  await h.run({ op: "inc" });
  await h.run({ op: "inc" });
  assert.equal((await h.run({ op: "get" })).output.value, 2);
  h.clock.now = cairo("2026-12-02", "00:05");
  assert.deepEqual((await h.run({ op: "inc" })).output, { key: "calls:2026-12-02", value: 1, resetAt: iso(cairo("2026-12-03", "00:00")) });
  assert.deepEqual([...h.store.counters.entries()].sort(), [["calls:2026-12-01", 2], ["calls:2026-12-02", 1]]);

  // No tz: the signal default zone. No period: the key as written and no resetAt, as before.
  const byDefault = harness({ id: "count", type: "counter", config: { key: "calls", op: "inc", period: "day" } });
  assert.equal((await byDefault.run()).output.key, `calls:${localPeriod(cairo("2026-12-01", "14:20"), resolveTimezone(null), "day").key}`);
  const plain = harness({ id: "count", type: "counter", config: { key: "calls", op: "inc" } });
  assert.deepEqual(await plain.run(), { port: "out", output: { key: "calls", value: 1 } });
});

test("counter limit: adds while below, then takes the limit port without adding", async () => {
  const h = harness({ id: "cap", type: "counter", config: { key: "calls", op: "inc", period: "day", tz: TZ, limit: 2 } });
  const resetAt = iso(cairo("2026-12-02", "00:00"));
  assert.deepEqual(await h.run(), { port: "out", output: { key: "calls:2026-12-01", value: 1, limit: 2, remaining: 1, resetAt } });
  assert.deepEqual(await h.run(), { port: "out", output: { key: "calls:2026-12-01", value: 2, limit: 2, remaining: 0, resetAt } });
  assert.deepEqual(await h.run(), { port: "limit", output: { key: "calls:2026-12-01", value: 2, limit: 2, remaining: 0, resetAt } });
  assert.equal(h.store.counters.get("calls:2026-12-01"), 2, "nothing was added at the limit");
  // The next period starts from 0 again.
  h.clock.now = cairo("2026-12-02", "11:00");
  assert.deepEqual([(await h.run()).port, h.store.counters.get("calls:2026-12-02")], ["out", 1]);

  // Runs arriving together cannot pass the limit between them.
  const race = harness({ id: "cap", type: "counter", config: { key: "calls", op: "inc", limit: 3 } });
  const ports = (await Promise.all(Array.from({ length: 6 }, () => race.run()))).map((r) => r.port).sort();
  assert.deepEqual(ports, ["limit", "limit", "limit", "out", "out", "out"]);
  assert.equal(race.store.counters.get("calls"), 3);

  // A limit of 0 (or an expression giving 0) is no limit.
  const none = harness({ id: "cap", type: "counter", config: { key: "calls", op: "inc", limit: "=input.cap" } });
  assert.deepEqual(await none.run({ cap: 0 }), { port: "out", output: { key: "calls", value: 1 } });
});

test("counter ports follow the config: limit only when a limit is set, and the builder gets the same rule", () => {
  const ids = (config: Record<string, unknown>) => portsOf("counter", config).map((p) => p.id);
  assert.deepEqual(ids({ key: "c", op: "inc" }), ["out"]);
  assert.deepEqual(ids({ key: "c", op: "inc", limit: 0 }), ["out"]);
  assert.deepEqual(ids({ key: "c", op: "inc", limit: "" }), ["out"]);
  assert.deepEqual(ids({ key: "c", op: "inc", limit: 150 }), ["out", "limit"]);
  assert.deepEqual(ids({ key: "c", op: "inc", limit: "=settings.dailyCallCap" }), ["out", "limit"]);

  const info = describeNodeTypes().find((t) => t.type === "counter")!;
  assert.equal(info.ports, "dynamic");
  // The builder's rule (node-meta.ts dynamicPorts): no list at config[from], so fallbackBy on the limit's value, else fallback.
  const rule = info.ui!.ports!;
  const drawn = (config: Record<string, unknown>) => (rule.fallbackBy!.values[String(config[rule.fallbackBy!.key] ?? "")] ?? rule.fallback!).map((p) => p.id);
  for (const config of [{}, { limit: 0 }, { limit: "" }, { limit: 150 }, { limit: "=settings.dailyCallCap" }]) assert.deepEqual(drawn(config), ids(config), JSON.stringify(config));

  const def = (config: Record<string, unknown>, sourcePort?: string): SignalDefinition => ({
    nodes: [{ id: "c", type: "counter", config }, { id: "end", type: "end", config: {} }, { id: "held", type: "end", config: {} }],
    edges: [{ id: "a", source: "c", target: "end" }, ...(sourcePort ? [{ id: "b", source: "c", sourcePort, target: "held" }] : [])],
    triggers: [{ id: "m", type: "manual", entry: "c" }],
  });
  const errors = (d: SignalDefinition) => validateDefinition(d).filter((i) => i.level === "error").map((i) => i.message);
  assert.deepEqual(errors(def({ key: "c", op: "inc", limit: 5 }, "limit")), []);
  assert.match(errors(def({ key: "c", op: "inc" }, "limit"))[0], /no port "limit"/);
  assert.match(validateDefinition(def({ key: "c", op: "inc", limit: 5 })).find((i) => i.level === "warning")!.message, /limit not connected/);
  assert.match(errors(def({ op: "inc", keys: ["a"] }))[0], /"Counter key" is required/);
  assert.deepEqual(errors(def({ op: "get", keys: ["a"] })), []);
});

test("counter keys: reads many at once, each under the period, with their total", async () => {
  const h = harness({ id: "read", type: "counter", config: { op: "get", keys: "=input.keys", period: "day", tz: TZ } });
  h.store.counters.set("sdr:booked:2026-12-01", 3);
  h.store.counters.set("sdr:closed:2026-12-01", 2);
  h.store.counters.set("sdr:closed:2026-11-30", 40);
  assert.deepEqual(await h.run({ keys: ["sdr:booked", "sdr:closed", "sdr:ghosted"] }), {
    port: "out",
    output: { values: { "sdr:booked": 3, "sdr:closed": 2, "sdr:ghosted": 0 }, total: 5, resetAt: iso(cairo("2026-12-02", "00:00")) },
  });
  assert.deepEqual((await h.run({ keys: [] })).output, { values: {}, total: 0, resetAt: iso(cairo("2026-12-02", "00:00")) });

  const listed = harness({ id: "read", type: "counter", config: { op: "get", keys: ["a", "b"] } });
  listed.store.counters.set("a", 1);
  assert.deepEqual((await listed.run()).output, { values: { a: 1, b: 0 }, total: 1 });
});

// ─── Select ──────────────────────────────────────────────────────────────────

const PEOPLE = [
  { id: "a", team: "x" },
  { id: "b", team: "y" },
  { id: "c", team: "y" },
];

const TIERED: NodeDef = {
  id: "pick",
  type: "select",
  config: {
    items: "=input.people",
    exclude: "=input.exclude",
    tiers: [
      { id: "requested", label: "Asked for", when: "=input.requested != null", filter: "=item.id == input.requested", counterKey: "requested:{{item.id}}", increment: true, output: { reason: "requested", name: "=upper(item.id)" } },
      { id: "team", filter: "=item.team == 'y'", strategy: "leastUsed", counterKey: "team:{{item.id}}", increment: true, output: { reason: "team" } },
      { id: "anyone", counterKey: "anyone:{{item.id}}", output: { reason: "anyone" } },
    ],
  },
};

test("select tiers: the first tier with a pick wins, with its output, and only its counter moves", async () => {
  const h = harness(TIERED);
  h.store.counters.set("team:b", 5);
  const counters = () => Object.fromEntries([...h.store.counters.entries()].sort());

  assert.deepEqual(await h.run({ people: PEOPLE, requested: "a" }), { port: "out", output: { reason: "requested", name: "A", item: PEOPLE[0], candidates: 1, tier: "requested" } });
  assert.deepEqual(counters(), { "requested:a": 1, "team:b": 5 }, "the team tier was never reached: its counters did not move");

  // when is false: the tier is skipped though its filter would match.
  assert.deepEqual(await h.run({ people: PEOPLE, requested: null }), { port: "out", output: { reason: "team", item: PEOPLE[2], candidates: 2, tier: "team" } });
  assert.deepEqual(counters(), { "requested:a": 1, "team:b": 5, "team:c": 1 }, "least used of the team, counted once");

  // The filter leaves nobody (the person asked for is not in the list): the next tier picks.
  assert.equal((await h.run({ people: PEOPLE, requested: "zed" })).output.tier, "team");
  assert.deepEqual(counters(), { "requested:a": 1, "team:b": 5, "team:c": 2 });
});

test("select exclude: ids are left out of every tier; no tier with a pick takes none", async () => {
  const h = harness(TIERED);
  // The person asked for is excluded: the requested tier has nobody, the team tier picks.
  assert.deepEqual((await h.run({ people: PEOPLE, requested: "b", exclude: ["b"] })).output, { reason: "team", item: PEOPLE[2], candidates: 1, tier: "team" });
  // The whole team is excluded: the last tier picks, and counts nothing (it does not increment).
  const before = [...h.store.counters.entries()].sort();
  assert.deepEqual((await h.run({ people: PEOPLE, requested: null, exclude: ["b", "c", null] })).output, { reason: "anyone", item: PEOPLE[0], candidates: 1, tier: "anyone" });
  assert.deepEqual([...h.store.counters.entries()].sort(), before);
  assert.deepEqual(await h.run({ people: PEOPLE, requested: null, exclude: ["a", "b", "c"] }), { port: "none", output: { item: null, candidates: 0, tier: null } });
  // Ids compare as text: a numeric id is excluded by its string.
  const numeric = harness({ id: "pick", type: "select", config: { items: [{ id: 1 }, { id: 2 }], exclude: ["1"] } });
  assert.deepEqual(await numeric.run(), { port: "out", output: { item: { id: 2 }, candidates: 1 } });
});

test("select tiers take the step's rule unless they set their own; without tiers nothing changes", async () => {
  const shared = harness({
    id: "pick",
    type: "select",
    config: {
      items: "=input.people",
      filter: "=item.team == 'y'",
      strategy: "leastUsed",
      counterKey: "handoffs:{{item.id}}",
      increment: true,
      tiers: [{ id: "first", filter: "=item.id == 'a'" }, { id: "pool" }, { id: "last", strategy: "first", increment: false }],
    },
  });
  shared.store.counters.set("handoffs:b", 1);
  // The step's filter applies before each tier's: "a" is not in team y, so the first tier has nobody.
  assert.deepEqual((await shared.run({ people: PEOPLE })).output, { item: PEOPLE[2], candidates: 2, tier: "pool" });
  assert.equal(shared.store.counters.get("handoffs:c"), 1, "the tier used the step's counter key and increment");

  const plain = harness({ id: "pick", type: "select", config: { items: "=input.people", filter: "=item.team == 'y'", strategy: "leastUsed", counterKey: "handoffs:{{item.id}}", increment: true } });
  plain.store.counters.set("handoffs:b", 1);
  assert.deepEqual(await plain.run({ people: PEOPLE }), { port: "out", output: { item: PEOPLE[2], candidates: 2 } });
  assert.deepEqual(await plain.run({ people: [] }), { port: "none", output: { item: null, candidates: 0 } });

  const bad = validateDefinition({
    nodes: [{ id: "pick", type: "select", config: { items: "=input.people", tiers: [{ id: "a" }, { id: "a" }, { label: "no id" }] } }],
    edges: [],
    triggers: [{ id: "m", type: "manual", entry: "pick" }],
  }).filter((i) => i.level === "error").map((i) => i.message);
  assert.equal(bad.length, 2);
  assert.match(bad.join("\n"), /Tier "a" is listed twice[\s\S]*Tier 3 needs an id/);
});
