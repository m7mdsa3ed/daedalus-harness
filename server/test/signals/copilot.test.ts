import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEdits, EditError, editOpSchema, type EditOp } from "../../src/signals/edits.js";
import { simulate } from "../../src/signals/simulate.js";
import { validateDefinition } from "../../src/signals/validate.js";
import type { SignalDefinition } from "../../src/signals/types.js";

const EMPTY: SignalDefinition = { nodes: [], edges: [], triggers: [{ id: "manual", type: "manual" }] };

/** A three-try counter, built the way the copilot proposes it: in two proposals. */
const BUILD: EditOp[] = [
  { op: "add_node", node: { id: "init", type: "set", name: "Start counting", config: { ops: [{ path: "tries", value: 0 }] } } },
  { op: "add_node", node: { id: "count", type: "set", name: "Count a try", config: { ops: [{ path: "tries", op: "inc", value: 1 }] } } },
  { op: "add_node", node: { id: "check", type: "if", name: "Three tries?", config: { condition: "state.tries >= settings.maxTries" } } },
  { op: "connect", from: "init", to: "count" },
  { op: "connect", from: "count", to: "check" },
];
const FINISH: EditOp[] = [
  { op: "add_node", node: { id: "done", type: "end", name: "Done", config: { status: "completed", output: "={ tries: state.tries }" } } },
  { op: "connect", from: "check", port: "true", to: "done" },
  { op: "connect", from: "check", port: "false", to: "count" },
  { op: "set_settings", settings: { maxTries: 3 } },
];

test("edits: proposals stack, describe themselves and produce a valid, runnable graph", async () => {
  const first = applyEdits(EMPTY, {}, BUILD);
  assert.deepEqual(first.changes.slice(0, 2), ['Add "Start counting" (set)', 'Add "Count a try" (set)']);
  assert.deepEqual(first.touched.sort(), ["check", "count", "init"]);
  // The if step's ports are open until the second proposal.
  assert.ok(validateDefinition(first.definition).some((i) => i.level === "warning" && i.nodeId === "check"));

  const second = applyEdits(first.definition, first.settings, FINISH);
  assert.equal(second.settings.maxTries, 3);
  assert.deepEqual(validateDefinition(second.definition), []);
  assert.ok(second.changes.includes("Connect check.false -> count"));

  const run = await simulate({ definition: second.definition, settings: second.settings, subject: { type: "test", id: "1" }, startAt: "2026-12-01T09:00:00Z", script: {} });
  assert.equal(run.instance?.status, "completed");
  assert.equal(run.instance?.state.tries, 3);
});

test("edits: the input is never mutated", () => {
  const before = structuredClone(EMPTY);
  applyEdits(EMPTY, { a: 1 }, BUILD);
  assert.deepEqual(EMPTY, before);
});

test("edits: connect replaces the port's edge; disconnect and remove clean up", () => {
  const base = applyEdits(EMPTY, {}, [...BUILD, ...FINISH]);
  const rewired = applyEdits(base.definition, base.settings, [
    { op: "add_node", node: { id: "stop", type: "end", config: { status: "cancelled" } } },
    { op: "connect", from: "check", port: "true", to: "stop" },
  ]);
  const fromTrue = rewired.definition.edges.filter((e) => e.source === "check" && e.sourcePort === "true");
  assert.equal(fromTrue.length, 1);
  assert.equal(fromTrue[0].target, "stop");
  assert.ok(rewired.changes.includes("Connect check.true -> stop (was -> done)"));

  const removed = applyEdits(rewired.definition, rewired.settings, [{ op: "remove_node", id: "count" }]);
  assert.ok(!removed.definition.edges.some((e) => e.source === "count" || e.target === "count"));
  assert.match(removed.changes[0], /Remove "Count a try" and its 3 connections/);

  const cut = applyEdits(rewired.definition, rewired.settings, [{ op: "disconnect", from: "init" }]);
  assert.ok(!cut.definition.edges.some((e) => e.source === "init"));
});

test("edits: update merges config, null removes a key, replaceConfig replaces", () => {
  const base = applyEdits(EMPTY, {}, [{ op: "add_node", node: { id: "w", type: "wait", config: { minutes: 5, until: "=state.at" } } }]);
  const merged = applyEdits(base.definition, base.settings, [{ op: "update_node", id: "w", name: "Wait a bit", config: { minutes: 10, until: null } }]);
  assert.deepEqual(merged.definition.nodes[0].config, { minutes: 10 });
  assert.equal(merged.definition.nodes[0].name, "Wait a bit");
  assert.match(merged.changes[0], /set minutes; remove until/);
  const replaced = applyEdits(base.definition, base.settings, [{ op: "update_node", id: "w", config: { until: "=now()" }, replaceConfig: true }]);
  assert.deepEqual(replaced.definition.nodes[0].config, { until: "=now()" });
});

test("edits: bad ops fail with the op's number and why", () => {
  const cases: Array<[EditOp[], RegExp]> = [
    [[{ op: "add_node", node: { id: "x", type: "teleport" } }], /Change 1: unknown step type "teleport"/],
    [[{ op: "connect", from: "nope", to: "also" }], /Change 1: there is no step "nope"/],
    [[...BUILD, { op: "connect", from: "check", port: "maybe", to: "init" }], /Change 6: "Three tries\?" has no port "maybe" \(ports: true, false\)/],
    [[...BUILD, { op: "add_node", node: { id: "init", type: "end" } }], /Change 6: a step "init" already exists/],
    [[{ op: "disconnect", from: "x" }], /there is no step "x"/],
    [[{ op: "set_triggers", triggers: [{ id: "t", type: "carrier-pigeon" }] }], /unknown type "carrier-pigeon"/],
  ];
  for (const [ops, message] of cases) {
    assert.throws(() => applyEdits(EMPTY, {}, ops), (err: unknown) => err instanceof EditError && message.test(err.message));
  }
});

test("edits: the op schema rejects ids the engine and builder cannot address", () => {
  assert.equal(editOpSchema.safeParse({ op: "add_node", node: { id: "1st", type: "end" } }).success, false);
  assert.equal(editOpSchema.safeParse({ op: "add_node", node: { id: "has space", type: "end" } }).success, false);
  assert.equal(editOpSchema.safeParse({ op: "add_node", node: { id: "load_lead", type: "end" } }).success, true);
});

test("edits: handlers, on-failure steps and options", () => {
  const base = applyEdits(EMPTY, {}, [{ op: "add_node", node: { id: "plan", type: "set", config: { ops: [] } } }]).definition;
  const res = applyEdits(base, {}, [
    { op: "set_handler", handler: { id: "later", event: "agent.follow_up_later", when: "event.at != null", steps: [{ id: "mark", type: "set", name: "Mark", config: { ops: [{ path: "later", value: true }] } }] } },
    { op: "set_on_failure", steps: [{ id: "flag", type: "set", config: { ops: [{ path: "failed", value: true }] } }] },
    { op: "set_options", maxAgeDays: 30, settingsSchema: { type: "object" } },
  ]);
  assert.equal(res.definition.on?.[0].event, "agent.follow_up_later");
  assert.equal(res.definition.on?.[0].when, "event.at != null");
  assert.equal(res.definition.onFailure?.[0].id, "flag");
  assert.equal(res.definition.maxAgeDays, 30);
  assert.deepEqual(res.definition.settingsSchema, { type: "object" });
  assert.deepEqual(res.changes, ["Add handler on agent.follow_up_later when event.at != null: Mark", "On failure: flag", "Options: runs fail after 30 days; set settings schema"]);

  // Replacing keeps the card position; removing the last one drops the list.
  const placed = { ...res.definition, on: res.definition.on!.map((h) => ({ ...h, position: { x: 5, y: 6 } })) };
  const replaced = applyEdits(placed, {}, [{ op: "set_handler", handler: { id: "later", event: "agent.follow_up_later", steps: [] } }]);
  assert.deepEqual(replaced.definition.on?.[0].position, { x: 5, y: 6 });
  assert.equal(replaced.definition.on?.[0].when, undefined);
  const cleared = applyEdits(replaced.definition, {}, [{ op: "remove_handler", id: "later" }, { op: "set_on_failure", steps: [] }, { op: "set_options", maxAgeDays: null, settingsSchema: null }]);
  assert.equal(cleared.definition.on, undefined);
  assert.equal(cleared.definition.onFailure, undefined);
  assert.equal(cleared.definition.maxAgeDays, undefined);
  assert.equal(cleared.definition.settingsSchema, undefined);

  const bad: Array<[EditOp[], RegExp]> = [
    [[{ op: "set_handler", handler: { id: "h", event: "x", steps: [{ id: "w", type: "wait.event", config: {} }] } }], /only quick steps run here/],
    [[{ op: "set_handler", handler: { id: "h", event: "x", steps: [{ id: "plan", type: "set" }] } }], /step id "plan" is already used/],
    [[{ op: "remove_handler", id: "nope" }], /there is no handler "nope"/],
    [[{ op: "set_options" }], /needs maxAgeDays, settingsSchema or sections/],
  ];
  for (const [ops, message] of bad) assert.throws(() => applyEdits(base, {}, ops), (err: unknown) => err instanceof EditError && message.test(err.message));
});

test("edits: triggers, interrupts and settings replace or merge as asked", () => {
  const res = applyEdits(EMPTY, { keep: 1, drop: 2 }, [
    { op: "set_triggers", triggers: [{ id: "assigned", type: "event", event: "lead.assigned", subject: { type: "lead", id: "=event.id" } }] },
    { op: "set_interrupts", interrupts: [{ id: "gone", event: "subject.missing", action: "cancel" }] },
    { op: "set_settings", settings: { drop: null, add: true } },
  ]);
  assert.equal(res.definition.triggers[0].type, "event");
  assert.equal(res.definition.interrupts?.[0].action, "cancel");
  assert.deepEqual(res.settings, { keep: 1, add: true });
  assert.deepEqual(res.changes, ["Set triggers: event lead.assigned", "Set interrupts: subject.missing -> cancel", "Settings: set add; remove drop"]);
  const replaced = applyEdits(EMPTY, { keep: 1 }, [{ op: "set_settings", settings: { only: 1 }, replace: true }]);
  assert.deepEqual(replaced.settings, { only: 1 });
});
