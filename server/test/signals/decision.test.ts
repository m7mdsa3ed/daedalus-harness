import { test } from "node:test";
import assert from "node:assert/strict";
import { cellMatches, decisionPorts } from "../../src/signals/nodes/decision.js";
import { describeNodeTypes, getNodeType, handlerStepTypes, portsOf } from "../../src/signals/nodes/registry.js";
import { simulate, type SimulationResult } from "../../src/signals/simulate.js";
import { validateDefinition } from "../../src/signals/validate.js";
import type { NodeDef, SignalDefinition } from "../../src/signals/types.js";

/** The decision table step: cells, first match wins, ports from the rows, validation, and a simulated run. */

const TABLE = {
  inputs: [
    { id: "verdict", label: "Verdict", value: "=input.verdict" },
    { id: "ci", label: "CI", value: "=input.ci" },
    { id: "age", value: "=input.age" },
  ],
  rules: [
    { label: "Approved, green", when: { verdict: "approve", ci: "pass" }, port: "merge", output: { by: "=inputs.verdict" } },
    { label: "Approved, not green", when: { verdict: "approve", ci: ["fail", "running"] }, port: "wait" },
    { label: "Old", when: { age: "=value >= 15" }, port: "stale", output: "soon" },
    { label: "Anything else changes", when: { verdict: "changes", ci: "*" }, port: "revise" },
    { when: { verdict: "comment" }, port: "wait" },
  ],
};

const definition = (config: Record<string, unknown> = TABLE): SignalDefinition => ({
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "pick", type: "decision", config },
    { id: "merge", type: "end", config: { outcome: "merged" } },
    { id: "wait", type: "end", config: { outcome: "waiting" } },
    { id: "stale", type: "end", config: { outcome: "stale" } },
    { id: "revise", type: "end", config: { outcome: "revise" } },
    { id: "other", type: "end", config: { outcome: "other" } },
  ],
  edges: [
    { id: "a", source: "pick", sourcePort: "merge", target: "merge" },
    { id: "b", source: "pick", sourcePort: "wait", target: "wait" },
    { id: "c", source: "pick", sourcePort: "stale", target: "stale" },
    { id: "d", source: "pick", sourcePort: "revise", target: "revise" },
    { id: "e", source: "pick", sourcePort: "default", target: "other" },
  ],
});

const run = (input: Record<string, unknown>, config?: Record<string, unknown>): Promise<SimulationResult> =>
  simulate({ definition: definition(config), settings: {}, subject: { type: "pr", id: "1" }, startAt: "2026-12-01T10:00:00Z", script: {}, input });

const pick = (res: SimulationResult) => {
  const step = res.steps.find((s) => s.nodeId === "pick" && s.kind === "done");
  assert.ok(step, "the decision step ran");
  return { port: step.port, output: step.output as Record<string, unknown> };
};

test("a cell is a value, a list, a wildcard or an expression over value", () => {
  const scope = { state: { limit: 10 } };
  assert.equal(cellMatches("approve", "approve", scope), true);
  assert.equal(cellMatches("approve", "changes", scope), false);
  assert.equal(cellMatches(["fail", "running"], "running", scope), true);
  assert.equal(cellMatches(["fail", "running"], "pass", scope), false);
  for (const any of [undefined, "", "*", "-", "  * "]) assert.equal(cellMatches(any, "whatever", scope), true, JSON.stringify(any));
  assert.equal(cellMatches("=value >= 15", 20, scope), true);
  assert.equal(cellMatches("=value >= state.limit", 5, scope), false);
  // Non-string values compare as JSON.
  assert.equal(cellMatches(true, true, scope), true);
  assert.equal(cellMatches(3, "3", scope), false);
  assert.equal(cellMatches(null, null, scope), true);
});

test("ports: one per distinct row port in row order, then default", () => {
  assert.deepEqual(
    decisionPorts(TABLE).map((p) => p.id),
    ["merge", "wait", "stale", "revise", "default"],
  );
  assert.deepEqual(decisionPorts({}).map((p) => p.id), ["default"]);
  assert.deepEqual(portsOf("decision", TABLE).map((p) => p.id), ["merge", "wait", "stale", "revise", "default"]);
});

test("the first row whose cells all match wins and its port is taken", async () => {
  const res = await run({ verdict: "approve", ci: "pass", age: 1 });
  assert.equal(res.instance?.status, "completed");
  assert.equal(res.instance?.context.outcome, "merged");
  const { port, output } = pick(res);
  assert.equal(port, "merge");
  // The row's output (an expression over inputs) plus the three keys the step sets itself.
  assert.deepEqual(output, { by: "approve", rule: "Approved, green", row: 1, inputs: { verdict: "approve", ci: "pass", age: 1 } });
});

test("rows are tried in order: an earlier match hides a later one", async () => {
  // Matches "Old" (row 3) and "Anything else changes" (row 4): row 3 wins.
  const res = await run({ verdict: "changes", ci: "pass", age: 20 });
  assert.equal(res.instance?.context.outcome, "stale");
  assert.equal(pick(res).output.row, 3);
});

test("a row's output that is not an object comes back as value; a missing one adds nothing", async () => {
  assert.deepEqual(pick(await run({ verdict: "x", ci: "x", age: 30 })).output, { value: "soon", rule: "Old", row: 3, inputs: { verdict: "x", ci: "x", age: 30 } });
  assert.deepEqual(pick(await run({ verdict: "changes", ci: "x", age: 1 })).output, { rule: "Anything else changes", row: 4, inputs: { verdict: "changes", ci: "x", age: 1 } });
});

test("a row without a label is named by its number", async () => {
  assert.equal(pick(await run({ verdict: "comment", ci: "x", age: 1 })).output.rule, "row 5");
});

test("no row matching takes the default port with a null rule", async () => {
  const res = await run({ verdict: "approve", ci: "unknown", age: 1 });
  assert.equal(res.instance?.context.outcome, "other");
  const { port, output } = pick(res);
  assert.equal(port, "default");
  assert.deepEqual(output, { rule: null, row: null, inputs: { verdict: "approve", ci: "unknown", age: 1 } });
});

test("an input that resolves to nothing is null, not undefined", async () => {
  assert.deepEqual(pick(await run({})).output.inputs, { verdict: null, ci: null, age: null });
});

test("the registry offers it, with a dynamic port list, and it is safe in an event handler", () => {
  const info = describeNodeTypes().find((t) => t.type === "decision");
  assert.ok(info);
  assert.equal(info.ports, "dynamic");
  assert.deepEqual(info.ui, { icon: "table", summary: "{{inputs.label}}", ports: { from: "rules", idKey: "port", append: [{ id: "default", label: "no rule matched" }] } });
  assert.ok(handlerStepTypes().includes("decision"));
  assert.ok(getNodeType("decision")?.guide);
});

// ─── Validation ──────────────────────────────────────────────────────────────

/** Errors on the step; the fixed edges of `definition` belong to TABLE's ports, so they are left out. */
const problems = (config: Record<string, unknown>): string[] =>
  validateDefinition({ ...definition(config), edges: [] })
    .filter((i) => i.level === "error" && i.nodeId === "pick")
    .map((i) => i.message);

test("a valid table has no errors", () => {
  assert.deepEqual(problems(TABLE), []);
});

test("it needs an input and a row", () => {
  assert.ok(problems({ inputs: [], rules: TABLE.rules }).some((m) => /at least one input/.test(m)));
  assert.ok(problems({ inputs: TABLE.inputs, rules: [] }).some((m) => /at least one row/.test(m)));
});

test("input ids are identifiers and unique, and their expressions parse", () => {
  const base = { rules: [{ port: "a" }] };
  assert.ok(problems({ ...base, inputs: [{ id: "1bad", value: "=x" }] }).some((m) => /must be letters, digits and _/.test(m)));
  assert.ok(problems({ ...base, inputs: [{ id: "a", value: "=x" }, { id: "a", value: "=y" }] }).some((m) => /listed twice/.test(m)));
  assert.ok(problems({ ...base, inputs: [{ id: "a", value: "=1 +" }] }).some((m) => /Input "a"/.test(m)));
});

test("a row needs a port that is not error, and cells must name inputs", () => {
  const inputs = [{ id: "a", value: "=input.a" }];
  assert.ok(problems({ inputs, rules: [{ label: "x", when: {} }] }).some((m) => /Row 1 \(x\) needs a port/.test(m)));
  assert.ok(problems({ inputs, rules: [{ port: "error" }] }).some((m) => /cannot lead to "error"/.test(m)));
  assert.ok(problems({ inputs, rules: [{ port: "go", when: { nope: 1 } }] }).some((m) => /cell for "nope", which is not an input/.test(m)));
  assert.ok(problems({ inputs, rules: [{ port: "go", when: { a: "=value >" } }] }).some((m) => /Row 1, a:/.test(m)));
});

test("a row's output cannot use the keys the step sets itself", () => {
  const inputs = [{ id: "a", value: "=input.a" }];
  const [message] = problems({ inputs, rules: [{ port: "go", output: { rule: 1, row: 2, fine: 3 } }] });
  assert.match(message, /cannot use "rule", "row"/);
  assert.deepEqual(problems({ inputs, rules: [{ port: "go", output: { fine: 3 } }] }), []);
});

test("an unconnected default port is not a publish warning, an unconnected row port is", () => {
  const def = definition();
  def.edges = def.edges.filter((e) => e.sourcePort !== "default" && e.sourcePort !== "revise");
  const warnings = validateDefinition(def).filter((i) => i.level === "warning" && i.nodeId === "pick");
  assert.ok(warnings.some((w) => /revise/.test(w.message)), JSON.stringify(warnings));
  assert.ok(!warnings.some((w) => /default/.test(w.message)), JSON.stringify(warnings));
});

test("a simulation can pin the step's port and output without running the table", async () => {
  const node = definition().nodes.find((n): n is NodeDef => n.id === "pick");
  assert.ok(node);
  const res = await simulate({
    definition: definition(),
    settings: {},
    subject: { type: "pr", id: "1" },
    startAt: "2026-12-01T10:00:00Z",
    input: { verdict: "approve", ci: "pass", age: 1 },
    script: { nodes: { pick: { visits: [{ port: "revise", output: { pinned: true } }] } } },
  });
  assert.equal(res.instance?.context.outcome, "revise");
  const step = res.steps.find((s) => s.nodeId === "pick" && s.kind === "done");
  assert.equal(step?.port, "revise");
  assert.equal(step?.scripted, true);
});
