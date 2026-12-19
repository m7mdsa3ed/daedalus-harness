import { eq } from "drizzle-orm";
import { appSettings, db } from "./db/index.js";

/**
 * How long a retired thread's event log is kept before the retention sweep
 * drops it (`SessionManager.pruneJournals`).
 *
 * The deployment's `sessionJournalRetentionDays` in `data/config.json` is the
 * fallback; a window picked in Settings › Retention is stored here as the one
 * `app_settings` row, so it is user-authored data like the other settings and
 * travels in a backup rather than living in the bootstrap file. The sweep reads
 * it on every run, so a new value applies without a restart.
 */

export const JOURNAL_RETENTION_KEY = "sessionJournalRetentionDays";

/** The stored window in days, or `fallback` when nothing — or nothing a whole
    number of days — has been saved. `-1` is a real value (the sweep is off), not
    "unset"; a hand-edited row is "never picked", not a crash on the sweep. */
export async function readJournalRetentionDays(fallback: number): Promise<number> {
  const row = (await db.select().from(appSettings).where(eq(appSettings.key, JOURNAL_RETENTION_KEY)).limit(1))[0];
  if (!row) return fallback;
  const days = Number(row.value);
  return Number.isInteger(days) && days >= -1 ? days : fallback;
}

/** Store the window: 0 drops a retired thread's archive at the next sweep, a
    positive number keeps it that many days, and `-1` turns the sweep off. */
export async function setJournalRetentionDays(days: number): Promise<number> {
  const value = String(days);
  await db
    .insert(appSettings)
    .values({ key: JOURNAL_RETENTION_KEY, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value } });
  return days;
}
