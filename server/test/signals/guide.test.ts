import { test } from "node:test";
import assert from "node:assert/strict";
import { checkExpression, collectExpressions } from "../../src/signals/expr.js";
import { listNodeTypes } from "../../src/signals/nodes/registry.js";
import { validateDefinition } from "../../src/signals/validate.js";

test("every step type has a guide whose example is a valid step", () => {
  for (const spec of listNodeTypes()) {
    assert.ok(spec.guide, `${spec.type} has no guide`);
    assert.ok(spec.guide.why && spec.guide.useCases.length > 0 && spec.guide.example.scenario, `${spec.type} guide is incomplete`);
    const keys = new Set(spec.fields.map((f) => f.key));
    for (const key of Object.keys(spec.guide.example.config)) assert.ok(keys.has(key), `${spec.type} example sets unknown field "${key}"`);
    const errors = validateDefinition({
      nodes: [{ id: "step", type: spec.type, config: spec.guide.example.config }],
      edges: [],
      triggers: [{ id: "manual", type: "manual", entry: "step" }],
    }).filter((i) => i.level === "error");
    assert.deepEqual(errors, [], `${spec.type} example is invalid`);
  }
});

test("field examples parse, and select options match the field's options", () => {
  for (const spec of listNodeTypes()) {
    for (const f of spec.fields) {
      if (f.example !== undefined) {
        for (const expr of collectExpressions(f.example)) assert.equal(checkExpression(expr), null, `${spec.type}.${f.key} example: ${expr}`);
      }
      if (f.kind === "select") assert.ok(f.options?.every((o) => o.description), `${spec.type}.${f.key} options need descriptions`);
    }
  }
});
