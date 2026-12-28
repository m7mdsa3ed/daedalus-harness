import crypto from "node:crypto";
import { evaluate, resolveValue } from "../expr.js";
import type { Instance, NodeDef, ScheduleJob, SignalRecord, SignalVersionRecord } from "../types.js";
import type { NodeContext, NodeResult, NodeServices, Resume } from "../nodes/types.js";
import { getNodeType, portsOf } from "../nodes/registry.js";
import { bindCapability, MissingCapabilityError } from "../capabilities.js";
import { STEP_ERROR_EVENT } from "../events.js";
import { applyStateOps } from "../stateOps.js";
import { RuntimeBase, type EffectCaller, seededRandom, resolveConfig, truthy, summarize, redactSecrets } from "./base.js";

/**
 * Step execution: the context a step runs with (ctx.effect, ctx.random) and the services it may call, and event handlers (definition.on).
 */

export abstract class RuntimeServices extends RuntimeBase {

  // ─── Event handlers (definition.on) ────────────────────────────────────────

  /**
   * Run the run's handlers for one event, in memory; the caller holds the
   * lease and saves. The main flow's `event` and `last` are kept. Returns how
   * many handlers ran.
   */
  async runHandlers(inst: Instance, signal: SignalRecord, name: string, payload: unknown): Promise<number> {
    const version = await this.version(inst.versionId);
    const handlers = (version.definition.on ?? []).filter((h) => h.event === name);
    if (handlers.length === 0) return 0;
    const saved = { event: inst.context.event, last: inst.context.last };
    let ran = 0;
    try {
      for (const handler of handlers) {
        const scope = this.scope(inst, version.settings, { event: payload });
        if (handler.when && !truthy(evaluate(handler.when, scope))) continue;
        ran++;
        await this.timeline(inst, null, "on.event", { handler: handler.id, event: name });
        for (const step of handler.steps) {
          inst.context.visits[step.id] = (inst.context.visits[step.id] ?? 0) + 1;
          inst.context.event = payload;
          try {
            if (!getNodeType(step.type)?.handlerSafe) throw new Error(`step type "${step.type}" cannot run in an event handler`);
            const result = await this.executeNode(inst, signal, version, step, null);
            if (result.kind !== "next") throw new Error(`handler steps cannot wait or end (got ${result.kind})`);
            if (result.output !== undefined) inst.context.outputs[step.id] = result.output;
            const port = result.port ?? "out";
            const assigned = this.isErrorPort(step, port) ? [] : this.applyAssign(inst, version, step, result.output, port);
            await this.timeline(inst, step.id, "node.done", { port, output: summarize(result.output), handler: handler.id, ...(assigned.length ? { assigned } : {}) });
          } catch (err) {
            await this.timeline(inst, step.id, "node.error", { error: err instanceof Error ? err.message : String(err), handler: handler.id });
            break;
          }
        }
      }
    } finally {
      inst.context.event = saved.event;
      inst.context.last = saved.last;
    }
    return ran;
  }

  /**
   * A step's error was continued or ignored: run the run's own step.error
   * handlers inline, before the run moves on. `info` is the step's errorInfo
   * resolved in the run's scope plus `error` (null when it has none).
   */
  protected async raiseStepError(inst: Instance, signal: SignalRecord, version: SignalVersionRecord, node: NodeDef, error: string, ignored: boolean): Promise<void> {
    if (!(version.definition.on ?? []).some((h) => h.event === STEP_ERROR_EVENT)) return;
    let info: unknown = null;
    if (node.errorInfo !== undefined && node.errorInfo !== null) {
      try {
        info = resolveValue(node.errorInfo, this.scope(inst, version.settings, { error }));
      } catch (err) {
        await this.timeline(inst, node.id, "log.warn", { message: `errorInfo could not be resolved: ${err instanceof Error ? err.message : String(err)}`, data: null });
      }
    }
    await this.runHandlers(inst, signal, STEP_ERROR_EVENT, { node: { id: node.id, name: node.name ?? null, type: node.type }, error, ignored, info });
  }

  protected isErrorPort(node: NodeDef, port: string | undefined): boolean {
    if (!port) return false;
    if (port === "error") return true;
    return portsOf(node.type, node.config ?? {}).find((p) => p.id === port)?.kind === "error";
  }

  /** The port a step whose failure is ignored goes on through: its first non-error port, or null when it has none. */
  protected firstOkPort(node: NodeDef): string | null {
    return portsOf(node.type, node.config ?? {}).find((p) => p.id !== "error" && p.kind !== "error")?.id ?? null;
  }

  /**
   * Apply a completed step's `assign` ops to the run's state. Expressions see
   * the run's scope with `last` and `output` = the step's output and `port` =
   * the port taken (null for a step that ends the run). Returns the paths written.
   */
  protected applyAssign(inst: Instance, version: SignalVersionRecord, node: NodeDef, output: unknown, port: string | null): string[] {
    if (node.assign === undefined || node.assign === null) return [];
    const scope = this.scope(inst, version.settings, { last: output === undefined ? inst.context.last : output, output: output ?? null, port });
    return Object.keys(applyStateOps(inst.state, node.assign, (value, extra) => resolveValue(value, { ...scope, ...extra })));
  }

  protected async executeNode(
    inst: Instance,
    signal: SignalRecord,
    version: SignalVersionRecord,
    node: NodeDef,
    resume: Resume | null,
  ): Promise<NodeResult> {
    const spec = getNodeType(node.type);
    if (!spec) throw new Error(`Unknown node type "${node.type}"`);


    const scope = this.scope(inst, version.settings, resume?.kind === "event" ? { event: resume.payload ?? null } : {});
    if (resume?.kind === "event") inst.context.event = resume.payload ?? null;
    const visit = inst.context.visits[node.id] ?? 1;
    const services = this.services(inst, signal);
    const effectKey = (suffix?: string) => `${inst.id}:${node.id}:${visit}${suffix ? `:${suffix}` : ""}`;
    let draws = 0;
    const config = resolveConfig(node, spec.lazy, scope);
    // What the step was handed, journaled on entry (not on a resume, which is the same visit) so a run can be traced value by value.
    if (resume === null) await this.timeline(inst, node.id, "node.start", { config: summarize(redactSecrets(config)) });
    const ctx: NodeContext = {
      instance: inst,
      node,
      signal,
      version,
      rawConfig: node.config ?? {},
      config,
      scope,
      services,
      resume,
      evaluate: (value, extra) => resolveValue(value, extra ? { ...scope, ...extra } : scope),
      effectKey,
      effect: async (run, options) => {
        if (services.dryRun) {
          const value = await options.dry();
          await services.log("info", `dry run: skipped ${options.label ?? node.type}`, summarize(value));
          return value;
        }
        if (options.once === false) return run();
        return services.once(effectKey(options.suffix), run, { rerunUnknown: options.rerunUnknown });
      },
      random: () => seededRandom(`${inst.id}:${node.id}:${visit}:${draws++}`),
    };
    return spec.execute(ctx);
  }

  protected services(inst: Instance, signal: SignalRecord): NodeServices {
    const dryRun = inst.context.dryRun === true || signal.status === "dry_run";
    // Dry runs count in their own namespace, so they never move a live run's limits or rotation.
    const counterKey = (key: string) => (dryRun ? `dry:${key}` : key);
    const store = this.store;
    const now = () => this.now();
    const self = this;
    const caller = (): EffectCaller => ({ signalId: signal.id, instanceId: inst.id, nodeId: inst.currentNode });
    return {
      now,
      dryRun,
      callTool: (server, tool, args) => this.adapters.callTool(server, tool, args, caller()),
      generate: (input) => this.adapters.generate(input, caller()),
      classify: (input) => this.adapters.classify(input, caller()),
      http: (input) => this.adapters.http(input, caller()),
      capability: ((name: string) => {
        const impl = this.adapters.capabilities?.[name];
        if (!impl) throw new MissingCapabilityError(name);
        return bindCapability(impl, caller);
      }) as NodeServices["capability"],
      raise: (name, payload) => self.runHandlers(inst, signal, name, payload),
      emit: async (event) => {
        await self.emit(
          { name: event.name, key: event.key ?? null, subject: event.subject ?? null, payload: event.payload ?? null },
          { kind: "signal", origin: `${inst.signalSlug}/${inst.currentNode ?? "?"}`, signalId: inst.signalId, instanceId: inst.id, ...(dryRun ? { dryRun: true } : {}) },
        );
      },
      startChild: async ({ signal: slug, subject, input, parent, nodeId, detach, state }) => {
        const child = await self.start({ signal: slug, subject, input, parent: { id: parent.id, nodeId, detach }, runNow: false, dryRun, ...(state ? { state } : {}) });
        return child.id;
      },
      counters: {
        get: async (keys) => {
          const got = await store.getCounters(keys.map(counterKey));
          return Object.fromEntries(keys.filter((k) => counterKey(k) in got).map((k) => [k, got[counterKey(k)]]));
        },
        increment: (key, by) => store.incrementCounter(counterKey(key), by, now()),
      },
      resources: {
        tryAcquire: async (resource, instanceId, options) => {
          const r = await store.getResource(resource);
          if (r.paused) return false;
          // Queued instances keep their turn: only take capacity nobody waits for,
          // unless the caller cannot wait (an inbound call that is ringing now).
          if (!options?.jumpQueue && (await store.queuedOn(resource)).length > 0) return false;
          const ok = await store.acquire(resource, instanceId, now());
          if (ok) await self.timeline(inst, null, "resource.acquired", { resource });
          return ok;
        },
        release: async (resource, instanceId) => {
          const released = await store.release(resource, instanceId);
          if (released) await self.timeline(inst, null, "resource.released", { resource });
          return released;
        },
        setPaused: async (resource, paused) => {
          await store.setResourcePaused(resource, paused);
          await self.timeline(inst, null, paused ? "resource.paused" : "resource.resumed", { resource });
        },
      },
      notify: (n) => store.notify({ nodeId: inst.currentNode, ...(dryRun ? { dryRun: true } : {}), ...n }, now()),
      createAsk: async ({ fullScreen, ...input }) => {
        const id = `wft_${crypto.randomBytes(9).toString("base64url")}`;
        await store.createAsk({ ...input, id, instanceId: inst.id, signalId: inst.signalId, status: "open", outcome: null, values: null, completedBy: null, createdAt: now(), completedAt: null });
        await store.notify({ signalId: inst.signalId, instanceId: inst.id, nodeId: inst.currentNode, ...(dryRun ? { dryRun: true } : {}), level: "info", push: true, fullScreen, title: input.title, body: input.body, data: { askId: id, kind: input.kind, assignee: input.assignee } }, now());
        await self.timeline(inst, inst.currentNode, "ask.created", { askId: id, kind: input.kind, title: input.title });
        return id;
      },
      countersAtomic: {
        incrementIfBelow: (key, by, max) => store.incrementCounterIfBelow(counterKey(key), by, max, now()),
        set: (key, value) => store.setCounter(counterKey(key), value, now()),
      },
      schedule: {
        add: async (input) => {
          const job: ScheduleJob = {
            id: crypto.randomUUID(),
            instanceId: inst.id,
            signalId: inst.signalId,
            at: input.at,
            action: input.action,
            data: input.data ?? null,
            key: input.key ?? null,
            cancelOn: input.cancelOn ?? [],
            source: input.source ?? "signal",
            nodeId: inst.currentNode,
            status: "pending",
            createdAt: now(),
            firedAt: null,
            cancelledAt: null,
            error: null,
          };
          const added = await store.addScheduleJob(job);
          await self.timeline(inst, inst.currentNode, "schedule.added", {
            id: job.id,
            action: job.action,
            at: new Date(job.at).toISOString(),
            key: job.key,
            replaced: added.replaced.map((j) => j.id),
          });
          return added;
        },
        cancel: async (filter, reason) => {
          const cancelled = await store.cancelScheduleJobs(inst.id, filter, reason, now());
          if (cancelled.length > 0) await self.timeline(inst, inst.currentNode, "schedule.cancelled", { reason, ids: cancelled.map((j) => j.id) });
          return cancelled;
        },
        next: (action) => store.nextScheduleJob(inst.id, action),
        list: () => store.listScheduleJobs(inst.id),
        get: async (id) => {
          const job = await store.getScheduleJob(id);
          return job && job.instanceId === inst.id ? job : null;
        },
        done: async (id, error) => {
          const job = await store.getScheduleJob(id);
          if (!job || job.instanceId !== inst.id) return null;
          if (error) await store.failScheduleJob(id, error);
          else if (job.status === "pending") await store.completeScheduleJob(id, now());
          return store.getScheduleJob(id);
        },
      },
      once: async <T,>(key: string, fn: () => Promise<T>, options?: { rerunUnknown?: boolean }): Promise<T> => {
        const existing = await store.getOutbox(key);
        if (existing?.status === "done") return existing.result as T;
        if (existing?.status === "pending" && !options?.rerunUnknown) {
          // Started before a crash and never recorded: it may have happened.
          throw new Error(`Side effect ${key} was interrupted before its result was recorded; it may or may not have happened`);
        }
        await store.putOutbox(key, inst.id, "pending", null, now());
        try {
          const result = await fn();
          await store.putOutbox(key, inst.id, "done", result ?? null, now());
          return result;
        } catch (err) {
          await store.putOutbox(key, inst.id, "failed", { error: err instanceof Error ? err.message : String(err) }, now());
          throw err;
        }
      },
      log: async (level, message, data) => {
        await self.timeline(inst, inst.currentNode, `log.${level}`, { message, data: data ?? null });
        this.adapters.log?.(level, message, data);
      },
    };
  }
}
