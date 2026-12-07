import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { db, notifications as notificationsTable } from "./db/index.js";
import type { NotificationRef } from "./protocol.js";
import { serverEvents } from "./server-events.js";

/**
 * The durable notification inbox — one table for anything that has decided "a
 * human should know about this", polymorphic on `source`:
 *
 * - `thread`: the four session events the server also pushes over FCM
 *   (push.ts) — a turn finished or failed, the agent wants permission, the
 *   agent asked a question. Linked by `sessionId`.
 * - `signal`: a signal's Notify step and a person's ask (signals/). Linked by
 *   `ref` (signal, run, node), headed by its own `title`, loud by `level`.
 *
 * A new producer is a new `source` with its own `ref` arm (protocol.ts), never a
 * second inbox: the bell, the page and the Signals tab all read this one, and
 * every write here says so on `/events` (`notifications` hint), so an open
 * inbox moves without a poll.
 *
 * Read/unread is one flag on the server (which the pill's unread count reads),
 * deliberately not a per-device journal: `markRead` is "someone looked at the
 * inbox," and a second device seeing a notice as already-read is the ordinary
 * case, not a privacy leak.
 */

export type ThreadNotificationKind = "permission" | "question" | "turn_finished" | "turn_failed";
export type NotificationKind = ThreadNotificationKind | "signal";
export type NotificationSource = "thread" | "signal";
export type NotificationLevel = "info" | "warn" | "error";

export interface AppNotification {
  id: string;
  kind: NotificationKind;
  source: NotificationSource;
  level: NotificationLevel | null;
  title: string | null;
  sessionId: string | null;
  threadTitle: string | null;
  body: string | null;
  ref: NotificationRef | null;
  data: unknown;
  read: boolean;
  createdAt: number;
}

/** How many notices the newest-first listing returns for `GET /api/notifications`. */
const NOTIFICATIONS_LIMIT = 200;

const row = (r: typeof notificationsTable.$inferSelect): AppNotification => ({
  id: r.id,
  kind: r.kind,
  source: r.source,
  level: r.level ?? null,
  title: r.title ?? null,
  sessionId: r.sessionId,
  threadTitle: r.threadTitle,
  body: r.body,
  ref: r.ref ?? null,
  data: r.data ?? null,
  read: r.read,
  createdAt: r.createdAt,
});

const changed = () => serverEvents.invalidate({ key: "notifications" });

/**
 * Record one thread notification. `session` is the thread's (the "where");
 * `body` is the event's own line, exactly as a push would carry it.
 */
export async function addNotification(
  kind: ThreadNotificationKind,
  session: { id: string; title: string },
  body?: string,
): Promise<void> {
  await db.insert(notificationsTable).values({
    id: randomUUID(),
    kind,
    source: "thread",
    sessionId: session.id,
    threadTitle: session.title,
    body: body || null,
    read: false,
    createdAt: Date.now(),
  });
  changed();
}

/** Record one signal notification: a Notify step's post or a person's ask. */
export async function addSignalNotification(input: {
  ref: Omit<NotificationRef, "source">;
  level: NotificationLevel;
  title: string;
  body?: string;
  data?: unknown;
  at?: number;
}): Promise<AppNotification> {
  const [inserted] = await db
    .insert(notificationsTable)
    .values({
      id: randomUUID(),
      kind: "signal",
      source: "signal",
      level: input.level,
      title: input.title,
      body: input.body || null,
      ref: { source: "signal", ...input.ref },
      data: input.data ?? null,
      read: false,
      createdAt: input.at ?? Date.now(),
    })
    .returning();
  changed();
  return row(inserted!);
}

const sourceIs = (source: NotificationSource | undefined) => (source ? eq(notificationsTable.source, source) : undefined);

/** The newest `limit` notifications, newest first — every source, or one. */
export async function listNotifications(limit: number = NOTIFICATIONS_LIMIT, source?: NotificationSource): Promise<AppNotification[]> {
  return (
    await db
      .select()
      .from(notificationsTable)
      .where(sourceIs(source))
      .orderBy(desc(notificationsTable.createdAt), desc(notificationsTable.id))
      .limit(limit)
  ).map(row);
}

/** How many notifications have not been read — the pill's badge (or one source's). */
export async function unreadNotifications(source?: NotificationSource): Promise<number> {
  return (
    await db
      .select({ n: count() })
      .from(notificationsTable)
      .where(and(eq(notificationsTable.read, false), sourceIs(source)))
  )[0].n;
}

/**
 * Mark notifications read. `null` means every notification (of `source`, when
 * given) — the pill's "Mark all read" and a thread being opened. Otherwise only
 * the given ids are marked, and only if they still exist. An empty array marks
 * nothing (the client never sends one; the distinction guards a round-trip that
 * lost its ids).
 */
export async function markNotificationsRead(ids: readonly string[] | null, source?: NotificationSource): Promise<void> {
  if (ids == null) {
    await db.update(notificationsTable).set({ read: true }).where(and(eq(notificationsTable.read, false), sourceIs(source)));
    changed();
    return;
  }
  if (ids.length === 0) return;
  const result = await db.update(notificationsTable).set({ read: true }).where(inArray(notificationsTable.id, [...ids]));
  if (result.rowCount) changed();
}

/** Delete notifications written strictly before `before` (ms), or everything
    when `before` is omitted (a "clear" action). Returns how many were removed. */
export async function clearNotifications(before?: number, source?: NotificationSource): Promise<number> {
  const where = and(before === undefined ? undefined : lt(notificationsTable.createdAt, before), sourceIs(source));
  const removed = (await db.delete(notificationsTable).where(where)).rowCount ?? 0;
  if (removed) changed();
  return removed;
}

/** The notices one signal run raised (its Notify steps and asks), oldest first —
    what the run page draws as the notifications themselves. */
export async function notificationsOfRun(runId: string): Promise<AppNotification[]> {
  return (
    await db
      .select()
      .from(notificationsTable)
      .where(and(eq(notificationsTable.source, "signal"), sql`${notificationsTable.ref}->>'runId' = ${runId}`))
      .orderBy(asc(notificationsTable.createdAt), asc(notificationsTable.id))
      .limit(200)
  ).map(row);
}

/** A signal's notices go with it (its delete), and a pruned signal's old ones with retention. */
export async function deleteSignalNotifications(filter: { signalId: string } | { before: number }): Promise<number> {
  const where =
    "signalId" in filter
      ? and(eq(notificationsTable.source, "signal"), sql`${notificationsTable.ref}->>'signalId' = ${filter.signalId}`)
      : and(eq(notificationsTable.source, "signal"), lt(notificationsTable.createdAt, filter.before));
  const removed = (await db.delete(notificationsTable).where(where)).rowCount ?? 0;
  if (removed) changed();
  return removed;
}
