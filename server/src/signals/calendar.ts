/**
 * Local-time arithmetic for signals: calling windows, time-of-day slots,
 * rotation, and "N days later in slot X" rules. Pure functions over epoch ms
 * and IANA timezones (Intl), so they run identically in the engine and in
 * simulations with a fake clock.
 */

/** "HH:MM" local time. `end` is exclusive; "24:00" is allowed as an end. */
export type WindowDef = {
  start: string;
  end: string;
  /** ISO weekdays allowed (1 = Monday ... 7 = Sunday). All days when omitted. */
  days?: number[];
};

export type SlotDef = { id: string; start: string; end: string };

export type LocalParts = {
  year: number;
  month: number;
  day: number;
  /** Minutes since local midnight. */
  minutes: number;
  /** ISO weekday, 1 = Monday. */
  weekday: number;
  /** "YYYY-MM-DD" */
  dateKey: string;
};

const MINUTE = 60_000;
const DAY = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(tz, f);
  }
  return f;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function isValidTimezone(tz: string): boolean {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

export function localParts(ms: number, tz: string): LocalParts {
  const parts: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) parts[p.type] = p.value;
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  return {
    year,
    month,
    day,
    minutes,
    weekday: WEEKDAYS[parts.weekday] ?? 1,
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

export function parseHm(hm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hm.trim());
  if (!m) throw new Error(`Invalid time "${hm}", expected HH:MM`);
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  if (minutes < 0 || minutes > 24 * 60) throw new Error(`Invalid time "${hm}"`);
  return minutes;
}

export function minutesToHm(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** Offset of tz from UTC at `ms`, in minutes (Cairo summer = +180). */
function offsetMinutes(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, Math.floor(p.minutes / 60), p.minutes % 60);
  const truncated = Math.floor(ms / MINUTE) * MINUTE;
  return Math.round((asUtc - truncated) / MINUTE);
}

/** Epoch ms of a local wall-clock time. Handles DST by re-checking the offset. */
export function zonedTimeToUtc(dateKey: string, minutes: number, tz: string): number {
  const [y, mo, d] = dateKey.split("-").map(Number);
  const guess = Date.UTC(y, mo - 1, d, 0, 0) + minutes * MINUTE;
  let ms = guess - offsetMinutes(guess, tz) * MINUTE;
  const second = guess - offsetMinutes(ms, tz) * MINUTE;
  if (second !== ms) ms = second;
  return ms;
}

export function addLocalDays(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d) + days * DAY);
  return dt.toISOString().slice(0, 10);
}

function weekdayOf(dateKey: string): number {
  const [y, m, d] = dateKey.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return wd === 0 ? 7 : wd;
}

function dayAllowed(dateKey: string, window: WindowDef): boolean {
  return !window.days || window.days.length === 0 || window.days.includes(weekdayOf(dateKey));
}

export function isInWindow(ms: number, tz: string, window: WindowDef): boolean {
  const p = localParts(ms, tz);
  if (!dayAllowed(p.dateKey, window)) return false;
  return p.minutes >= parseHm(window.start) && p.minutes < parseHm(window.end);
}

/** The time itself when inside the window, otherwise the next window opening. */
export function nextInWindow(ms: number, tz: string, window: WindowDef): number {
  const p = localParts(ms, tz);
  const start = parseHm(window.start);
  const end = parseHm(window.end);
  if (dayAllowed(p.dateKey, window) && p.minutes >= start && p.minutes < end) return ms;
  let day = p.minutes < start && dayAllowed(p.dateKey, window) ? p.dateKey : addLocalDays(p.dateKey, 1);
  for (let i = 0; i < 14 && !dayAllowed(day, window); i++) day = addLocalDays(day, 1);
  return zonedTimeToUtc(day, start, tz);
}

/** Today's window end, or null when `ms` is outside today's window. */
export function windowEndToday(ms: number, tz: string, window: WindowDef): number | null {
  if (!isInWindow(ms, tz, window)) return null;
  return zonedTimeToUtc(localParts(ms, tz).dateKey, parseHm(window.end), tz);
}

export function slotAt(ms: number, tz: string, slots: SlotDef[]): SlotDef | null {
  const minutes = localParts(ms, tz).minutes;
  return slots.find((s) => minutes >= parseHm(s.start) && minutes < parseHm(s.end)) ?? null;
}

export function slotIndex(slots: SlotDef[], id: string | null | undefined): number {
  return id ? slots.findIndex((s) => s.id === id) : -1;
}

/** The slot after `id` in rotation (S1 -> S2 -> S3 -> S1). First slot when unknown. */
export function rotateSlot(slots: SlotDef[], id: string | null | undefined, step = 1): SlotDef {
  const i = slotIndex(slots, id);
  if (i < 0) return slots[0];
  return slots[(((i + step) % slots.length) + slots.length) % slots.length];
}

export function slotStartOn(dateKey: string, slot: SlotDef, tz: string): number {
  return zonedTimeToUtc(dateKey, parseHm(slot.start), tz);
}

export function slotEndOn(dateKey: string, slot: SlotDef, tz: string): number {
  return zonedTimeToUtc(dateKey, parseHm(slot.end), tz);
}

/**
 * The next time `slot` is open at or after `ms`: now when inside it, its start
 * later today, otherwise its start on the next allowed day.
 */
export function nextSlotOccurrence(ms: number, tz: string, slot: SlotDef, window?: WindowDef): number {
  const p = localParts(ms, tz);
  const start = parseHm(slot.start);
  const end = parseHm(slot.end);
  const allowed = (day: string) => !window || dayAllowed(day, window);
  if (allowed(p.dateKey)) {
    if (p.minutes >= start && p.minutes < end) return ms;
    if (p.minutes < start) return zonedTimeToUtc(p.dateKey, start, tz);
  }
  let day = addLocalDays(p.dateKey, 1);
  for (let i = 0; i < 14 && !allowed(day); i++) day = addLocalDays(day, 1);
  return zonedTimeToUtc(day, start, tz);
}

// ─── Rules ───────────────────────────────────────────────────────────────────

/**
 * A declarative "when is next" rule. Every cadence in a signal (retry gaps,
 * schedule table steps, slot rotation, line-drop retries) is one of these, so
 * cadences are configuration, not code.
 */
export type TimeRule =
  /** Offset from the base time, then optionally clamped into the window. */
  | { kind: "offset"; minutes?: number; hours?: number; days?: number; clamp?: "window" | "none" }
  /** Start of the next window opening at or after base. */
  | { kind: "window" }
  /** `dayOffset` local days after base, in a slot chosen by `slot`. */
  | {
      kind: "slot";
      dayOffset?: number;
      /**
       * next: the slot after `fromSlot`; same: `fromSlot`; first: the first
       * slot; unused: a slot not used on the day the rule lands on (the next
       * in rotation when all were); named: `slotId`.
       */
      slot: "next" | "same" | "first" | "unused" | "named";
      slotId?: string;
      /** Allow the slot that is open right now (default: only slots starting later). */
      allowCurrent?: boolean;
    }
  /**
   * Retry the same day: `preferredMinutes` after base, but when less than that
   * remains before the window end, halfway to the end and never sooner than
   * `minMinutes`. After `lateAfter` local time, base + `minMinutes`, even past
   * the window end.
   */
  | { kind: "sameDayRetry"; preferredMinutes: number; minMinutes: number; lateAfter?: string }
  /** The first rule whose time falls on the same local day as base; else the last rule's time. */
  | { kind: "prefer"; rules: TimeRule[] };

export type RuleContext = {
  base: number;
  tz: string;
  window?: WindowDef;
  slots?: SlotDef[];
  /** Slot the previous attempt happened in. */
  fromSlot?: string | null;
  /** Slots already used on the base's local day (for a caller that keeps one day). */
  usedSlots?: string[];
  /** Slots already used per local day ("YYYY-MM-DD"); wins over `usedSlots`. */
  usedSlotsByDay?: Record<string, string[]>;
  /**
   * Local day ("YYYY-MM-DD") a slot rule lands on instead of base day +
   * dayOffset (a cadence item anchored on a day). Once that day is not ahead
   * of the base any more, the rule applies from the base with no day offset.
   */
  day?: string;
};

export type RuleResult = { at: number; slot: string | null };

function slotsOf(ctx: RuleContext): SlotDef[] {
  if (!ctx.slots || ctx.slots.length === 0) throw new Error("This time rule needs slots");
  return ctx.slots;
}

export function applyRule(rule: TimeRule, ctx: RuleContext): RuleResult {
  const { base, tz } = ctx;
  switch (rule.kind) {
    case "offset": {
      let at = base + ((rule.days ?? 0) * 1440 + (rule.hours ?? 0) * 60 + (rule.minutes ?? 0)) * MINUTE;
      if ((rule.clamp ?? "window") === "window" && ctx.window) at = nextInWindow(at, tz, ctx.window);
      return { at, slot: ctx.slots ? (slotAt(at, tz, ctx.slots)?.id ?? null) : null };
    }
    case "window": {
      if (!ctx.window) throw new Error("This time rule needs a window");
      const at = nextInWindow(base, tz, ctx.window);
      return { at, slot: ctx.slots ? (slotAt(at, tz, ctx.slots)?.id ?? null) : null };
    }
    case "slot": {
      const slots = slotsOf(ctx);
      const baseDay = localParts(base, tz).dateKey;
      // The local day the rule lands on: the anchored day, else dayOffset days after the base.
      let day = ctx.day ? ctx.day : addLocalDays(baseDay, rule.dayOffset ?? 0);
      const later = day > baseDay;
      if (!later) day = baseDay;
      for (let i = 0; later && i < 14 && ctx.window && !dayAllowed(day, ctx.window); i++) day = addLocalDays(day, 1);
      let target: SlotDef;
      switch (rule.slot) {
        case "same":
          target = slots[Math.max(0, slotIndex(slots, ctx.fromSlot))];
          break;
        case "first":
          target = slots[0];
          break;
        case "named": {
          const found = slots.find((s) => s.id === rule.slotId);
          if (!found) throw new Error(`Unknown slot "${rule.slotId}"`);
          target = found;
          break;
        }
        case "unused": {
          const used = new Set(ctx.usedSlotsByDay ? (ctx.usedSlotsByDay[day] ?? []) : later ? [] : (ctx.usedSlots ?? []));
          const free = slots.filter((s) => !used.has(s.id));
          // Today: the earliest free slot still ahead. Another day: the earliest free
          // slot that differs from the previous attempt's. All used: the rotation goes on.
          const preferred = later ? free.find((s) => s.id !== ctx.fromSlot) : free.find((s) => slotStartOn(day, s, tz) > base);
          target = preferred ?? free[0] ?? rotateSlot(slots, ctx.fromSlot);
          break;
        }
        default:
          target = rotateSlot(slots, ctx.fromSlot);
      }
      if (later) return { at: slotStartOn(day, target, tz), slot: target.id };
      // Same day: the slot if it is still ahead (or open, when allowed), else
      // the same slot tomorrow.
      const start = slotStartOn(baseDay, target, tz);
      const end = slotEndOn(baseDay, target, tz);
      if (start > base) return { at: start, slot: target.id };
      if (rule.allowCurrent && base < end) return { at: base, slot: target.id };
      return { at: slotStartOn(addLocalDays(baseDay, 1), target, tz), slot: target.id };
    }
    case "prefer": {
      if (!rule.rules?.length) throw new Error("prefer needs at least one rule");
      const baseDay = localParts(base, tz).dateKey;
      let result: RuleResult | null = null;
      for (const r of rule.rules) {
        result = applyRule(r, ctx);
        if (localParts(result.at, tz).dateKey === baseDay) return result;
      }
      return result!;
    }
    case "sameDayRetry": {
      if (!ctx.window) throw new Error("This time rule needs a window");
      const p = localParts(base, tz);
      const endMs = zonedTimeToUtc(p.dateKey, parseHm(ctx.window.end), tz);
      const min = rule.minMinutes * MINUTE;
      if (rule.lateAfter && p.minutes >= parseHm(rule.lateAfter)) {
        return { at: base + min, slot: null };
      }
      const preferred = base + rule.preferredMinutes * MINUTE;
      if (preferred <= endMs) {
        return { at: preferred, slot: ctx.slots ? (slotAt(preferred, tz, ctx.slots)?.id ?? null) : null };
      }
      const halfway = base + Math.max(min, Math.round((endMs - base) / 2 / MINUTE) * MINUTE);
      return { at: halfway, slot: ctx.slots ? (slotAt(halfway, tz, ctx.slots)?.id ?? null) : null };
    }
  }
}

// ─── Periods ─────────────────────────────────────────────────────────────────

export type LocalPeriod = "hour" | "day" | "month";

/**
 * The local hour, day or month `ms` falls in: a key that names it
 * ("2026-12-01T14", "2026-12-01", "2026-12") and when the next one starts.
 */
export function localPeriod(ms: number, tz: string, period: LocalPeriod): { key: string; resetAt: number } {
  const p = localParts(ms, tz);
  const two = (n: number) => String(n).padStart(2, "0");
  if (period === "hour") {
    const hourStart = Math.floor(ms / MINUTE) * MINUTE - (p.minutes % 60) * MINUTE;
    return { key: `${p.dateKey}T${two(Math.floor(p.minutes / 60))}`, resetAt: hourStart + 60 * MINUTE };
  }
  if (period === "month") {
    const next = p.month === 12 ? `${p.year + 1}-01-01` : `${p.year}-${two(p.month + 1)}-01`;
    return { key: p.dateKey.slice(0, 7), resetAt: zonedTimeToUtc(next, 0, tz) };
  }
  return { key: p.dateKey, resetAt: zonedTimeToUtc(addLocalDays(p.dateKey, 1), 0, tz) };
}
