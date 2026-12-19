import { checkExpression, evaluate } from "../expr.js";
import type { NodeTypeSpec, PortDef } from "./types.js";

/**
 * decision: a decision table. Inputs are named expressions; each rule is a row
 * with one cell per input and the port it leads to; the first row whose cells
 * all match wins. Business rules written as tables ("review verdict" x "CI
 * result" -> what happens next) become one step that reads like the table,
 * instead of a chain of If / Switch steps.
 *
 * A cell is:
 * - missing, "", "*" or "-": any value;
 * - a list: any of its values;
 * - a string starting with "=": an expression over `value` (this input's
 *   value) and the run's scope that must be true, e.g. "=value >= 15";
 * - anything else: equal to the value (compared as JSON).
 *
 * A row may carry an output (values or expressions, which also see `inputs`).
 * The step's output is that object plus `rule` (the row's label), `row` (its
 * number) and `inputs` (each input's value), so the next steps and the run's
 * trace show why it went that way. No match takes the `default` port.
 */

export type DecisionInput = { id: string; label?: string; value: unknown };
export type DecisionRule = { label?: string; when?: Record<string, unknown>; port?: string; output?: unknown };

const WILDCARD = new Set(["", "*", "-"]);
const INPUT_ID = /^[A-Za-z_][\w]*$/;
/** Output keys the step writes itself: a row's own value under one of them would be lost. */
const RESERVED_OUTPUT = ["rule", "row", "inputs"];

export function decisionInputs(config: Record<string, unknown>): DecisionInput[] {
  return Array.isArray(config.inputs) ? (config.inputs as DecisionInput[]).filter((i) => i && typeof i === "object") : [];
}

export function decisionRules(config: Record<string, unknown>): DecisionRule[] {
  return Array.isArray(config.rules) ? (config.rules as DecisionRule[]).filter((r) => r && typeof r === "object") : [];
}

/** One port per distinct rule port, in row order, then default. */
export function decisionPorts(config: Record<string, unknown>): PortDef[] {
  const ports: PortDef[] = [];
  for (const r of decisionRules(config)) {
    const id = typeof r.port === "string" ? r.port : "";
    if (id && !ports.some((p) => p.id === id)) ports.push({ id, label: id });
  }
  if (!ports.some((p) => p.id === "default")) ports.push({ id: "default", label: "no rule matched" });
  return ports;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const truthy = (v: unknown) => (Array.isArray(v) ? v.length > 0 : Boolean(v));

function isWildcard(cell: unknown): boolean {
  return cell === undefined || (typeof cell === "string" && WILDCARD.has(cell.trim()));
}

/** Whether one cell matches its input's value (see the module comment). */
export function cellMatches(cell: unknown, value: unknown, scope: Record<string, unknown>): boolean {
  if (isWildcard(cell)) return true;
  if (typeof cell === "string" && cell.startsWith("=")) return truthy(evaluate(cell.slice(1), { ...scope, value }));
  if (Array.isArray(cell)) return cell.some((c) => same(c, value));
  return same(cell, value);
}

const decisionNode: NodeTypeSpec = {
  type: "decision",
  category: "flow",
  label: "Decision table",
  description:
    "Decide with a table: named inputs (expressions) and rows of cells, one per input, each row leading to a port with an optional output. The first row whose cells all match wins; none takes the default port. A cell is a value, a list (any of), * (anything) or an =expression over value.",
  lazy: "all",
  handlerSafe: true,
  optionalPorts: ["default"],
  ui: { icon: "table", summary: "{{inputs.label}}", ports: { from: "rules", idKey: "port", append: [{ id: "default", label: "no rule matched" }] } },
  outputs: {
    fields: [
      { name: "rule", description: "Label of the row that matched (null when none did)" },
      { name: "row", description: "Number of the row that matched, from 1" },
      { name: "inputs", description: "Each input's value, by input id" },
      { name: "<output keys>", description: "The matched row's output values" },
    ],
  },
  guide: {
    why: "Business rules are often tables (this verdict and that CI result -> this action). Written as nested If / Switch steps they hide the table; as one step the canvas shows the rows, every combination is visible, and the run trace says which row matched.",
    useCases: [
      "Review routing: the reviewer's verdict x the CI result -> merge, ask for changes or wait",
      "Priority from an issue's labels, age and whether it has an owner",
      "Which handoff note a run writes for each reason it stopped",
    ],
    example: {
      scenario: "After a review, pick the next step from the verdict and whether CI passed.",
      config: {
        inputs: [
          { id: "verdict", label: "Verdict", value: "=last.verdict" },
          { id: "ci", label: "CI", value: "=state.ci" },
        ],
        rules: [
          { label: "Approved, green", when: { verdict: "approve", ci: "pass" }, port: "merge" },
          { label: "Approved, red or running", when: { verdict: "approve", ci: ["fail", "running"] }, port: "wait" },
          { label: "Changes asked", when: { verdict: "changes", ci: "*" }, port: "revise", output: { dueInMinutes: 30 } },
        ],
      },
    },
  },
  fields: [
    {
      key: "inputs",
      label: "Decision table",
      kind: "json",
      editor: "decisionTable",
      required: true,
      help: '[{ "id": "verdict", "label": "Verdict", "value": "=last.verdict" }]',
      why: "The columns of the table: each is worked out once, then every row compares against it.",
      schema: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { title: "Id", type: "string", description: "Short name the rows use (letters, digits, _)" },
            label: { title: "Label", type: "string", description: "Column heading on the canvas" },
            value: { title: "Value", type: "string", description: "Expression for the value, e.g. =state.status" },
          },
          required: ["id", "value"],
        },
      },
    },
    {
      key: "rules",
      label: "Rows",
      kind: "json",
      required: true,
      help: '[{ "label": "Approved, green", "when": { "verdict": "approve", "ci": "pass" }, "port": "merge" }]',
      hint: "Cells: a value, a list (any of), * for anything, or =expression over value. The first matching row wins.",
      schema: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { title: "Label", type: "string", description: "What this row means, in business words" },
            when: { title: "Cells", type: "object", additionalProperties: true, description: "One cell per input id; missing means anything" },
            port: { title: "Port", type: "string", description: "Where this row leads" },
            output: { title: "Output", type: "object", description: "Values the next steps read (expressions see inputs)" },
          },
          required: ["port"],
        },
      },
    },
  ],
  ports: decisionPorts,
  validate(node) {
    const out: Array<{ level: "error" | "warning"; message: string }> = [];
    const config = node.config ?? {};
    const inputs = decisionInputs(config);
    const rules = decisionRules(config);
    if (inputs.length === 0) out.push({ level: "error", message: "A decision table needs at least one input" });
    if (rules.length === 0) out.push({ level: "error", message: "A decision table needs at least one row" });
    const ids = new Set<string>();
    for (const i of inputs) {
      if (typeof i.id !== "string" || !INPUT_ID.test(i.id)) out.push({ level: "error", message: `Input id "${String(i.id)}" must be letters, digits and _` });
      else if (ids.has(i.id)) out.push({ level: "error", message: `Input "${i.id}" is listed twice` });
      else ids.add(i.id);
      if (typeof i.value === "string" && i.value.startsWith("=")) {
        const err = checkExpression(i.value.slice(1));
        if (err) out.push({ level: "error", message: `Input "${i.id}": ${err}` });
      }
    }
    rules.forEach((r, n) => {
      const row = r.label ? `Row ${n + 1} (${r.label})` : `Row ${n + 1}`;
      if (typeof r.port !== "string" || !r.port) out.push({ level: "error", message: `${row} needs a port` });
      else if (r.port === "error") out.push({ level: "error", message: `${row}: a row cannot lead to "error"` });
      const taken = r.output && typeof r.output === "object" ? Object.keys(r.output).filter((k) => RESERVED_OUTPUT.includes(k)) : [];
      if (taken.length) out.push({ level: "error", message: `${row}: the output cannot use ${taken.map((k) => `"${k}"`).join(", ")} (the step sets rule, row and inputs itself)` });
      for (const [key, cell] of Object.entries(r.when ?? {})) {
        if (!ids.has(key)) out.push({ level: "error", message: `${row} has a cell for "${key}", which is not an input` });
        if (typeof cell === "string" && cell.startsWith("=")) {
          const err = checkExpression(cell.slice(1));
          if (err) out.push({ level: "error", message: `${row}, ${key}: ${err}` });
        }
      }
    });
    return out;
  },
  async execute(ctx) {
    const inputs = decisionInputs(ctx.rawConfig);
    const values: Record<string, unknown> = {};
    for (const i of inputs) values[i.id] = ctx.evaluate(i.value) ?? null;
    const scope = { ...ctx.scope, inputs: values };
    const rules = decisionRules(ctx.rawConfig);
    for (const [index, rule] of rules.entries()) {
      const when = rule.when ?? {};
      if (!inputs.every((i) => cellMatches(when[i.id], values[i.id], scope))) continue;
      const extra = rule.output === undefined ? null : ctx.evaluate(rule.output, { inputs: values });
      const base = extra && typeof extra === "object" && !Array.isArray(extra) ? (extra as Record<string, unknown>) : extra === null ? {} : { value: extra };
      return { kind: "next", port: String(rule.port), output: { ...base, rule: rule.label ?? `row ${index + 1}`, row: index + 1, inputs: values } };
    }
    return { kind: "next", port: "default", output: { rule: null, row: null, inputs: values } };
  },
};

export const decisionNodes: NodeTypeSpec[] = [decisionNode];
