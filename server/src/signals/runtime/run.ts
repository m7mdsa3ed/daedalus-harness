import crypto from "node:crypto";
import { evaluate } from "../expr.js";
import type { Instance, MailRecord, NodeDef, SubjectRef, TriggerDef, WaitSpec, SignalRecord } from "../types.js";
import { ExclusiveConflictError, isRunnableStatus } from "../types.js";
import type { NodeResult, Resume } from "../nodes/types.js";
import { getNodeType } from "../nodes/registry.js";
import { normalizePriority } from "../priority.js";
import { SCHEDULE_DUE_EVENT } from "../nodes/schedule.js";
import { RuntimeServices } from "./services.js";
import { MAX_STEPS_PER_RUN, LOCK_MS, RENEW_BEFORE_MS, STEP_TIMEOUT_MS, HEARTBEAT_MS, MAX_RECOVERIES, ACTIVE, MAIL, type StartInput, type Drive, LeaseLostError, truthy, entryNode, nextFrom, waitSummary, summarize } from "./base.js";

/**
 * The drive: leasing a run, reading its inbox at safe points (cancel, interrupts, handlers, cancelOn), running steps with retries and time limits, parking and finishing. Also how runs are created.
 */

export abstract class RuntimeRun extends RuntimeServices {

  // ─── Start ─────────────────────────────────────────────────────────────────

  async start(input: StartInput): Promise<Instance> {
    const { instance, owner } = await this.create(input);
    if (!owner) return instance;
    return (await this.drive(instance.id, { owner, fresh: true })) ?? instance;
  }

  /**
   * Create a run. Runnable and `runNow` not false: created leased to a new
   * drive token, which the caller must drive (`owner`). Otherwise parked at
   * its entry for the scheduler (or a parent) to run.
   */
  protected async create(input: StartInput): Promise<{ instance: Instance; owner: string | null }> {
    const signal = await this.resolveSignal(input.signal);
    if (!signal.activeVersionId) throw new Error(`Signal "${signal.slug}" has no published version`);
    if (signal.status === "draft") throw new Error(`Signal "${signal.slug}" is a draft`);
    const version = await this.version(signal.activeVersionId);
    const entry = input.entry ?? entryNode(version.definition);
    if (!entry) throw new Error(`Signal "${signal.slug}" has no entry node`);

    const now = this.now();
    const runNow = input.runNow !== false && isRunnableStatus(signal.status);
    const dryRun = input.dryRun === true || signal.status === "dry_run";
    // Children of a draining signal's runs still start; only triggers are held back (eventTriggers, startForTrigger).
    const instance: Instance = {
      id: `wfi_${crypto.randomBytes(9).toString("base64url")}`,
      signalId: signal.id,
      signalSlug: signal.slug,
      versionId: version.id,
      subjectType: input.subject.type,
      subjectId: String(input.subject.id),
      status: "waiting",
      currentNode: entry,
      state: input.state ? structuredClone(input.state) : {},
      context: {
        input: input.input ?? null,
        outputs: {},
        visits: {},
        retries: {},
        last: input.input ?? null,
        event: input.event ?? null,
        ...(input.parent?.detach ? { parentLink: "detach" as const } : {}),
        ...(dryRun ? { dryRun: true } : {}),
      },
      // Parked at its entry: the creating drive (runNow), the scheduler, or a
      // parent's subflow takes it from here. A paused signal keeps it there.
      wait: { kind: "timer", node: entry, port: "__enter", until: now },
      nextRunAt: now,
      resource: null,
      priority: null,
      queuedAt: null,
      error: null,
      parentId: input.parent?.id ?? null,
      parentNodeId: input.parent?.nodeId ?? null,
      exclusive: input.exclusive ?? false,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    const owner = runNow ? this.token() : null;
    await this.store.createInstance(instance, owner ? { owner, until: now + LOCK_MS } : undefined);
    // The event it started with too: a wait later replaces context.event, and a run made into a scenario (fromRun.ts) needs the first.
    await this.timeline(instance, null, "started", { subject: input.subject, input: input.input ?? null, entry, ...(input.event !== undefined && input.event !== null ? { event: summarize(input.event) } : {}), ...(dryRun ? { dryRun: true } : {}) });
    return { instance, owner };
  }

  // ─── The drive ─────────────────────────────────────────────────────────────

  /**
   * Advance a run as far as it can go: take its lease, apply its inbox, run
   * steps until it parks or ends, and repeat while mail arrived meanwhile.
   * Returns the run as stored afterwards. Busy runs are left to their current
   * drive, which picks up new mail before it lets go.
   */
  async drive(instanceId: string, opts: { owner?: string; fresh?: boolean } = {}): Promise<Instance | null> {
    let owner = opts.owner ?? null;
    let fresh = opts.fresh ?? false;
    for (let round = 0; round < 50; round++) {
      if (!owner) {
        owner = this.token();
        if (!(await this.store.tryLock(instanceId, owner, this.now() + LOCK_MS, this.now()))) return this.store.getInstance(instanceId);
      }
      const afterUnlock: Array<() => Promise<unknown>> = [];
      let again = false;
      try {
        again = await this.driveLocked(instanceId, owner, fresh, afterUnlock);
      } finally {
        await this.store.unlock(instanceId, owner);
        for (const task of afterUnlock) await task();
      }
      owner = null;
      fresh = false;
      // Mail the drive did not get to (it arrived after the last look, its
      // sender saw the run busy) needs another drive.
      if (!again || !(await this.store.hasActionableMail(instanceId))) break;
    }
    return this.store.getInstance(instanceId);
  }

  /** One leased drive. Returns whether the run may need another drive (still active, signal runnable). */
  protected async driveLocked(instanceId: string, owner: string, fresh: boolean, afterUnlock: Array<() => Promise<unknown>>): Promise<boolean> {
    const inst = await this.store.getInstance(instanceId);
    if (!inst || !ACTIVE.has(inst.status)) return false;
    const signal = await this.store.getSignal(inst.signalId);
    if (!signal) return false;
    const version = await this.version(inst.versionId);
    const d: Drive = { owner, inst, signal, version, consumed: [], seen: [], lastMailId: 0, leaseUntil: this.now() + LOCK_MS, afterUnlock, lost: false };
    try {
      const mail = await this.readMail(d);
      // A cancel is applied whatever the signal's status.
      const cancel = mail.find((m) => m.kind === "cancel");
      if (cancel) {
        await this.finish(d, "cancelled", null, String((cancel.payload as { reason?: string } | null)?.reason ?? "cancelled"));
        return false;
      }
      if (!isRunnableStatus(signal.status)) return false;
      // A "running" row we could lease was left by a drive that died mid-step.
      if (inst.status === "running" && !(await this.noteRecovery(d))) return false;
      if (await this.expireIfTooOld(d)) return false;
      await this.advance(d, mail, fresh);
    } catch (err) {
      if (err instanceof LeaseLostError || d.lost) {
        this.adapters.log?.("warn", `run ${instanceId}: lease lost, the step's result was not saved`);
        return false;
      }
      const message = err instanceof Error ? err.message : String(err);
      await this.finish(d, "failed", null, message).catch(() => {});
      throw err;
    }
    return ACTIVE.has(d.inst.status);
  }

  /** Count a takeover of a dead drive's run; fail the run when it keeps dying. Returns whether to go on. */
  protected async noteRecovery(d: Drive): Promise<boolean> {
    const { inst } = d;
    inst.context.recoveries = (inst.context.recoveries ?? 0) + 1;
    await this.timeline(inst, inst.currentNode, "recovered", { attempt: inst.context.recoveries });
    this.adapters.log?.("warn", `recovering run ${inst.id} at ${inst.currentNode}`, { attempt: inst.context.recoveries });
    if (inst.context.recoveries <= MAX_RECOVERIES) return true;
    await this.finish(d, "failed", null, `Stopped after ${MAX_RECOVERIES} restarts at step ${inst.currentNode}`);
    return false;
  }

  /** Inbox mail newer than what this drive has seen, oldest first. */
  protected async readMail(d: Drive): Promise<MailRecord[]> {
    const all = (await this.store.listMail(d.inst.id)).filter((m) => !d.consumed.includes(m.id!));
    for (const m of all) d.lastMailId = Math.max(d.lastMailId, m.id!);
    return all;
  }

  /**
   * Work through what woke the run, then run steps. `mail` is the inbox at
   * the start of the drive.
   */
  protected async advance(d: Drive, initialMail: MailRecord[], fresh: boolean): Promise<void> {
    const { inst } = d;
    let resume: Resume | null = null;

    // A run taken over after a crash replays what had woken it.
    if (inst.status === "running") {
      resume = (inst.context.pending as Resume | null | undefined) ?? null;
    }

    // Safe point before the first step: interrupts and handlers for new mail.
    const jumped = await this.applyListeners(d, initialMail);
    if (d.inst.status !== "running" && d.inst.status !== "waiting") return;
    if (jumped) {
      resume = null;
    } else if (inst.status === "waiting") {
      const woke = await this.wakeFor(d, initialMail, fresh);
      if (woke === undefined) {
        // Nothing for its wait: it stays parked (seen marks and dropped mail saved).
        await this.save(d);
        return;
      }
      resume = woke;
    }

    if (inst.status === "waiting") this.take(d, resume);
    // Persisted as running before the first step: a crash in it leaves a row the recovery sweep replays.
    await this.save(d);
    await this.runSteps(d, resume);
  }

  /**
   * Mark a waiting run running before its first step, with what woke it, so a
   * crash during the step leaves a row the recovery sweep replays.
   */
  protected take(d: Drive, resume: Resume | null): void {
    const { inst } = d;
    const wait = inst.wait;
    if (wait) inst.currentNode = wait.node;
    inst.context.lastWait = wait?.kind === "event" ? { event: wait.event, key: wait.key ?? null } : null;
    inst.context.pending = resume;
    inst.wait = null;
    inst.nextRunAt = null;
    inst.resource = null;
    inst.queuedAt = null;
    inst.status = "running";
  }

  /**
   * What resumes a waiting run, from its inbox and the clock, or `undefined`
   * when nothing does yet. Consumes the mail it uses.
   */
  protected async wakeFor(d: Drive, mail: MailRecord[], fresh: boolean): Promise<Resume | null | undefined> {
    const { inst } = d;
    const wait = inst.wait;
    const now = this.now();
    mail = mail.filter((m) => !d.consumed.includes(m.id!));
    const wake = mail.find((m) => m.kind === "wake");
    const nudges = mail.filter((m) => m.kind === "nudge");
    for (const m of [wake, ...nudges]) if (m) this.consume(d, m);
    this.dropListenOnly(d, mail);
    if (!wait) return null;
    if (wait.kind === "timer" && wait.port === "__enter") {
      // Parked at its entry (new run, retry delay): due at its time, or on demand.
      return fresh || wake || wait.until <= now ? null : undefined;
    }
    switch (wait.kind) {
      case "timer":
        return wake || wait.until <= now ? { kind: "timer", data: wait.data, forced: Boolean(wake) && wait.until > now } : undefined;
      case "event": {
        const taken = this.matchMail(mail, wait);
        if (taken) {
          this.consume(d, taken);
          await this.timeline(inst, wait.node, "mail.delivered", { event: taken.name });
          return { kind: "event", payload: taken.payload ?? null, data: wait.data, name: taken.name, key: taken.key };
        }
        if (wake) return { kind: "timeout", data: wait.data, forced: true };
        if (wait.timeoutAt != null && wait.timeoutAt <= now) return { kind: "timeout", data: wait.data };
        return undefined;
      }
      case "resource":
        return (await this.store.heldBy(inst.id)).includes(wait.resource) ? { kind: "resource", data: wait.data } : undefined;
      case "child": {
        const ids = wait.childIds ?? [wait.childId];
        const children: Array<{ id: string; status: string; result: unknown; outcome: string | null; error: string | null }> = [];
        // A lone child's state travels back with its result, for a step that shares state with it (subflow).
        let state: Record<string, unknown> | null = null;
        for (const id of ids) {
          const child = await this.store.getInstance(id);
          if (child && ACTIVE.has(child.status)) return undefined;
          children.push({ id, status: child?.status ?? "failed", result: child?.context.result ?? null, outcome: child?.context.outcome ?? null, error: child?.error ?? (child ? null : "the child run is gone") });
          if (!wait.childIds && child) state = child.state;
        }
        const failed = children.find((c) => c.status !== "completed");
        const single = children.length === 1 ? children[0] : null;
        return {
          kind: "child",
          status: failed ? failed.status : "completed",
          result: single ? single.result : null,
          outcome: single ? single.outcome : null,
          error: failed ? failed.error : null,
          ...(wait.childIds ? { children } : {}),
          ...(state ? { state } : {}),
          ...(wait.data ? { data: wait.data } : {}),
        };
      }
    }
  }

  /** The oldest inbox mail a wait.event takes: its event and key, or a due job when it listens for jobs. */
  protected matchMail(mail: MailRecord[], wait: Extract<WaitSpec, { kind: "event" }>): MailRecord | null {
    const events = mail.filter((m) => (m.kind ?? "event") === "event" && m.hold !== "none");
    return (
      events.find((m) => m.name === wait.event && (wait.key == null || m.key === wait.key)) ??
      (wait.schedulePort && wait.event !== SCHEDULE_DUE_EVENT ? (events.find((m) => m.name === SCHEDULE_DUE_EVENT) ?? null) : null)
    );
  }

  protected consume(d: Drive, m: MailRecord): void {
    if (!d.consumed.includes(m.id!)) d.consumed.push(m.id!);
  }

  /** Listen-only mail (interrupts and handlers ran) is done once seen. */
  protected dropListenOnly(d: Drive, mail: MailRecord[]): void {
    for (const m of mail) if ((m.kind ?? "event") === "event" && m.hold === "none" && (m.seen || d.seen.includes(m.id!))) this.consume(d, m);
  }

  /**
   * The run's interrupts and event handlers for event mail they have not
   * seen, oldest first, and operator gotos. Returns true when the run jumped
   * (current node changed, wait cleared). Cancels end the run here.
   */
  protected async applyListeners(d: Drive, mail: MailRecord[]): Promise<boolean> {
    const { inst, signal } = d;
    let jumped = false;
    for (const m of mail) {
      const version = d.version;
      if (!ACTIVE.has(inst.status)) break;
      if (m.kind === "cancel") {
        await this.finish(d, "cancelled", null, String((m.payload as { reason?: string } | null)?.reason ?? "cancelled"));
        return false;
      }
      if (m.kind === "migrate") {
        this.consume(d, m);
        await this.migrateVersion(d, String((m.payload as { versionId?: string } | null)?.versionId ?? ""));
        continue;
      }
      if (m.kind === "goto") {
        this.consume(d, m);
        const p = (m.payload ?? {}) as { goto?: string; event?: string; payload?: unknown };
        if (p.goto) {
          await this.jump(d, p.goto, p.event ?? "goto", p.payload ?? null);
          jumped = true;
        }
        continue;
      }
      if ((m.kind ?? "event") !== "event" || m.seen || d.seen.includes(m.id!)) continue;
      d.seen.push(m.id!);
      const name = m.name;
      // Handlers run beside the flow; they never move it.
      if ((version.definition.on ?? []).some((h) => h.event === name)) await this.runHandlers(inst, signal, name, m.payload ?? null);
      // cancelOn: the event cancels pending jobs, and fired jobs still unread in the inbox.
      await this.cancelJobsOnEvent(d, name);
      for (const interrupt of version.definition.interrupts ?? []) {
        if (interrupt.event !== name) continue;
        const scope = this.scope(inst, version.settings, { event: m.payload ?? null });
        if (interrupt.when && !truthy(evaluate(interrupt.when, scope))) continue;
        if (interrupt.action === "cancel") {
          await this.finish(d, "cancelled", null, `interrupt: ${name}`);
          return false;
        }
        if (interrupt.goto) {
          await this.jump(d, interrupt.goto, name, m.payload ?? null);
          jumped = true;
          // The event made the jump; a wait must not also take it.
          this.consume(d, m);
        }
        break;
      }
    }
    return jumped;
  }

  /**
   * Move the run to a newer version of its signal. Only when the node it is
   * at (and, while waiting, the wait's node) exists in the new version with
   * the same type; otherwise it stays and the timeline says why.
   */
  protected async migrateVersion(d: Drive, versionId: string): Promise<void> {
    const { inst } = d;
    if (!versionId || versionId === inst.versionId) return;
    const next = await this.version(versionId).catch(() => null);
    if (!next || next.signalId !== inst.signalId) return;
    const node = inst.currentNode ? d.version.definition.nodes.find((n) => n.id === inst.currentNode) : null;
    const target = node ? next.definition.nodes.find((n) => n.id === node.id) : null;
    if (node && (!target || target.type !== node.type)) {
      await this.timeline(inst, inst.currentNode, "version.kept", { versionId, reason: `step "${node.id}" is not in the new version with the same type` });
      return;
    }
    const from = inst.versionId;
    inst.versionId = next.id;
    d.version = next;
    await this.timeline(inst, inst.currentNode, "version.moved", { from, to: next.id, version: next.version });
  }

  /** Move the run to a node, dropping its wait and resources. The caller runs it. */
  protected async jump(d: Drive, goto: string, eventName: string, payload: unknown): Promise<void> {
    const { inst } = d;
    if (!d.version.definition.nodes.some((n) => n.id === goto)) {
      await this.timeline(inst, null, "log.error", { message: `goto: node "${goto}" does not exist` });
      return;
    }
    await this.releaseAll(inst);
    inst.context.event = payload;
    inst.context.lastWait = null;
    inst.context.pending = null;
    inst.currentNode = goto;
    inst.wait = null;
    inst.nextRunAt = null;
    inst.resource = null;
    inst.queuedAt = null;
    inst.status = "running";
    await this.timeline(inst, null, "interrupted", { event: eventName, goto });
  }

  protected async releaseAll(inst: Instance): Promise<void> {
    for (const r of await this.store.heldBy(inst.id)) await this.store.release(r, inst.id);
  }

  /**
   * Cancel the run's pending jobs whose cancelOn lists this event, and any
   * fired job of that kind still waiting unread in the inbox.
   */
  protected async cancelJobsOnEvent(d: Drive, eventName: string): Promise<void> {
    const cancelled = await this.store.cancelScheduleJobs(d.inst.id, { event: eventName }, `event:${eventName}`, this.now());
    if (cancelled.length > 0) await this.scheduleTimeline(cancelled[0], "schedule.cancelled", { reason: `event:${eventName}`, ids: cancelled.map((j) => j.id) });
    for (const m of await this.store.listMail(d.inst.id)) {
      if (m.name !== SCHEDULE_DUE_EVENT || d.consumed.includes(m.id!)) continue;
      const job = m.payload as { id?: string; cancelOn?: string[] } | null;
      if (!job?.id || !job.cancelOn?.includes(eventName)) continue;
      this.consume(d, m);
      await this.store.setScheduleJobStatus(job.id, "cancelled", `event:${eventName}`, this.now());
      await this.timeline(d.inst, null, "schedule.cancelled", { reason: `event:${eventName}`, ids: [job.id], fired: true });
    }
  }

  /** Run steps from the current node until the run parks or ends. */
  protected async runSteps(d: Drive, initial: Resume | null): Promise<void> {
    const { inst, signal } = d;
    let pendingResume = initial;

    for (let steps = 0; steps < MAX_STEPS_PER_RUN; steps++) {
      // Read each step: a migration at a safe point may have moved the run to a new version.
      const version = d.version;
      const nodes = new Map(version.definition.nodes.map((n) => [n.id, n]));
      if (!inst.currentNode) {
        await this.finish(d, "completed", inst.context.last, null);
        return;
      }
      const node = nodes.get(inst.currentNode);
      if (!node) {
        await this.finish(d, "failed", null, `Node "${inst.currentNode}" does not exist`);
        return;
      }

      const entering = pendingResume === null;
      if (entering) inst.context.visits[node.id] = (inst.context.visits[node.id] ?? 0) + 1;

      await this.renewIfNeeded(d);
      if (await this.expireIfTooOld(d)) return;
      let result: NodeResult;
      let thrown: string | null = null;
      try {
        result = await this.withStepGuard(d, node, () => this.executeNode(inst, signal, version, node, pendingResume));
        // An error-kind port retries like a throw when the step's policy says so (HTTP 5xx, a tool error port).
        if (result.kind === "next" && this.isErrorPort(node, result.port) && node.retry?.on?.includes("errorPort")) {
          const used = inst.context.retries[node.id] ?? 0;
          if (used < node.retry.max) {
            await this.retryLater(d, node, used, `${node.name ?? node.id} took its ${result.port} port`);
            return;
          }
        }
      } catch (err) {
        if (err instanceof LeaseLostError) throw err;
        thrown = err instanceof Error ? err.message : String(err);
        const used = inst.context.retries[node.id] ?? 0;
        if (node.retry && used < node.retry.max && (node.retry.on ?? ["throw"]).includes("throw")) {
          await this.retryLater(d, node, used, thrown);
          return;
        }
        result = { kind: "next", port: "error", output: { error: thrown } };
      }
      // The retries are spent or not needed: the next visit of this step starts with all of them.
      inst.context.retries[node.id] = 0;
      pendingResume = null;
      inst.context.pending = null;

      // The step's failure policy, after its retries: a throw or an error-kind port is a failure.
      const failed = thrown !== null || (result.kind === "next" && this.isErrorPort(node, result.port));
      if (failed && result.kind === "next") {
        const message = thrown ?? String((result.output as { error?: unknown } | null)?.error ?? `${node.name ?? node.id} took its ${result.port} port`);
        const okPort = node.onError === "ignore" ? this.firstOkPort(node) : null;
        if (okPort !== null) {
          // Ignored: the path does not change, the run goes on as if the step had completed.
          await this.timeline(inst, node.id, "node.error", { error: message, ignored: true });
          await this.raiseStepError(inst, signal, version, node, message, true);
          result = { kind: "next", port: okPort, output: { error: message, failed: true } };
        } else if (thrown !== null && node.onError !== "continue") {
          await this.timeline(inst, node.id, "node.error", { error: message });
          await this.finish(d, "failed", null, `${node.name ?? node.id}: ${message}`);
          return;
        } else {
          if (thrown !== null) await this.timeline(inst, node.id, "node.error", { error: message });
          if (node.onError === "continue") await this.raiseStepError(inst, signal, version, node, message, false);
        }
      }

      if ("output" in result && result.output !== undefined) {
        inst.context.outputs[node.id] = result.output;
        inst.context.last = result.output;
      }

      // assign: the step keeps what it produced, before the link is followed or the run ends.
      let assigned: string[] = [];
      if (!failed && (result.kind === "next" || result.kind === "end")) {
        try {
          assigned = this.applyAssign(inst, version, node, result.output, result.kind === "next" ? (result.port ?? "out") : null);
        } catch (err) {
          const message = `assign: ${err instanceof Error ? err.message : String(err)}`;
          await this.timeline(inst, node.id, "node.error", { error: message });
          await this.finish(d, "failed", null, `${node.name ?? node.id}: ${message}`);
          return;
        }
      }
      const assignedData = assigned.length ? { assigned } : {};

      if (result.kind === "end") {
        await this.timeline(inst, node.id, "node.end", { status: result.status ?? "completed", output: result.output ?? null, ...(result.outcome ? { outcome: result.outcome } : {}), ...assignedData });
        await this.finish(d, result.status ?? "completed", result.output ?? inst.context.last, result.error ?? null, result.outcome ?? null);
        return;
      }

      // Safe point: mail that arrived during the step.
      const mail = await this.readMail(d);
      if (mail.length > 0) {
        const jumped = await this.applyListeners(d, mail);
        if (!ACTIVE.has(inst.status)) return;
        if (jumped) {
          await this.timeline(inst, node.id, "node.done", { port: result.kind === "next" ? (result.port ?? "out") : result.kind, output: summarize("output" in result ? result.output : null), interrupted: true, ...assignedData });
          // A step that started an operation and was jumped away from still holds it: its wait is gone, the result will be dropped.
          continue;
        }
      }

      if (result.kind !== "next") {
        const wait = this.waitFrom(node, result);
        if (wait.kind === "event") {
          // An event that came while the run was busy resumes the step at once.
          const taken = this.matchMail(await this.readMail(d), wait);
          if (taken) {
            this.consume(d, taken);
            await this.timeline(inst, node.id, "mail.delivered", { event: taken.name });
            inst.context.lastWait = { event: wait.event, key: wait.key ?? null };
            pendingResume = { kind: "event", payload: taken.payload ?? null, data: wait.data, name: taken.name, key: taken.key };
            continue;
          }
        }
        if (wait.kind === "child") {
          const ids = wait.childIds ?? [wait.childId];
          // Run the children, then look again: a child that ended before this run parked woke nobody.
          d.afterUnlock.push(async () => {
            for (const id of ids) await this.drive(id);
            await this.drive(inst.id);
          });
        }
        if (wait.kind === "resource") {
          inst.priority = normalizePriority(result.kind === "wait.resource" ? (result.priority ?? 0) : 0);
          d.afterUnlock.push(() => this.dispatchResources());
        }
        await this.park(d, wait);
        await this.timeline(inst, node.id, `wait.${result.kind.slice(5)}`, waitSummary(inst.wait));
        return;
      }

      const port = result.port ?? "out";
      await this.timeline(inst, node.id, "node.done", { port, output: summarize(result.output), ...assignedData });
      const nextNode = nextFrom(d.version.definition, node.id, port);
      if (!nextNode && port === "error") {
        await this.finish(d, "failed", null, String((result.output as { error?: string })?.error ?? "error"));
        return;
      }
      inst.currentNode = nextNode;
      inst.context.lastWait = null;
      inst.updatedAt = this.now();
    }
    await this.finish(d, "failed", null, `Stopped after ${MAX_STEPS_PER_RUN} steps without waiting: check for a loop with no wait`);
  }

  /** A run past its signal's maxAgeDays fails instead of going on. Returns true when it ended. */
  protected async expireIfTooOld(d: Drive): Promise<boolean> {
    const days = d.version.definition.maxAgeDays;
    if (!days || this.now() - d.inst.createdAt <= days * 86_400_000) return false;
    await this.finish(d, "failed", null, `Run is older than ${days} days (maxAgeDays)`);
    return true;
  }

  /** Park the step for another attempt, after a delay that grows by the policy's backoff. */
  protected async retryLater(d: Drive, node: NodeDef, used: number, error: string): Promise<void> {
    const { inst } = d;
    const policy = node.retry!;
    inst.context.retries[node.id] = used + 1;
    const delay = Math.min(policy.delaySeconds * Math.pow(policy.backoff ?? 1, used), policy.maxDelaySeconds ?? Number.POSITIVE_INFINITY);
    await this.timeline(inst, node.id, "node.retry", { error, attempt: used + 1, delaySeconds: delay });
    // Retry re-enters the node later; the visit count stays (same idempotency keys).
    inst.context.visits[node.id] = Math.max(0, (inst.context.visits[node.id] ?? 1) - 1);
    await this.park(d, { kind: "timer", node: node.id, port: "__enter", until: this.now() + delay * 1000 });
  }

  /**
   * Run one step with a time limit (node.timeoutSeconds, else
   * SIGNAL_STEP_TIMEOUT_MS, default 4 minutes) and keep the run's lease alive
   * while it runs. A step over its limit throws (retry / onError apply); the
   * call it made is not cancelled, and `once` keeps a late result from
   * repeating the write.
   */
  protected async withStepGuard<T>(d: Drive, node: NodeDef, run: () => Promise<T>): Promise<T> {
    const limitMs = node.timeoutSeconds && node.timeoutSeconds > 0 ? node.timeoutSeconds * 1000 : STEP_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const heartbeat = setInterval(() => {
      const until = this.now() + LOCK_MS;
      void this.store.renewLock(d.inst.id, d.owner, until).then(
        (ok) => {
          if (ok) d.leaseUntil = until;
          else d.lost = true;
        },
        (err: unknown) => this.adapters.log?.("warn", `run ${d.inst.id}: lease renewal failed`, { error: err instanceof Error ? err.message : String(err) }),
      );
    }, HEARTBEAT_MS);
    heartbeat.unref();
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.metrics.stepTimeouts++;
            reject(new Error(`step timed out after ${Math.round(limitMs / 1000)} s`));
          }, limitMs);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
      if (d.lost) {
        this.metrics.leaseLost++;
        throw new LeaseLostError(d.inst.id);
      }
    }
  }

  protected async renewIfNeeded(d: Drive): Promise<void> {
    if (d.leaseUntil - this.now() > RENEW_BEFORE_MS) return;
    const until = this.now() + LOCK_MS;
    if (!(await this.store.renewLock(d.inst.id, d.owner, until))) {
      d.lost = true;
      throw new LeaseLostError(d.inst.id);
    }
    d.leaseUntil = until;
  }

  protected waitFrom(node: NodeDef, result: Exclude<NodeResult, { kind: "next" } | { kind: "end" }>): WaitSpec {
    switch (result.kind) {
      case "wait.timer":
        return { kind: "timer", node: node.id, port: result.port ?? "out", until: result.until, data: result.data };
      case "wait.event":
        return {
          kind: "event",
          node: node.id,
          event: result.event,
          key: result.key ?? null,
          port: result.port ?? "out",
          timeoutAt: result.timeoutAt ?? null,
          timeoutPort: result.timeoutPort ?? "timeout",
          schedulePort: result.schedulePort ?? null,
          data: result.data,
        };
      case "wait.resource":
        return { kind: "resource", node: node.id, resource: result.resource, port: result.port ?? "out", window: result.window ?? null, data: result.data };
      case "wait.child":
        return { kind: "child", node: node.id, childId: result.childId, port: result.port ?? "out", failPort: result.failPort ?? "error", ...(result.childIds ? { childIds: result.childIds } : {}), ...(result.data ? { data: result.data } : {}) };
    }
  }

  /** Fenced save of the drive's run, committing consumed and seen mail with it. */
  protected async save(d: Drive): Promise<void> {
    d.inst.updatedAt = this.now();
    const ok = await this.store.saveInstance(d.inst, d.owner, { deleteMail: d.consumed, seenMail: d.seen });
    if (!ok) {
      d.lost = true;
      throw new LeaseLostError(d.inst.id);
    }
    d.consumed = [];
    d.seen = [];
  }

  protected async park(d: Drive, wait: WaitSpec): Promise<void> {
    const { inst } = d;
    // Event mail nobody can take any more: listen-only mail that was seen.
    this.dropListenOnly(d, await this.readMail(d));
    inst.status = "waiting";
    inst.wait = wait;
    inst.currentNode = wait.node;
    inst.context.lastWait = null;
    inst.context.pending = null;
    inst.context.recoveries = 0;
    inst.nextRunAt = wait.kind === "timer" ? wait.until : wait.kind === "event" ? (wait.timeoutAt ?? null) : null;
    if (wait.kind === "resource") {
      inst.resource = wait.resource;
      inst.queuedAt = inst.queuedAt ?? this.now();
    } else {
      inst.resource = null;
      inst.queuedAt = null;
    }
    await this.save(d);
  }

  protected async finish(d: Drive, status: "completed" | "failed" | "cancelled", result: unknown, error: string | null, outcome: string | null = null): Promise<void> {
    const { inst } = d;
    if (status === "failed" && d.version.definition.onFailure?.length) await this.runFailureSteps(d, error);
    await this.releaseAll(inst);
    inst.status = status;
    inst.context.result = result ?? null;
    inst.context.outcome = outcome;
    inst.context.pending = null;
    inst.context.lastWait = null;
    inst.error = error;
    inst.wait = null;
    inst.nextRunAt = null;
    inst.resource = null;
    inst.queuedAt = null;
    inst.completedAt = this.now();
    await this.save(d);
    // Unread mail goes with the run; fired jobs it never read are marked cancelled.
    for (const m of await this.store.clearMail(inst.id)) {
      const job = m.name === SCHEDULE_DUE_EVENT ? (m.payload as { id?: string } | null) : null;
      if (job?.id) await this.store.setScheduleJobStatus(job.id, "cancelled", "run_ended", this.now());
    }
    await this.cancelJobsOnEnd(inst);
    const asks = await this.store.cancelAsks(inst.id, this.now());
    if (asks > 0) await this.timeline(inst, null, "ask.cancelled", { count: asks, reason: "run_ended" });
    await this.timeline(inst, null, status, error ? { error } : { result: summarize(result), ...(outcome ? { outcome } : {}) });
    if (status === "failed") {
      await this.store.notify(
        { signalId: inst.signalId, instanceId: inst.id, level: "error", title: `${inst.signalSlug} failed for ${inst.subjectType} ${inst.subjectId}`, body: error ?? "" },
        this.now(),
      );
    }
    d.afterUnlock.push(() => this.afterEnd(inst));
  }

  /** A finished run plans nothing: cancel its pending jobs (reason run_ended). */
  protected async cancelJobsOnEnd(inst: Instance): Promise<void> {
    const cancelled = await this.store.cancelScheduleJobs(inst.id, { all: true }, "run_ended", this.now());
    if (cancelled.length === 0) return;
    await this.timeline(inst, inst.currentNode, "log.warn", {
      message: `Run ended with ${cancelled.length} pending scheduled job(s); cancelled`,
      data: { ids: cancelled.map((j) => j.id), actions: cancelled.map((j) => j.action) },
    });
    await this.timeline(inst, null, "schedule.cancelled", { reason: "run_ended", ids: cancelled.map((j) => j.id) });
  }

  /** After a run ended and was unlocked: wake a parent waiting on it, cancel its children, let freed resources move. */
  protected async afterEnd(inst: Instance): Promise<void> {
    if (inst.parentId) {
      const parent = await this.store.getInstance(inst.parentId);
      if (parent?.status === "waiting" && parent.wait?.kind === "child" && (parent.wait.childId === inst.id || parent.wait.childIds?.includes(inst.id))) {
        await this.putMail(parent, { kind: "nudge", name: MAIL.nudge, key: null, payload: { child: inst.id } });
        await this.drive(parent.id);
      }
    }
    if (inst.status !== "completed") {
      for (const child of await this.store.activeChildren(inst.id)) {
        if (child.context.parentLink === "detach") continue;
        await this.cancel(child.id, `parent run ${inst.status}`);
      }
    }
    await this.dispatchResources();
  }

  /**
   * The signal's onFailure steps, before a failed run ends: quick steps only
   * (handler-safe), each failure logged and skipped. They see event.error and
   * event.node.
   */
  protected async runFailureSteps(d: Drive, error: string | null): Promise<void> {
    const { inst, signal, version } = d;
    const saved = { event: inst.context.event, last: inst.context.last };
    const payload = { error, node: inst.currentNode };
    await this.timeline(inst, null, "on.failure", payload);
    try {
      for (const step of version.definition.onFailure ?? []) {
        inst.context.event = payload;
        try {
          if (!getNodeType(step.type)?.handlerSafe) throw new Error(`step type "${step.type}" cannot run on failure`);
          const res = await this.executeNode(inst, signal, version, step, null);
          if (res.kind !== "next") throw new Error(`failure steps cannot wait or end (got ${res.kind})`);
          if (res.output !== undefined) inst.context.outputs[step.id] = res.output;
          const port = res.port ?? "out";
          const assigned = this.isErrorPort(step, port) ? [] : this.applyAssign(inst, version, step, res.output, port);
          await this.timeline(inst, step.id, "node.done", { port, output: summarize(res.output), onFailure: true, ...(assigned.length ? { assigned } : {}) });
        } catch (err) {
          await this.timeline(inst, step.id, "node.error", { error: err instanceof Error ? err.message : String(err), onFailure: true });
        }
      }
    } finally {
      inst.context.event = saved.event;
      inst.context.last = saved.last;
    }
  }

  /** Start a run for a schedule/poll trigger's subject, unless the subject has one. */
  async startForTrigger(signal: SignalRecord, trigger: TriggerDef, subject: SubjectRef, input: unknown): Promise<string | null> {
    const existing = await this.store.findActiveBySubject(signal.id, subject.type, subject.id);
    if (existing.length > 0) return null;
    // A subject whose run ended recently stays out (e.g. a lead the run closed
    // that the source still lists until the CRM catches up).
    const cooldown = trigger.type === "poll" ? (trigger.restartAfterMinutes ?? null) : null;
    if (cooldown !== null) {
      const ended = await this.store.lastEndedAt(signal.id, subject.type, subject.id);
      if (ended !== null && (cooldown === 0 || this.now() - ended < cooldown * 60_000)) return null;
    }
    try {
      const inst = await this.start({ signal, subject, input, entry: trigger.entry, exclusive: true });
      return inst.id;
    } catch (err) {
      if (err instanceof ExclusiveConflictError) return null;
      throw err;
    }
  }
}
