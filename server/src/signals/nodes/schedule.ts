import { isInWindow, localParts, nextInWindow, type WindowDef } from "../calendar.js";
import { resolveTimezone } from "../timezones.js";
import { cadenceTimezone } from "./cadence.js";
import { toMs } from "../expr.js";
import type { ScheduleCancelFilter, ScheduleJob } from "../types.js";
import { getPath } from "./flow.js";
import type { NodeContext, NodeResult, NodeTypeSpec } from "./types.js";

/**
 * The run schedule: timed jobs owned by a signal run, which any step can set. When a job's time comes the scheduler
 * delivers a `schedule.due` event to the run, carrying the job.
 */

/** Event delivered to a run when one of its jobs is due; the payload is the job (scheduleJobView). */
export const SCHEDULE_DUE_EVENT = "schedule.due";

/** A job as nodes and expressions see it: times as ISO strings. */
export function scheduleJobView(job: ScheduleJob): Record<string, unknown> {
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return { ...job, at: iso(job.at), createdAt: iso(job.createdAt), firedAt: iso(job.firedAt), cancelledAt: iso(job.cancelledAt) };
}

/**
 * Scheduling policy. Set per step (`policy` on schedule.add / cadence.plan),
 * usually `=settings.schedulePolicy` so it is edited once on the signal. Every
 * rule is optional; an empty policy lets every job through unchanged.
 *
 * Upstream also refused jobs for a blocked or opted-out chat session and
 * outside WhatsApp's 24h window. Those were rules about one product's
 * customers; here a step that needs one says it with an `if` before the add.
 */
export type SchedulePolicy = {
  /** Quiet hours: a job outside this local window moves to its next opening. Needs tz. */
  window?: WindowDef;
  /** IANA timezone for window and maxPerDay. Default: state.tz, else SIGNAL_DEFAULT_TZ. */
  tz?: string;
  /** Reject a job due sooner than this many minutes from now. */
  minDelayMinutes?: number;
  /** Reject a job due later than this many minutes from now. */
  maxDelayMinutes?: number;
  /** Reject when this run already has this many jobs of the action on that local day. */
  maxPerDay?: number;
};

export type SchedulePolicyDecision = { ok: true; at: number; shifted: boolean } | { ok: false; reason: string };
export type SchedulePolicyInput = { at: number; action: string; data: unknown; policy: unknown; ctx: NodeContext };

function toPolicy(v: unknown): SchedulePolicy {
  if (v === undefined || v === null || v === "") return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new Error("policy must be an object");
  return v as SchedulePolicy;
}

/** Apply the policy to a job time: the (possibly moved) time, or why it is rejected. */
export async function applySchedulePolicy(input: SchedulePolicyInput): Promise<SchedulePolicyDecision> {
  const policy = toPolicy(input.policy);
  const { ctx, action } = input;
  const now = ctx.services.now();
  const tz = policy.tz ? resolveTimezone(policy.tz) : cadenceTimezone(ctx);
  let at = input.at;
  let shifted = false;

  if (policy.window) {
    if (!isInWindow(at, tz, policy.window)) {
      at = nextInWindow(at, tz, policy.window);
      shifted = true;
    }
  }
  if (policy.minDelayMinutes !== undefined && at < now + policy.minDelayMinutes * 60_000) {
    return { ok: false, reason: `due in less than ${policy.minDelayMinutes} minutes` };
  }
  if (policy.maxDelayMinutes !== undefined && at > now + policy.maxDelayMinutes * 60_000) {
    return { ok: false, reason: `due more than ${policy.maxDelayMinutes} minutes from now` };
  }
  if (policy.maxPerDay !== undefined) {
    const day = localParts(at, tz).dateKey;
    const sameDay = (await ctx.services.schedule.list()).filter(
      (j) => j.action === action && j.status !== "cancelled" && localParts(j.at, tz).dateKey === day,
    );
    if (sameDay.length >= policy.maxPerDay) return { ok: false, reason: `already ${sameDay.length} ${action} job(s) on ${day}` };
  }
  return { ok: true, at, shifted };
}

/**
 * Timeout of a wait that must not end the run while jobs are pending: the
 * run's next job time when one is pending, else the wait's own silence
 * deadline (`silenceAt`, null = none). Any wait can use it; wait.event does
 * with `schedule: true`. The job itself wakes the run first (the scheduler
 * fires due jobs before timeouts), so a timeout at a job's time only fires if
 * the job was cancelled meanwhile; the wait then calls this again (see
 * `scheduleTimeoutExpired`).
 */
export async function scheduleTimeoutAt(ctx: NodeContext, silenceAt: number | null): Promise<number | null> {
  const next = await ctx.services.schedule.next();
  return next ? next.at : silenceAt;
}

/** On a timeout of such a wait: the new timeout to park with, or null when the run really went silent. */
export async function scheduleTimeoutExpired(ctx: NodeContext, silenceAt: number | null): Promise<number | null> {
  const next = await ctx.services.schedule.next();
  if (next) return next.at;
  return silenceAt !== null && silenceAt > ctx.services.now() ? silenceAt : null;
}

const isExpr = (v: unknown) => typeof v === "string" && (v.startsWith("=") || v.includes("{{"));
const isSet = (v: unknown) => v !== undefined && v !== null && v !== "";

/** Static checks for schedule.* steps (values that are expressions are checked when the step runs). */
export function validateScheduleConfig(type: string, c: Record<string, unknown>): Array<{ level: "error"; message: string }> {
  const out: Array<{ level: "error"; message: string }> = [];
  const err = (message: string) => out.push({ level: "error", message });
  if (type === "schedule.add") {
    if (isSet(c.at) === isSet(c.in)) err(isSet(c.at) ? "set either At or In, not both" : "set At or In");
    if (isSet(c.at) && !isExpr(c.at) && typeof c.at !== "number" && Number.isNaN(Date.parse(String(c.at)))) err("At is not a valid time");
    if (isSet(c.in) && !isExpr(c.in) && !(Number(c.in) >= 0)) err("In must be a number of minutes, 0 or more");
    if (isSet(c.cancelOn) && !isExpr(c.cancelOn) && !Array.isArray(c.cancelOn) && typeof c.cancelOn !== "string") err("Cancel on must be a list of event names");
    if (isSet(c.policy) && !isExpr(c.policy) && (typeof c.policy !== "object" || Array.isArray(c.policy))) err("Policy must be an object or an expression");
  }
  if (type === "schedule.cancel" && c.all !== true && !isSet(c.id) && !isSet(c.key) && !isSet(c.action)) err("set a job id, key, action, or All");
  return out;
}

function str(v: unknown): string | null {
  return v === undefined || v === null || v === "" ? null : String(v);
}

function eventList(v: unknown): string[] {
  if (v === undefined || v === null || v === "") return [];
  const list = Array.isArray(v) ? v : String(v).split(",");
  return list.map((e) => String(e).trim()).filter(Boolean);
}

/** The job whose `schedule.due` last woke this run, if that is what the run's current event is. */
function wakingJobId(ctx: NodeContext): string | null {
  const ev = ctx.instance.context.event as { id?: unknown; instanceId?: unknown; action?: unknown } | null;
  return ev && typeof ev === "object" && ev.instanceId === ctx.instance.id && typeof ev.id === "string" && typeof ev.action === "string" ? ev.id : null;
}

const rejected = (reason: string, extra: Record<string, unknown> = {}): NodeResult => ({ kind: "next", port: "rejected", output: { reason, ...extra } });

const SOURCES = new Set(["signal", "agent", "user", "api"]);
function sourceOf(v: unknown): ScheduleJob["source"] {
  return typeof v === "string" && SOURCES.has(v) ? (v as ScheduleJob["source"]) : "signal";
}

/** Policy, then add. */
async function addJob(
  ctx: NodeContext,
  job: { at: number; action: string; data: unknown; key: string | null; cancelOn: string[]; policy: unknown; source: ScheduleJob["source"] },
): Promise<NodeResult> {
  const decision = await applySchedulePolicy({ at: job.at, action: job.action, data: job.data, policy: job.policy, ctx });
  if (!decision.ok) return rejected(decision.reason);
  const added = await ctx.services.schedule.add({ at: decision.at, action: job.action, data: job.data, key: job.key, cancelOn: job.cancelOn, source: job.source });
  return { kind: "next", port: "out", output: { ...scheduleJobView(added.job), replaced: added.replaced.map((j) => j.id), shifted: decision.shifted } };
}

const addNode: NodeTypeSpec = {
  type: "schedule.add",
  handlerSafe: true,
  validate: (node) => validateScheduleConfig("schedule.add", node.config ?? {}),
  ui: { icon: "calendar-plus", summary: "{{action}}" },
  category: "time",
  label: "Schedule job",
  description:
    "Plan an action of this run at a time: from any step's output (at) or N minutes from now (in). When it is due the run gets a schedule.due event carrying the job. A job with the same key replaces the pending one.",
  ports: [
    { id: "out", label: "scheduled" },
    { id: "rejected", label: "rejected" },
  ],
  fields: [
    { key: "action", label: "Action", kind: "text", required: true, placeholder: "follow_up" },
    { key: "at", label: "At", kind: "expression", help: "ISO time or epoch ms. Use either At or In." },
    { key: "in", label: "In (minutes)", kind: "number", help: "Minutes from now. Use either At or In." },
    { key: "data", label: "Data", kind: "json", help: "Anything the handler needs (sessionId, prompt, reason). The schedule never reads it." },
    { key: "key", label: "Key", kind: "text", help: "Adding a job with the same key replaces the pending one." },
    { key: "cancelOn", label: "Cancel on events", kind: "list", help: "Event names that cancel the job when they reach this run." },
    { key: "source", label: "Source", kind: "select", section: "Advanced", options: [
        { value: "signal", label: "signal", description: "Planned by the signal itself (default)" },
        { value: "agent", label: "agent", description: "Asked for by the AI agent (an agent event handler)" },
        { value: "api", label: "api", description: "Comes from an outside system's answer" },
      ], help: "Who planned it, for the audit (an agent event handler sets agent)." },
    { key: "policy", label: "Policy", kind: "expression", section: "Advanced", placeholder: "settings.schedulePolicy", help: "Quiet hours, delay bounds, per-day cap, opt-out and channel window (see the guide)." },
  ],
  async execute(ctx) {
    const c = ctx.config;
    const now = ctx.services.now();
    const hasAt = str(c.at) !== null;
    const hasIn = c.in !== undefined && c.in !== null && c.in !== "";
    if (hasAt === hasIn) return rejected(hasAt ? "set either at or in, not both" : "no time: set at or in");
    let at: number | null;
    if (hasAt) {
      at = toMs(c.at);
      if (at === null) return rejected("invalid time", { at: c.at });
    } else {
      const minutes = Number(c.in);
      if (!Number.isFinite(minutes) || minutes < 0) return rejected("invalid minutes", { in: c.in });
      at = now + minutes * 60_000;
    }
    if (at < now) return rejected("time is in the past", { at: new Date(at).toISOString() });
    const action = String(c.action ?? "").trim();
    if (!action) return rejected("no action");

    // Once per node visit: a retried step does not add a second job.
    return ctx.services.once(ctx.effectKey(), () =>
      addJob(ctx, { at, action, data: c.data ?? null, key: str(c.key), cancelOn: eventList(c.cancelOn), policy: c.policy ?? null, source: sourceOf(c.source) }),
    );
  },
};

const cancelNode: NodeTypeSpec = {
  type: "schedule.cancel",
  handlerSafe: true,
  validate: (node) => validateScheduleConfig("schedule.cancel", node.config ?? {}),
  ui: { icon: "calendar-x" },
  category: "time",
  label: "Cancel scheduled jobs",
  description: "Cancel this run's pending jobs by id, key or action, or all of them.",
  ports: [{ id: "out" }],
  fields: [
    { key: "id", label: "Job id", kind: "expression" },
    { key: "key", label: "Key", kind: "text" },
    { key: "action", label: "Action", kind: "text" },
    { key: "all", label: "All pending jobs", kind: "boolean" },
    { key: "reason", label: "Reason", kind: "text", section: "Advanced" },
  ],
  async execute(ctx) {
    const c = ctx.config;
    const filter: ScheduleCancelFilter = c.all === true ? { all: true } : {};
    if (!filter.all) {
      for (const k of ["id", "key", "action"] as const) {
        const v = str(c[k]);
        if (v !== null) filter[k] = v;
      }
    }
    if (Object.keys(filter).length === 0) throw new Error("schedule.cancel needs an id, key, action or all");
    const cancelled = await ctx.services.schedule.cancel(filter, str(c.reason) ?? `cancelled by ${ctx.node.id}`);
    return { kind: "next", port: "out", output: { count: cancelled.length, ids: cancelled.map((j) => j.id) } };
  },
};

const nextNode: NodeTypeSpec = {
  type: "schedule.next",
  optionalPorts: ["none"],
  ui: { icon: "calendar-search" },
  category: "time",
  label: "Next scheduled job",
  description: "Look up this run's earliest pending job (optionally of one action): due port with the job, none when nothing is planned.",
  ports: [
    { id: "due", label: "job" },
    { id: "none", label: "none" },
  ],
  fields: [{ key: "action", label: "Action", kind: "text", help: "Only jobs of this action." }],
  async execute(ctx) {
    const job = await ctx.services.schedule.next(str(ctx.config.action));
    return job ? { kind: "next", port: "due", output: scheduleJobView(job) } : { kind: "next", port: "none", output: null };
  },
};

const doneNode: NodeTypeSpec = {
  type: "schedule.done",
  ui: { icon: "calendar-check" },
  category: "time",
  label: "Job done",
  description:
    "Mark a job handled. Defaults to the job whose schedule.due woke the run (already marked done when it fired); with an error it is recorded as failed.",
  ports: [{ id: "out" }],
  fields: [
    { key: "id", label: "Job id", kind: "expression", help: "Defaults to the job that woke the run." },
    { key: "error", label: "Error", kind: "expression", section: "Advanced", help: "Record the job as failed with this message." },
  ],
  async execute(ctx) {
    const id = str(ctx.config.id) ?? wakingJobId(ctx);
    if (!id) throw new Error("schedule.done: no job id, and the run was not woken by a scheduled job");
    const job = await ctx.services.schedule.done(id, str(ctx.config.error));
    if (!job) throw new Error(`schedule.done: job ${id} not found for this run`);
    return { kind: "next", port: "out", output: scheduleJobView(job) };
  },
};


export const scheduleNodes: NodeTypeSpec[] = [addNode, cancelNode, nextNode, doneNode];
