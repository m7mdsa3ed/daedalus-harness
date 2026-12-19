import { resolveTimezone } from "../timezones.js";
import { getPath, setPath } from "./flow.js";
import { applySchedulePolicy } from "./schedule.js";
import { emptySequenceState, stepSequence, toSequence, type SequenceState } from "./time.js";
import { scheduleJobView } from "./schedule.js";
import type { NodeContext, NodeResult, NodeTypeSpec } from "./types.js";
import { toMs } from "../expr.js";
import type { SlotDef, WindowDef } from "../calendar.js";

/**
 * Cadences (mawared docs/workflow-engine-v2-plan.md, WS6): one author-facing model for
 * "do this again later, on a schedule". A cadence is a list of timed items
 * (settings.followUps, a call retry table); its cursor lives in the run's
 * state under the cadence's key. Its timer is a scheduled job, so anything
 * else that plans a job with the same key (the agent, an API answer, a person)
 * wins over the default.
 *
 * - cadence.plan: add the next item as a job under the key, unless a job with
 *   the key is pending. When the run takes that job (it fires and a step reads
 *   it), the attempt is recorded automatically, so the next plan moves on.
 * - cadence.reset: start the cadence over (the customer replied).
 * - cadence.record: count an attempt that already happened and return when
 *   the next is due, for retries a step times itself (a line queue). A cadence
 *   with a stop rule ({ total, distinctDays }) leaves by the stop port once
 *   the attempts are enough.
 * - cadence.adjust: correct the count without an attempt: discount attempts
 *   that should not count toward the stop rule, or add to the total.
 *
 * Times use the subject's timezone (tz setting, else the contact's country or
 * phone, else the default), so quiet hours and day budgets mean the contact's
 * day, not the server's.
 */

type CadenceState = SequenceState & {
  /** Fired jobs of this key up to this time (epoch ms) are counted; reset moves it to now. */
  countedUntil?: number;
};

const statePathOf = (key: string) => `cadences.${key}`;

/** The cadence's timezone: an explicit tz, else the run's state.tz, else SIGNAL_DEFAULT_TZ (the server's zone). */
export function cadenceTimezone(ctx: NodeContext): string {
  if (typeof ctx.config.tz === "string" && ctx.config.tz) return resolveTimezone(ctx.config.tz);
  return resolveTimezone(typeof ctx.instance.state.tz === "string" ? ctx.instance.state.tz : null);
}

/**
 * Count the jobs of this key that fired since the last count as attempts,
 * whoever planned them (the default, the agent, a person). A job a message
 * cancelled never fired, so it does not count; one whose step failed did fire,
 * so the cadence moves on rather than repeating it.
 */
async function countFiredJobs(ctx: NodeContext, key: string, state: CadenceState, tz: string, calendar: { window?: WindowDef; slots?: SlotDef[] }, seq: ReturnType<typeof toSequence>): Promise<CadenceState> {
  const since = state.countedUntil ?? 0;
  const fired = (await ctx.services.schedule.list())
    .filter((j) => j.key === key && j.status === "done" && j.firedAt !== null && j.firedAt > since)
    .sort((a, b) => (a.firedAt ?? 0) - (b.firedAt ?? 0));
  let next: CadenceState = state;
  for (const job of fired) next = { ...(stepSequence(seq, next, "record", job.firedAt!, tz, calendar).state as CadenceState), countedUntil: job.firedAt! };
  return next;
}

const planNode: NodeTypeSpec = {
  type: "cadence.plan",
  category: "time",
  label: "Plan from cadence",
  description:
    "Plan the next item of a cadence (settings.followUps, a retry table) as a scheduled job under the cadence's key, unless a job with that key is already pending (the agent or an API planned one). When the run takes the job, the attempt is counted, so the next plan moves on. Ports: planned, exhausted (no item left), rejected (policy).",
  handlerSafe: true,
  optionalPorts: ["exhausted", "rejected"],
  ui: { icon: "calendar-sync", summary: "{{key}}" },
  guide: {
    why: "Repeats something on a schedule (follow-ups, call retries) without a hand-built loop of waits and counters, and lets anything else (the agent, an API answer, a person) set the next time instead.",
    useCases: ["Follow up after 1 day, then 3 days, then stop", "Retry a busy line after 5, 10 and 20 minutes", "A reminder sequence before an appointment"],
    example: {
      scenario: "After every reply, plan the next follow-up from settings.followUps unless the agent already agreed a time.",
      config: { cadence: "=settings.followUps", key: "followup", action: "follow_up", data: { sessionId: "=input.sessionId" }, cancelOn: ["message.received"] },
    },
  },
  ports: [
    { id: "out", label: "planned" },
    { id: "exhausted", label: "exhausted" },
    { id: "rejected", label: "rejected" },
  ],
  fields: [
    {
      key: "cadence",
      label: "Cadence",
      kind: "expression",
      required: true,
      editor: "cadence",
      placeholder: "settings.followUps",
      help: "Each row waits its delay after the previous message, then runs once. Pointing at a setting (=settings.followUps) keeps the list editable without touching the graph.",
    },
    {
      key: "policy",
      label: "Rules",
      kind: "expression",
      editor: "schedulePolicy",
      placeholder: "settings.schedulePolicy",
      help: "Quiet hours move a job to the next allowed time; the other rules skip it.",
    },
    { key: "key", label: "Key", kind: "text", required: true, placeholder: "followup", help: "Names the cadence: its job key and where its cursor is kept (state.cadences.<key>)." },
    { key: "action", label: "Action", kind: "text", required: true, placeholder: "follow_up" },
    { key: "enabled", label: "Enabled", kind: "expression", placeholder: "settings.followUpEnabled", help: "False: plan nothing (exhausted)." },
    { key: "data", label: "Data", kind: "json", section: "Advanced", help: "Merged over the item's fields in the job's data (sessionId, ...)." },
    { key: "cancelOn", label: "Cancel on events", kind: "list", section: "Advanced" },
    { key: "tz", label: "Timezone", kind: "expression", section: "Advanced", help: "Default: state.tz, then SIGNAL_DEFAULT_TZ (the server zone)." },
    { key: "calendar", label: "Calendar", kind: "expression", section: "Advanced", placeholder: "settings.calendar", help: "{ window, slots } for slot rules and day budgets." },
  ],
  async execute(ctx): Promise<NodeResult> {
    const c = ctx.config;
    const key = String(c.key);
    if (c.enabled === false) return { kind: "next", port: "exhausted", output: { reason: "disabled" } };
    const seq = toSequence(c.cadence);
    const tz = cadenceTimezone(ctx);
    const calendar = (c.calendar ?? {}) as { window?: WindowDef; slots?: SlotDef[] };
    const path = statePathOf(key);
    let state = ((getPath(ctx.instance.state, path) as CadenceState | null) ?? emptySequenceState()) as CadenceState;
    state = await countFiredJobs(ctx, key, state, tz, calendar, seq);
    setPath(ctx.instance.state, path, state);

    const pending = (await ctx.services.schedule.list()).find((j) => j.status === "pending" && j.key === key);
    if (pending) return { kind: "next", port: "out", output: { ...scheduleJobView(pending), replaced: [], existing: true } };

    const now = ctx.services.now();
    const res = stepSequence(seq, state, "peek", now, tz, calendar);
    if (res.exhausted || !res.item) return { kind: "next", port: "exhausted", output: { reason: "no item left", index: res.index, total: res.total } };
    const at = res.at ? Date.parse(res.at) : now;
    const { when: _when, tries: _tries, ...itemData } = res.item;
    const extra = c.data && typeof c.data === "object" && !Array.isArray(c.data) ? (c.data as Record<string, unknown>) : {};
    const policy = c.policy && typeof c.policy === "object" && !Array.isArray(c.policy) ? { tz, ...(c.policy as Record<string, unknown>) } : c.policy;
    return ctx.services.once(ctx.effectKey(), async () => {
      const data = { ...itemData, ...extra, cadence: key, index: res.index };
      const decision = await applySchedulePolicy({ at, action: String(c.action), data, policy: policy ?? null, ctx });
      if (!decision.ok) return { kind: "next" as const, port: "rejected", output: { reason: decision.reason } };
      const cancelOn = Array.isArray(c.cancelOn) ? c.cancelOn.map(String) : typeof c.cancelOn === "string" ? c.cancelOn.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const added = await ctx.services.schedule.add({ at: decision.at, action: String(c.action), data, key, cancelOn, source: "signal" });
      return { kind: "next" as const, port: "out", output: { ...scheduleJobView(added.job), replaced: added.replaced.map((j) => j.id), shifted: decision.shifted } };
    });
  },
};

const resetNode: NodeTypeSpec = {
  type: "cadence.reset",
  category: "time",
  label: "Restart cadence",
  description: "Start a cadence over from its first item (the customer replied). Its pending job is cancelled too unless Keep job is on.",
  handlerSafe: true,
  ui: { icon: "rotate-ccw", summary: "{{key}}" },
  guide: {
    why: "A reply from the customer makes the remaining follow-ups moot: the cadence must start from its first item next time.",
    useCases: ["The customer wrote back", "A call was answered, so the retry table starts over", "An operator restarted a campaign for one lead"],
    example: { scenario: "The customer replied: the follow-ups start over.", config: { key: "followup" } },
  },
  ports: [{ id: "out" }],
  fields: [
    { key: "key", label: "Key", kind: "text", required: true, placeholder: "followup" },
    { key: "keepJob", label: "Keep the pending job", kind: "boolean" },
  ],
  async execute(ctx) {
    const key = String(ctx.config.key);
    // Jobs that fired before the reset are not attempts of the new round.
    setPath(ctx.instance.state, statePathOf(key), { ...emptySequenceState(), countedUntil: ctx.services.now() });
    const cancelled = ctx.config.keepJob === true ? [] : await ctx.services.schedule.cancel({ key }, `cadence ${key} restarted`);
    // Pass the previous output on: a reset sits between steps that read last.*
    return { kind: "next", output: ctx.instance.context.last ?? { cancelled: cancelled.map((j) => j.id) } };
  },
};

/** A cursor no attempt was counted on yet: never used, or reset. */
function isNewCursor(state: CadenceState | null): boolean {
  return !state || (!state.startedAt && !state.total);
}

/** A count from config (seed, adjust): empty is 0; anything that is not a number is an error naming the field. */
function countOf(value: unknown, field: string): number {
  if (value === undefined || value === null || value === "") return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${field} must be a number, got ${JSON.stringify(value)}`);
  return n;
}

/**
 * cadence.record: an attempt happened (a call rang out, a line was busy):
 * count it and return when the next one is due, for steps that time their
 * own retries (a run queued on a phone line until nextAttemptAt) instead of
 * a scheduled job. Same cursor as cadence.plan / cadence.reset.
 */
const recordNode: NodeTypeSpec = {
  type: "cadence.record",
  category: "time",
  label: "Record cadence attempt",
  description:
    "Count an attempt of a cadence (at the attempt's time) and get the next item and when it is due, without scheduling a job. A cadence with a stop rule leaves by stop once the attempts are enough. Output: at, item, index, label, total, counted, distinctDays, stop, exhausted. Ports: next, stop, exhausted.",
  optionalPorts: ["stop", "exhausted"],
  ui: { icon: "repeat", summary: "{{key}}" },
  outputs: {
    fields: [
      { name: "at", description: "When the next attempt is due (ISO), null when exhausted" },
      { name: "item", description: "The next item of the cadence" },
      { name: "index", description: "Its position (0-based)" },
      { name: "slot", description: "Slot of the next attempt, or null" },
      { name: "label", description: "Label of the item this attempt was (e.g. Third Call), or null" },
      { name: "total", description: "Attempts recorded since the last reset (with the seed)" },
      { name: "counted", description: "Attempts that count toward the stop rule: total - discounted" },
      { name: "distinctDays", description: "Local days with an attempt" },
      { name: "stop", description: "The cadence's stop rule holds" },
      { name: "exhausted", description: "No item left" },
    ],
  },
  guide: {
    why: "Retries that queue on a shared line need the next time as a value (the queue's start time), not a job; this keeps their count, their timing and the rule that ends them in one cadence, reset with cadence.reset like any other.",
    useCases: ["Busy line: retry after 5, 10, 20 minutes, 5 a day", "Unanswered follow-up calls on days 1, 2, 4, 8", "Stop after 15 busy attempts over 3 days (the stop port)", "Continue a count the CRM already keeps (seed)"],
    example: {
      scenario: "A call came back busy: count it and hold the lead until the busy cadence's next time. The stop port (the cadence's stop rule) marks the lead Not Connecting.",
      config: { cadence: "=settings.cadences.busy", key: "busy", at: "=state.lastCall.startedAt", tz: "=state.tz", calendar: "=settings.calendar", seed: { total: "=state.crmBusyAttempts" } },
    },
  },
  ports: [
    { id: "out", label: "next" },
    { id: "stop", label: "stop" },
    { id: "exhausted", label: "exhausted" },
  ],
  fields: [
    {
      key: "cadence",
      label: "Cadence",
      kind: "expression",
      required: true,
      placeholder: "settings.cadences.busy",
      help: 'Items with a when rule; an item may carry a label ("Third Call") and when.day (the day counted from the first attempt). stop: { total, distinctDays } ends it by the stop port when every given number is reached.',
    },
    { key: "key", label: "Key", kind: "text", required: true, placeholder: "busy", help: "Names the cadence: its cursor is kept at state.cadences.<key>." },
    { key: "at", label: "Attempt time", kind: "expression", help: "Default now. Use the call's start time so slots and days count right." },
    { key: "seed", label: "Start the count from", kind: "json", help: '{ "total": 3 }: on a new or reset cursor the count starts from this (a count another system keeps), then this attempt is added.' },
    { key: "base", label: "Count from", kind: "expression", section: "Advanced", help: "Time a timed item counts from; default the attempt." },
    { key: "tz", label: "Timezone", kind: "expression", section: "Advanced", help: "Default: state.tz, then SIGNAL_DEFAULT_TZ (the server zone)." },
    { key: "calendar", label: "Calendar", kind: "expression", section: "Advanced", placeholder: "settings.calendar", help: "{ window, slots } for slot rules and day budgets." },
  ],
  async execute(ctx): Promise<NodeResult> {
    const c = ctx.config;
    const key = String(c.key);
    const seq = toSequence(c.cadence);
    const tz = cadenceTimezone(ctx);
    const calendar = (c.calendar ?? {}) as { window?: WindowDef; slots?: SlotDef[] };
    const at = c.at ? toMs(c.at) : ctx.services.now();
    if (at === null) throw new Error(`Invalid attempt time: ${JSON.stringify(c.at)}`);
    const base = c.base ? toMs(c.base) : null;
    if (c.base && base === null) throw new Error(`Invalid count-from time: ${JSON.stringify(c.base)}`);
    const path = statePathOf(key);
    const prev = (getPath(ctx.instance.state, path) as CadenceState | null) ?? null;
    const seed = c.seed && typeof c.seed === "object" ? Math.max(0, countOf((c.seed as { total?: unknown }).total, "seed.total")) : 0;
    const from = seed > 0 && isNewCursor(prev) ? { ...emptySequenceState(), ...prev, total: seed } : prev;
    const res = stepSequence(seq, from, "recordAndNext", at, tz, calendar, base);
    setPath(ctx.instance.state, path, { ...res.state, ...(prev?.countedUntil !== undefined ? { countedUntil: prev.countedUntil } : {}) });
    return { kind: "next", port: res.stop ? "stop" : res.exhausted ? "exhausted" : "out", output: res };
  },
};

/**
 * cadence.adjust: correct a cadence's count without an attempt. Attempts that
 * should not count toward the stop rule (a fault on our side, a call the lead
 * asked for) are discounted; a count another system reports is added to the
 * total. Same cursor as the other cadence steps; cadence.reset clears both.
 */
const adjustNode: NodeTypeSpec = {
  type: "cadence.adjust",
  category: "time",
  label: "Adjust cadence count",
  description:
    "Correct a cadence's count without recording an attempt: discount attempts that should not count toward its stop rule, or add to (take from) its total. Output: key, total, discounted, counted, distinctDays.",
  handlerSafe: true,
  ui: { icon: "calculator", summary: "{{key}}" },
  outputs: {
    fields: [
      { name: "key", description: "The cadence's key" },
      { name: "total", description: "Attempts recorded since the last reset, after the change" },
      { name: "discounted", description: "Attempts that do not count toward the stop rule" },
      { name: "counted", description: "total - discounted: what the stop rule compares" },
      { name: "distinctDays", description: "Local days with an attempt" },
    ],
  },
  guide: {
    why: "A stop rule counts attempts, but not every attempt is the contact's: a dropped line or a failed trunk should not bring a lead closer to being given up on. Discounting keeps the attempt in the history and out of the rule.",
    useCases: ["A line fault on our side: the busy attempt does not count toward Not Connecting", "The CRM reports attempts made elsewhere: add them to the total", "Take one attempt back after it was recorded by mistake"],
    example: {
      scenario: "The call failed on our trunk after it was recorded as busy: keep it out of the busy cadence's stop rule.",
      config: { key: "busy", discount: 1 },
    },
  },
  ports: [{ id: "out" }],
  fields: [
    { key: "key", label: "Key", kind: "text", required: true, placeholder: "busy", help: "The cadence to adjust: the key of its Record or Plan step (state.cadences.<key>)." },
    { key: "discount", label: "Discount", kind: "number", expression: true, placeholder: "1", help: "Added to the attempts that do not count toward the cadence's stop rule (never below 0). The total stays." },
    { key: "total", label: "Add to total", kind: "number", expression: true, placeholder: "0", help: "Added to the total; negative takes away (never below 0)." },
  ],
  async execute(ctx) {
    const key = String(ctx.config.key);
    const path = statePathOf(key);
    const state: CadenceState = { ...emptySequenceState(), ...((getPath(ctx.instance.state, path) as CadenceState | null) ?? {}) };
    state.discounted = Math.max(0, (Number(state.discounted) || 0) + countOf(ctx.config.discount, "discount"));
    state.total = Math.max(0, state.total + countOf(ctx.config.total, "total"));
    setPath(ctx.instance.state, path, state);
    return { kind: "next", output: { key, total: state.total, discounted: state.discounted, counted: Math.max(0, state.total - state.discounted), distinctDays: state.days.length } };
  },
};

export const cadenceNodes: NodeTypeSpec[] = [planNode, resetNode, recordNode, adjustNode];
