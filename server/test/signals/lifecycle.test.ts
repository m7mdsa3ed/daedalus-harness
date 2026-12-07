import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { validateSettings } from "../../src/signals/settingsSchema.js";
import { DEFINITION_SCHEMA_VERSION, readDefinition, type SignalDefinition, type SignalStatus } from "../../src/signals/types.js";
import { withRuntime } from "./helpers/harness.js";

/** Signal lifecycle (mawared docs/signal-engine-v2-plan.md, WS2): statuses, versioned settings, version moves, format upgrades. */

const LOOP: SignalDefinition = {
  nodes: [
    { id: "wait", type: "wait.event", config: { event: "pr.updated" } },
    { id: "note", type: "set", config: { ops: [{ path: "seen", op: "append", value: "=settings.label" }] } },
  ],
  edges: [
    { id: "a", source: "wait", target: "note" },
    { id: "b", source: "note", target: "wait" },
  ],
  triggers: [{ id: "m", type: "event", event: "pr.updated", subject: { type: "pr", id: "=event.from" }, onExisting: "signal", entry: "wait" }],
};
const MESSAGE = (from = "+1") => ({ name: "pr.updated", subject: { type: "pr", id: from }, payload: { from } });

function setup(status: SignalStatus = "active", def: SignalDefinition = LOOP) {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "w", name: "w", status, settings: { label: "v1" }, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition: def, settings: { label: "v1" } });
  return withRuntime(store);
}

const STATUS_TABLE: Array<[SignalStatus, { starts: boolean; advances: boolean }]> = [
  ["active", { starts: true, advances: true }],
  ["dry_run", { starts: true, advances: true }],
  ["draining", { starts: false, advances: true }],
  ["paused", { starts: false, advances: false }],
  ["draft", { starts: false, advances: false }],
];

for (const [status, expect] of STATUS_TABLE) {
  test(`status ${status}: triggers start runs = ${expect.starts}, existing runs advance = ${expect.advances}`, async () => {
    const { store, runtime } = setup("active");
    await runtime.emit(MESSAGE("+1"));
    const [existing] = [...store.instances.values()];
    store.signals.get("1")!.status = status;
    const res = await runtime.emit(MESSAGE("+1"), { kind: "system" }, { requireHandler: true });
    assert.equal(store.instances.get(existing.id)!.state.seen?.toString(), expect.advances ? "v1" : undefined);
    assert.equal(res.unhandled ?? false, !expect.advances);
    const fresh = await runtime.emit(MESSAGE("+2"));
    assert.equal(fresh.started.length, expect.starts ? 1 : 0);
  });
}

test("settings are versioned: editing the draft settings does not change running instances", async () => {
  const { store, runtime } = setup();
  await runtime.emit(MESSAGE());
  store.signals.get("1")!.settings = { label: "draft-edit" };
  await runtime.emit(MESSAGE());
  const [inst] = [...store.instances.values()];
  assert.deepEqual(inst.state.seen, ["v1"]);
});

test("publishing with migrate moves a waiting run to the new version at its next wake", async () => {
  const { store, runtime } = setup();
  await runtime.emit(MESSAGE());
  const [inst] = [...store.instances.values()];
  store.versions.set("v2", { id: "v2", signalId: "1", version: 2, definition: LOOP, settings: { label: "v2" } });
  store.signals.get("1")!.activeVersionId = "v2";
  assert.equal(await runtime.migrateRuns("1", "v2"), 1);
  await runtime.emit(MESSAGE());
  const after = store.instances.get(inst.id)!;
  assert.equal(after.versionId, "v2");
  assert.deepEqual(after.state.seen, ["v2"]);
  assert.ok(store.events.some((e) => e.instanceId === inst.id && e.type === "version.moved"));
});

test("a run stays on its version when its current step is gone from the new one", async () => {
  const { store, runtime } = setup();
  await runtime.emit(MESSAGE());
  const [inst] = [...store.instances.values()];
  const renamed: SignalDefinition = { ...LOOP, nodes: LOOP.nodes.map((n) => (n.id === "wait" ? { ...n, id: "listen" } : n)), edges: [], triggers: [] };
  store.versions.set("v2", { id: "v2", signalId: "1", version: 2, definition: renamed, settings: { label: "v2" } });
  await runtime.migrateRuns("1", "v2");
  await runtime.emit(MESSAGE());
  const after = store.instances.get(inst.id)!;
  assert.equal(after.versionId, "v1");
  assert.deepEqual(after.state.seen, ["v1"]);
  assert.ok(store.events.some((e) => e.instanceId === inst.id && e.type === "version.kept"));
});

test("definition format: an unversioned definition reads as the current format; a newer one is refused", () => {
  const old = { nodes: [{ id: "s", type: "set", config: {} }], edges: [], triggers: [] } as unknown as SignalDefinition;
  const read = readDefinition(old);
  assert.equal(read.schemaVersion, DEFINITION_SCHEMA_VERSION);
  assert.deepEqual(read.nodes, old.nodes);
  assert.throws(() => readDefinition({ ...old, schemaVersion: 99 }), /newer than this server/);
});

test("settings schema: publish-time validation of settings", () => {
  const schema = { type: "object", properties: { endAfterMinutes: { type: "number", minimum: 1 }, label: { type: "string" } }, required: ["endAfterMinutes"] };
  assert.deepEqual(validateSettings(schema, { endAfterMinutes: 60, label: "x" }), []);
  const bad = validateSettings(schema, { endAfterMinutes: "soon" });
  assert.equal(bad.length, 1);
  assert.match(bad[0].message, /endAfterMinutes/);
  assert.equal(validateSettings(null, { anything: true }).length, 0);
  assert.match(validateSettings([1], {})[0].message, /JSON Schema object/);
});
