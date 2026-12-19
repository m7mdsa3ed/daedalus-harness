import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEdits, editOpSchema, type EditOp } from "../../src/signals/edits.js";
import { validateDefinition } from "../../src/signals/validate.js";
import type { SignalDefinition } from "../../src/signals/types.js";

/** Sections: editor-only names a signal's steps are grouped under (SignalDefinition.sections, NodeDef.section). */

const BASE: SignalDefinition = {
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "a", type: "set", config: { ops: [] } },
    { id: "b", type: "end", config: {} },
  ],
  edges: [{ id: "e", source: "a", target: "b" }],
};

const ops = (...list: unknown[]): EditOp[] => list.map((o) => editOpSchema.parse(o));

test("sections and a step's section are accepted and need no other change to run", () => {
  const def: SignalDefinition = { ...BASE, sections: [{ id: "intake", title: "Intake" }], nodes: BASE.nodes.map((n) => (n.id === "a" ? { ...n, section: "intake" } : n)) };
  assert.deepEqual(validateDefinition(def).filter((i) => i.level === "error"), []);
  assert.deepEqual(validateDefinition(def).filter((i) => i.nodeId === "a"), []);
});

test("a step naming a section the signal does not have is a warning, not an error", () => {
  const def: SignalDefinition = { ...BASE, nodes: BASE.nodes.map((n) => (n.id === "a" ? { ...n, section: "ghost" } : n)) };
  const issues = validateDefinition(def).filter((i) => i.nodeId === "a");
  assert.equal(issues.length, 1);
  assert.equal(issues[0].level, "warning");
  assert.match(issues[0].message, /section "ghost"/);
});

test("a duplicate or empty section id is an error", () => {
  const dup = validateDefinition({ ...BASE, sections: [{ id: "x", title: "X" }, { id: "x", title: "Again" }] });
  assert.ok(dup.some((i) => i.level === "error" && /Duplicate section id "x"/.test(i.message)));
  const empty = validateDefinition({ ...BASE, sections: [{ id: "", title: "Nameless" }] });
  assert.ok(empty.some((i) => i.level === "error" && /section has no id/.test(i.message)));
});

test("set_options sets and clears the sections; add_node and update_node place a step in one", () => {
  const sections = [{ id: "intake", title: "Intake", color: "blue" }, { id: "review", title: "Review", description: "A person looks" }];
  const set = applyEdits(BASE, {}, ops({ op: "set_options", sections }, { op: "update_node", id: "a", section: "intake" }, { op: "add_node", node: { id: "c", type: "end", section: "review" } }));
  assert.deepEqual(set.definition.sections, sections);
  assert.equal(set.definition.nodes.find((n) => n.id === "a")?.section, "intake");
  assert.equal(set.definition.nodes.find((n) => n.id === "c")?.section, "review");
  assert.ok(set.changes.some((c) => /sections: Intake, Review/.test(c)));

  const cleared = applyEdits(set.definition, {}, ops({ op: "update_node", id: "a", section: null }, { op: "set_options", sections: null }));
  assert.equal(cleared.definition.sections, undefined);
  assert.equal(cleared.definition.nodes.find((n) => n.id === "a")?.section, undefined);
  // The input was not changed in place.
  assert.equal(set.definition.nodes.find((n) => n.id === "a")?.section, "intake");
});

test("set_options still needs something to set", () => {
  assert.throws(() => applyEdits(BASE, {}, ops({ op: "set_options" })), /needs maxAgeDays, settingsSchema or sections/);
});
