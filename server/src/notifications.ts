import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { db, notifications as notificationsTable } from "./db/index.js";
import type { NotificationRef, SignalNotificationRef } from "./protocol.js";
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
 * - `report`: one durable row per report key, rewritten in place
 *   (`addOrUpdateReport`), never appended. It carries its document in `data`,
 *   is written read (a dashboard is not something you must answer), and is
 *   exempt from the inbox's clear and the signal retention prune.
 * - `inbox`: an answer or a blocker an agent posted to its thread's own feed
 *   (`thread-inbox.ts`). Linked by `sessionId`; `ref` names the entry.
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
export type NotificationKind = ThreadNotificationKind | "signal" | "report" | "inbox_answer" | "inbox_blocker";
export type NotificationSource = "thread" | "signal" | "report" | "inbox";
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

/** Record an answer or a blocker from a thread's own inbox. */
export async function addInboxNotification(
  kind: "answer" | "blocker",
  session: { id: string; title: string },
  ref: { entryId: string; replyTo: string | null },
  body: string,
): Promise<void> {
  await db.insert(notificationsTable).values({
    id: randomUUID(),
    kind: `inbox_${kind}`,
    source: "inbox",
    level: kind === "blocker" ? "warn" : "info",
    sessionId: session.id,
    threadTitle: session.title,
    body,
    ref: { source: "inbox", ...ref },
    read: false,
    createdAt: Date.now(),
  });
  changed();
}

/** Record one signal notification: a Notify step's post or a person's ask. */
export async function addSignalNotification(input: {
  ref: SignalNotificationRef;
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

/**
 * Write a report's one row: insert it, or rewrite the existing row for the
 * same key in place. The conflict is on the partial unique index
 * `notifications_report_key` (ref->>'reportKey' where source = 'report'), so a
 * signal that fires on a schedule updates one dashboard instead of leaving a
 * stack of snapshots behind.
 *
 * A report is born read: it is a place you visit, not a badge asking for an
 * answer. `id` and `createdAt` stay from the first write so a row keeps its
 * position in every list; the body and document are the newest.
 */
export async function addOrUpdateReport(input: {
  reportKey: string;
  projectId?: string | null;
  title: string;
  body?: string;
  data?: unknown;
  at?: number;
}): Promise<AppNotification> {
  const at = input.at ?? Date.now();
  const ref = { source: "report", reportKey: input.reportKey, projectId: input.projectId ?? null };
  const data = input.data === undefined || input.data === null ? null : JSON.stringify(input.data);
  /* Raw SQL: drizzle's onConflictDoUpdate takes a column target, and this
     index is an expression ((ref->>'reportKey')) with a WHERE clause, so the
     conflict target has to spell both. The predicate must match the partial
     index's own or Postgres will not use it. */
  const result = await db.execute<{
    id: string; kind: NotificationKind; source: NotificationSource; level: NotificationLevel | null;
    title: string | null; session_id: string | null; thread_title: string | null; body: string | null;
    ref: NotificationRef | null; data: unknown; read: boolean; created_at: string;
  }>(sql`
    insert into ${notificationsTable} (id, kind, source, level, title, session_id, thread_title, body, ref, data, read, created_at)
    values (${randomUUID()}, 'report', 'report', null, ${input.title}, null, null, ${input.body || null}, ${JSON.stringify(ref)}::jsonb, ${data}::jsonb, true, ${at})
    on conflict ((ref->>'reportKey')) where source = 'report'
    do update set title = excluded.title, body = excluded.body, data = excluded.data, read = true
    returning id, kind, source, level, title, session_id, thread_title, body, ref, data, read, created_at
  `);
  const saved = result.rows[0]!;
  changed();
  return {
    id: saved.id,
    kind: saved.kind,
    source: saved.source,
    level: saved.level ?? null,
    title: saved.title ?? null,
    sessionId: saved.session_id,
    threadTitle: saved.thread_title,
    body: saved.body,
    ref: saved.ref ?? null,
    data: saved.data ?? null,
    read: saved.read,
    createdAt: Number(saved.created_at),
  };
}

const sourceIs = (source: NotificationSource | undefined) => (source ? eq(notificationsTable.source, source) : undefined);
/** Not a report: what clear and prune both leave alone — a report is state. */
const notReport = ne(notificationsTable.source, "report");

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
    when `before` is omitted (a "clear" action). A report is never cleared:
    it is state, not a notice. Returns how many were removed. */
export async function clearNotifications(before?: number, source?: NotificationSource): Promise<number> {
  const where = and(before === undefined ? undefined : lt(notificationsTable.createdAt, before), sourceIs(source), notReport);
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

/** A signal's notices go with it (its delete), and a pruned signal's old ones with
    retention. The retention arm names `signal` alone, so it never reaches a report. */
export async function deleteSignalNotifications(filter: { signalId: string } | { before: number }): Promise<number> {
  const where =
    "signalId" in filter
      ? and(eq(notificationsTable.source, "signal"), sql`${notificationsTable.ref}->>'signalId' = ${filter.signalId}`)
      : and(eq(notificationsTable.source, "signal"), lt(notificationsTable.createdAt, filter.before));
  const removed = (await db.delete(notificationsTable).where(where)).rowCount ?? 0;
  if (removed) changed();
  return removed;
}
