import { checkExpression, collectExpressions } from "./expr.js";
import { getNodeType, handlerStepTypes, portsOf } from "./nodes/registry.js";
import type { NodeTypeSpec, PortDef } from "./nodes/types.js";
import type { NodeDef, SignalDefinition } from "./types.js";
import { parseCron } from "./cron.js";
import { isValidTimezone } from "./calendar.js";

export type ValidationIssue = { level: "error" | "warning"; message: string; nodeId?: string; edgeId?: string; triggerId?: string };

/**
 * Static checks the builder shows and publish enforces (errors block publish).
 * Step-specific rules come from each step type (NodeTypeSpec.schema, validate,
 * optionalPorts, inert); nothing here names a step type.
 */
export function validateDefinition(def: SignalDefinition): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!def || !Array.isArray(def.nodes) || !Array.isArray(def.edges) || !Array.isArray(def.triggers)) {
    return [{ level: "error", message: "A signal needs nodes, edges and triggers lists" }];
  }
  const sections = new Set<string>();
  for (const section of def.sections ?? []) {
    if (!section || typeof section.id !== "string" || !section.id) issues.push({ level: "error", message: "A section has no id" });
    else if (sections.has(section.id)) issues.push({ level: "error", message: `Duplicate section id "${section.id}"` });
    else sections.add(section.id);
  }
  const ids = new Set<string>();
  for (const node of def.nodes) {
    if (!node.id) issues.push({ level: "error", message: "A node has no id" });
    if (ids.has(node.id)) issues.push({ level: "error", message: `Duplicate node id "${node.id}"`, nodeId: node.id });
    ids.add(node.id);
    const spec = getNodeType(node.type);
    if (!spec) {
      issues.push({ level: "error", message: `Unknown node type "${node.type}"`, nodeId: node.id });
      continue;
    }
    issues.push(...validateStep(node, spec));
    if (node.section && !sections.has(node.section)) {
      issues.push({ level: "warning", message: `${node.name || node.id}: section "${node.section}" is not one of the signal's sections`, nodeId: node.id });
    }
  }

  const outgoing = new Map<string, Set<string>>();
  for (const edge of def.edges) {
    if (!ids.has(edge.source)) issues.push({ level: "error", message: `Edge from unknown node "${edge.source}"`, edgeId: edge.id });
    if (!ids.has(edge.target)) issues.push({ level: "error", message: `Edge to unknown node "${edge.target}"`, edgeId: edge.id });
    const node = def.nodes.find((n) => n.id === edge.source);
    if (node) {
      const port = edge.sourcePort ?? "out";
      const ports = portsOf(node.type, node.config ?? {}).map((p) => p.id);
      if (!ports.includes(port) && port !== "error" && port !== "else") {
        issues.push({ level: "error", message: `${label(node)} has no port "${port}"`, edgeId: edge.id, nodeId: node.id });
      }
      const set = outgoing.get(edge.source) ?? new Set<string>();
      if (set.has(port)) issues.push({ level: "error", message: `${label(node)}: port "${port}" is connected twice`, nodeId: node.id });
      set.add(port);
      outgoing.set(edge.source, set);
    }
  }

  // An unconnected ok port ends the run (completed); worth a warning on branching steps.
  for (const node of def.nodes) {
    const spec = getNodeType(node.type);
    if (!spec || spec.inert) continue;
    const ports = portsOf(node.type, node.config ?? {});
    const used = outgoing.get(node.id) ?? new Set<string>();
    if (used.has("else")) continue;
    const optional = new Set(typeof spec.optionalPorts === "function" ? spec.optionalPorts(node.config ?? {}) : (spec.optionalPorts ?? []));
    const missing = ports.filter((p: PortDef) => !used.has(p.id) && p.id !== "error" && p.kind !== "error" && !optional.has(p.id)).map((p) => p.id);
    if (ports.length > 1 && missing.length > 0) {
      issues.push({ level: "warning", message: `${label(node)}: ${missing.join(", ")} not connected (the instance ends there)`, nodeId: node.id });
    }
  }

  const entryCandidates = def.nodes.filter((n) => !getNodeType(n.type)?.inert && !def.edges.some((e) => e.target === n.id));
  if (def.nodes.length > 0 && entryCandidates.length === 0 && !def.triggers.some((t) => t.entry)) {
    issues.push({ level: "error", message: "No entry node: every node has an incoming edge and no trigger names an entry" });
  }
  for (const trigger of def.triggers) {
    if (trigger.entry && !ids.has(trigger.entry)) issues.push({ level: "error", message: `Trigger ${trigger.id} enters unknown node "${trigger.entry}"`, triggerId: trigger.id });
    if (trigger.type === "event" && !trigger.event) issues.push({ level: "error", message: `Trigger ${trigger.id} has no event name`, triggerId: trigger.id });
    if (trigger.type === "webhook") {
      if (trigger.auth !== undefined && trigger.auth !== "token" && trigger.auth !== "hmac") issues.push({ level: "error", message: `Trigger ${trigger.id}: auth is token or hmac`, triggerId: trigger.id });
      if (trigger.signature !== undefined && trigger.signature !== "body" && trigger.signature !== "timestamp-body") issues.push({ level: "error", message: `Trigger ${trigger.id}: signature is body or timestamp-body`, triggerId: trigger.id });
      if (trigger.signature === "timestamp-body" && trigger.auth !== undefined && trigger.auth !== "hmac") issues.push({ level: "error", message: `Trigger ${trigger.id}: a timestamp-body signature needs auth hmac`, triggerId: trigger.id });
      const challenge = trigger.validationChallenge;
      if (challenge != null && (typeof challenge !== "object" || !challenge.whenEvent || !challenge.tokenField || !challenge.responseField)) issues.push({ level: "error", message: `Trigger ${trigger.id}: a validation challenge needs whenEvent, tokenField and responseField`, triggerId: trigger.id });
      if (challenge != null && trigger.auth !== undefined && trigger.auth !== "hmac") issues.push({ level: "error", message: `Trigger ${trigger.id}: a validation challenge needs auth hmac (the stored secret answers it)`, triggerId: trigger.id });
      if (!trigger.subject?.type || !trigger.subject?.id) issues.push({ level: "error", message: `Trigger ${trigger.id} needs a subject (type and id over body)`, triggerId: trigger.id });
      if (!/^[A-Za-z0-9_-]+$/.test(trigger.id)) issues.push({ level: "error", message: `Trigger ${trigger.id}: a webhook id is part of its URL; use letters, digits, - and _`, triggerId: trigger.id });
      for (const [name, schema] of [["payloadSchema", trigger.payloadSchema]] as const) {
        if (schema != null && (typeof schema !== "object" || Array.isArray(schema))) issues.push({ level: "error", message: `Trigger ${trigger.id}: ${name} must be a JSON Schema object`, triggerId: trigger.id });
      }
    }
    if (trigger.type === "manual" && trigger.inputSchema != null && (typeof trigger.inputSchema !== "object" || Array.isArray(trigger.inputSchema))) {
      issues.push({ level: "error", message: `Trigger ${trigger.id}: inputSchema must be a JSON Schema object`, triggerId: trigger.id });
    }
    if (trigger.type === "schedule" && trigger.cron) {
      try {
        parseCron(trigger.cron);
      } catch (err) {
        issues.push({ level: "error", message: `Trigger ${trigger.id}: ${err instanceof Error ? err.message : String(err)}`, triggerId: trigger.id });
      }
      // A literal zone `Intl` cannot read throws on every scheduler pass;
      // refuse it here. An expression (`=settings.tz`) is resolved against
      // the signal's settings at due-time and falls back to the default,
      // so only its syntax is checked (like every other expression field).
      const tz = trigger.tz;
      if (tz !== undefined && tz !== null && tz !== "") {
        if (typeof tz !== "string") {
          issues.push({ level: "error", message: `Trigger ${trigger.id}: tz must be a timezone name or an expression`, triggerId: trigger.id });
        } else if (tz.startsWith("=") || tz.includes("{{")) {
          for (const expr of collectExpressions(tz)) {
            const err = checkExpression(expr);
            if (err) issues.push({ level: "error", message: `Trigger ${trigger.id}: tz: ${err}`, triggerId: trigger.id });
          }
        } else if (!isValidTimezone(tz)) {
          issues.push({ level: "error", message: `Trigger ${trigger.id}: "${tz}" is not a timezone (use an IANA name like Africa/Cairo, or =settings.tz)`, triggerId: trigger.id });
        }
      }
      if (trigger.window?.tz != null && String(trigger.window.tz) !== "") {
        const wtz = String(trigger.window.tz);
        if (!wtz.startsWith("=") && !wtz.includes("{{") && !isValidTimezone(wtz)) {
          issues.push({ level: "error", message: `Trigger ${trigger.id}: window tz "${wtz}" is not a timezone (use an IANA name like Africa/Cairo, or =settings.tz)`, triggerId: trigger.id });
        }
      }
      if (trigger.catchup !== undefined && trigger.catchup !== "once" && trigger.catchup !== "none") {
        issues.push({ level: "error", message: `Trigger ${trigger.id}: catchup must be "once" or "none"`, triggerId: trigger.id });
      }
      if (trigger.jitterMinutes !== undefined) {
        const n = Number(trigger.jitterMinutes);
        if (!Number.isInteger(n) || n < 1 || n > 1440) {
          issues.push({ level: "error", message: `Trigger ${trigger.id}: jitterMinutes is a whole number of minutes from 1 to 1440`, triggerId: trigger.id });
        }
      }
    } else if ((trigger.type === "schedule" || trigger.type === "poll") && !(Number(trigger.everyMinutes) > 0)) {
      issues.push({ level: "error", message: `Trigger ${trigger.id} needs everyMinutes > 0${trigger.type === "schedule" ? " or a cron expression" : ""}`, triggerId: trigger.id });
    }
    if (trigger.type === "poll") {
      const src = trigger.source as Partial<Record<string, unknown>> | undefined;
      const err = (message: string) => issues.push({ level: "error", message: `Trigger ${trigger.id}: ${message}`, triggerId: trigger.id });
      if (!src || typeof src !== "object") err("needs a source");
      else if (src.kind === "http") {
        const url = typeof src.url === "string" ? src.url.trim() : "";
        if (!url) err("HTTP source needs a URL");
        else if (!/^(https?:\/\/|\{\{|=)/i.test(url)) err("HTTP source URL must start with http:// or https://");
        const cred = src.credential as { setting?: unknown; scheme?: unknown; header?: unknown } | undefined;
        if (cred && !cred.setting) err("HTTP credential needs a setting");
        if (cred?.scheme === "header" && !cred.header) err("HTTP credential scheme header needs a header name");
      } else if (src.kind !== undefined && src.kind !== "mcp") err(`unknown source kind "${String(src.kind)}"`);
      else if (!src.server || !src.tool) err("MCP source needs a server and a tool");
    }
  }
  for (const interrupt of def.interrupts ?? []) {
    if (interrupt.action === "goto" && (!interrupt.goto || !ids.has(interrupt.goto))) {
      issues.push({ level: "error", message: `Interrupt ${interrupt.id} goes to unknown node "${interrupt.goto}"` });
    }
    if (interrupt.when) {
      const err = checkExpression(interrupt.when);
      if (err) issues.push({ level: "error", message: `Interrupt ${interrupt.id}: ${err}` });
    }
  }
  issues.push(...validateHandlers(def, ids));
  for (const step of def.onFailure ?? []) {
    const spec = getNodeType(step.type);
    if (!step.id || ids.has(step.id)) issues.push({ level: "error", message: `On failure: step id "${step.id}" is missing or not unique` });
    if (!spec?.handlerSafe) {
      issues.push({ level: "error", message: `On failure: step "${step.id}" is a ${step.type}; only quick steps run on failure (${handlerStepTypes().join(", ")})` });
      continue;
    }
    issues.push(...validateStep(step, spec).map((i) => ({ ...i, message: `On failure / ${i.message}` })));
  }
  if (def.maxAgeDays !== undefined && !(Number(def.maxAgeDays) > 0)) issues.push({ level: "error", message: "maxAgeDays must be a number of days above 0" });
  return issues;
}

const label = (node: NodeDef) => node.name ?? node.id;

/** One step against its type: required fields, expressions, config schema, the type's own rules. */
export function validateStep(node: NodeDef, spec: NodeTypeSpec): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  for (const field of spec.fields) {
    const v = node.config?.[field.key];
    if (field.required && (v === undefined || v === null || v === "")) {
      out.push({ level: "error", message: `${label(node)}: "${field.label}" is required`, nodeId: node.id });
    }
  }
  // A code field is source the step runs itself (script); its {{ }} and leading "=" are the language's, not expressions.
  const code = new Set(spec.fields.filter((f) => f.kind === "code").map((f) => f.key));
  const exprConfig = Object.fromEntries(Object.entries(node.config ?? {}).filter(([k]) => !code.has(k)));
  for (const expr of collectExpressions(exprConfig)) {
    const err = checkExpression(expr);
    if (err) out.push({ level: "error", message: `${label(node)}: ${err}`, nodeId: node.id });
  }
  if (spec.schema) {
    const res = spec.schema.safeParse(node.config ?? {});
    if (!res.success) {
      for (const issue of res.error.issues) {
        out.push({ level: "error", message: `${label(node)}: ${issue.path.length ? issue.path.join(".") + ": " : ""}${issue.message}`, nodeId: node.id });
      }
    }
  }
  for (const issue of spec.validate?.(node) ?? []) out.push({ ...issue, message: `${label(node)}: ${issue.message}`, nodeId: node.id });
  out.push(...validatePolicy(node));
  return out;
}

/** What any step may carry beside its config: the failure policy (onError, errorInfo) and its state writes (assign). */
function validatePolicy(node: NodeDef): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const error = (message: string) => out.push({ level: "error", message: `${label(node)}: ${message}`, nodeId: node.id });
  if (node.onError !== undefined && !["fail", "continue", "ignore"].includes(node.onError)) error(`onError must be fail, continue or ignore (got "${String(node.onError)}")`);
  if (node.onError === "ignore" && !portsOf(node.type, node.config ?? {}).some((p) => p.id !== "error" && p.kind !== "error")) {
    error("onError ignore needs a port to go on through, and this step has none besides its error port");
  }
  if (node.assign !== undefined) {
    if (!Array.isArray(node.assign)) error("assign must be a list of state operations");
    else if (node.assign.some((op) => !op || typeof op !== "object" || typeof op.path !== "string" || !op.path)) error("every assign operation needs a path");
  }
  for (const expr of collectExpressions({ errorInfo: node.errorInfo ?? null, assign: node.assign ?? null })) {
    const err = checkExpression(expr);
    if (err) error(err);
  }
  return out;
}

/** Event handlers (definition.on): quick steps only, unique ids, valid expressions. */
function validateHandlers(def: SignalDefinition, nodeIds: Set<string>): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const handlerIds = new Set<string>();
  const stepIds = new Set<string>();
  const allowed = handlerStepTypes();
  for (const h of def.on ?? []) {
    const name = `Event handler ${h.id || "(no id)"}`;
    if (!h.id) out.push({ level: "error", message: "An event handler has no id" });
    else if (handlerIds.has(h.id)) out.push({ level: "error", message: `Duplicate event handler id "${h.id}"` });
    handlerIds.add(h.id);
    if (!h.event) out.push({ level: "error", message: `${name} has no event name` });
    if (h.when) {
      const err = checkExpression(h.when);
      if (err) out.push({ level: "error", message: `${name}: ${err}` });
    }
    if (!Array.isArray(h.steps) || h.steps.length === 0) out.push({ level: "error", message: `${name} has no steps` });
    for (const step of h.steps ?? []) {
      if (!step.id || nodeIds.has(step.id) || stepIds.has(step.id)) out.push({ level: "error", message: `${name}: step id "${step.id}" is missing or not unique` });
      stepIds.add(step.id);
      const spec = getNodeType(step.type);
      if (!spec?.handlerSafe) {
        out.push({ level: "error", message: `${name}: step "${step.id}" is a ${step.type}; handlers run only ${allowed.join(", ")}` });
        continue;
      }
      out.push(...validateStep(step, spec).map((i) => ({ ...i, message: `${name} / ${i.message}` })));
    }
  }
  return out;
}
