import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { db, sessions as sessionsTable, threadTags as threadTagsTable } from "./db/index.js";

/**
 * Thread tags: the vocabulary a thread is flagged with — in Trash, from a
 * signal, off GitHub, finished as a ticket — so the list can be filtered by
 * what a thread *is* rather than by one hardcoded column per fact.
 *
 * Two kinds of tag, one table:
 * - **Builtin** rows ship with the server and cannot be deleted. Three of
 *   them (`deleted`, `hidden`, `closed`) are *derived* from the timestamps
 *   the row already carries (`deletedAt`/`hiddenAt`/`closedAt`): the
 *   timestamp stays the truth — it orders Trash, it purges, it hides — and
 *   the tag is how every reader sees it. `done` sits beside them but is a
 *   plain stored tag a person (or the board) puts on.
 * - **Custom** rows are the person's, edited in Settings like model roles.
 *   Each carries a title, a description and an icon name.
 *
 * A thread's assignment is `sessions.tag_ids` (ids, in the order they were
 * put on). The derived builtins are never stored there: `effectiveTagIds`
 * folds the timestamps in at read time, so a thread trashed before tags
 * existed reads `deleted` without a backfill, and restoring it takes the
 * tag away with the same write that clears the timestamp. Deleting a custom
 * tag leaves dangling ids in `tag_ids` on purpose — every reader ignores an
 * id no row answers for, the same bargain model roles make. See
 * docs/thread-tags.md.
 */

/** A tag row as stored — and as it travels on the wire. */
export interface ThreadTag {
  id: string;
  title: string;
  description: string;
  /** The client's icon key for this tag (`lib/thread-tags`); `tag` = generic. */
  icon: string;
  /** Shipped with the server: seeded once, never deletable. */
  builtin: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

/** One tag on the wire. `id` absent mints one (custom tags); builtin ids are
    stable and named, because assignments and the derived set point at them. */
export const ThreadTagInputSchema = z.object({
  id: z.string().min(1).optional(),
  title: z.string().min(1),
  description: z.string().optional().default(""),
  icon: z.string().min(1).optional().default("tag"),
  sortOrder: z.number().int().optional(),
});
export type ThreadTagInput = z.infer<typeof ThreadTagInputSchema>;

/** The builtins a thread's own timestamps already say. `done` is builtin but
    stored, not derived — nothing on the row's clocks says a ticket finished. */
export const DELETED_TAG = "deleted";
export const HIDDEN_TAG = "hidden";
export const CLOSED_TAG = "closed";
export const DONE_TAG = "done";
export const SIGNAL_TAG = "signal";

/** The timestamps a derivation reads. */
export interface TagTimestamps {
  deletedAt: number | null;
  hiddenAt: number | null;
  closedAt: number | null;
}

/** What a thread carries: its stored tags plus the ones its timestamps say,
    stored ones first (the order a person built), derived ones after in
    lifecycle order. A stored copy of a derived id — a thread closed by hand
    before deriving existed, say — is the same tag once, never twice. */
export function effectiveTagIds(tagIds: readonly string[], stamps: TagTimestamps): string[] {
  const out = [...tagIds];
  const add = (id: string) => {
    if (!out.includes(id)) out.push(id);
  };
  if (stamps.deletedAt !== null) add(DELETED_TAG);
  if (stamps.hiddenAt !== null) add(HIDDEN_TAG);
  if (stamps.closedAt !== null) add(CLOSED_TAG);
  return out;
}

/** Whether a thread carries a tag, derived ones included — the one spelling
    every "is it deleted/closed" check beyond the timestamp's own ordering
    questions goes through. */
export function hasTag(tagIds: readonly string[], stamps: TagTimestamps, id: string): boolean {
  return effectiveTagIds(tagIds, stamps).includes(id);
}

const now = () => Date.now();

/** All tags, ordered by sortOrder then creation. */
export async function listThreadTags(): Promise<ThreadTag[]> {
  return await db
    .select()
    .from(threadTagsTable)
    .orderBy(asc(threadTagsTable.sortOrder), asc(threadTagsTable.createdAt));
}

/** Get a single tag by id. */
export async function getThreadTag(id: string): Promise<ThreadTag | undefined> {
  return (await db.select().from(threadTagsTable).where(eq(threadTagsTable.id, id)).limit(1))[0];
}

/** Create a custom tag. Always custom: a builtin is seeded, never minted by a
    caller, so `builtin` is not an input. Returns the row. */
export async function addThreadTag(input: ThreadTagInput): Promise<ThreadTag> {
  const id = input.id ?? randomUUID();
  const t = now();
  const row: ThreadTag = {
    id,
    title: input.title.trim(),
    description: input.description ?? "",
    icon: input.icon ?? "tag",
    builtin: false,
    sortOrder: input.sortOrder ?? 0,
    createdAt: t,
    updatedAt: t,
  };
  await db.insert(threadTagsTable).values(row);
  return row;
}

/** Update a tag's words. A builtin's title/description/icon stay editable —
    they are the person's words for a fact the server keeps — but its id
    never moves: derived tags and stored assignments point at it. */
export async function updateThreadTag(
  id: string,
  input: Partial<ThreadTagInput>,
): Promise<ThreadTag | undefined> {
  const set: Record<string, unknown> = {};
  if (input.title !== undefined) set.title = input.title.trim();
  if (input.description !== undefined) set.description = input.description;
  if (input.icon !== undefined) set.icon = input.icon;
  if (input.sortOrder !== undefined) set.sortOrder = input.sortOrder;
  set.updatedAt = now();
  const changed = ((await db.update(threadTagsTable).set(set).where(eq(threadTagsTable.id, id))).rowCount ?? 0);
  return changed > 0 ? getThreadTag(id) : undefined;
}

/** Delete a custom tag. A builtin refuses: `deleted`/`closed`/`hidden` name
    states the timestamps carry, and the rest are vocabulary the harness
    itself writes (signals tag with `signal`). Assignments naming the tag
    are left dangling on purpose — readers ignore an id no row answers for. */
export async function deleteThreadTag(id: string): Promise<boolean> {
  const row = await getThreadTag(id);
  if (!row || row.builtin) return false;
  return ((await db.delete(threadTagsTable).where(eq(threadTagsTable.id, id))).rowCount ?? 0) > 0;
}

/** The tags a fresh install ships, in declared order. `deleted`, `hidden`
    and `closed` are derived from the row's timestamps; `done` is the
    ticket-finished flag; `signal` is what every thread a signal made
    carries; `github` and `bugsnag` are the sources a signal (or a person)
    tags by origin. */
const DEFAULT_THREAD_TAGS: { id: string; title: string; description: string; icon: string }[] = [
  { id: DELETED_TAG, title: "Deleted", description: "In Trash: the process is stopped and the thread can be restored or deleted forever.", icon: "trash" },
  { id: HIDDEN_TAG, title: "Hidden", description: "Kept out of the default lists. The thread keeps running and stays reachable by link or tab.", icon: "eye-off" },
  { id: CLOSED_TAG, title: "Closed", description: "Finished: the process is stopped and the thread leaves the open lists. Reopen it to run it again.", icon: "archive" },
  { id: DONE_TAG, title: "Done", description: "The work is finished — a ticket thread whose task is complete. Closed threads are done with the running, this one is done with the work.", icon: "check" },
  { id: SIGNAL_TAG, title: "Signal", description: "Made by a signal — an automation started this thread, not a person in the composer.", icon: "zap" },
  { id: "github", title: "GitHub", description: "About a GitHub issue, pull request or push.", icon: "github" },
  { id: "bugsnag", title: "Bugsnag", description: "About a Bugsnag error or event.", icon: "bug" },
];

/** Seed the builtin tags, once per id — and backfill them into an install
    whose vocabulary a person already trimmed by hand. Upsert, not
    insert-if-empty: a builtin deleted by an older build (or never seeded
    because custom tags existed first) comes back, because derived tags
    point at these ids whether a row answers for them or not. A row already
    there keeps the person's words. */
export async function seedDefaultThreadTags(): Promise<void> {
  const t = now();
  for (const [i, tag] of DEFAULT_THREAD_TAGS.entries()) {
    await db
      .insert(threadTagsTable)
      .values({ ...tag, builtin: true, sortOrder: i, createdAt: t, updatedAt: t })
      .onConflictDoNothing({ target: threadTagsTable.id });
  }
}

/** Tag every thread started on a board task when that task completes — the
    board is standalone and must not import the session manager, so this is a
    row-level append (`tag_ids` is JSON): the task's threads gain `done`, and
    a thread already carrying it is untouched. A thread with no live row (a
    task no thread was started on) is simply not matched. Best-effort by
    construction: the caller's completion already committed. */
export async function tagTaskThreadsDone(taskId: string): Promise<void> {
  const rows = await db
    .select({ id: sessionsTable.id, tagIds: sessionsTable.tagIds })
    .from(sessionsTable)
    .where(eq(sessionsTable.taskId, taskId));
  for (const row of rows) {
    if (row.tagIds.includes(DONE_TAG)) continue;
    await db
      .update(sessionsTable)
      .set({ tagIds: [...row.tagIds, DONE_TAG] })
      .where(eq(sessionsTable.id, row.id));
  }
}

/** The source tag a subject type names, when the harness knows one: a
    `github.*` subject is a GitHub thread, a `bugsnag.*` one a Bugsnag
    thread. Anything else — a mail subject, a call — has no builtin source
    tag: the thread still carries `signal`. */
export function sourceTagForSubject(subjectType: string): string | null {
  const leaf = subjectType.split(/[.:\/]/)[0]?.toLowerCase() ?? "";
  if (leaf === "github" || leaf === "gh") return "github";
  if (leaf === "bugsnag") return "bugsnag";
  return null;
}
