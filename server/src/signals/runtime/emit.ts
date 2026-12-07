import { evaluate, resolveValue, type Scope } from "../expr.js";
import type { EngineEvent, EventSource, Instance, MailRecord, SubjectRef, SignalRecord, SignalVersionRecord } from "../types.js";
import { ExclusiveConflictError, isRunnableStatus } from "../types.js";
import type { Resume } from "../nodes/types.js";
import { checkEventPayload, deliveryOf } from "../events.js";
import { RuntimeRun } from "./run.js";
import { LOCK_MS, ACTIVE, MAIL, type EventTrigger, type EmitResult, type EmitOptions, type Drive, truthy, summarize } from "./base.js";

/**
 * Events and controls: emit and delivery (claims, listeners, event triggers, sync answers, dry-run isolation) and the operator controls that reach a run through its inbox.
 */

export abstract class RuntimeEmit extends RuntimeRun {

  // ─── Events ────────────────────────────────────────────────────────────────

  /**
   * Deliver an event: to the inboxes of the runs it concerns (waiting for it,
   * interrupted by it, handling it, addressed to), then start runs for
   * matching event triggers. Every event is written to the event log with its
   * source and what it reached, including events nothing listens for and
   * events whose delivery failed.
   */
  async emit(event: EngineEvent, source: EventSource = { kind: "system" }, options: EmitOptions = {}): Promise<EmitResult> {
    const at = this.now();
    const result: EmitResult = { delivered: [], started: [], responses: [] };
    let error: string | null = null;
    let advancing = false;
    try {
      // Registered events have a payload shape. A signal or API caller sending
      // a wrong one is refused; a platform emitter is a bug: delivered, and the
      // event log row says what is wrong.
      const problem = checkEventPayload(event.name, event.payload);
      if (problem && source.kind !== "system") throw new Error(`Invalid payload for ${event.name}: ${problem}`);
      if (problem) {
        error = `invalid payload: ${problem}`;
        this.adapters.log?.("error", `platform event ${event.name} has an invalid payload`, { problem });
      }
      advancing = await this.deliver(event, result, source.dryRun === true);
      if (options.requireHandler && !advancing && result.started.length === 0) {
        result.unhandled = true;
        error = error ? `unhandled; ${error}` : "unhandled";
        this.adapters.log?.("error", `unhandled event ${event.name}: no signal handles it`, { subject: event.subject ?? null, queuedFor: result.delivered });
      }
      return result;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      await this.logEvent(event, source, result, error, at);
    }
  }

  protected async logEvent(event: EngineEvent, source: EventSource, result: EmitResult, error: string | null, at: number): Promise<void> {
    try {
      await this.store.logEvent({
        name: event.name,
        source: source.kind,
        origin: source.origin ?? null,
        key: event.key ?? null,
        subjectType: event.subject?.type ?? null,
        subjectId: event.subject ? String(event.subject.id) : null,
        payload: summarize(event.payload),
        signalId: source.signalId ?? null,
        instanceId: source.instanceId ?? null,
        delivered: result.delivered,
        started: result.started,
        error,
        at,
      });
    } catch (err) {
      // The log is a record, not part of delivery: a failed write must not fail the event.
      this.adapters.log?.("error", `event log write failed for ${event.name}`, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Returns whether a run that is advancing (runnable, not stuck) took the event. */
  protected async deliver(event: EngineEvent, result: EmitResult, dry = false): Promise<boolean> {
    const claim = deliveryOf(event.name) === "claim";
    // A dry run's event must not move a live run: it reaches dry runs only.
    const reachable = (inst: Instance) => !dry || inst.context.dryRun === true;
    // 1. Runs the event concerns, each once: kept mail (taken by a wait) for
    // runs waiting for it, events addressed to one run, and the run's own last
    // wait while it is mid-step; listen-only mail for runs with an interrupt
    // or handler for it. A claimed event goes to one waiting run at most.
    const targets = new Map<string, { inst: Instance; hold: "taken" | "none" }>();
    const keep = (inst: Instance) => targets.set(inst.id, { inst, hold: "taken" });
    if (event.instanceId) {
      const target = await this.store.getInstance(event.instanceId);
      if (target && ACTIVE.has(target.status) && reachable(target)) keep(target);
    } else {
      const waiting = (await this.store.instancesWaitingFor(event)).filter(reachable);
      if (claim && waiting.length > 1) {
        const first = await this.claimOrder(event, waiting);
        if (first) keep(first);
      } else {
        for (const inst of waiting) keep(inst);
      }
    }
    const claimedByRun = targets.size > 0;
    if (event.subject) {
      for (const inst of await this.store.findActiveBySubject(null, event.subject.type, String(event.subject.id))) {
        if (targets.has(inst.id) || !reachable(inst)) continue;
        const def = (await this.version(inst.versionId)).definition;
        const listens = (def.interrupts ?? []).some((i) => i.event === event.name) || (def.on ?? []).some((h) => h.event === event.name);
        if (listens) targets.set(inst.id, { inst, hold: "none" });
      }
    }
    let advancing = false;
    for (const { inst, hold } of targets.values()) {
      await this.putMail(inst, { kind: "event", name: event.name, key: event.key ?? null, payload: event.payload ?? null, hold });
      result.delivered.push(inst.id);
    }
    // Wake each target now, one at a time. A target busy with another drive
    // (or this one, when a step emits to its own run) takes its mail at its
    // next safe point; a run left stuck by a dead process is recovered here.
    let claimed = false;
    for (const [id, { inst, hold }] of targets) {
      const before = JSON.stringify(inst.context.response ?? null);
      const after = await this.drive(id);
      if (await this.isAdvancing(id)) advancing = true;
      // A run that already exists may answer the event itself (a respond step after its wait);
      // only a response it set during this delivery counts, not one left from an earlier event.
      const response = after?.context.response ?? null;
      if (hold === "taken" && response !== null && JSON.stringify(response) !== before && !claimed) {
        result.responses.push({ instanceId: id, response });
        claimed = true;
      }
    }

    // 2. Event triggers, highest priority first. At most one sync trigger
    // answers the event: once one responds, later sync triggers are skipped.
    // A claimed event that a run took (or a trigger handled) reaches only
    // triggers that observe it.
    let handled = claim && claimedByRun;
    for (const { signal, version, trigger } of await this.eventTriggers(event.name)) {
      if (trigger.sync && claimed) continue;
      if (claim && handled && !trigger.observe) continue;
      const scope: Scope = { event: event.payload ?? null, settings: version.settings, $now: this.now() };
      if (trigger.when && !truthy(evaluate(trigger.when, scope))) continue;
      const subject: SubjectRef = {
        type: String(resolveValue(trigger.subject.type, scope)),
        id: String(resolveValue(trigger.subject.id, scope)),
      };
      const policy = trigger.onExisting ?? "skip";
      const outcome = await this.subjectLocks.run(`${signal.id}:${subject.type}:${subject.id}`, async () => {
        const existing = await this.store.findActiveBySubject(signal.id, subject.type, subject.id);
        if (existing.length > 0 && (policy === "skip" || policy === "signal")) return { created: null, existing: existing.filter(reachable) };
        // A dry run never restarts (cancels) a live run.
        if (dry && policy === "restart" && existing.some((i) => !reachable(i))) return { created: null, existing: [] };
        try {
          const made = await this.create({
            signal,
            subject,
            input: trigger.input === undefined ? (event.payload ?? null) : resolveValue(trigger.input, scope),
            event: event.payload ?? null,
            entry: trigger.entry,
            // skip / signal: one run per subject. restart replaces the old run after creating the new one.
            exclusive: policy === "skip" || policy === "signal",
            dryRun: dry,
          });
          return { created: made, existing: policy === "restart" ? existing : [] };
        } catch (err) {
          // Another process created the subject's run between our check and insert.
          if (!(err instanceof ExclusiveConflictError)) throw err;
          return { created: null, existing: await this.store.findActiveBySubject(signal.id, subject.type, subject.id) };
        }
      });
      if (!outcome.created) {
        // signal: the subject's run gets the event in its inbox; its next
        // wait.event for it takes it.
        if (policy === "signal") {
          for (const inst of outcome.existing) {
            if (result.delivered.includes(inst.id)) continue;
            await this.putMail(inst, { kind: "event", name: event.name, key: event.key ?? null, payload: event.payload ?? null, hold: "taken" });
            await this.timeline(inst, null, "mail.queued", { event: event.name });
            result.delivered.push(inst.id);
            await this.drive(inst.id);
            if (await this.isAdvancing(inst.id)) advancing = true;
            if (!trigger.observe) handled = true;
          }
        }
        continue;
      }
      const created = outcome.created;
      for (const old of outcome.existing) await this.cancel(old.id, `restarted by ${event.name}`);
      const started = created.owner ? ((await this.drive(created.instance.id, { owner: created.owner, fresh: true })) ?? created.instance) : created.instance;
      result.started.push(started.id);
      if (trigger.sync) {
        const response = started.context.response ?? null;
        result.responses.push({ instanceId: started.id, response });
        if (response !== null) claimed = true;
        // A sync trigger handles a claimed event only by answering it.
        if (response !== null && !trigger.observe) handled = true;
      } else if (!trigger.observe) {
        handled = true;
      }
    }
    return advancing;
  }

  /** After a delivery: the run is active, its signal runnable, and it is parked or being driven (not stuck). */
  protected async isAdvancing(id: string): Promise<boolean> {
    const fresh = await this.store.getInstance(id);
    if (!fresh || !ACTIVE.has(fresh.status)) return false;
    const signal = await this.store.getSignal(fresh.signalId);
    if (!signal || !isRunnableStatus(signal.status)) return false;
    // A running row is either being driven right now, or left by a dead process.
    if (fresh.status === "running") return this.store.isLeased(fresh.id, this.now());
    return true;
  }

  protected async putMail(inst: Instance, mail: Omit<MailRecord, "instanceId" | "at">): Promise<number> {
    return this.store.putMail({ instanceId: inst.id, at: this.now(), ...mail });
  }

  /**
   * Which waiting run takes a claimed event when several wait for it: a wait
   * on the event's key first, then the run whose signal has the highest
   * trigger priority for the event, then the lowest signal id, then the oldest run.
   */
  protected async claimOrder(event: EngineEvent, waiting: Instance[]): Promise<Instance | null> {
    const priorityOf = new Map<string, number>();
    for (const { signal, trigger } of await this.eventTriggers(event.name)) {
      priorityOf.set(signal.id, Math.max(priorityOf.get(signal.id) ?? -Infinity, trigger.priority ?? 0));
    }
    const keyed = (i: Instance) => (event.key != null && i.wait?.kind === "event" && i.wait.key === event.key ? 0 : 1);
    return (
      [...waiting].sort(
        (a, b) => keyed(a) - keyed(b) || (priorityOf.get(b.signalId) ?? 0) - (priorityOf.get(a.signalId) ?? 0) || a.signalId.localeCompare(b.signalId) || a.createdAt - b.createdAt,
      )[0] ?? null
    );
  }

  /** Event triggers for `name` across runnable signals: priority desc, then signal id, then trigger order. */
  protected async eventTriggers(name: string): Promise<Array<{ signal: SignalRecord; version: SignalVersionRecord; trigger: EventTrigger }>> {
    const signals = await this.store.listRunnableSignals();
    const signature = signals.map((w) => `${w.id}:${w.activeVersionId}:${w.status}`).join(",");
    if (this.triggerIndex?.signature !== signature) {
      const byEvent: NonNullable<typeof this.triggerIndex>["byEvent"] = new Map();
      for (const signal of signals) {
        if (!signal.activeVersionId) continue;
        const version = await this.version(signal.activeVersionId);
        version.definition.triggers.forEach((trigger, order) => {
          if (trigger.type !== "event") return;
          const list = byEvent.get(trigger.event) ?? [];
          list.push({ signal, version, trigger, order });
          byEvent.set(trigger.event, list);
        });
      }
      for (const list of byEvent.values()) {
        list.sort((a, b) => (b.trigger.priority ?? 0) - (a.trigger.priority ?? 0) || a.signal.id.localeCompare(b.signal.id) || a.order - b.order);
      }
      this.triggerIndex = { signature, byEvent };
    }
    // Settings and status may change without a version change: the records come from this query.
    const fresh = new Map(signals.map((w) => [w.id, w]));
    return (this.triggerIndex.byEvent.get(name) ?? []).map((t) => ({ ...t, signal: fresh.get(t.signal.id) ?? t.signal }));
  }

  // ─── Operator and system controls (all through the inbox) ──────────────────

  /** Resume a run with what it waits for (scheduler, operator wake). */
  async resume(instanceId: string, resume: Resume): Promise<Instance | null> {
    const inst = await this.store.getInstance(instanceId);
    if (!inst || !ACTIVE.has(inst.status)) return inst;
    if (resume.kind === "event") {
      await this.putMail(inst, { kind: "event", name: resume.name ?? "event", key: resume.key ?? null, payload: resume.payload ?? null, hold: "taken" });
    } else if (resume.kind === "timer" || resume.kind === "timeout") {
      await this.putMail(inst, { kind: "wake", name: MAIL.wake, key: null, payload: null });
    } else {
      await this.putMail(inst, { kind: "nudge", name: MAIL.nudge, key: null, payload: null });
    }
    return this.drive(instanceId);
  }

  /**
   * Ask the active runs of a signal to move to `versionId` at their next
   * safe point (publish with migrate). Returns how many were asked.
   */
  async migrateRuns(signalId: string, versionId: string): Promise<number> {
    let n = 0;
    for (const inst of await this.store.listActiveInstances(signalId)) {
      if (inst.versionId === versionId) continue;
      await this.putMail(inst, { kind: "migrate", name: MAIL.migrate, key: null, payload: { versionId } });
      n++;
    }
    return n;
  }

  /** Jump a run to a node (interrupt goto, operator goto). */
  async interrupt(instanceId: string, action: "cancel" | "goto", goto: string | undefined, event: EngineEvent): Promise<void> {
    if (action === "cancel") return this.cancel(instanceId, `interrupt: ${event.name}`);
    if (!goto) return;
    const inst = await this.store.getInstance(instanceId);
    if (!inst || !ACTIVE.has(inst.status)) return;
    const def = (await this.version(inst.versionId)).definition;
    if (!def.nodes.some((n) => n.id === goto)) throw new Error(`Node "${goto}" does not exist in this run's version`);
    await this.putMail(inst, { kind: "goto", name: MAIL.goto, key: null, payload: { goto, event: event.name, payload: event.payload ?? null } });
    await this.drive(instanceId);
  }

  /**
   * Cancel a run (and the children it would cancel when it ends). Written to
   * the inbox first: a run in the middle of a step is cancelled at its next
   * safe point, its step's result is not saved over the cancel.
   */
  async cancel(instanceId: string, reason: string): Promise<void> {
    const inst = await this.store.getInstance(instanceId);
    if (!inst || !ACTIVE.has(inst.status)) return;
    await this.putMail(inst, { kind: "cancel", name: MAIL.cancel, key: null, payload: { reason } });
    const done = await this.drive(instanceId);
    if (done && ACTIVE.has(done.status) && !(await this.isBeingDriven(instanceId))) {
      // Nobody can act on the inbox right now (paused signal, or a run whose
      // drive is gone): apply the cancel under our own lease.
      await this.forceCancel(instanceId, reason);
    }
  }

  protected isBeingDriven(id: string): Promise<boolean> {
    return this.store.isLeased(id, this.now());
  }

  /** Cancel under a lease without running any step (paused signals, operator cleanup). */
  protected async forceCancel(instanceId: string, reason: string): Promise<void> {
    const owner = this.token();
    if (!(await this.store.tryLock(instanceId, owner, this.now() + LOCK_MS, this.now()))) return;
    const afterUnlock: Array<() => Promise<unknown>> = [];
    try {
      const inst = await this.store.getInstance(instanceId);
      if (!inst || !ACTIVE.has(inst.status)) return;
      const signal = await this.store.getSignal(inst.signalId);
      if (!signal) return;
      const d: Drive = { owner, inst, signal, version: await this.version(inst.versionId), consumed: [], seen: [], lastMailId: 0, leaseUntil: this.now() + LOCK_MS, afterUnlock, lost: false };
      await this.finish(d, "cancelled", null, reason);
    } finally {
      await this.store.unlock(instanceId, owner);
      for (const task of afterUnlock) await task();
    }
  }
}
