import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  signalEventLog as eventLog,
  signalCounters,
  signalMailbox,
  signalEvents,
  signalInstances,
  signalOutbox,
  signalResourceHolders,
  signalResources,
  signalSchedule,
  signalAsks,
  signals,
  signalVersions,
  type SignalRow,
} from "../db/schema.js";
import { addSignalNotification, deleteSignalNotifications, type AppNotification } from "../notifications.js";
import { waitMatchOf, type RetentionCutoffs, type SaveOptions, type SignalStore } from "./store.js";
import type {
  EngineEvent,
  EventLogRecord,
  Instance,
  MailRecord,
  InstanceContext,
  NotificationInput,
  OutboxRecord,
  ResourceRecord,
  ScheduleCancelFilter,
  ScheduleJob,
  ScheduleStatus,
  AskRecord,
  WaitSpec,
  SignalEventRecord,
  SignalRecord,
  SignalStatus,
} from "./types.js";
import { ExclusiveConflictError, RUNNABLE_STATUSES, STARTING_STATUSES } from "./types.js";
import { readDefinition } from "./types.js";


type InstanceRow = typeof signalInstances.$inferSelect;
type ScheduleRow = typeof signalSchedule.$inferSelect;

function toScheduleJob(r: ScheduleRow): ScheduleJob {
  return {
    id: r.id,
    instanceId: r.instanceId,
    signalId: r.signalId,
    at: r.at,
    action: r.action,
    data: r.data ?? null,
    key: r.key,
    cancelOn: r.cancelOn ?? [],
    source: r.source,
    nodeId: r.nodeId,
    status: r.status,
    createdAt: r.createdAt,
    firedAt: r.firedAt,
    cancelledAt: r.cancelledAt,
    error: r.error,
  };
}

/** SQL condition for a cancel filter (see ScheduleCancelFilter); null matches nothing. */
function cancelFilterWhere(filter: ScheduleCancelFilter) {
  if (filter.all) return sql`true`;
  const parts = [
    filter.id != null ? eq(signalSchedule.id, filter.id) : undefined,
    filter.key != null ? eq(signalSchedule.key, filter.key) : undefined,
    filter.action != null ? eq(signalSchedule.action, filter.action) : undefined,
    filter.event != null ? sql`${signalSchedule.cancelOn} @> ${JSON.stringify([filter.event])}::jsonb` : undefined,
  ].filter((p) => p !== undefined);
  return parts.length ? and(...parts) : null;
}

export function toSignalRecord(row: SignalRow): SignalRecord {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status as SignalStatus,
    settings: row.settings ?? {},
    activeVersionId: row.activeVersionId,
  };
}

function toInstance(row: InstanceRow, slug: string): Instance {
  return {
    id: row.id,
    signalId: row.signalId,
    signalSlug: slug,
    versionId: row.versionId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    status: row.status as Instance["status"],
    currentNode: row.currentNode,
    state: row.state ?? {},
    context: (row.context ?? {}) as InstanceContext,
    wait: (row.wait ?? null) as WaitSpec | null,
    nextRunAt: row.nextRunAt,
    resource: row.resource,
    priority: row.priority,
    queuedAt: row.queuedAt,
    error: row.error,
    parentId: row.parentId,
    parentNodeId: row.parentNodeId,
    exclusive: row.exclusive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    completedAt: row.completedAt,
  };
}

function rowValues(i: Instance) {
  const wait = i.wait;
  const match = waitMatchOf(i);
  return {
    signalId: i.signalId,
    versionId: i.versionId,
    subjectType: i.subjectType,
    subjectId: i.subjectId,
    status: i.status,
    currentNode: i.currentNode,
    state: i.state,
    context: i.context as unknown as Record<string, unknown>,
    wait: wait as unknown as Record<string, unknown> | null,
    waitKind: wait?.kind ?? null,
    waitEvent: match?.event ?? null,
    waitKey: match?.key ?? null,
    nextRunAt: i.nextRunAt,
    resource: i.resource,
    priority: i.priority ?? null,
    queuedAt: i.queuedAt,
    error: i.error,
    parentId: i.parentId,
    parentNodeId: i.parentNodeId,
    exclusive: i.exclusive ?? false,
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
    completedAt: i.completedAt,
  };
}

const ACTIVE = ["running", "waiting"];

type MailRow = typeof signalMailbox.$inferSelect;
const toMail = (r: MailRow): MailRecord => ({ id: r.id, instanceId: r.instanceId, kind: r.kind, hold: r.hold, seen: r.seen, name: r.name, key: r.key, payload: r.payload, at: r.at });
/** Control mail, and event mail whose interrupts and handlers have not run yet (see memoryStore isActionableMail). */
const actionable = sql`(${signalMailbox.kind} <> 'event' or not ${signalMailbox.seen})`;

/** Postgres unique violation on the exclusive-run index. */
function isExclusiveViolation(err: unknown): boolean {
  for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) {
    const pg = e as { code?: string; constraint_name?: string; constraint?: string };
    if (pg.code === "23505" && (pg.constraint_name ?? pg.constraint) === "signal_instances_exclusive_idx") return true;
  }
  return false;
}

/** Production store on the app's Postgres. */
export class PgStore implements SignalStore {
  private slugs = new Map<string, string>();

  private async slugOf(signalId: string): Promise<string> {
    const cached = this.slugs.get(signalId);
    if (cached) return cached;
    const [row] = await db.select({ slug: signals.slug }).from(signals).where(eq(signals.id, signalId)).limit(1);
    const slug = row?.slug ?? String(signalId);
    this.slugs.set(signalId, slug);
    return slug;
  }

  private async hydrate(rows: InstanceRow[]): Promise<Instance[]> {
    return Promise.all(rows.map(async (r) => toInstance(r, await this.slugOf(r.signalId))));
  }

  async getSignal(id: string) {
    const [row] = await db.select().from(signals).where(eq(signals.id, id)).limit(1);
    return row ? toSignalRecord(row) : null;
  }
  async getSignalBySlug(slug: string) {
    const [row] = await db.select().from(signals).where(eq(signals.slug, slug)).limit(1);
    return row ? toSignalRecord(row) : null;
  }
  async getVersion(id: string) {
    const [row] = await db.select().from(signalVersions).where(eq(signalVersions.id, id)).limit(1);
    return row ? { id: row.id, signalId: row.signalId, version: row.version, definition: readDefinition(row.definition), settings: row.settings ?? {} } : null;
  }
  async listRunnableSignals() {
    const rows = await db.select().from(signals).where(inArray(signals.status, [...STARTING_STATUSES])).orderBy(asc(signals.id));
    return rows.map(toSignalRecord);
  }

  async createInstance(i: Instance, lock?: { owner: string; until: number }) {
    try {
      await db.insert(signalInstances).values({ id: i.id, ...rowValues(i), lockedBy: lock?.owner ?? null, lockedUntil: lock?.until ?? null });
    } catch (err) {
      if (isExclusiveViolation(err)) throw new ExclusiveConflictError(i.signalId, i.subjectType, i.subjectId);
      throw err;
    }
  }
  async saveInstance(i: Instance, owner?: string | null, options: SaveOptions = {}) {
    return db.transaction(async (tx) => {
      const rows = await tx
        .update(signalInstances)
        .set(rowValues(i))
        .where(owner ? and(eq(signalInstances.id, i.id), eq(signalInstances.lockedBy, owner)) : eq(signalInstances.id, i.id))
        .returning({ id: signalInstances.id });
      if (rows.length === 0) return false;
      if (options.deleteMail?.length) {
        await tx.delete(signalMailbox).where(and(eq(signalMailbox.instanceId, i.id), inArray(signalMailbox.id, options.deleteMail)));
      }
      if (options.seenMail?.length) {
        await tx.update(signalMailbox).set({ seen: true }).where(and(eq(signalMailbox.instanceId, i.id), inArray(signalMailbox.id, options.seenMail)));
      }
      return true;
    });
  }
  async getInstance(id: string) {
    const [row] = await db.select().from(signalInstances).where(eq(signalInstances.id, id)).limit(1);
    return row ? (await this.hydrate([row]))[0] : null;
  }
  async findActiveBySubject(signalId: string | null, subjectType: string, subjectId: string) {
    const rows = await db
      .select()
      .from(signalInstances)
      .where(
        and(
          eq(signalInstances.subjectType, subjectType),
          eq(signalInstances.subjectId, subjectId),
          inArray(signalInstances.status, ACTIVE),
          signalId === null ? undefined : eq(signalInstances.signalId, signalId),
        ),
      );
    return this.hydrate(rows);
  }
  async dueInstances(now: number, limit: number) {
    const rows = await db
      .select({ i: signalInstances })
      .from(signalInstances)
      .innerJoin(signals, eq(signals.id, signalInstances.signalId))
      .where(
        and(
          eq(signalInstances.status, "waiting"),
          isNotNull(signalInstances.nextRunAt),
          lte(signalInstances.nextRunAt, now),
          inArray(signals.status, [...RUNNABLE_STATUSES]),
        ),
      )
      .orderBy(asc(signalInstances.nextRunAt))
      .limit(limit);
    return this.hydrate(rows.map((r) => r.i));
  }
  async instancesWaitingForEvent(name: string) {
    const rows = await db
      .select()
      .from(signalInstances)
      .where(and(eq(signalInstances.status, "waiting"), eq(signalInstances.waitKind, "event"), eq(signalInstances.waitEvent, name)));
    return this.hydrate(rows);
  }
  async stuckInstances(now: number, limit: number) {
    const rows = await db
      .select({ i: signalInstances })
      .from(signalInstances)
      .innerJoin(signals, eq(signals.id, signalInstances.signalId))
      .where(
        and(
          eq(signalInstances.status, "running"),
          or(isNull(signalInstances.lockedUntil), lte(signalInstances.lockedUntil, now)),
          inArray(signals.status, [...RUNNABLE_STATUSES]),
        ),
      )
      .limit(limit);
    return this.hydrate(rows.map((r) => r.i));
  }
  async activeChildren(parentId: string) {
    const rows = await db
      .select()
      .from(signalInstances)
      .where(and(eq(signalInstances.parentId, parentId), inArray(signalInstances.status, ACTIVE)));
    return this.hydrate(rows);
  }
  async instancesWaitingFor(event: EngineEvent) {
    // Running runs keep the wait they resumed from (lastWait), so events for it reach their inbox.
    const base = and(inArray(signalInstances.status, ACTIVE), eq(signalInstances.waitEvent, event.name));
    let where;
    if (event.instanceId) {
      where = and(base, eq(signalInstances.id, event.instanceId));
    } else {
      const byKey = event.key ? eq(signalInstances.waitKey, event.key) : undefined;
      const bySubject = event.subject
        ? and(sql`${signalInstances.waitKey} is null`, eq(signalInstances.subjectType, event.subject.type), eq(signalInstances.subjectId, String(event.subject.id)))
        : undefined;
      const match = byKey && bySubject ? or(byKey, bySubject) : (byKey ?? bySubject);
      if (!match) return [];
      where = and(base, match);
    }
    return this.hydrate(await db.select().from(signalInstances).where(where));
  }
  async queuedOn(resource: string) {
    const rows = await db
      .select()
      .from(signalInstances)
      .where(and(eq(signalInstances.status, "waiting"), eq(signalInstances.resource, resource)));
    return this.hydrate(rows);
  }
  async resourcesWithQueue() {
    const rows = await db
      .selectDistinct({ resource: signalInstances.resource })
      .from(signalInstances)
      .where(and(eq(signalInstances.status, "waiting"), isNotNull(signalInstances.resource)));
    return rows.map((r) => r.resource!).filter(Boolean);
  }
  async lastEndedAt(signalId: string, subjectType: string, subjectId: string) {
    const [row] = await db
      .select({ at: sql<number | null>`max(${signalInstances.completedAt})` })
      .from(signalInstances)
      .where(
        and(
          eq(signalInstances.signalId, signalId),
          eq(signalInstances.subjectType, subjectType),
          eq(signalInstances.subjectId, subjectId),
          sql`${signalInstances.status} not in ('running', 'waiting')`,
        ),
      );
    return row?.at == null ? null : Number(row.at);
  }
  async listActiveInstances(signalId: string) {
    const rows = await db
      .select()
      .from(signalInstances)
      .where(and(eq(signalInstances.signalId, signalId), inArray(signalInstances.status, ACTIVE)));
    return this.hydrate(rows);
  }

  async putMail(m: MailRecord) {
    const [row] = await db
      .insert(signalMailbox)
      .values({ instanceId: m.instanceId, kind: m.kind ?? "event", hold: m.hold ?? "taken", seen: m.seen ?? false, name: m.name, key: m.key, payload: m.payload ?? null, at: m.at })
      .returning({ id: signalMailbox.id });
    return row.id;
  }
  async listMail(instanceId: string) {
    const rows = await db.select().from(signalMailbox).where(eq(signalMailbox.instanceId, instanceId)).orderBy(asc(signalMailbox.id));
    return rows.map(toMail);
  }
  async deleteMail(instanceId: string, ids: number[]) {
    if (ids.length === 0) return;
    await db.delete(signalMailbox).where(and(eq(signalMailbox.instanceId, instanceId), inArray(signalMailbox.id, ids)));
  }
  async clearMail(instanceId: string) {
    const rows = await db.delete(signalMailbox).where(eq(signalMailbox.instanceId, instanceId)).returning();
    return rows.map(toMail).sort((a, b) => a.id! - b.id!);
  }
  async hasActionableMail(instanceId: string, afterId = 0) {
    const [row] = await db
      .select({ id: signalMailbox.id })
      .from(signalMailbox)
      .where(and(eq(signalMailbox.instanceId, instanceId), sql`${signalMailbox.id} > ${afterId}`, actionable))
      .limit(1);
    return Boolean(row);
  }
  async instancesWithActionableMail(now: number, limit: number) {
    const rows = await db
      .selectDistinct({ id: signalInstances.id })
      .from(signalMailbox)
      .innerJoin(signalInstances, eq(signalInstances.id, signalMailbox.instanceId))
      .innerJoin(signals, eq(signals.id, signalInstances.signalId))
      .where(
        and(
          actionable,
          eq(signalInstances.status, "waiting"),
          or(isNull(signalInstances.lockedUntil), lte(signalInstances.lockedUntil, now)),
          inArray(signals.status, [...RUNNABLE_STATUSES]),
        ),
      )
      .limit(limit);
    return rows.map((r) => r.id);
  }

  async addScheduleJob(job: ScheduleJob) {
    return db.transaction(async (tx) => {
      const replaced =
        job.key === null
          ? []
          : await tx
              .update(signalSchedule)
              .set({ status: "cancelled", cancelledAt: job.createdAt, error: "replaced" })
              .where(and(eq(signalSchedule.instanceId, job.instanceId), eq(signalSchedule.key, job.key), eq(signalSchedule.status, "pending")))
              .returning();
      const [row] = await tx
        .insert(signalSchedule)
        .values({
          id: job.id,
          instanceId: job.instanceId,
          signalId: job.signalId,
          at: job.at,
          action: job.action,
          data: job.data ?? null,
          key: job.key,
          cancelOn: job.cancelOn,
          source: job.source,
          nodeId: job.nodeId,
          status: job.status,
          createdAt: job.createdAt,
        })
        .returning();
      return { job: toScheduleJob(row), replaced: replaced.map(toScheduleJob) };
    });
  }
  async cancelScheduleJobs(instanceId: string, filter: ScheduleCancelFilter, reason: string, now: number) {
    const match = cancelFilterWhere(filter);
    if (!match) return [];
    const rows = await db
      .update(signalSchedule)
      .set({ status: "cancelled", cancelledAt: now, error: reason })
      .where(and(eq(signalSchedule.instanceId, instanceId), eq(signalSchedule.status, "pending"), match))
      .returning();
    return rows.map(toScheduleJob).sort((a, b) => a.at - b.at);
  }
  async nextScheduleJob(instanceId: string, action?: string | null) {
    const [row] = await db
      .select()
      .from(signalSchedule)
      .where(and(eq(signalSchedule.instanceId, instanceId), eq(signalSchedule.status, "pending"), action ? eq(signalSchedule.action, action) : undefined))
      .orderBy(asc(signalSchedule.at), asc(signalSchedule.createdAt))
      .limit(1);
    return row ? toScheduleJob(row) : null;
  }
  async listScheduleJobs(instanceId: string) {
    const rows = await db.select().from(signalSchedule).where(eq(signalSchedule.instanceId, instanceId)).orderBy(asc(signalSchedule.at), asc(signalSchedule.createdAt));
    return rows.map(toScheduleJob);
  }
  async getScheduleJob(id: string) {
    const [row] = await db.select().from(signalSchedule).where(eq(signalSchedule.id, id)).limit(1);
    return row ? toScheduleJob(row) : null;
  }
  async completeScheduleJob(id: string, now: number) {
    const [row] = await db
      .update(signalSchedule)
      .set({ status: "done", firedAt: now })
      .where(and(eq(signalSchedule.id, id), eq(signalSchedule.status, "pending")))
      .returning();
    return row ? toScheduleJob(row) : null;
  }
  async failScheduleJob(id: string, error: string) {
    await db.update(signalSchedule).set({ status: "failed", error }).where(eq(signalSchedule.id, id));
  }
  async setScheduleJobStatus(id: string, status: ScheduleStatus, error: string | null, now: number) {
    await db
      .update(signalSchedule)
      .set({ status, error, ...(status === "cancelled" ? { cancelledAt: now } : {}) })
      .where(eq(signalSchedule.id, id));
  }
  async claimDueScheduleJobs(now: number, limit: number) {
    // Lock the due rows (skipping rows another poller holds), then mark them
    // in the same statement, so each job is claimed once even with two pollers.
    const rows = await db.execute<{ id: string }>(sql`
      with due as (
        select id from signal_schedule
        where status = 'pending' and at <= ${now}
        order by at
        limit ${limit}
        for update skip locked
      )
      update signal_schedule s set status = 'done', fired_at = ${now}
      from due where s.id = due.id
      returning s.id`);
    const ids = rows.rows.map((r) => r.id);
    if (ids.length === 0) return [];
    const jobs = await db.select().from(signalSchedule).where(inArray(signalSchedule.id, ids));
    return jobs.map(toScheduleJob).sort((a, b) => a.at - b.at);
  }

  async tryLock(id: string, owner: string, until: number, now: number) {
    // Exclusive: an unexpired lease blocks everyone, its own worker included.
    const rows = await db
      .update(signalInstances)
      .set({ lockedBy: owner, lockedUntil: until })
      .where(and(eq(signalInstances.id, id), or(isNull(signalInstances.lockedUntil), lte(signalInstances.lockedUntil, now))))
      .returning({ id: signalInstances.id });
    return rows.length > 0;
  }
  async isLeased(id: string, now: number) {
    const [row] = await db.select({ until: signalInstances.lockedUntil }).from(signalInstances).where(eq(signalInstances.id, id)).limit(1);
    return row?.until != null && row.until > now;
  }
  async renewLock(id: string, owner: string, until: number) {
    const rows = await db
      .update(signalInstances)
      .set({ lockedUntil: until })
      .where(and(eq(signalInstances.id, id), eq(signalInstances.lockedBy, owner)))
      .returning({ id: signalInstances.id });
    return rows.length > 0;
  }
  async unlock(id: string, owner: string) {
    await db
      .update(signalInstances)
      .set({ lockedBy: null, lockedUntil: null })
      .where(and(eq(signalInstances.id, id), eq(signalInstances.lockedBy, owner)));
  }

  async appendEvent(e: SignalEventRecord) {
    await db.insert(signalEvents).values({ instanceId: e.instanceId, signalId: e.signalId, nodeId: e.nodeId, type: e.type, data: e.data ?? null, at: e.at });
  }

  async logEvent(e: EventLogRecord) {
    await db.insert(eventLog).values({ ...e, payload: e.payload ?? null });
  }

  async getResource(name: string): Promise<ResourceRecord> {
    const [row] = await db.select().from(signalResources).where(eq(signalResources.name, name)).limit(1);
    return row ? { name: row.name, capacity: row.capacity, paused: row.paused, description: row.description } : { name, capacity: 1, paused: false };
  }
  async holders(resource: string) {
    const rows = await db.select({ id: signalResourceHolders.instanceId }).from(signalResourceHolders).where(eq(signalResourceHolders.resource, resource));
    return rows.map((r) => r.id);
  }
  async acquire(resource: string, instanceId: string, now: number) {
    // Capacity check and insert in one transaction, serialised per resource.
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`signal-resource:${resource}`}))`);
      const held = await tx.select({ id: signalResourceHolders.instanceId }).from(signalResourceHolders).where(eq(signalResourceHolders.resource, resource));
      if (held.some((h) => h.id === instanceId)) return true;
      const [res] = await tx.select().from(signalResources).where(eq(signalResources.name, resource)).limit(1);
      const capacity = res?.capacity ?? 1;
      if (held.length >= capacity) return false;
      await tx.insert(signalResourceHolders).values({ resource, instanceId, acquiredAt: now });
      return true;
    });
  }
  async release(resource: string, instanceId: string) {
    const rows = await db
      .delete(signalResourceHolders)
      .where(and(eq(signalResourceHolders.resource, resource), eq(signalResourceHolders.instanceId, instanceId)))
      .returning({ id: signalResourceHolders.instanceId });
    return rows.length > 0;
  }
  async setResourcePaused(resource: string, paused: boolean) {
    await db
      .insert(signalResources)
      .values({ name: resource, capacity: 1, paused })
      .onConflictDoUpdate({ target: signalResources.name, set: { paused } });
  }
  async heldBy(instanceId: string) {
    const rows = await db.select({ r: signalResourceHolders.resource }).from(signalResourceHolders).where(eq(signalResourceHolders.instanceId, instanceId));
    return rows.map((r) => r.r);
  }

  async getCounters(keys: string[]) {
    if (keys.length === 0) return {};
    const rows = await db.select().from(signalCounters).where(inArray(signalCounters.key, keys));
    const map = Object.fromEntries(keys.map((k) => [k, 0]));
    for (const r of rows) map[r.key] = r.value;
    return map;
  }
  async incrementCounter(key: string, by: number, now: number) {
    const [row] = await db
      .insert(signalCounters)
      .values({ key, value: by, updatedAt: now })
      .onConflictDoUpdate({ target: signalCounters.key, set: { value: sql`${signalCounters.value} + ${by}`, updatedAt: now } })
      .returning({ value: signalCounters.value });
    return row.value;
  }

  async getOutbox(key: string): Promise<OutboxRecord | null> {
    const [row] = await db.select().from(signalOutbox).where(eq(signalOutbox.key, key)).limit(1);
    return row ? { key: row.key, status: row.status, result: row.result } : null;
  }
  async putOutbox(key: string, instanceId: string, status: OutboxRecord["status"], result: unknown, now: number) {
    await db
      .insert(signalOutbox)
      .values({ key, instanceId, status, result: result ?? null, updatedAt: now })
      .onConflictDoUpdate({ target: signalOutbox.key, set: { status, result: result ?? null, updatedAt: now } });
  }

  async createAsk(a: AskRecord) {
    await db.insert(signalAsks).values({ ...a, data: a.data ?? null, values: a.values ?? null });
  }
  async getAsk(id: string) {
    const [row] = await db.select().from(signalAsks).where(eq(signalAsks.id, id)).limit(1);
    return row ? (row as AskRecord) : null;
  }
  async answerAsk(id: string, outcome: string, values: unknown, by: string | null, now: number) {
    const [row] = await db
      .update(signalAsks)
      .set({ status: "done", outcome, values: values ?? null, completedBy: by, completedAt: now })
      .where(and(eq(signalAsks.id, id), eq(signalAsks.status, "open")))
      .returning();
    return row ? (row as AskRecord) : null;
  }
  async cancelAsks(instanceId: string, now: number) {
    const rows = await db
      .update(signalAsks)
      .set({ status: "cancelled", completedAt: now })
      .where(and(eq(signalAsks.instanceId, instanceId), eq(signalAsks.status, "open")))
      .returning({ id: signalAsks.id });
    return rows.length;
  }
  async incrementCounterIfBelow(key: string, by: number, max: number, now: number) {
    // One statement: insert at `by`, or add only while the result stays within max.
    const rows = await db.execute<{ value: number }>(sql`
      insert into signal_counters (key, value, updated_at) values (${key}, ${by}, ${now})
      on conflict (key) do update set value = signal_counters.value + ${by}, updated_at = ${now}
        where signal_counters.value + ${by} <= ${max}
      returning value`);
    const value = rows.rows[0]?.value;
    if (value === undefined || Number(value) > max) return null;
    return Number(value);
  }
  async setCounter(key: string, value: number, now: number) {
    await db
      .insert(signalCounters)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({ target: signalCounters.key, set: { value, updatedAt: now } });
    return value;
  }

  async prune(cutoffs: RetentionCutoffs) {
    // Signal notices live in the shared inbox; their retention is still the engine's.
    const notifications = await deleteSignalNotifications({ before: cutoffs.notifications });
    const out = await this.pruneEngine(cutoffs);
    return { ...out, notifications };
  }

  private async pruneEngine(cutoffs: RetentionCutoffs) {
    return db.transaction(async (tx) => {
      const ended = await tx
        .select({ id: signalInstances.id })
        .from(signalInstances)
        .where(and(sql`${signalInstances.status} not in ('running', 'waiting')`, isNotNull(signalInstances.completedAt), sql`${signalInstances.completedAt} < ${cutoffs.endedRuns}`));
      const ids = ended.map((r) => r.id);
      const out: Record<string, number> = { instances: ids.length };
      if (ids.length > 0) {
        const count = async (q: Promise<unknown[]>) => (await q).length;
        out.events = await count(tx.delete(signalEvents).where(inArray(signalEvents.instanceId, ids)).returning({ id: signalEvents.instanceId }));
        out.mail = await count(tx.delete(signalMailbox).where(inArray(signalMailbox.instanceId, ids)).returning({ id: signalMailbox.id }));
        out.outbox = await count(tx.delete(signalOutbox).where(inArray(signalOutbox.instanceId, ids)).returning({ id: signalOutbox.key }));
        out.asks = await count(tx.delete(signalAsks).where(inArray(signalAsks.instanceId, ids)).returning({ id: signalAsks.id }));
        // signal_schedule rows go with their instance (on delete cascade).
        await tx.delete(signalInstances).where(inArray(signalInstances.id, ids));
      }
      out.eventLog = (await tx.delete(eventLog).where(sql`${eventLog.at} < ${cutoffs.eventLog}`).returning({ at: eventLog.at })).length;
      out.counters = (await tx.delete(signalCounters).where(sql`${signalCounters.updatedAt} < ${cutoffs.counters}`).returning({ key: signalCounters.key })).length;
      return out;
    });
  }

  /**
   * A signal's notice goes into the one inbox (notifications.ts, source
   * `signal`), linked to its run and step. A run with no signal (an engine
   * notice raised outside one) still lands, linked to nothing it cannot name.
   */
  async notify(input: NotificationInput, now: number) {
    const signal = input.signalId ? await this.getSignal(input.signalId) : null;
    const data = input.data && typeof input.data === "object" ? (input.data as { askId?: unknown }) : null;
    const notice = await addSignalNotification({
      ref: {
        signalId: input.signalId ?? "",
        signalName: signal?.name ?? null,
        runId: input.instanceId,
        nodeId: input.nodeId ?? null,
        ...(typeof data?.askId === "string" ? { askId: data.askId } : {}),
        ...(input.dryRun ? { dryRun: true } : {}),
      },
      level: input.level,
      title: input.title,
      body: input.body,
      data: input.data,
      at: now,
    });
    const fullScreen = input.fullScreen === true;
    this.onNotified?.(notice, { push: input.push === true || fullScreen, fullScreen });
  }

  /** Told after every signal notice lands — the server's push (index.ts). `push`: the step asked for one whatever the level. `fullScreen`: and for the phone's whole screen. */
  onNotified: ((notice: AppNotification, options: { push: boolean; fullScreen: boolean }) => void) | null = null;
}
