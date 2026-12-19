import { z } from "zod";
import { getNodeType, handlerStepTypes, listNodeTypes, portsOf } from "./nodes/registry.js";
import type { EdgeDef, EventHandlerDef, InterruptDef, NodeDef, TriggerDef, SignalDefinition } from "./types.js";

/**
 * Small, ordered edits to a signal draft: what the signal copilot proposes
 * and what the builder applies when a person accepts a proposal. Applying is
 * pure (no I/O) and checks references as it goes, so a bad op fails with its
 * index instead of producing a broken graph. Validation of the result (required
 * fields, expressions, unwired ports) stays in validate.ts.
 */

const NODE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const configSchema = z.record(z.string(), z.unknown());
const retrySchema = z.object({ max: z.number().int().min(1).max(20), delaySeconds: z.number().min(0) });
const onErrorSchema = z
  .enum(["fail", "continue", "ignore"])
  .describe('When the step fails after its retries (a throw or an error-kind port): fail the run (default), continue on its error port, or ignore (go on through its first non-error port; its output is { error, failed: true }). continue and ignore run the signal\'s "step.error" handler');
const errorInfoSchema = z.unknown().describe('Values the step.error handler reads as event.info, e.g. { "problem": "Update the record by hand" }; templates and =expressions see the step\'s scope plus error');
const stateOpSchema = z.object({
  path: z.string().min(1).describe("State path, e.g. lead or followUp.attempts"),
  op: z.enum(["set", "inc", "append", "unset", "merge", "setIfEmpty"]).optional(),
  value: z.unknown().optional().describe("A value or =expression; sees last / output (this step's output) and port"),
});
const sectionIdSchema = z.string().min(1).describe("Id of one of the signal's sections (set_options sections): the builder groups the step under it");
const sectionSchema = z.object({ id: z.string().min(1), title: z.string().min(1), description: z.string().optional(), color: z.string().optional() });
const assignSchema = z.array(stateOpSchema).describe("State writes applied when the step completes (not when it fails): keeps what the step produced without a Set state step after it");
const portSchema = z.string().describe('Output port of the source step; "out" when omitted. Branching steps name theirs (true/false, switch cases, call outcomes, timeout, error).');

/** A quick step of an event handler or of onFailure: no wiring, runs in list order. */
const quickStepSchema = z.object({
  id: z.string().regex(NODE_ID, "Step ids start with a letter and use letters, digits, _ or -").describe("Unique across the signal's steps and every handler's steps"),
  type: z.string().describe("A quick step type (handlerSafe in list_node_types): no waits, no calls"),
  name: z.string().optional(),
  config: configSchema.optional(),
  notes: z.string().optional(),
  assign: assignSchema.optional(),
});

export const editOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add_node"),
    node: z.object({
      id: z.string().regex(NODE_ID, "Step ids start with a letter and use letters, digits, _ or -").describe("Unique step id, e.g. call_lead"),
      type: z.string().describe("Step type from list_node_types"),
      name: z.string().optional().describe("Label a non-technical reader understands"),
      config: configSchema.optional().describe("Field values by field key (describe_node_type)"),
      notes: z.string().optional(),
      onError: onErrorSchema.optional(),
      errorInfo: errorInfoSchema.optional(),
      assign: assignSchema.optional(),
      retry: retrySchema.optional(),
      section: sectionIdSchema.optional(),
    }),
  }),
  z.object({
    op: z.literal("update_node"),
    id: z.string(),
    name: z.string().optional(),
    notes: z.string().nullable().optional().describe("null removes the notes"),
    config: configSchema.optional().describe("Keys to set; a null value removes that key. Other keys are kept unless replaceConfig is true."),
    replaceConfig: z.boolean().optional(),
    onError: onErrorSchema.optional(),
    errorInfo: errorInfoSchema.optional().describe("Values the step.error handler reads as event.info; null removes them"),
    assign: assignSchema.nullable().optional().describe("The whole list of state writes applied when the step completes; null removes it"),
    retry: retrySchema.nullable().optional().describe("null removes retries"),
    section: sectionIdSchema.nullable().optional().describe("Section id; null takes the step out of its section"),
  }),
  z.object({ op: z.literal("remove_node"), id: z.string().describe("Also removes the step's edges") }),
  z.object({ op: z.literal("connect"), from: z.string(), port: portSchema.optional(), to: z.string() }).describe("Replaces whatever that port was connected to"),
  z.object({ op: z.literal("disconnect"), from: z.string(), port: portSchema.optional() }),
  z.object({ op: z.literal("set_triggers"), triggers: z.array(configSchema).describe("The whole trigger list (manual, event, schedule, poll, webhook)") }),
  z.object({ op: z.literal("set_interrupts"), interrupts: z.array(configSchema).describe("The whole interrupt list") }),
  z.object({
    op: z.literal("set_handler"),
    handler: z.object({
      id: z.string().regex(NODE_ID).describe("Handler id; an existing handler with this id is replaced (its canvas position kept)"),
      event: z.string().min(1).describe('Event that runs it: agent.<name> for an event an agent.reply step declares in config.events, an event a raise step sends, or a platform event (get_reference platform)'),
      when: z.string().optional().describe("Expression over event, state, settings; the handler runs only when true"),
      steps: z.array(quickStepSchema).describe("Quick steps run in order; they see the event as event.*"),
    }),
  }).describe("Add or replace an event handler: quick steps that run beside the main flow when the event reaches the run, without moving it (unlike an interrupt)"),
  z.object({ op: z.literal("remove_handler"), id: z.string() }),
  z.object({ op: z.literal("set_on_failure"), steps: z.array(quickStepSchema).describe("The whole list; [] removes it") }).describe("Quick steps that run once when a run fails, before it ends; they see event.error and event.node"),
  z.object({
    op: z.literal("set_options"),
    maxAgeDays: z.number().positive().nullable().optional().describe("Fail runs still parked after this many days; null removes the limit"),
    settingsSchema: configSchema.nullable().optional().describe("JSON Schema the settings must match at publish (also drives the settings form); null removes it"),
    sections: z.array(sectionSchema).nullable().optional().describe("The whole list of sections the builder groups steps under (a step names one with section); null removes them"),
  }),
  z.object({
    op: z.literal("set_settings"),
    settings: configSchema.describe("Top-level keys to set; a null value removes that key"),
    replace: z.boolean().optional().describe("Replace the whole settings object instead of merging keys"),
  }),
]);

export type EditOp = z.infer<typeof editOpSchema>;

export class EditError extends Error {
  constructor(
    readonly index: number,
    message: string,
  ) {
    super(`Change ${index + 1}: ${message}`);
    this.name = "EditError";
  }
}

export type EditResult = {
  definition: SignalDefinition;
  settings: Record<string, unknown>;
  /** One line per op, for the person reviewing the proposal. */
  changes: string[];
  /** Ids of steps added, updated or rewired (to bring into view). */
  touched: string[];
};

const label = (n: NodeDef) => `"${n.name ?? n.id}"`;
const portLabel = (port: string) => (port === "out" ? "" : `.${port}`);

function mergeKeys(target: Record<string, unknown>, patch: Record<string, unknown>): { set: string[]; removed: string[] } {
  const set: string[] = [];
  const removed: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      if (key in target) removed.push(key);
      delete target[key];
    } else {
      target[key] = value;
      set.push(key);
    }
  }
  return { set, removed };
}

function keysLine(set: string[], removed: string[]): string {
  return [set.length ? `set ${set.join(", ")}` : "", removed.length ? `remove ${removed.join(", ")}` : ""].filter(Boolean).join("; ");
}

/** Apply ops in order to copies of the definition and settings. Throws EditError on the first bad op. */
export function applyEdits(definition: SignalDefinition, settings: Record<string, unknown>, ops: EditOp[]): EditResult {
  const def: SignalDefinition = structuredClone(definition);
  let next: Record<string, unknown> = structuredClone(settings ?? {});
  const changes: string[] = [];
  const touched = new Set<string>();
  const node = (index: number, id: string) => {
    const found = def.nodes.find((n) => n.id === id);
    if (!found) throw new EditError(index, `there is no step "${id}"`);
    return found;
  };

  // Quick steps (handlers, onFailure): known, handler-safe types with ids no main step or other quick step uses.
  const quickSteps = (index: number, steps: z.infer<typeof quickStepSchema>[], where: string, ignore: Set<string>): NodeDef[] => {
    const taken = new Set([...def.nodes.map((n) => n.id), ...(def.on ?? []).flatMap((h) => (ignore.has(h.id) ? [] : h.steps.map((s) => s.id))), ...(where === "on failure" ? [] : (def.onFailure ?? []).map((s) => s.id))]);
    return steps.map((s) => {
      const spec = getNodeType(s.type);
      if (!spec) throw new EditError(index, `${where}: unknown step type "${s.type}"`);
      if (!spec.handlerSafe) throw new EditError(index, `${where}: "${s.id}" is a ${s.type}; only quick steps run here (${handlerStepTypes().join(", ")})`);
      if (taken.has(s.id)) throw new EditError(index, `${where}: step id "${s.id}" is already used`);
      taken.add(s.id);
      const step: NodeDef = { id: s.id, type: s.type, config: s.config ?? {} };
      if (s.name) step.name = s.name;
      if (s.notes) step.notes = s.notes;
      if (s.assign?.length) step.assign = s.assign;
      return step;
    });
  };

  ops.forEach((op, index) => {
    switch (op.op) {
      case "add_node": {
        const { id, type } = op.node;
        if (def.nodes.some((n) => n.id === id)) throw new EditError(index, `a step "${id}" already exists`);
        if (!getNodeType(type)) {
          throw new EditError(index, `unknown step type "${type}" (known: ${listNodeTypes().map((t) => t.type).join(", ")})`);
        }
        const added: NodeDef = { id, type, config: op.node.config ?? {} };
        if (op.node.name) added.name = op.node.name;
        if (op.node.notes) added.notes = op.node.notes;
        if (op.node.onError) added.onError = op.node.onError;
        if (op.node.errorInfo !== undefined && op.node.errorInfo !== null) added.errorInfo = op.node.errorInfo;
        if (op.node.assign?.length) added.assign = op.node.assign;
        if (op.node.retry) added.retry = op.node.retry;
        if (op.node.section) added.section = op.node.section;
        def.nodes.push(added);
        touched.add(id);
        changes.push(`Add ${label(added)} (${type})`);
        break;
      }
      case "update_node": {
        const target = node(index, op.id);
        const parts: string[] = [];
        if (op.name !== undefined && op.name !== target.name) {
          parts.push(`rename to "${op.name}"`);
          target.name = op.name || undefined;
        }
        if (op.config) {
          if (op.replaceConfig) {
            target.config = { ...op.config };
            parts.push("replace config");
          } else {
            target.config = target.config ?? {};
            const { set, removed } = mergeKeys(target.config, op.config);
            const line = keysLine(set, removed);
            if (line) parts.push(line);
          }
        }
        if (op.notes !== undefined) {
          if (op.notes === null) delete target.notes;
          else target.notes = op.notes;
          parts.push(op.notes === null ? "remove notes" : "set notes");
        }
        if (op.onError !== undefined) {
          target.onError = op.onError;
          parts.push(`on error: ${op.onError}`);
        }
        if (op.retry !== undefined) {
          if (op.retry === null) delete target.retry;
          else target.retry = op.retry;
          parts.push(op.retry === null ? "no retries" : `retry ${op.retry.max}x`);
        }
        if (op.errorInfo !== undefined) {
          if (op.errorInfo === null) delete target.errorInfo;
          else target.errorInfo = op.errorInfo;
          parts.push(op.errorInfo === null ? "remove error info" : "set error info");
        }
        if (op.assign !== undefined) {
          if (op.assign === null || op.assign.length === 0) delete target.assign;
          else target.assign = op.assign;
          parts.push(target.assign ? `assign ${target.assign.map((a) => a.path).join(", ")}` : "no assign");
        }
        if (op.section !== undefined) {
          if (op.section === null) delete target.section;
          else target.section = op.section;
          parts.push(op.section === null ? "no section" : `section ${op.section}`);
        }
        touched.add(target.id);
        changes.push(`Update ${label(target)}${parts.length ? `: ${parts.join("; ")}` : ""}`);
        break;
      }
      case "remove_node": {
        const target = node(index, op.id);
        def.nodes = def.nodes.filter((n) => n.id !== op.id);
        const before = def.edges.length;
        def.edges = def.edges.filter((e) => e.source !== op.id && e.target !== op.id);
        touched.delete(op.id);
        const dropped = before - def.edges.length;
        changes.push(`Remove ${label(target)}${dropped ? ` and its ${dropped} connection${dropped === 1 ? "" : "s"}` : ""}`);
        break;
      }
      case "connect": {
        const source = node(index, op.from);
        const target = node(index, op.to);
        const port = op.port ?? "out";
        const ports = portsOf(source.type, source.config ?? {}).map((p) => p.id);
        if (!ports.includes(port) && port !== "error") {
          throw new EditError(index, `${label(source)} has no port "${port}" (ports: ${ports.join(", ") || "none"})`);
        }
        const existing = def.edges.find((e) => e.source === op.from && (e.sourcePort ?? "out") === port);
        def.edges = def.edges.filter((e) => e !== existing);
        let id = `e_${op.from}_${port}_${op.to}`;
        for (let i = 2; def.edges.some((e) => e.id === id); i++) id = `e_${op.from}_${port}_${op.to}_${i}`;
        const edge: EdgeDef = { id, source: op.from, target: op.to };
        if (port !== "out") edge.sourcePort = port;
        def.edges.push(edge);
        touched.add(source.id);
        touched.add(target.id);
        const replaced = existing && existing.target !== op.to ? ` (was -> ${existing.target})` : "";
        changes.push(`Connect ${op.from}${portLabel(port)} -> ${op.to}${replaced}`);
        break;
      }
      case "disconnect": {
        const source = node(index, op.from);
        const port = op.port ?? "out";
        const existing = def.edges.find((e) => e.source === op.from && (e.sourcePort ?? "out") === port);
        if (!existing) throw new EditError(index, `${label(source)} has nothing connected on "${port}"`);
        def.edges = def.edges.filter((e) => e !== existing);
        touched.add(source.id);
        changes.push(`Disconnect ${op.from}${portLabel(port)} -> ${existing.target}`);
        break;
      }
      case "set_triggers": {
        for (const t of op.triggers) {
          if (typeof t.id !== "string" || !t.id) throw new EditError(index, "every trigger needs an id");
          if (!["manual", "event", "schedule", "poll", "webhook"].includes(String(t.type))) throw new EditError(index, `trigger ${t.id} has an unknown type "${String(t.type)}"`);
        }
        def.triggers = op.triggers as unknown as TriggerDef[];
        const list = def.triggers.map((t) =>
          t.type === "event" ? `event ${t.event}` : t.type === "manual" ? "manual" : t.type === "webhook" ? `webhook ${t.id}` : t.type === "schedule" && t.cron ? `schedule ${t.cron}` : `${t.type} every ${t.everyMinutes} min`,
        );
        changes.push(`Set triggers: ${list.join(", ") || "none"}`);
        break;
      }
      case "set_interrupts": {
        for (const i of op.interrupts) {
          if (typeof i.id !== "string" || !i.id) throw new EditError(index, "every interrupt needs an id");
          if (i.action !== "cancel" && i.action !== "goto") throw new EditError(index, `interrupt ${i.id} needs action cancel or goto`);
        }
        def.interrupts = op.interrupts as unknown as InterruptDef[];
        changes.push(`Set interrupts: ${def.interrupts.map((i) => `${i.event} -> ${i.action === "goto" ? i.goto : "cancel"}`).join(", ") || "none"}`);
        break;
      }
      case "set_handler": {
        const { id, event, when } = op.handler;
        const list = def.on ?? [];
        const existing = list.find((h) => h.id === id);
        const handler: EventHandlerDef = { id, event, steps: quickSteps(index, op.handler.steps, `handler "${id}"`, new Set([id])) };
        if (when) handler.when = when;
        if (existing?.position) handler.position = existing.position;
        def.on = existing ? list.map((h) => (h === existing ? handler : h)) : [...list, handler];
        const steps = handler.steps.map((s) => s.name ?? s.id).join(" -> ") || "no steps";
        changes.push(`${existing ? "Replace" : "Add"} handler on ${event}${when ? ` when ${when}` : ""}: ${steps}`);
        break;
      }
      case "remove_handler": {
        const target = def.on?.find((h) => h.id === op.id);
        if (!target) throw new EditError(index, `there is no handler "${op.id}"`);
        def.on = def.on!.filter((h) => h !== target);
        if (def.on.length === 0) delete def.on;
        changes.push(`Remove handler on ${target.event}`);
        break;
      }
      case "set_on_failure": {
        const steps = quickSteps(index, op.steps, "on failure", new Set());
        if (steps.length) def.onFailure = steps;
        else delete def.onFailure;
        changes.push(`On failure: ${steps.map((s) => s.name ?? s.id).join(" -> ") || "nothing"}`);
        break;
      }
      case "set_options": {
        const parts: string[] = [];
        if (op.maxAgeDays !== undefined) {
          if (op.maxAgeDays === null) delete def.maxAgeDays;
          else def.maxAgeDays = Math.floor(op.maxAgeDays);
          parts.push(op.maxAgeDays === null ? "no run age limit" : `runs fail after ${def.maxAgeDays} days`);
        }
        if (op.settingsSchema !== undefined) {
          if (op.settingsSchema === null || Object.keys(op.settingsSchema).length === 0) delete def.settingsSchema;
          else def.settingsSchema = op.settingsSchema;
          parts.push(def.settingsSchema ? "set settings schema" : "remove settings schema");
        }
        if (op.sections !== undefined) {
          if (op.sections === null || op.sections.length === 0) delete def.sections;
          else def.sections = op.sections;
          parts.push(def.sections ? `sections: ${def.sections.map((x) => x.title).join(", ")}` : "no sections");
        }
        if (!parts.length) throw new EditError(index, "set_options needs maxAgeDays, settingsSchema or sections");
        changes.push(`Options: ${parts.join("; ")}`);
        break;
      }
      case "set_settings": {
        if (op.replace) {
          next = Object.fromEntries(Object.entries(op.settings).filter(([, v]) => v !== null));
          changes.push(`Replace settings (${Object.keys(next).join(", ") || "empty"})`);
        } else {
          const { set, removed } = mergeKeys(next, op.settings);
          changes.push(`Settings: ${keysLine(set, removed) || "no change"}`);
        }
        break;
      }
    }
  });

  return { definition: def, settings: next, changes, touched: [...touched].filter((id) => def.nodes.some((n) => n.id === id)) };
}
