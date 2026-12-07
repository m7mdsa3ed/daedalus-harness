import { localParts } from "./calendar.js";

/**
 * Cron schedules for triggers (mawared docs/workflow-engine-v2-plan.md, WS6): five
 * fields, minute hour day-of-month month day-of-week, evaluated in a timezone.
 * Supports *, numbers, lists (1,15), ranges (9-17) and steps (*\/15, 8-18/2).
 * Day-of-week: 0 or 7 is Sunday. When both day fields are restricted, either
 * matching is enough (standard cron).
 */

type Field = { values: Set<number>; any: boolean };

const RANGES: Array<[number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(text: string, [min, max]: [number, number], name: string): Field {
  if (text === "*") return { values: new Set(), any: true };
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part.trim());
    if (!m) throw new Error(`Invalid cron ${name} "${part}"`);
    const step = m[3] ? Number(m[3]) : 1;
    const from = m[1] === "*" ? min : Number(m[1]);
    const to = m[2] ? Number(m[2]) : m[1] === "*" || m[3] ? max : from;
    if (from < min || to > max || from > to || step < 1) throw new Error(`Invalid cron ${name} "${part}" (allowed ${min}-${max})`);
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return { values, any: false };
}

export type CronSpec = { minute: Field; hour: Field; dom: Field; month: Field; dow: Field };

export function parseCron(expr: string): CronSpec {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`A cron expression has 5 fields (minute hour day month weekday), got "${expr}"`);
  const names = ["minute", "hour", "day of month", "month", "day of week"];
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, RANGES[i], names[i]));
  if (dow.values.has(7)) dow.values.add(0);
  return { minute, hour, dom, month, dow };
}

const has = (f: Field, v: number) => f.any || f.values.has(v);

/** Whether the minute containing `ms` matches the spec in `tz`. */
export function cronMatches(spec: CronSpec, ms: number, tz: string): boolean {
  const p = localParts(ms, tz);
  const minute = p.minutes % 60;
  const hour = Math.floor(p.minutes / 60);
  // localParts weekday: 1 = Monday ... 7 = Sunday; cron: 0 = Sunday.
  const dow = p.weekday % 7;
  const dayOk = spec.dom.any && spec.dow.any ? true : spec.dom.any ? has(spec.dow, dow) : spec.dow.any ? has(spec.dom, p.day) : has(spec.dom, p.day) || has(spec.dow, dow);
  return has(spec.minute, minute) && has(spec.hour, hour) && has(spec.month, p.month) && dayOk;
}

/** The first matching minute after `afterMs` (exclusive), within a year; null when none. */
export function nextCronTime(expr: string | CronSpec, afterMs: number, tz: string): number | null {
  const spec = typeof expr === "string" ? parseCron(expr) : expr;
  let t = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const limit = afterMs + 366 * 86_400_000;
  while (t <= limit) {
    if (cronMatches(spec, t, tz)) return t;
    t += 60_000;
  }
  return null;
}

/** A slot fired later than this behind its minute was missed, not merely late (the routine scheduler's LATE_MS). */
export const CRON_LATE_MS = 120_000;
/** The oldest missed slot `catchup: "once"` still runs for (the routine scheduler's CATCHUP_WINDOW_MS). */
export const CRON_CATCHUP_WINDOW_MS = 7 * 24 * 3600_000;

/**
 * Whether a cron trigger is due: a matching minute lies in (lastRunAt, now].
 * `catchup` bounds how far back a missed minute still counts: absent, any
 * (the original behaviour); `once`, within a week; `none`, only an on-time one.
 * Missed minutes past the bound are dropped, and the next one fires as usual.
 */
export function cronDue(expr: string, lastRunAt: number | null, now: number, tz: string, catchup?: "once" | "none"): boolean {
  let from = lastRunAt ?? now - 60_000;
  if (catchup === "once") from = Math.max(from, now - CRON_CATCHUP_WINDOW_MS);
  if (catchup === "none") from = Math.max(from, now - CRON_LATE_MS);
  const next = nextCronTime(expr, from, tz);
  return next !== null && next <= now;
}
