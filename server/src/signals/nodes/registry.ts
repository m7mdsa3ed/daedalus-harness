import { flowNodes } from "./flow.js";
import { timeNodes } from "./time.js";
import { integrationNodes } from "./integration.js";
import { scheduleNodes } from "./schedule.js";
import { cadenceNodes } from "./cadence.js";
import { controlNodes } from "./control.js";
import { agentNodes } from "./agent.js";
import { decisionNodes } from "./decision.js";
import { withGuide } from "./guide.js";
import { NODE_OUTPUTS } from "./outputs.js";
import type { NodeTypeSpec, PortDef } from "./types.js";

/**
 * Step types. Built-ins register here; anything else (a pack, a provider)
 * calls registerNodeType at startup. The builder reads describeNodeTypes, so a
 * registered type shows up in the palette, inspector and completion with no
 * web change.
 */
const registry = new Map<string, NodeTypeSpec>();

export function registerNodeType(spec: NodeTypeSpec): void {
  const outputs = spec.outputs ?? NODE_OUTPUTS[spec.type];
  registry.set(spec.type, withGuide({ ...spec, ...(outputs ? { outputs } : {}) }));
}

for (const spec of [...flowNodes, ...decisionNodes, ...timeNodes, ...integrationNodes, ...scheduleNodes, ...cadenceNodes, ...controlNodes, ...agentNodes]) registerNodeType(spec);

export function getNodeType(type: string): NodeTypeSpec | undefined {
  return registry.get(type);
}

export function listNodeTypes(): NodeTypeSpec[] {
  return [...registry.values()];
}

/** Ports of a step with its config; a step set to continue on errors also has an error port. */
export function portsOf(type: string, config: Record<string, unknown>): PortDef[] {
  const spec = registry.get(type);
  if (!spec) return [];
  return typeof spec.ports === "function" ? spec.ports(config) : spec.ports;
}

/** Step types allowed in event handlers. */
export function handlerStepTypes(): string[] {
  return listNodeTypes().filter((s) => s.handlerSafe).map((s) => s.type);
}

/** What the builder needs to draw the palette and inspector (no functions). */
export function describeNodeTypes() {
  return listNodeTypes().map((s) => ({
    type: s.type,
    category: s.category,
    label: s.label,
    description: s.description,
    guide: s.guide,
    fields: s.fields,
    ports: typeof s.ports === "function" ? ("dynamic" as const) : s.ports,
    outputs: s.outputs ?? null,
    handlerSafe: Boolean(s.handlerSafe),
    effects: s.effects ?? "none",
    inert: Boolean(s.inert),
    simulate: s.simulate ?? null,
    ui: s.ui ?? null,
  }));
}
