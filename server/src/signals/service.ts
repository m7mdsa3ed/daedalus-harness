/*
 * The signal engine, wired into the harness.
 *
 * `SignalRuntime` (runtime/) knows nothing about the harness: it asks its
 * adapters for tools, models and HTTP, and its capabilities for agent turns. This module is where those are answered:
 *
 *   tool          a library MCP row, through `invokeMcp` on the pooled client
 *   generate      a profile's OpenAI-compatible endpoint (`ai.ts`)
 *   classify      the decision lane (`decide.ts`)
 *   http          `fetch`, with a timeout
 *   thread        an agent turn in a real harness thread (`SignalThreads`)
 *
 * It also owns the scheduler loop (`SIGNAL_TICK_MS`, default 5s): recovery,
 * due jobs, timers, inbox mail, resources, then schedule and poll triggers.
 * One process, but correct at the database level (leases, the exclusive
 * index), so a second would not double anything.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, signalResources, signalTriggerState, signals as signalsTable } from "../db/index.js";
import { decide } from "../decide.js";
import { callHelper } from "../helpers/call.js";
import { HttpError } from "../http-error.js";
import { mcpServers as mcpLibrary } from "../library.js";
import { invokeMcp } from "../mcp-check.js";
import { getProject } from "../projects.js";
import { addKnowledge } from "../knowledge.js";
import { createTask } from "../tasks-board.js";
import { addOrUpdateReport } from "../notifications.js";
import { firstStatusId } from "../boards.js";
import type { AgentTurnCompleted, RecordsCapability } from "./capabilities.js";
import { serverEvents } from "../server-events.js";
import { mcpServersFor } from "../sessions.js";
import { sideTarget } from "../side-models.js";
import { isInWindow } from "./calendar.js";
import { fromDecisionAnswers, toDecisionQuestions } from "./classify.js";
import { cronDue } from "./cron.js";
import { resolveValue } from "./expr.js";
import { parseToolResult } from "./nodes/integration.js";
import { PgStore, toSignalRecord } from "./pgStore.js";
import { SignalRuntime, type RuntimeAdapters } from "./runtime.js";
import { LiveRuns } from "./simLive.js";
import { triggerTimezone } from "./timezones.js";
import type { McpServerDef } from "../library.js";
import type { SessionManager } from "../sessions.js";
import { SIGNAL_LIMITS, SignalThreads } from "./threads.js";
import { SignalHarnessEvents } from "./harness-events.js";
import { THREADS_RESOURCE } from "./capabilities.js";
import type { PollHttpSource, SignalRecord, TriggerDef } from "./types.js";

/** How long one MCP tool call may take before the step fails. */
const MCP_TIMEOUT_MS = Number(process.env.SIGNAL_MCP_TIMEOUT_MS ?? 120_000);
const HTTP_TIMEOUT_MS = 30_000;
const RECONCILE_EVERY_MS = 5 * 60_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;

export type SignalLog = (level: "info" | "warn" | "error", message: string, data?: unknown) => void;

const log: SignalLog = (level, message, data) => {
  const line = `[signals] ${message}`;
  if (level === "error") console.error(line, data ?? "");
  else if (level === "warn") console.warn(line, data ?? "");
  else console.log(line, data === undefined ? "" : JSON.stringify(data));
};

/**
 * A library MCP row by name (what a step's `server` field holds) or by id.
 * Resolved the way a thread's link is: an OAuth row through the shim, a
 * built-in only where it can resolve without a thread.
 */
async function resolveServer(signal: SignalRecord | null, server: string) {
  const rows = await mcpLibrary.list();
  const row = rows.find((r: McpServerDef) => r.id === server) ?? rows.find((r: McpServerDef) => r.name === server);
  if (!row) throw new Error(`MCP server "${server}" is not in the library (Settings > MCP servers)`);
  const projectId = signal ? await projectOf(signal.id) : null;
  const project = projectId ? await getProject(projectId) : undefined;
  const { servers, skipped } = await mcpServersFor({ mcpServerIds: [row.id] }, project ?? { id: projectId ?? "" });
  if (skipped.length) throw new Error(`MCP server "${row.name}" needs to be connected first (Settings > MCP servers)`);
  const def = servers[0];
  if (!def) throw new Error(`MCP server "${row.name}" cannot be called from a signal (a built-in that only exists inside a thread)`);
  return { id: row.id, name: row.name, def };
}

const projectCache = new Map<string, string>();
async function projectOf(signalId: string): Promise<string | null> {
  const cached = projectCache.get(signalId);
  if (cached) return cached;
  const [row] = await db.select({ projectId: signalsTable.projectId }).from(signalsTable).where(eq(signalsTable.id, signalId)).limit(1);
  if (row) projectCache.set(signalId, row.projectId);
  return row?.projectId ?? null;
}

/** An MCP answer as a step reads it: structured content when there is some, else the text. */
function mcpAnswer(result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const r = result as { structuredContent?: unknown; content?: Array<{ type?: string; text?: string }> };
  if (r.structuredContent !== undefined) return r.structuredContent;
  const text = (r.content ?? []).filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
  return text ? parseToolResult(text) : result;
}

export type SignalServiceDeps = {
  capabilities: RuntimeAdapters["capabilities"];
  reconcile?: RuntimeAdapters["reconcile"];
};

/**
 * Knowledge entries and board cards, written the way the old after-actions
 * wrote them: the entry in the signal's own project, the card on the named
 * board's first column unless a column is named.
 */
const harnessRecords: RecordsCapability = {
  async addKnowledge(input, caller) {
    const projectId = caller ? await projectOf(caller.signalId) : null;
    if (!projectId) throw new Error("Add knowledge: the signal has no project");
    const entry = await addKnowledge(projectId, input);
    return { id: entry.id };
  },
  async createTask(input) {
    const statusId = input.statusId ?? (input.boardId ? await firstStatusId(input.boardId) : undefined);
    const task = await createTask({ title: input.title, description: input.description, boardId: input.boardId, statusId, labels: input.labels });
    return { id: task.id };
  },
  async writeReport(input, caller) {
    const projectId = caller ? await projectOf(caller.signalId) : null;
    const report = await addOrUpdateReport({
      reportKey: input.key,
      projectId,
      title: input.title,
      body: input.body ?? undefined,
      data: input.data,
    });
    return { id: report.id, key: input.key };
  },
};

/** What the harness hands the engine: the threads it spawns. */
export type SignalHarness = { sessions: SessionManager };

/**
 * The runtime's adapters. A tool error (`isError`) is the tool's answer and
 * fails the step; a call that never happened (transport, timeout) throws too,
 * and `retry` / `onError` on the step decide what follows.
 */
export function harnessAdapters(deps: SignalServiceDeps, store: PgStore): RuntimeAdapters {
  return {
    async callTool(server, tool, args, caller) {
      const signal = caller ? await store.getSignal(caller.signalId) : null;
      // Errors name the row, not the step's spelling of it: a step may hold the row's id.
      const { id, name, def } = await resolveServer(signal, server);
      const res = await Promise.race([
        invokeMcp(id, def, { kind: "tool", name: tool, args }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${name}.${tool} timed out after ${MCP_TIMEOUT_MS / 1000}s`)), MCP_TIMEOUT_MS).unref()),
      ]);
      if (!res.ok) throw new Error(res.error ?? `${name}.${tool} failed`);
      const result = res.result as { isError?: boolean } | undefined;
      if (result?.isError) throw new Error(`${name}.${tool}: ${String(mcpAnswer(result)).slice(0, 2000)}`);
      return mcpAnswer(result);
    },
    async generate(input, caller) {
      if (!!input.profileId !== !!input.model) throw new HttpError("an AI step names both a profile and a model, or neither", 400);
      const answer = await callHelper("ai-step", { prompt: input.prompt }, {
        // Scoped to the run and step, and cascaded with the signal: the run page can open what the step was asked.
        scope: caller ? `run:${caller.instanceId}:${caller.nodeId ?? ""}` : "",
        signalId: caller?.signalId ?? null,
        profileId: input.profileId,
        model: input.model,
        overrides: { ...(input.system ? { system: input.system } : {}), ...(input.schema ? { output: input.schema } : {}) },
      });
      return input.schema ? { text: JSON.stringify(answer.object), object: answer.object } : { text: answer.text, object: null };
    },
    async classify(input) {
      const target = await decisionTarget(input.profileId, input.model);
      const decided = await decide(target.profile, { model: target.model, state: input.state, questions: toDecisionQuestions(input.questions) });
      return { model: decided.model, answers: fromDecisionAnswers(input.questions, decided.answers), usage: { inputTokens: 0, outputTokens: 0, cost: 0 } };
    },
    async http(input) {
      const res = await fetch(input.url, {
        method: input.method,
        headers: { "content-type": "application/json", ...(input.headers ?? {}) },
        body: input.body === undefined || input.method === "GET" ? undefined : typeof input.body === "string" ? input.body : JSON.stringify(input.body),
        signal: AbortSignal.timeout(input.timeoutMs ?? HTTP_TIMEOUT_MS),
      });
      const text = await res.text();
      return { status: res.status, body: parseToolResult(text) };
    },
    capabilities: deps.capabilities,
    ...(deps.reconcile ? { reconcile: deps.reconcile } : {}),
    log,
  };
}

/** The (profile, model) a classify step runs on: both named, or the decision lane's default. */
async function decisionTarget(profileId: string | null | undefined, model: string | null | undefined) {
  return sideTarget("decision", { profileId: profileId ?? undefined, model: model ?? undefined });
}

/** Trigger bookkeeping: last run, last error, poll revisions, credentials. */
async function triggerRow(signalId: string, triggerId: string) {
  const [row] = await db
    .select()
    .from(signalTriggerState)
    .where(and(eq(signalTriggerState.signalId, signalId), eq(signalTriggerState.triggerId, triggerId)))
    .limit(1);
  return row ?? null;
}

async function markTrigger(signalId: string, triggerId: string, now: number, error: string | null, seen?: Record<string, string>) {
  await db
    .insert(signalTriggerState)
    .values({ signalId, triggerId, lastRunAt: now, lastError: error, ...(seen ? { seen } : {}) })
    .onConflictDoUpdate({
      target: [signalTriggerState.signalId, signalTriggerState.triggerId],
      set: { lastRunAt: now, lastError: error, ...(seen ? { seen } : {}) },
    });
}

/**
 * The request a poll trigger's HTTP source sends: templates resolved over the
 * scope, and the credential read from its setting now (never stored in the
 * definition). A missing credential setting fails the poll rather than sending
 * an unauthenticated request.
 */
export function pollHttpRequest(source: PollHttpSource, settings: Record<string, unknown>, scope: Record<string, unknown>) {
  const method = String(resolveValue(source.method ?? "GET", scope) || "GET").toUpperCase();
  const url = String(resolveValue(source.url, scope) ?? "");
  if (!/^https?:\/\//i.test(url)) throw new Error(`Poll URL must be http(s): "${url}"`);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries((resolveValue(source.headers ?? {}, scope) ?? {}) as Record<string, unknown>)) headers[k] = String(v);
  if (source.credential?.setting) {
    const secret = settings[source.credential.setting];
    if (secret == null || secret === "") throw new Error(`Poll credential setting "${source.credential.setting}" is empty`);
    const v = String(secret);
    const scheme = source.credential.scheme ?? "bearer";
    if (scheme === "header") {
      if (!source.credential.header) throw new Error("Poll credential scheme \"header\" needs a header name");
      headers[source.credential.header] = v;
    } else headers.Authorization = scheme === "basic" ? `Basic ${Buffer.from(v).toString("base64")}` : `Bearer ${v}`;
  }
  const body = source.body === undefined ? undefined : resolveValue(source.body, scope);
  return { method, url, headers, ...(body === undefined ? {} : { body }) };
}

export type TriggerRunResult = { started: number; signalled: number; unchanged: number };

/**
 * The signal engine as the harness runs it: one runtime on Postgres, its
 * scheduler loop, and the schedule / poll triggers. Built in `index.ts` once
 * the session manager exists (the capabilities need them).
 */
export class SignalService {
  readonly store = new PgStore();
  readonly runtime: SignalRuntime;
  /** The same adapters the runtime holds: a poll trigger calls its tool through them. */
  private readonly adapters: RuntimeAdapters;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastReconcile = 0;
  private lastPrune = 0;
  private readonly intervalMs = Number(process.env.SIGNAL_TICK_MS ?? 5_000);
  readonly threads: SignalThreads | null;
  private unlisten: Array<() => void> = [];
  private readonly harnessEvents: SignalHarnessEvents | null;
  /** A walked simulation's effects run for real (simLive.ts), on these same adapters. */
  readonly live: LiveRuns;
  /** Agent turns a live job started, by the run id it gave them: their completion is the job's, never the runtime's. */
  private readonly liveTurns = new Map<string, (done: AgentTurnCompleted) => void>();

  constructor(harness: SignalHarness | null, deps?: SignalServiceDeps) {
    this.threads = harness ? new SignalThreads(harness.sessions) : null;
    const threads = this.threads;
    this.adapters = harnessAdapters(
      deps ?? {
        capabilities: { ...(threads ? { thread: threads } : {}), records: harnessRecords },
        ...(threads ? { reconcile: (store) => threads.reconcile(store) } : {}),
      },
      this.store,
    );
    this.runtime = new SignalRuntime(this.store, this.adapters);
    this.threads?.attach((event) => {
      const live = event.name === "turn.completed" && event.instanceId ? this.liveTurns.get(event.instanceId) : undefined;
      if (live) {
        this.liveTurns.delete(event.instanceId!);
        live(event.payload as AgentTurnCompleted);
        return Promise.resolve();
      }
      return this.runtime.emit(event, { kind: "system", origin: "threads" }).finally(() => this.kicked());
    });
    const liveTurns = this.liveTurns;
    this.live = new LiveRuns({
      callTool: this.adapters.callTool,
      generate: this.adapters.generate,
      classify: this.adapters.classify,
      http: this.adapters.http,
      ...(threads
        ? {
            async startTurn(input, caller, onCompleted) {
              liveTurns.set(input.instanceId, onCompleted);
              try {
                const started = await threads.startTurn(input, caller);
                if ("skipped" in started) liveTurns.delete(input.instanceId);
                return started;
              } catch (err) {
                liveTurns.delete(input.instanceId);
                throw err;
              }
            },
          }
        : {}),
    });
    this.harnessEvents = harness ? new SignalHarnessEvents({ runtime: this.runtime, store: this.store, sessions: harness.sessions, onChange: () => this.kicked() }) : null;
  }

  /** Something moved outside the tick: tell the page. */
  private kicked(): void {
    serverEvents.invalidate({ key: "signals" });
  }

  /** The thread cap as an engine resource, so its queue is the engine's (visible, ordered, pausable). */
  private async ensureThreadResource(): Promise<void> {
    await db
      .insert(signalResources)
      .values({ name: THREADS_RESOURCE, capacity: SIGNAL_LIMITS.liveThreads, paused: false, description: "Live signal agent threads (SIGNAL_LIVE_THREADS)" })
      .onConflictDoUpdate({ target: signalResources.name, set: { capacity: SIGNAL_LIMITS.liveThreads } });
  }

  /** Start the loop; `SIGNALS_ENABLED=0` disables it (a second API replica). */
  start(): void {
    if (process.env.SIGNALS_ENABLED === "0" || this.timer) return;
    if (this.threads) void this.ensureThreadResource().catch((err) => log("error", "could not seed the thread resource", err instanceof Error ? err.message : err));
    this.harnessEvents?.start();
    this.timer = setInterval(() => void this.loop(), this.intervalMs);
    this.timer.unref();
    // First pass now: recovers runs a restart left mid-step instead of waiting a tick.
    void this.loop();
  }

  /** Stop the loop. Runs are not finished: their leases expire and the next boot recovers them. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const off of this.unlisten) off();
    this.unlisten = [];
    this.harnessEvents?.stop();
  }

  /** Run a pass now (after an event, a publish, an ask answered). */
  kick(): void {
    void this.loop();
  }

  private async loop(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = Date.now();
      if (now - this.lastReconcile >= RECONCILE_EVERY_MS) {
        this.lastReconcile = now;
        const settled = await this.runtime.reconcile();
        if (settled > 0) log("warn", `${settled} operation(s) lost in a restart were settled`);
      }
      if (now - this.lastPrune >= PRUNE_EVERY_MS) {
        this.lastPrune = now;
        const pruned = await this.runtime.prune();
        if (Object.values(pruned).some((n) => n > 0)) log("info", "retention pruned old rows", pruned);
      }
      const handled = await this.runtime.tick(100);
      await this.runDueTriggers();
      if (handled > 0) serverEvents.invalidate({ key: "signals" });
    } catch (err) {
      log("error", "scheduler pass failed", err instanceof Error ? err.message : err);
    } finally {
      this.running = false;
    }
  }

  private async triggerDue(signal: SignalRecord, trigger: Extract<TriggerDef, { type: "schedule" | "poll" }>, now: number): Promise<boolean> {
    const row = await triggerRow(signal.id, trigger.id);
    if (trigger.type === "schedule" && trigger.cron) {
      const jitter = trigger.jitterMinutes && trigger.jitterMinutes >= 1 ? { minutes: trigger.jitterMinutes, seed: `${signal.id}:${trigger.id}` } : undefined;
      const tz = triggerTimezone(trigger.tz, { settings: signal.settings, $now: now });
      return cronDue(trigger.cron, row?.lastRunAt ?? null, now, tz, trigger.catchup, jitter);
    }
    return !row?.lastRunAt || now - row.lastRunAt >= Math.max(1, Number(trigger.everyMinutes ?? 0)) * 60_000;
  }

  /** Fire one schedule or poll trigger now. */
  async runTrigger(signal: SignalRecord, trigger: TriggerDef): Promise<TriggerRunResult> {
    const now = this.runtime.now();
    const scopeBase = { settings: signal.settings, $now: now };
    if (trigger.type === "schedule") {
      if (trigger.window && !isInWindow(now, triggerTimezone(trigger.window.tz, scopeBase), trigger.window)) return { started: 0, signalled: 0, unchanged: 0 };
      const subject = trigger.subject
        ? { type: String(resolveValue(trigger.subject.type, scopeBase)), id: String(resolveValue(trigger.subject.id, scopeBase)) }
        : { type: "schedule", id: `${trigger.id}:${new Date(now).toISOString()}` };
      const id = await this.runtime.startForTrigger(signal, trigger, subject, resolveValue(trigger.input ?? null, scopeBase));
      return { started: id ? 1 : 0, signalled: 0, unchanged: 0 };
    }
    if (trigger.type !== "poll") return { started: 0, signalled: 0, unchanged: 0 };
    const caller = { signalId: signal.id, instanceId: "", nodeId: null };
    let result: unknown;
    if (trigger.source.kind === "http") {
      const req = pollHttpRequest(trigger.source, signal.settings, scopeBase);
      const res = await this.adapters.http(req, caller);
      if (res.status < 200 || res.status >= 300) {
        const body = typeof res.body === "string" ? res.body : JSON.stringify(res.body);
        throw new Error(`Poll trigger ${trigger.id}: ${req.method} ${req.url} answered ${res.status}: ${String(body).slice(0, 500)}`);
      }
      result = res.body;
    } else {
      const raw = await this.adapters.callTool(
        String(resolveValue(trigger.source.server, scopeBase)),
        String(resolveValue(trigger.source.tool, scopeBase)),
        (resolveValue(trigger.source.args ?? {}, scopeBase) ?? {}) as Record<string, unknown>,
        caller,
      );
      result = parseToolResult(raw);
    }
    const items = resolveValue(trigger.items.startsWith("=") ? trigger.items : `=${trigger.items}`, { ...scopeBase, result });
    if (!Array.isArray(items)) throw new Error(`Poll trigger ${trigger.id}: items did not evaluate to a list`);
    const previous = (await triggerRow(signal.id, trigger.id))?.seen ?? {};
    const seen: Record<string, string> = {};
    const present = new Set<string>();
    let started = 0;
    let signalled = 0;
    let unchanged = 0;
    for (const item of items) {
      const scope = { ...scopeBase, item };
      const subject: { type: string; id: string } = { type: String(resolveValue(trigger.subject.type, scope)), id: String(resolveValue(trigger.subject.id, scope)) };
      const key = `${subject.type}:${subject.id}`;
      present.add(key);
      if (trigger.revision) {
        const revision = String(resolveValue(trigger.revision.startsWith("=") ? trigger.revision : `=${trigger.revision}`, scope) ?? "");
        seen[key] = revision;
        if (previous[key] === revision) {
          unchanged++;
          continue;
        }
        // A known subject with a new revision: its live run hears about it.
        if (previous[key] !== undefined) {
          const live = await this.store.findActiveBySubject(signal.id, subject.type, subject.id);
          if (live.length > 0) {
            await this.runtime.emit(
              { name: `poll.${trigger.id}`, subject, payload: { item, revision } },
              { kind: "system", origin: `poll:${signal.slug}/${trigger.id}`, signalId: signal.id },
            );
            signalled++;
            continue;
          }
        }
      }
      const id = await this.runtime.startForTrigger(signal, trigger, subject, resolveValue(trigger.input ?? "=item", scope));
      if (id) started++;
    }
    if (trigger.signalMissing) {
      for (const inst of await this.store.listActiveInstances(signal.id)) {
        if (inst.parentId || present.has(`${inst.subjectType}:${inst.subjectId}`)) continue;
        await this.runtime.emit(
          { name: "subject.missing", subject: { type: inst.subjectType, id: inst.subjectId }, payload: { signal: signal.slug, trigger: trigger.id } },
          { kind: "system", origin: `poll:${signal.slug}/${trigger.id}`, signalId: signal.id },
        );
        signalled++;
      }
    }
    if (trigger.revision) await markTrigger(signal.id, trigger.id, now, null, seen);
    return { started, signalled, unchanged };
  }

  private async runDueTriggers(): Promise<void> {
    const now = this.runtime.now();
    for (const signal of await this.store.listRunnableSignals()) {
      if (!signal.activeVersionId) continue;
      const version = await this.runtime.version(signal.activeVersionId);
      const settings = version.settings ?? signal.settings;
      for (const trigger of version.definition.triggers) {
        if (trigger.type !== "schedule" && trigger.type !== "poll") continue;
        try {
          if (!(await this.triggerDue({ ...signal, settings }, trigger, now))) continue;
          const res = await this.runTrigger({ ...signal, settings }, trigger);
          await markTrigger(signal.id, trigger.id, now, null);
          if (res.started || res.signalled) log("info", `trigger ${signal.slug}/${trigger.id} fired`, res);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await markTrigger(signal.id, trigger.id, now, message).catch(() => undefined);
          log("error", `trigger ${signal.slug}/${trigger.id} failed`, message);
        }
      }
    }
  }

  /** Scheduler health for `GET /api/signals/health`. */
  async health(): Promise<Record<string, unknown>> {
    const m = this.runtime.metrics;
    const now = this.runtime.now();
    const [due, stuck] = await Promise.all([this.store.dueInstances(now, 500), this.store.stuckInstances(now, 500)]);
    return {
      enabled: this.timer !== null,
      worker: this.runtime.workerId,
      concurrency: this.runtime.concurrency,
      lastTickAt: m.lastTickAt || null,
      lastTickMs: m.lastTickMs,
      late: this.timer !== null && m.lastTickAt > 0 && now - m.lastTickAt > this.intervalMs * 3,
      ticks: m.ticks,
      dueRuns: due.length,
      stuckRuns: stuck.length,
      stepTimeouts: m.stepTimeouts,
      leaseLost: m.leaseLost,
    };
  }

  /** A signal row by id or slug, as the runtime reads it. */
  async signal(ref: string): Promise<SignalRecord | null> {
    const [byId] = await db.select().from(signalsTable).where(eq(signalsTable.id, ref)).limit(1);
    if (byId) return toSignalRecord(byId);
    const [bySlug] = await db.select().from(signalsTable).where(eq(signalsTable.slug, ref)).limit(1);
    return bySlug ? toSignalRecord(bySlug) : null;
  }
}

/** Time-ordered text ids (`<ms base36><random>`): sortable, so "oldest first" ties still break by creation. */
export function newId(prefix = ""): string {
  return `${prefix}${Date.now().toString(36).padStart(9, "0")}${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

