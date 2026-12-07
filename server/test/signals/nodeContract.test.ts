import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { defineNode } from "../../src/signals/nodes/types.js";
import { describeNodeTypes, getNodeType, handlerStepTypes, registerNodeType } from "../../src/signals/nodes/registry.js";
import { validateDefinition } from "../../src/signals/validate.js";
import { simulate } from "../../src/signals/simulate.js";
import { signalSlugsUsed } from "../../src/signals/references.js";

/**
 * Node contract v2 (mawared docs/signal-engine-v2-plan.md, WS4): a step type is one
 * defineNode call. This fixture registers one and checks that palette,
 * validation, handlers, references and the runtime pick it up with no other change.
 */

registerNodeType(
  defineNode({
    type: "test.greet",
    category: "data",
    label: "Greet",
    description: "Builds a greeting (test fixture).",
    ports: [{ id: "out" }, { id: "vip", label: "vip" }, { id: "error", kind: "error" }],
    fields: [
      { key: "name", label: "Name", kind: "expression", required: true },
      { key: "times", label: "Times", kind: "number" },
      { key: "next", label: "Next signal", kind: "text" },
    ],
    schema: z.looseObject({ name: z.string(), times: z.union([z.number().int().min(1).max(3), z.string().startsWith("=")]).optional() }),
    lazy: ["next"],
    handlerSafe: true,
    optionalPorts: ["vip"],
    signalsUsed: (c) => (typeof c.next === "string" ? [c.next] : []),
    outputs: { fields: [{ name: "text", description: "The greeting" }] },
    ui: { icon: "smile", summary: "{{name}}" },
    async execute(ctx) {
      const text = `Hello ${String(ctx.config.name)}`.repeat(Number(ctx.config.times ?? 1));
      return { kind: "next", port: String(ctx.config.name).startsWith("VIP") ? "vip" : "out", output: { text, rawNext: ctx.config.next ?? null } };
    },
  }),
);

const def = (config: Record<string, unknown>) => ({
  nodes: [
    { id: "g", type: "test.greet", config },
    { id: "done", type: "end", config: {} },
  ],
  edges: [{ id: "a", source: "g", target: "done" }],
  triggers: [{ id: "m", type: "manual" as const, entry: "g" }],
});

test("a step type defined in one file is in the palette with its metadata", () => {
  const info = describeNodeTypes().find((t) => t.type === "test.greet");
  assert.ok(info);
  assert.deepEqual(info.ui, { icon: "smile", summary: "{{name}}" });
  assert.deepEqual(info.outputs, { fields: [{ name: "text", description: "The greeting" }] });
  assert.ok(handlerStepTypes().includes("test.greet"));
});

test("its config schema and optional ports drive publish validation", () => {
  assert.deepEqual(validateDefinition(def({ name: "Ann" })).filter((i) => i.level !== "warning" || !i.message.includes("vip")), []);
  const bad = validateDefinition(def({ name: "Ann", times: 9 })).filter((i) => i.level === "error");
  assert.equal(bad.length, 1);
  assert.match(bad[0].message, /times/);
  assert.equal(validateDefinition(def({ name: "Ann", times: "=state.n" })).filter((i) => i.level === "error").length, 0, "expressions pass where the schema allows strings");
});

test("references and lazy keys come from the type", async () => {
  assert.deepEqual([...signalSlugsUsed(def({ name: "x", next: "other-flow" }))], ["other-flow"]);
  const res = await simulate({ definition: def({ name: "=input.who", times: 2, next: "={{ not resolved }}" }), settings: {}, subject: { type: "t", id: "1" }, input: { who: "Bo" }, startAt: "2026-12-01T10:00:00Z", script: {} });
  assert.equal(res.instance?.status, "completed");
  assert.deepEqual(res.instance?.context.outputs.g, { text: "Hello BoHello Bo", rawNext: "={{ not resolved }}" });
});

test("the runtime, validation and references name no step type", () => {
  for (const file of ["runtime.ts", "runtime/base.ts", "runtime/services.ts", "runtime/run.ts", "runtime/emit.ts", "runtime/scheduler.ts", "validate.ts", "references.ts"]) {
    const src = readFileSync(new URL(`../../src/signals/${file}`, import.meta.url), "utf8");
    // Step types are compared as `type === "x"` or listed as keys; "wait.event" is also a NodeResult kind, so match on type comparisons.
    for (const t of ["subflow", "agent.run", "ask", "wait.event", "schedule.add", "note", "switch", "select", "tool", "if", "set", "end", "respond"]) {
      const pattern = new RegExp(`(type\\s*[!=]==\\s*|\\[\\s*|,\\s*)"${t.replace(".", "\\.")}"`);
      assert.equal(pattern.test(src), false, `${file} names step type "${t}"`);
    }
  }
  assert.ok(getNodeType("test.greet"));
});
