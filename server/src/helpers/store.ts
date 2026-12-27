/*
 * Helper conversations in Postgres: one row per conversation, one per message.
 *
 * Retention: a scope keeps its 50 newest conversations per helper, and a
 * conversation older than 30 days goes — unless a person followed it up, which
 * is what says somebody meant to keep it. A signal's conversations go with the
 * signal (`ON DELETE CASCADE`). Pruning runs after each new conversation, for
 * that helper and scope only, and once at boot for the 30-day rule.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, lt, notInArray, sql } from "drizzle-orm";
import { db, helperMessages, helperSessions } from "../db/index.js";
import type { UIMessage } from "../ai.js";
import type { HelperOverrides, HelperScope } from "./types.js";

export const HELPER_RETENTION = { perScope: 50, maxAgeMs: 30 * 24 * 60 * 60 * 1000 };

export type HelperSessionRow = typeof helperSessions.$inferSelect;

export async function createHelperSession(input: HelperScope & { helper: string; profileId: string; model: string; title?: string; overrides?: HelperOverrides }): Promise<HelperSessionRow> {
  const now = Date.now();
  const [row] = await db
    .insert(helperSessions)
    .values({
      id: randomUUID(),
      helper: input.helper,
      scope: input.scope,
      signalId: input.signalId ?? null,
      profileId: input.profileId,
      model: input.model,
      title: (input.title ?? "").slice(0, 200),
      overrides: input.overrides ?? {},
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  void pruneScope(input.helper, input.scope).catch((err) => console.error("[helpers] prune failed", err));
  return row!;
}

export async function getHelperSession(id: string): Promise<HelperSessionRow | null> {
  const [row] = await db.select().from(helperSessions).where(eq(helperSessions.id, id)).limit(1);
  return row ?? null;
}

/** A conversation as a picker lists it: the row, how many messages it holds,
    and its opening words (the first user message's first text part). */
export type HelperSessionSummary = HelperSessionRow & { messageCount: number; preview: string };

export async function listHelperSessions(helper: string, scope: string, limit = 20): Promise<HelperSessionSummary[]> {
  const rows = await db
    .select({
      session: helperSessions,
      messageCount: sql<number>`(SELECT COUNT(*)::int FROM ${helperMessages} m WHERE m.session_id = ${helperSessions.id})`,
      firstParts: sql<unknown[] | null>`(SELECT m.parts FROM ${helperMessages} m WHERE m.session_id = ${helperSessions.id} AND m.role = 'user' ORDER BY m.seq LIMIT 1)`,
    })
    .from(helperSessions)
    .where(and(eq(helperSessions.helper, helper), eq(helperSessions.scope, scope)))
    .orderBy(desc(helperSessions.updatedAt))
    .limit(limit);
  return rows.map(({ session, messageCount, firstParts }) => ({ ...session, messageCount: Number(messageCount) || 0, preview: previewOf(firstParts) }));
}

function previewOf(parts: unknown[] | null): string {
  for (const part of parts ?? []) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text.trim()) return text.trim().replace(/\s+/g, " ").slice(0, 160);
    }
  }
  return "";
}

export async function deleteHelperSession(id: string): Promise<boolean> {
  const rows = await db.delete(helperSessions).where(eq(helperSessions.id, id)).returning({ id: helperSessions.id });
  return rows.length > 0;
}

export async function loadHelperMessages(sessionId: string): Promise<UIMessage[]> {
  const rows = await db.select().from(helperMessages).where(eq(helperMessages.sessionId, sessionId)).orderBy(asc(helperMessages.seq));
  return rows.map((r) => ({ id: r.id, role: r.role, parts: r.parts, ...(r.metadata ? { metadata: r.metadata } : {}) }) as UIMessage);
}

/** Append one message at the next seq. A user message after the first marks the conversation followed up. */
export async function appendHelperMessage(sessionId: string, message: UIMessage): Promise<void> {
  const role = message.role === "assistant" ? "assistant" : "user";
  const now = Date.now();
  await db.insert(helperMessages).values({
    sessionId,
    seq: sql`(SELECT COALESCE(MAX(${helperMessages.seq}), -1) + 1 FROM ${helperMessages} WHERE ${helperMessages.sessionId} = ${sessionId})`,
    id: message.id,
    role,
    parts: message.parts as unknown[],
    metadata: (message.metadata as Record<string, unknown> | undefined) ?? null,
    createdAt: now,
  });
  const followUp =
    role === "user"
      ? sql`${helperSessions.followedUp} OR EXISTS (SELECT 1 FROM ${helperMessages} WHERE ${helperMessages.sessionId} = ${sessionId} AND ${helperMessages.role} = 'assistant')`
      : sql`${helperSessions.followedUp}`;
  await db.update(helperSessions).set({ updatedAt: now, followedUp: followUp }).where(eq(helperSessions.id, sessionId));
}

/** A turn started: the run that streams it, and the pair that answers it. */
export async function setActiveRun(sessionId: string, runId: string, pair: { profileId: string; model: string }): Promise<void> {
  await db.update(helperSessions).set({ activeRunId: runId, ...pair }).where(eq(helperSessions.id, sessionId));
}

/** Clear only if it is still this run: a newer turn owns the column otherwise. */
export async function clearActiveRun(sessionId: string, runId: string): Promise<void> {
  await db.update(helperSessions).set({ activeRunId: null }).where(and(eq(helperSessions.id, sessionId), eq(helperSessions.activeRunId, runId)));
}

/** Keep the newest `perScope` of this helper's conversations in this scope; followed-up ones are never counted out. */
async function pruneScope(helper: string, scope: string): Promise<void> {
  const keep = db
    .select({ id: helperSessions.id })
    .from(helperSessions)
    .where(and(eq(helperSessions.helper, helper), eq(helperSessions.scope, scope)))
    .orderBy(desc(helperSessions.updatedAt))
    .limit(HELPER_RETENTION.perScope);
  await db
    .delete(helperSessions)
    .where(and(eq(helperSessions.helper, helper), eq(helperSessions.scope, scope), eq(helperSessions.followedUp, false), notInArray(helperSessions.id, keep)));
}

/** The age rule, install-wide; also forgets any `active_run_id` a restart orphaned (runs live in memory). */
export async function pruneHelperSessions(): Promise<void> {
  const cutoff = Date.now() - HELPER_RETENTION.maxAgeMs;
  await db.delete(helperSessions).where(and(eq(helperSessions.followedUp, false), lt(helperSessions.updatedAt, cutoff)));
  await db.update(helperSessions).set({ activeRunId: null }).where(sql`${helperSessions.activeRunId} IS NOT NULL`);
}
