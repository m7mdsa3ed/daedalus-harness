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
 *   the next is due, for retries a step times itself (a line queue).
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
    "Count an attempt of a cadence (at the attempt's time) and get the next item and when it is due, without scheduling a job. Output: at, item, index, total, distinctDays, exhausted. Ports: next, exhausted.",
  optionalPorts: ["exhausted"],
  ui: { icon: "repeat", summary: "{{key}}" },
  outputs: {
    fields: [
      { name: "at", description: "When the next attempt is due (ISO), null when exhausted" },
      { name: "item", description: "The next item of the cadence" },
      { name: "index", description: "Its position (0-based)" },
      { name: "total", description: "Attempts recorded since the last reset" },
      { name: "distinctDays", description: "Local days with an attempt" },
      { name: "exhausted", description: "No item left" },
    ],
  },
  guide: {
    why: "Retries that queue on a shared line need the next time as a value (the queue's start time), not a job; this keeps their count and timing in one cadence, reset with cadence.reset like any other.",
    useCases: ["Busy line: retry after 5, 10, 20 minutes, 5 a day", "Unanswered follow-up calls on days 1, 2, 4, 8", "Count the busy streak for a Not Connecting rule"],
    example: {
      scenario: "A call came back busy: count it and hold the lead until the busy cadence's next time.",
      config: { cadence: "=settings.cadences.busy", key: "busy", at: "=state.lastCall.startedAt", tz: "=state.tz", calendar: "=settings.calendar" },
    },
  },
  ports: [
    { id: "out", label: "next" },
    { id: "exhausted", label: "exhausted" },
  ],
  fields: [
    { key: "cadence", label: "Cadence", kind: "expression", required: true, placeholder: "settings.cadences.busy" },
    { key: "key", label: "Key", kind: "text", required: true, placeholder: "busy", help: "Names the cadence: its cursor is kept at state.cadences.<key>." },
    { key: "at", label: "Attempt time", kind: "expression", help: "Default now. Use the call's start time so slots and days count right." },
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
    const res = stepSequence(seq, prev, "recordAndNext", at, tz, calendar, base);
    setPath(ctx.instance.state, path, { ...res.state, ...(prev?.countedUntil !== undefined ? { countedUntil: prev.countedUntil } : {}) });
    return { kind: "next", port: res.exhausted ? "exhausted" : "out", output: res };
  },
};

export const cadenceNodes: NodeTypeSpec[] = [planNode, resetNode, recordNode];
