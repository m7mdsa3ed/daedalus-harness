import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { db, threadInbox as threadInboxTable } from "./db/index.js";
import type { InboxEntryKind } from "./db/schema.js";
import { HttpError } from "./http-error.js";
import { addInboxNotification } from "./notifications.js";
import { serverEvents } from "./server-events.js";

/**
 * A thread's inbox: what its agent chose to say while it works, and what a
 * person asked it. The whole feed stays with the thread; only an answer and a
 * blocker also raise a notice in the main inbox (`notifications.ts`, source
 * `inbox`), because those are the two a person is waiting on. Progress there
 * would bury them.
 */

/** What an agent may post. A `question` is the one kind that is a person's. */
export const AGENT_INBOX_KINDS = ["decision", "finding", "milestone", "blocker", "answer"] as const;
export type AgentInboxKind = (typeof AGENT_INBOX_KINDS)[number];

export interface InboxEntry {
  id: string;
  sessionId: string;
  kind: InboxEntryKind;
  text: string;
  /** The entry of the same thread this one answers. */
  replyTo: string | null;
  /** Who posted it, in the harness's words; null is a person at the app. */
  author: string | null;
  createdAt: number;
}

export interface InboxThread {
  id: string;
  title: string;
}

/** How many entries a read returns: the newest, handed back oldest first. */
const FEED_LIMIT = 200;

export async function listInbox(sessionId: string, limit = FEED_LIMIT): Promise<InboxEntry[]> {
  const rows = await db
    .select()
    .from(threadInboxTable)
    .where(eq(threadInboxTable.sessionId, sessionId))
    .orderBy(desc(threadInboxTable.createdAt), desc(threadInboxTable.id))
    .limit(limit);
  return rows.reverse();
}

/**
 * Post one entry. `notify` is the thread's own mute (`threadNotifies`): a muted
 * thread keeps its feed and raises nothing.
 */
export async function postInbox(
  thread: InboxThread,
  input: { kind: InboxEntryKind; text: string; replyTo?: string },
  opts: { author?: string; notify: boolean },
): Promise<InboxEntry> {
  if (input.replyTo !== undefined) {
    const [parent] = await db
      .select({ id: threadInboxTable.id })
      .from(threadInboxTable)
      .where(and(eq(threadInboxTable.id, input.replyTo), eq(threadInboxTable.sessionId, thread.id)))
      .limit(1);
    if (!parent) throw new HttpError(`replyTo names no entry in this thread's inbox: ${input.replyTo}`, 400);
  }
  const entry: InboxEntry = {
    id: randomUUID(),
    sessionId: thread.id,
    kind: input.kind,
    text: input.text,
    replyTo: input.replyTo ?? null,
    author: opts.author ?? null,
    createdAt: Date.now(),
  };
  await db.insert(threadInboxTable).values(entry);
  serverEvents.invalidate({ key: "threadInbox", sessionId: thread.id });
  if (opts.notify && (entry.kind === "answer" || entry.kind === "blocker")) {
    await addInboxNotification(entry.kind, thread, { entryId: entry.id, replyTo: entry.replyTo }, entry.text);
  }
  return entry;
}

/** Take back an entry: a question its agent never received. */
export async function removeInboxEntry(entry: Pick<InboxEntry, "id" | "sessionId">): Promise<void> {
  await db.delete(threadInboxTable).where(and(eq(threadInboxTable.id, entry.id), eq(threadInboxTable.sessionId, entry.sessionId)));
  serverEvents.invalidate({ key: "threadInbox", sessionId: entry.sessionId });
}

/** A question as its agent reads it: the id is what `replyTo` needs. */
export function questionPrompt(entry: Pick<InboxEntry, "id" | "text">): string {
  return `Question from this thread's inbox (id ${entry.id}):

${entry.text}

Answer it with inbox_post, kind "answer" and replyTo "${entry.id}", then carry on with what you were doing. It does not change your task. If you do not have inbox_post, answer here.`;
}
