import { isInWindow, nextInWindow } from "../calendar.js";
import type { RetentionCutoffs } from "../store.js";
import type { Instance, ScheduleJob } from "../types.js";
import { isRunnableStatus } from "../types.js";
import { comparePriority } from "../priority.js";
import { SCHEDULE_DUE_EVENT, scheduleJobView } from "../nodes/schedule.js";
import { RuntimeEmit } from "./emit.js";
import { MAIL, inParallel } from "./base.js";

/**
 * Scheduler hooks: the concurrent tick, recovery, expiry, retention, reconcile, due jobs and resource dispatch. SignalRuntime is the finished class.
 */

/**
 * The signal runtime. Stateless apart from the store: any number of calls
 * can be made concurrently; per-run leases keep one drive per run.
 */
export class SignalRuntime extends RuntimeEmit {

  // ─── Scheduler hooks ───────────────────────────────────────────────────────

  /**
   * One scheduler pass: recover runs whose process died, fire due scheduled
   * jobs, resume runs whose timers or event timeouts came, pick up inbox mail
   * nobody drove, and hand free resource capacity out.
   */
  /**
   * One scheduler pass. Runs are driven up to `concurrency` at a time, so a
   * slow step (a hanging tool, a long model call) holds one slot, not the
   * whole pass: other runs' timers and jobs still fire. Each run is leased, so
   * a run a slow drive still holds is skipped, not driven twice.
   */
  async tick(limit = 50, concurrency = this.concurrency): Promise<number> {
    const started = this.now();
    const recovered = await this.recover(limit);
    const fired = await this.fireDueJobs(limit, concurrency);
    const due = await this.store.dueInstances(this.now(), limit);
    // A drive that throws already failed its run (driveLocked); the pass goes on with the others.
    const driveFailed = (id: string, err: unknown) => this.adapters.log?.("error", `run ${id} failed in the scheduler`, { error: err instanceof Error ? err.message : String(err) });
    await inParallel(due.map((i) => i.id), concurrency, (id) => this.drive(id), driveFailed);
    await inParallel(await this.store.instancesWithActionableMail(this.now(), limit), concurrency, (id) => this.drive(id), driveFailed);
    await this.dispatchResources();
    await this.expireOldRuns(limit);
    const handled = recovered + due.length + fired;
    this.metrics.ticks++;
    this.metrics.lastTickAt = this.now();
    this.metrics.lastTickMs = this.now() - started;
    this.metrics.lastTickHandled = handled;
    return handled;
  }

  /**
   * Runs left "running" with no live lease: their process died mid-step.
   * Each is replayed from its current node with what had woken it; a run that
   * keeps dying there is failed with a notification.
   */
  /** Fail parked runs older than their signal's maxAgeDays (a wait nobody will answer). */
  async expireOldRuns(limit = 50): Promise<number> {
    let n = 0;
    for (const signal of await this.store.listRunnableSignals()) {
      if (!signal.activeVersionId) continue;
      const days = (await this.version(signal.activeVersionId)).definition.maxAgeDays;
      if (!days) continue;
      for (const inst of await this.store.listActiveInstances(signal.id)) {
        if (n >= limit) return n;
        if (inst.status !== "waiting" || this.now() - inst.createdAt <= days * 86_400_000) continue;
        await this.putMail(inst, { kind: "wake", name: MAIL.wake, key: null, payload: { expire: true } });
        await this.drive(inst.id);
        n++;
      }
    }
    return n;
  }

  /**
   * Retention (mawared docs/workflow-engine-v2-plan.md, WS11): delete ended runs and
   * logs past their window. Days come from SIGNAL_RETENTION_* env vars
   * (runs 30, event log 14, notifications 30, idle counters 7).
   */
  async prune(days: Partial<Record<keyof RetentionCutoffs, number>> = {}): Promise<Record<string, number>> {
    const env = (name: string, fallback: number) => {
      const v = Number(process.env[name]);
      return Number.isFinite(v) && v > 0 ? v : fallback;
    };
    const ago = (d: number) => this.now() - d * 86_400_000;
    return this.store.prune({
      endedRuns: ago(days.endedRuns ?? env("SIGNAL_RETENTION_RUNS_DAYS", 30)),
      eventLog: ago(days.eventLog ?? env("SIGNAL_RETENTION_EVENTS_DAYS", 14)),
      notifications: ago(days.notifications ?? env("SIGNAL_RETENTION_NOTIFICATIONS_DAYS", 30)),
      counters: ago(days.counters ?? env("SIGNAL_RETENTION_COUNTERS_DAYS", 7)),
    });
  }

  /** Ask the reconciler for completions of operations a restart lost, and deliver them. */
  async reconcile(): Promise<number> {
    if (!this.adapters.reconcile) return 0;
    const events = await this.adapters.reconcile(this.store);
    for (const event of events) await this.emit(event, { kind: "system", origin: "reconcile" });
    return events.length;
  }

  async recover(limit = 50): Promise<number> {
    const stuck = await this.store.stuckInstances(this.now(), limit);
    // Any drive that takes a "running" row recovers it (driveLocked); this
    // finds the ones no event or timer would reach.
    for (const inst of stuck) await this.drive(inst.id);
    return stuck.length;
  }

  // ─── Schedule ──────────────────────────────────────────────────────────────

  /**
   * Claim pending jobs due now and deliver each to its run as a
   * `schedule.due` event (payload: the job). Claiming marks a job done before
   * its handler runs, so a failing handler never makes it fire again; a job
   * that reaches no run is marked failed, and one whose delivery is cancelled
   * by its cancelOn event before a wait took it is marked cancelled.
   */
  async fireDueJobs(limit = 50, concurrency = 1): Promise<number> {
    const jobs = await this.store.claimDueScheduleJobs(this.now(), limit);
    const jobFailed = (job: ScheduleJob, err: unknown) => this.adapters.log?.("error", `scheduled job ${job.id} could not be delivered`, { error: err instanceof Error ? err.message : String(err) });
    await inParallel(jobs, concurrency, async (job) => {
      try {
        const result = await this.emit(
          { name: SCHEDULE_DUE_EVENT, instanceId: job.instanceId, payload: scheduleJobView(job) },
          { kind: "system", origin: `schedule:${job.action}`, signalId: job.signalId, instanceId: job.instanceId },
        );
        if (!result.delivered.includes(job.instanceId)) await this.store.failScheduleJob(job.id, "run is not active");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.store.failScheduleJob(job.id, message);
        this.adapters.log?.("error", `scheduled job ${job.id} (${job.action}) failed`, { instanceId: job.instanceId, error: message });
      }
    }, jobFailed);
    return jobs.length;
  }

  protected async scheduleTimeline(job: ScheduleJob, type: string, data: unknown): Promise<void> {
    await this.store.appendEvent({ instanceId: job.instanceId, signalId: job.signalId, nodeId: null, type, data, at: this.now() });
  }

  /** Hand free resource capacity to the highest-priority queued instances. */
  async dispatchResources(): Promise<number> {
    let dispatched = 0;
    for (const name of await this.store.resourcesWithQueue()) {
      const resource = await this.store.getResource(name);
      if (resource.paused) continue;
      for (;;) {
        const holders = await this.store.holders(name);
        if (holders.length >= resource.capacity) break;
        const now = this.now();
        const queued = (await this.store.queuedOn(name)).filter((i) => {
          const w = i.wait;
          return !(w?.kind === "resource" && w.window && !isInWindow(now, w.window.tz, w.window));
        });
        if (queued.length === 0) break;
        // Paused signals keep their place but are not dispatched.
        const runnable: Instance[] = [];
        for (const q of queued) {
          const wf = await this.store.getSignal(q.signalId);
          if (wf && isRunnableStatus(wf.status)) runnable.push(q);
        }
        if (runnable.length === 0) break;
        runnable.sort((a, b) => comparePriority(a.priority, b.priority) || (a.queuedAt ?? 0) - (b.queuedAt ?? 0));
        const next = runnable[0];
        if (!(await this.store.acquire(name, next.id, now))) break;
        await this.timeline(next, next.wait?.node ?? null, "resource.acquired", { resource: name });
        // The holder resumes on its acquire step: a drive sees it holds the resource.
        await this.drive(next.id);
        dispatched++;
      }
    }
    return dispatched;
  }

  /** Earliest time a resource-queued instance's window opens (for simulations). */
  async nextResourceWindowOpening(): Promise<number | null> {
    let earliest: number | null = null;
    const now = this.now();
    for (const name of await this.store.resourcesWithQueue()) {
      for (const inst of await this.store.queuedOn(name)) {
        const w = inst.wait;
        if (w?.kind !== "resource" || !w.window) continue;
        const at = nextInWindow(now, w.window.tz, w.window);
        if (earliest === null || at < earliest) earliest = at;
      }
    }
    return earliest;
  }
}
