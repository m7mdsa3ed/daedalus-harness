import { addLocalDays, applyRule, localParts, slotAt, type RuleContext, type SlotDef, type TimeRule, type WindowDef } from "../calendar.js";
import { toMs } from "../expr.js";
import { getPath, setPath } from "./flow.js";
import type { NodeTypeSpec } from "./types.js";

/**
 * Calendar settings a time node reads. Usually `=settings.calendar`, so the
 * window and slots are edited once on the signal, not per node.
 */
type CalendarConfig = { window?: WindowDef; slots?: SlotDef[] };

function calendarOf(config: Record<string, unknown>): CalendarConfig {
  const cal = (config.calendar ?? {}) as CalendarConfig;
  return { window: (config.window as WindowDef | undefined) ?? cal.window, slots: (config.slots as SlotDef[] | undefined) ?? cal.slots };
}

function requireTz(v: unknown): string {
  if (typeof v !== "string" || !v) throw new Error("A timezone (tz) is required");
  return v;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** time.next: one rule -> one time. */
const timeNextNode: NodeTypeSpec = {
  type: "time.next",
  ui: { icon: "calendar-clock", summary: "{{rule.kind}}" },
  category: "time",
  label: "Next time",
  description:
    "Compute the next time from a rule, in the subject's local time: offset (clamped into the window), window opening, a slot N days later (next / same / first / unused on that day / named), or a same-day retry that respects the window end.",
  ports: [{ id: "out" }],
  fields: [
    { key: "rule", label: "Rule", kind: "json", required: true, help: '{ "kind": "slot", "slot": "next", "dayOffset": 1 }' },
    { key: "base", label: "From", kind: "expression", help: "Defaults to now" },
    { key: "tz", label: "Timezone", kind: "expression", required: true, placeholder: "state.tz" },
    { key: "calendar", label: "Calendar", kind: "expression", placeholder: "settings.calendar" },
    { key: "fromSlot", label: "Previous slot", kind: "expression" },
    { key: "usedSlots", label: "Used slots", kind: "expression", help: "For the slot rule unused: slot ids used on the From day, or slots per local day ({ \"2026-12-01\": [\"S1\"] }, a cadence's state.cadences.<key>.usedSlots)." },
  ],
  async execute(ctx) {
    const tz = requireTz(ctx.config.tz);
    const cal = calendarOf(ctx.config);
    const base = ctx.config.base ? toMs(ctx.config.base) : ctx.services.now();
    if (base === null) throw new Error("Invalid base time");
    const used = ctx.config.usedSlots;
    const res = applyRule(ctx.config.rule as TimeRule, {
      base,
      tz,
      window: cal.window,
      slots: cal.slots,
      fromSlot: (ctx.config.fromSlot as string | null) ?? null,
      ...(used && typeof used === "object" && !Array.isArray(used) ? { usedSlotsByDay: used as Record<string, string[]> } : { usedSlots: (used as string[] | null) ?? [] }),
    });
    const p = localParts(res.at, tz);
    return { kind: "next", output: { at: iso(res.at), slot: res.slot, localDate: p.dateKey, localTime: `${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}` } };
  },
};

// ─── Sequences ───────────────────────────────────────────────────────────────

/**
 * A sequence is an ordered list of items walked by a cursor kept in instance
 * state: follow-up prompts, call retries, escalation targets, anything. Each
 * item may carry a `when` time rule (optionally `from: "start"` to measure
 * from the first attempt instead of the previous one), which turns the
 * sequence into a cadence: "busy: +5m, +10m, +20m, +3h other slot" and
 * "follow-up: day 1, same day other slot, day 2 ..., day 14" are sequences
 * whose items are only timing. Items without `when` have no time.
 */
export type SequenceItem = Record<string, unknown> & {
  /**
   * When this item is due, measured from the previous attempt (or the cycle
   * start with from: "start"). `day` (1-based) puts a slot rule on that day
   * counted from the day of the first attempt, instead of dayOffset from the
   * previous attempt, so a late attempt does not push the days after it.
   */
  when?: TimeRule & { from?: "previous" | "start"; day?: number };
  /** Attempts on this item before the cursor moves on (overrides triesPerItem). */
  tries?: number;
  /** A name for the attempt ("Third Call"), returned as `label` when it is recorded. */
  label?: string;
};

export type Sequence = {
  items: SequenceItem[];
  /** Attempts on each item before the cursor moves on (default 1). */
  triesPerItem?: number;
  /** Hard cap on recorded attempts across all items; reaching it exhausts the sequence. */
  maxTotal?: number;
  /** Max attempts per local day; when spent, the next attempt moves to the next day (timed items with slots only). */
  perDay?: number;
  /** Rule for the first attempt of a new day (default: next slot after the previous day's start slot). */
  newDay?: TimeRule;
  /** What happens after the last item: stop (exhausted port) or start the list over. */
  after?: "exhausted" | "repeat";
  /**
   * When the attempts are enough, whatever item is next: every given condition
   * must hold (counted attempts = total - discounted, local days with an attempt).
   */
  stop?: { total?: number; distinctDays?: number };
};

export type SequenceState = {
  /** Items finished in this cycle (the cursor). */
  index: number;
  /** Attempts recorded on the current item. */
  tries: number;
  /** When the cycle started (the first attempt). */
  startedAt: string | null;
  lastAt: string | null;
  lastSlot: string | null;
  /** Attempts on lastDay. */
  dayCount: number;
  lastDay: string | null;
  /** Slot the current day started in (for day-to-day rotation). */
  dayStartSlot: string | null;
  usedSlotsToday: string[];
  /** Total attempts recorded (streak) and the local days they fell on. */
  total: number;
  days: string[];
  /** Attempts that do not count toward the stop rule. */
  discounted: number;
  /** Local day of the first attempt (items with when.day count from it). */
  firstDay: string | null;
  /** Slots used per local day, for the slot rule "unused". */
  usedSlots: Record<string, string[]>;
};

/** Days of used slots a cursor keeps; a rule never lands before the latest attempt's day. */
const USED_SLOT_DAYS = 14;

export function emptySequenceState(): SequenceState {
  return { index: 0, tries: 0, startedAt: null, lastAt: null, lastSlot: null, dayCount: 0, lastDay: null, dayStartSlot: null, usedSlotsToday: [], total: 0, days: [], discounted: 0, firstDay: null, usedSlots: {} };
}

export type SequenceAction = "record" | "next" | "recordAndNext" | "reset" | "peek";

export type SequenceOutput = {
  state: SequenceState;
  /** The item due next (null when exhausted or reset). */
  item: SequenceItem | null;
  /** Its position in items (0-based). */
  index: number;
  /** Attempt number on that item (1-based). */
  try: number;
  /** When it is due, ISO; null for items without `when`, or when exhausted. */
  at: string | null;
  slot: string | null;
  exhausted: boolean;
  /** Attempt number of the next item in the cycle (1-based). */
  attempt: number;
  total: number;
  distinctDays: number;
  /** Items left including the one due; null for a repeating sequence. */
  remaining: number | null;
  /** Name of the attempt just recorded (its item's label); with next / peek, of the item due. */
  label: string | null;
  /** Attempts that count toward the stop rule: total - discounted. */
  counted: number;
  /** The sequence's stop rule holds. */
  stop: boolean;
};

/** A sequence from config: a Sequence object, or a bare list of items. */
export function toSequence(v: unknown): Sequence {
  if (Array.isArray(v)) return { items: v as SequenceItem[] };
  if (v && typeof v === "object" && Array.isArray((v as Sequence).items)) return v as Sequence;
  throw new Error("sequence must be a list of items or { items: [...] }");
}

/**
 * Pure step logic, exported for tests: record an attempt at `now` and/or
 * compute the item due next. `base` overrides the time a timed item counts from.
 */
export function stepSequence(
  seq: Sequence,
  prev: SequenceState | null,
  action: SequenceAction,
  now: number,
  tz: string,
  cal: CalendarConfig,
  base: number | null = null,
): SequenceOutput {
  const state: SequenceState = prev
    ? { ...emptySequenceState(), ...prev, usedSlotsToday: [...(prev.usedSlotsToday ?? [])], days: [...(prev.days ?? [])], usedSlots: { ...(prev.usedSlots ?? {}) } }
    : emptySequenceState();
  // A cursor saved before firstDay and usedSlots existed: what it knows of them.
  if (prev && !prev.firstDay && state.startedAt) state.firstDay = localParts(Date.parse(state.startedAt), tz).dateKey;
  if (prev && !prev.usedSlots && state.lastDay) state.usedSlots = { [state.lastDay]: [...state.usedSlotsToday] };
  const items = seq.items;
  const triesOf = (i: number) => Math.max(1, Number(items[i % Math.max(1, items.length)]?.tries ?? seq.triesPerItem ?? 1));
  const recording = action === "record" || action === "recordAndNext";
  const labelOf = (item: SequenceItem | null | undefined) => (typeof item?.label === "string" && item.label ? item.label : null);
  let recordedLabel: string | null = null;
  const counted = () => Math.max(0, state.total - (Number(state.discounted) || 0));
  const stopped = () => {
    const checks: boolean[] = [];
    if (seq.stop?.total != null) checks.push(counted() >= Number(seq.stop.total));
    if (seq.stop?.distinctDays != null) checks.push(state.days.length >= Number(seq.stop.distinctDays));
    return checks.length > 0 && checks.every(Boolean);
  };
  const out = (o: Partial<SequenceOutput>): SequenceOutput => ({
    state,
    item: null,
    index: state.index,
    try: state.tries + 1,
    at: null,
    slot: null,
    exhausted: false,
    attempt: state.index + 1,
    total: state.total,
    distinctDays: state.days.length,
    remaining: null,
    label: recording ? recordedLabel : labelOf(o.item),
    counted: counted(),
    stop: stopped(),
    ...o,
  });

  if (action === "reset") {
    const fresh = emptySequenceState();
    return { ...out({}), state: fresh, index: 0, try: 1, attempt: 1, total: 0, distinctDays: 0, counted: 0, stop: false };
  }

  if (recording) {
    const p = localParts(now, tz);
    const slot = cal.slots ? (slotAt(now, tz, cal.slots)?.id ?? null) : null;
    recordedLabel = labelOf(items[seq.after === "repeat" && items.length > 0 ? state.index % items.length : state.index]);
    if (!state.firstDay) state.firstDay = p.dateKey;
    if (slot && !(state.usedSlots[p.dateKey] ?? []).includes(slot)) {
      state.usedSlots[p.dateKey] = [...(state.usedSlots[p.dateKey] ?? []), slot];
      for (const day of Object.keys(state.usedSlots).sort().slice(0, -USED_SLOT_DAYS)) delete state.usedSlots[day];
    }
    if (state.lastDay !== p.dateKey) {
      state.lastDay = p.dateKey;
      state.dayCount = 0;
      state.usedSlotsToday = [];
      state.dayStartSlot = slot;
    }
    state.dayCount += 1;
    if (slot && !state.usedSlotsToday.includes(slot)) state.usedSlotsToday.push(slot);
    if (!state.startedAt) state.startedAt = iso(now);
    state.lastAt = iso(now);
    state.lastSlot = slot;
    state.tries += 1;
    state.total += 1;
    if (state.tries >= triesOf(state.index)) {
      state.index += 1;
      state.tries = 0;
    }
    if (!state.days.includes(p.dateKey)) state.days.push(p.dateKey);
  }

  if (action === "record") return out({});

  const exhausted = () => out({ exhausted: true, index: state.index, remaining: 0 });
  if (seq.maxTotal !== undefined && state.total >= seq.maxTotal) return exhausted();
  let stepIndex = state.index;
  if (stepIndex >= items.length) {
    if (seq.after === "repeat" && items.length > 0) stepIndex = stepIndex % items.length;
    else return exhausted();
  }

  const item = items[stepIndex];
  const remaining = seq.after === "repeat" ? null : items.length - stepIndex;
  const rule = item.when;
  if (!rule) return out({ item, index: stepIndex, remaining });

  const lastMs = state.lastAt ? Date.parse(state.lastAt) : now;
  const fromStart = rule.from === "start" && state.startedAt;
  const baseMs = base ?? (fromStart ? Date.parse(state.startedAt!) : stepIndex === 0 && state.tries === 0 ? now : lastMs);
  const ruleCtx: RuleContext = { base: baseMs, tz, window: cal.window, slots: cal.slots, fromSlot: state.lastSlot, usedSlotsByDay: state.usedSlots };
  // An item anchored on a day of the cadence: day 1 is the day of the first attempt (today when none was made yet).
  const dayNumber = Number(rule.day);
  const itemCtx: RuleContext = Number.isFinite(dayNumber) && dayNumber >= 1 ? { ...ruleCtx, day: addLocalDays(state.firstDay ?? localParts(now, tz).dateKey, Math.floor(dayNumber) - 1) } : ruleCtx;
  let next = applyRule(rule, itemCtx);

  // Never schedule in the past.
  if (next.at < now) next = applyRule(rule, { ...itemCtx, base: now });

  // Daily budget: once today's attempts are spent, or the computed time left
  // today (e.g. the window closed), the next attempt opens a new day in the
  // slot after today's start slot, and the intra-day items restart.
  let index = stepIndex;
  if (seq.perDay && cal.slots && cal.slots.length > 0 && state.lastDay) {
    const today = state.lastDay;
    const spent = state.dayCount >= seq.perDay;
    const leftToday = localParts(next.at, tz).dateKey !== today;
    if (spent || leftToday) {
      const dayRule: TimeRule = seq.newDay ?? { kind: "slot", slot: "next", dayOffset: 1 };
      next = applyRule(dayRule, { ...ruleCtx, base: lastMs, fromSlot: state.dayStartSlot });
      if (localParts(next.at, tz).dateKey === today) {
        next = applyRule({ kind: "slot", slot: "next", dayOffset: 1 }, { ...ruleCtx, base: lastMs, fromSlot: state.dayStartSlot });
      }
      state.index = 0;
      state.tries = 0;
      index = 0;
    }
  }

  return out({ item: items[index], index, try: state.tries + 1, at: iso(next.at), slot: next.slot, attempt: state.index + 1, remaining: seq.after === "repeat" ? null : items.length - index });
}

export const timeNodes: NodeTypeSpec[] = [timeNextNode];
