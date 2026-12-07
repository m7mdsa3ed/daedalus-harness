import { isActionableMail, waitMatchOf, type RetentionCutoffs, type SaveOptions, type SignalStore } from "./store.js";
import type {
  EngineEvent,
  EventLogRecord,
  Instance,
  MailRecord,
  NotificationInput,
  OutboxRecord,
  ScheduleCancelFilter,
  ScheduleJob,
  ScheduleStatus,
  ResourceRecord,
  AskRecord,
  SignalEventRecord,
  SignalRecord,
  SignalVersionRecord,
} from "./types.js";
import { ExclusiveConflictError, isRunnableStatus, isStartingStatus } from "./types.js";
import { readDefinition } from "./types.js";

const ACTIVE = new Set(["running", "waiting"]);



function clone<T>(v: T): T {
  return structuredClone(v);
}

export function matchesCancelFilter(job: ScheduleJob, filter: ScheduleCancelFilter): boolean {
  if (filter.all) return true;
  const checks: boolean[] = [];
  if (filter.id != null) checks.push(job.id === filter.id);
  if (filter.key != null) checks.push(job.key === filter.key);
  if (filter.action != null) checks.push(job.action === filter.action);
  if (filter.event != null) checks.push(job.cancelOn.includes(filter.event));
  return checks.length > 0 && checks.every(Boolean);
}

const byAt = (a: ScheduleJob, b: ScheduleJob) => a.at - b.at || a.createdAt - b.createdAt;

/** In-memory store for simulations and tests. Not shared across processes. */
export class MemoryStore implements SignalStore {
  signals = new Map<string, SignalRecord>();
  versions = new Map<string, SignalVersionRecord>();
  instances = new Map<string, Instance>();
  events: SignalEventRecord[] = [];
  eventLog: EventLogRecord[] = [];
  resources = new Map<string, ResourceRecord>();
  holdersMap = new Map<string, Map<string, number>>();
  counters = new Map<string, number>();
  outbox = new Map<string, OutboxRecord>();
  notifications: Array<NotificationInput & { at: number }> = [];
  mail: MailRecord[] = [];
  schedule: ScheduleJob[] = [];
  private mailId = 0;
  private locks = new Map<string, { owner: string; until: number }>();

  /** Add a signal and its active version; the version's settings default to the signal's. */
  addSignal(signal: SignalRecord, version: Omit<SignalVersionRecord, "settings"> & { settings?: Record<string, unknown> }): void {
    this.signals.set(signal.id, clone(signal));
    this.versions.set(version.id, clone({ ...version, settings: version.settings ?? signal.settings }));
  }

  setResource(resource: ResourceRecord): void {
    this.resources.set(resource.name, { ...resource });
  }

  async getSignal(id: string) {
    return clone(this.signals.get(id) ?? null);
  }
  async getSignalBySlug(slug: string) {
    return clone([...this.signals.values()].find((w) => w.slug === slug) ?? null);
  }
  async getVersion(id: string) {
    const v = this.versions.get(id);
    if (!v) return null;
    return clone({ ...v, definition: readDefinition(v.definition) });
  }
  async listRunnableSignals() {
    return [...this.signals.values()]
      .filter((w) => isStartingStatus(w.status))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(clone);
  }

  async createInstance(instance: Instance, lock?: { owner: string; until: number }) {
    if (instance.exclusive) {
      const clash = [...this.instances.values()].some(
        (i) => i.exclusive && ACTIVE.has(i.status) && i.signalId === instance.signalId && i.subjectType === instance.subjectType && i.subjectId === instance.subjectId,
      );
      if (clash) throw new ExclusiveConflictError(instance.signalId, instance.subjectType, instance.subjectId);
    }
    this.instances.set(instance.id, clone(instance));
    if (lock) this.locks.set(instance.id, { owner: lock.owner, until: lock.until });
  }
  async saveInstance(instance: Instance, owner?: string | null, options: SaveOptions = {}) {
    if (owner && this.locks.get(instance.id)?.owner !== owner) return false;
    this.instances.set(instance.id, clone(instance));
    if (options.deleteMail?.length) await this.deleteMail(instance.id, options.deleteMail);
    for (const m of this.mail) if (options.seenMail?.includes(m.id!)) m.seen = true;
    return true;
  }
  async getInstance(id: string) {
    return clone(this.instances.get(id) ?? null);
  }
  async findActiveBySubject(signalId: string | null, subjectType: string, subjectId: string) {
    return [...this.instances.values()]
      .filter(
        (i) =>
          ACTIVE.has(i.status) &&
          (signalId === null || i.signalId === signalId) &&
          i.subjectType === subjectType &&
          i.subjectId === subjectId,
      )
      .map(clone);
  }
  async lastEndedAt(signalId: string, subjectType: string, subjectId: string) {
    const ends = [...this.instances.values()]
      .filter((i) => !ACTIVE.has(i.status) && i.signalId === signalId && i.subjectType === subjectType && i.subjectId === subjectId && i.completedAt !== null)
      .map((i) => i.completedAt as number);
    return ends.length ? Math.max(...ends) : null;
  }
  async dueInstances(now: number, limit: number) {
    return [...this.instances.values()]
      .filter((i) => i.status === "waiting" && i.nextRunAt !== null && i.nextRunAt <= now && isRunnableStatus(this.signals.get(i.signalId)?.status ?? ""))
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0))
      .slice(0, limit)
      .map(clone);
  }
  async instancesWaitingForEvent(name: string) {
    return [...this.instances.values()].filter((i) => i.status === "waiting" && i.wait?.kind === "event" && i.wait.event === name).map(clone);
  }
  async stuckInstances(now: number, limit: number) {
    return [...this.instances.values()]
      .filter((i) => i.status === "running" && !((this.locks.get(i.id)?.until ?? 0) > now) && isRunnableStatus(this.signals.get(i.signalId)?.status ?? ""))
      .slice(0, limit)
      .map(clone);
  }
  async activeChildren(parentId: string) {
    return [...this.instances.values()].filter((i) => i.parentId === parentId && ACTIVE.has(i.status)).map(clone);
  }
  async instancesWaitingFor(event: EngineEvent) {
    return [...this.instances.values()]
      .filter((i) => {
        const w = waitMatchOf(i);
        if (!w || w.event !== event.name) return false;
        if (event.instanceId) return i.id === event.instanceId;
        if (w.key) return w.key === (event.key ?? null);
        return !!event.subject && event.subject.type === i.subjectType && event.subject.id === i.subjectId;
      })
      .map(clone);
  }
  async queuedOn(resource: string) {
    return [...this.instances.values()].filter((i) => i.status === "waiting" && i.resource === resource).map(clone);
  }
  async resourcesWithQueue() {
    return [...new Set([...this.instances.values()].filter((i) => i.status === "waiting" && i.resource).map((i) => i.resource!))];
  }
  async listActiveInstances(signalId: string) {
    return [...this.instances.values()].filter((i) => i.signalId === signalId && ACTIVE.has(i.status)).map(clone);
  }

  async putMail(mail: MailRecord) {
    const id = ++this.mailId;
    this.mail.push({ kind: "event", hold: "taken", seen: false, ...clone(mail), id });
    return id;
  }
  async listMail(instanceId: string) {
    return this.mail.filter((m) => m.instanceId === instanceId).map(clone);
  }
  async deleteMail(instanceId: string, ids: number[]) {
    this.mail = this.mail.filter((m) => !(m.instanceId === instanceId && ids.includes(m.id!)));
  }
  async clearMail(instanceId: string) {
    const gone = this.mail.filter((m) => m.instanceId === instanceId);
    this.mail = this.mail.filter((m) => m.instanceId !== instanceId);
    return gone.map(clone);
  }
  async hasActionableMail(instanceId: string, afterId = 0) {
    return this.mail.some((m) => m.instanceId === instanceId && m.id! > afterId && isActionableMail(m));
  }
  async instancesWithActionableMail(now: number, limit: number) {
    const ids = new Set<string>();
    for (const m of this.mail) {
      if (ids.size >= limit) break;
      if (!isActionableMail(m)) continue;
      const i = this.instances.get(m.instanceId);
      if (!i || i.status !== "waiting" || (this.locks.get(i.id)?.until ?? 0) > now) continue;
      if (!isRunnableStatus(this.signals.get(i.signalId)?.status ?? "")) continue;
      ids.add(i.id);
    }
    return [...ids];
  }

  async addScheduleJob(job: ScheduleJob) {
    const replaced = job.key === null ? [] : await this.cancelScheduleJobs(job.instanceId, { key: job.key }, "replaced", job.createdAt);
    this.schedule.push(clone(job));
    return { job: clone(job), replaced };
  }
  async cancelScheduleJobs(instanceId: string, filter: ScheduleCancelFilter, reason: string, now: number) {
    const hit = this.schedule.filter((j) => j.instanceId === instanceId && j.status === "pending" && matchesCancelFilter(j, filter));
    for (const j of hit) Object.assign(j, { status: "cancelled", cancelledAt: now, error: reason });
    return hit.sort(byAt).map(clone);
  }
  async nextScheduleJob(instanceId: string, action?: string | null) {
    const pending = this.schedule.filter((j) => j.instanceId === instanceId && j.status === "pending" && (!action || j.action === action)).sort(byAt);
    return clone(pending[0] ?? null);
  }
  async listScheduleJobs(instanceId: string) {
    return this.schedule.filter((j) => j.instanceId === instanceId).sort(byAt).map(clone);
  }
  async getScheduleJob(id: string) {
    return clone(this.schedule.find((j) => j.id === id) ?? null);
  }
  async completeScheduleJob(id: string, now: number) {
    const j = this.schedule.find((x) => x.id === id && x.status === "pending");
    if (!j) return null;
    Object.assign(j, { status: "done", firedAt: now });
    return clone(j);
  }
  async failScheduleJob(id: string, error: string) {
    const j = this.schedule.find((x) => x.id === id);
    if (j) Object.assign(j, { status: "failed", error });
  }
  async setScheduleJobStatus(id: string, status: ScheduleStatus, error: string | null, now: number) {
    const j = this.schedule.find((x) => x.id === id);
    if (j) Object.assign(j, { status, error, ...(status === "cancelled" ? { cancelledAt: now } : {}) });
  }
  async claimDueScheduleJobs(now: number, limit: number) {
    const due = this.schedule.filter((j) => j.status === "pending" && j.at <= now).sort(byAt).slice(0, limit);
    for (const j of due) Object.assign(j, { status: "done", firedAt: now });
    return due.map(clone);
  }

  async tryLock(id: string, owner: string, until: number, now: number) {
    const lock = this.locks.get(id);
    if (lock && lock.until > now) return false;
    this.locks.set(id, { owner, until });
    return true;
  }
  async isLeased(id: string, now: number) {
    return (this.locks.get(id)?.until ?? 0) > now;
  }
  async renewLock(id: string, owner: string, until: number) {
    const lock = this.locks.get(id);
    if (lock?.owner !== owner) return false;
    lock.until = until;
    return true;
  }
  async unlock(id: string, owner: string) {
    if (this.locks.get(id)?.owner === owner) this.locks.delete(id);
  }

  async appendEvent(event: SignalEventRecord) {
    this.events.push(clone(event));
  }
  async logEvent(entry: EventLogRecord) {
    this.eventLog.push(clone(entry));
  }

  async getResource(name: string) {
    return clone(this.resources.get(name) ?? { name, capacity: 1, paused: false });
  }
  async holders(resource: string) {
    return [...(this.holdersMap.get(resource)?.keys() ?? [])];
  }
  async acquire(resource: string, instanceId: string, now: number) {
    const r = await this.getResource(resource);
    const held = this.holdersMap.get(resource) ?? new Map<string, number>();
    if (held.has(instanceId)) return true;
    if (held.size >= r.capacity) return false;
    held.set(instanceId, now);
    this.holdersMap.set(resource, held);
    return true;
  }
  async release(resource: string, instanceId: string) {
    return this.holdersMap.get(resource)?.delete(instanceId) ?? false;
  }
  async setResourcePaused(resource: string, paused: boolean) {
    const r = await this.getResource(resource);
    this.resources.set(resource, { ...r, paused });
  }
  async heldBy(instanceId: string) {
    return [...this.holdersMap.entries()].filter(([, h]) => h.has(instanceId)).map(([r]) => r);
  }

  async getCounters(keys: string[]) {
    return Object.fromEntries(keys.map((k) => [k, this.counters.get(k) ?? 0]));
  }
  async incrementCounter(key: string, by: number, now = 0) {
    const v = (this.counters.get(key) ?? 0) + by;
    this.counters.set(key, v);
    this.counterUpdatedAt.set(key, now);
    return v;
  }

  async getOutbox(key: string) {
    return clone(this.outbox.get(key) ?? null);
  }
  async putOutbox(key: string, _instanceId: string, status: OutboxRecord["status"], result: unknown, _now?: number) {
    this.outbox.set(key, { key, status, result: clone(result) });
  }

  async notify(input: NotificationInput, now: number) {
    this.notifications.push({ ...clone(input), at: now });
  }

  counterUpdatedAt = new Map<string, number>();
  async prune(cutoffs: RetentionCutoffs) {
    const ended = [...this.instances.values()].filter((i) => !ACTIVE.has(i.status) && i.completedAt !== null && i.completedAt < cutoffs.endedRuns).map((i) => i.id);
    const gone = new Set(ended);
    for (const id of ended) this.instances.delete(id);
    const before = { events: this.events.length, mail: this.mail.length, schedule: this.schedule.length, eventLog: this.eventLog.length, notifications: this.notifications.length };
    this.events = this.events.filter((e) => !gone.has(e.instanceId));
    this.mail = this.mail.filter((m) => !gone.has(m.instanceId));
    this.schedule = this.schedule.filter((j) => !gone.has(j.instanceId));
    let outbox = 0;
    for (const [key] of this.outbox) if (gone.has(key.split(":")[0])) (this.outbox.delete(key), outbox++);
    let asks = 0;
    for (const [id, t] of this.asks) if (gone.has(t.instanceId)) (this.asks.delete(id), asks++);
    this.eventLog = this.eventLog.filter((e) => e.at >= cutoffs.eventLog);
    this.notifications = this.notifications.filter((n) => n.at >= cutoffs.notifications);
    let counters = 0;
    for (const [key, at] of this.counterUpdatedAt) if (at < cutoffs.counters) (this.counters.delete(key), this.counterUpdatedAt.delete(key), counters++);
    return {
      instances: ended.length,
      events: before.events - this.events.length,
      mail: before.mail - this.mail.length,
      schedule: before.schedule - this.schedule.length,
      outbox,
      asks,
      eventLog: before.eventLog - this.eventLog.length,
      notifications: before.notifications - this.notifications.length,
      counters,
    };
  }

  asks = new Map<string, AskRecord>();
  async createAsk(ask: AskRecord) {
    this.asks.set(ask.id, clone(ask));
  }
  async getAsk(id: string) {
    return clone(this.asks.get(id) ?? null);
  }
  async answerAsk(id: string, outcome: string, values: unknown, by: string | null, now: number) {
    const t = this.asks.get(id);
    if (!t || t.status !== "open") return null;
    Object.assign(t, { status: "done", outcome, values: clone(values ?? null), completedBy: by, completedAt: now });
    return clone(t);
  }
  async cancelAsks(instanceId: string, now: number) {
    let n = 0;
    for (const t of this.asks.values()) {
      if (t.instanceId !== instanceId || t.status !== "open") continue;
      Object.assign(t, { status: "cancelled", completedAt: now });
      n++;
    }
    return n;
  }
  async incrementCounterIfBelow(key: string, by: number, max: number, now = 0) {
    const v = (this.counters.get(key) ?? 0) + by;
    if (v > max) return null;
    this.counters.set(key, v);
    this.counterUpdatedAt.set(key, now);
    return v;
  }
  async setCounter(key: string, value: number, now = 0) {
    this.counters.set(key, value);
    this.counterUpdatedAt.set(key, now);
    return value;
  }
}
