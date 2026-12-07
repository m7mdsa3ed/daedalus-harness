import type {
  EngineEvent,
  EventLogRecord,
  Instance,
  MailRecord,
  NotificationInput,
  ScheduleCancelFilter,
  ScheduleJob,
  ScheduleStatus,
  OutboxRecord,
  AskRecord,
  ResourceRecord,
  SignalEventRecord,
  SignalRecord,
  SignalVersionRecord,
} from "./types.js";

/**
 * The event wait an instance matches: its wait while waiting, or the wait it
 * last resumed from while running (InstanceContext.lastWait), so an event for
 * it that arrives mid-step reaches its inbox.
 */
export function waitMatchOf(i: Instance): { event: string; key: string | null } | null {
  if (i.status === "waiting") return i.wait?.kind === "event" ? { event: i.wait.event, key: i.wait.key ?? null } : null;
  if (i.status === "running") return i.context.lastWait ?? null;
  return null;
}

/** Control mail, and event mail whose interrupts and handlers have not run yet, needs a drive. */
export function isActionableMail(m: MailRecord): boolean {
  return (m.kind ?? "event") !== "event" || !m.seen;
}

/** Options of a fenced instance save: inbox changes committed with it. */
export type SaveOptions = { deleteMail?: number[]; seenMail?: number[] };

/**
 * Persistence the runtime needs. Two implementations: PgStore (production,
 * src/signals/pgStore.ts) and MemoryStore (simulations and tests). Keeping
 * the runtime behind this interface is what makes "simulate a signal over a
 * fake week" run the exact production code path. Both pass the store contract
 * suite (test/signals/storeContract.ts).
 */
export interface SignalStore {
  // signals
  getSignal(id: string): Promise<SignalRecord | null>;
  getSignalBySlug(slug: string): Promise<SignalRecord | null>;
  getVersion(id: string): Promise<SignalVersionRecord | null>;
  /** Signals whose triggers start runs (active, dry_run), by id. */
  listRunnableSignals(): Promise<SignalRecord[]>;

  // instances
  /**
   * Insert a run. With `lock`, the row is created leased to that owner so no
   * one else runs it before its creator does. Throws ExclusiveConflictError
   * when `exclusive` is set and an exclusive active run of the same signal
   * and subject exists.
   */
  createInstance(instance: Instance, lock?: { owner: string; until: number }): Promise<void>;
  /**
   * Write a run. With `owner`, only while that owner holds the lease
   * (fencing): returns false when the lease was lost, and nothing is written.
   * Inbox deletes and "seen" marks commit in the same transaction.
   */
  saveInstance(instance: Instance, owner?: string | null, options?: SaveOptions): Promise<boolean>;
  getInstance(id: string): Promise<Instance | null>;
  findActiveBySubject(signalId: string | null, subjectType: string, subjectId: string): Promise<Instance[]>;
  /** Waiting runs of runnable signals whose timer or event timeout has come. */
  dueInstances(now: number, limit: number): Promise<Instance[]>;
  /** Runs left "running" with no live lease (their process died mid-step). */
  stuckInstances(now: number, limit: number): Promise<Instance[]>;
  /** Waiting runs parked on a wait.event for this event name (any key). */
  instancesWaitingForEvent(name: string): Promise<Instance[]>;
  /** Instances waiting for `event` with this key (or for this subject when key is null). */
  instancesWaitingFor(event: EngineEvent): Promise<Instance[]>;
  /** Instances queued on a resource, unordered. */
  queuedOn(resource: string): Promise<Instance[]>;
  /** Names of resources that have at least one queued instance. */
  resourcesWithQueue(): Promise<string[]>;
  listActiveInstances(signalId: string): Promise<Instance[]>;
  /** Active runs started by this run (subflow children). */
  activeChildren(parentId: string): Promise<Instance[]>;
  /** When the most recent finished instance of this subject ended (ms), or null. */
  lastEndedAt(signalId: string, subjectType: string, subjectId: string): Promise<number | null>;

  // inbox: everything that reaches a run (types.ts MailRecord)
  putMail(mail: MailRecord): Promise<number>;
  /** A run's inbox, oldest first. */
  listMail(instanceId: string): Promise<MailRecord[]>;
  deleteMail(instanceId: string, ids: number[]): Promise<void>;
  /** Empty a run's inbox; returns what was in it. */
  clearMail(instanceId: string): Promise<MailRecord[]>;
  /** Whether the inbox holds mail a drive must act on (control mail, or event mail not yet seen) with an id above `afterId`. */
  hasActionableMail(instanceId: string, afterId?: number): Promise<boolean>;
  /** Unlocked waiting runs of runnable signals with actionable mail (a delivery that lost a race). */
  instancesWithActionableMail(now: number, limit: number): Promise<string[]>;

  // schedule: timed jobs owned by a run (mawared docs/follow-up-schedule-plan.md)
  /** Insert a pending job; a pending job of the same instance + key is cancelled ("replaced") first. */
  addScheduleJob(job: ScheduleJob): Promise<{ job: ScheduleJob; replaced: ScheduleJob[] }>;
  /** Cancel a run's pending jobs matching the filter; returns the cancelled jobs. */
  cancelScheduleJobs(instanceId: string, filter: ScheduleCancelFilter, reason: string, now: number): Promise<ScheduleJob[]>;
  /** The run's earliest pending job (optionally of one action). */
  nextScheduleJob(instanceId: string, action?: string | null): Promise<ScheduleJob | null>;
  /** Every job of a run, earliest first. */
  listScheduleJobs(instanceId: string): Promise<ScheduleJob[]>;
  getScheduleJob(id: string): Promise<ScheduleJob | null>;
  /** Mark a pending job done (handled without firing); null when it was not pending. */
  completeScheduleJob(id: string, now: number): Promise<ScheduleJob | null>;
  failScheduleJob(id: string, error: string): Promise<void>;
  /** Set a job's status whatever it was (a fired job whose delivery was cancelled). */
  setScheduleJobStatus(id: string, status: ScheduleStatus, error: string | null, now: number): Promise<void>;
  /** Atomically mark pending jobs due by `now` as done and return them (each job is claimed once). */
  claimDueScheduleJobs(now: number, limit: number): Promise<ScheduleJob[]>;

  /**
   * Lease an instance until `until`. Exclusive: fails while anyone (the same
   * worker included) holds an unexpired lease. Owners are per-drive tokens.
   */
  tryLock(id: string, owner: string, until: number, now: number): Promise<boolean>;
  /** Whether someone holds an unexpired lease on the run. */
  isLeased(id: string, now: number): Promise<boolean>;
  /** Extend a lease the owner still holds; false when it was lost. */
  renewLock(id: string, owner: string, until: number): Promise<boolean>;
  unlock(id: string, owner: string): Promise<void>;

  // timeline
  appendEvent(event: SignalEventRecord): Promise<void>;

  /** Event log: one row per emitted event, whatever raised it. */
  logEvent(entry: EventLogRecord): Promise<void>;

  // resources
  getResource(name: string): Promise<ResourceRecord>;
  holders(resource: string): Promise<string[]>;
  /** Atomically add a holder when below capacity. */
  acquire(resource: string, instanceId: string, now: number): Promise<boolean>;
  release(resource: string, instanceId: string): Promise<boolean>;
  setResourcePaused(resource: string, paused: boolean): Promise<void>;
  /** Resources held by an instance (released when it ends). */
  heldBy(instanceId: string): Promise<string[]>;

  // counters (selection balancing, rate limits)
  getCounters(keys: string[]): Promise<Record<string, number>>;
  incrementCounter(key: string, by: number, now: number): Promise<number>;

  // outbox (idempotent side effects)
  getOutbox(key: string): Promise<OutboxRecord | null>;
  putOutbox(key: string, instanceId: string, status: OutboxRecord["status"], result: unknown, now: number): Promise<void>;

  notify(input: NotificationInput, now: number): Promise<void>;

  // asks: approvals and forms for people
  createAsk(ask: AskRecord): Promise<void>;
  getAsk(id: string): Promise<AskRecord | null>;
  /** Close an open ask; null when it was not open (answered or cancelled already). */
  answerAsk(id: string, outcome: string, values: unknown, by: string | null, now: number): Promise<AskRecord | null>;
  /** Cancel a run's open asks (the run ended). */
  cancelAsks(instanceId: string, now: number): Promise<number>;

  /** Add to a counter only while it stays at or below `max` (atomic); returns the new value, or null when it would exceed. */
  incrementCounterIfBelow(key: string, by: number, max: number, now: number): Promise<number | null>;
  /** Set a counter to a value (atomic). */
  setCounter(key: string, value: number, now: number): Promise<number>;

  /**
   * Retention: delete what is older than each cutoff (epoch ms). Ended runs
   * go with their timeline, inbox, schedule, outbox and asks; active runs
   * and their rows are never touched. Returns rows deleted per kind.
   */
  prune(cutoffs: RetentionCutoffs): Promise<Record<string, number>>;
}

export type RetentionCutoffs = {
  /** Ended runs (completed, failed, cancelled) that ended before this. */
  endedRuns: number;
  /** Event log rows. */
  eventLog: number;
  /** Notifications (read or not). */
  notifications: number;
  /** Counters not changed since (date-keyed counters of past days). */
  counters: number;
};
