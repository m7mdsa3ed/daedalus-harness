import crypto from "node:crypto";
import { resolveValue, type Scope } from "../expr.js";
import type { SignalStore } from "../store.js";
import type { EngineEvent, EventSource, Instance, MailRecord, NodeDef, SubjectRef, TriggerDef, ScheduleJob, WaitSpec, SignalDefinition, SignalRecord, SignalVersionRecord } from "../types.js";
import { ExclusiveConflictError } from "../types.js";
import type { NodeServices, NodeTypeSpec } from "../nodes/types.js";
import { getNodeType, portsOf } from "../nodes/registry.js";
import { type Capabilities, type Reconciler } from "../capabilities.js";

/**
 * Shared state of the runtime: lookups, the clock, the timeline and the expression scope, plus the limits, types and helpers every layer uses. The layers below (services, run, emit, scheduler) each add one area; methods a lower layer calls before a higher one defines them are declared here.
 */

/** Upper bound of nodes run in one go, so a bad loop cannot spin forever. */
export const MAX_STEPS_PER_RUN = 200;
export const LOCK_MS = 5 * 60_000;
/** Renew a drive's lease when less than this is left (long steps). */
export const RENEW_BEFORE_MS = 2 * 60_000;
/** Default limit of one step (node.timeoutSeconds overrides it). */
export const STEP_TIMEOUT_MS = Number(process.env.SIGNAL_STEP_TIMEOUT_MS ?? 4 * 60_000);
/** How often a long step renews its run's lease. */
export const HEARTBEAT_MS = 60_000;
/** A run recovered this many times without parking is failed instead. */
export const MAX_RECOVERIES = 3;
export const ACTIVE = new Set(["running", "waiting"]);

/** Reserved inbox names (types.ts MailRecord). */
export const MAIL = { cancel: "$cancel", goto: "$goto", wake: "$wake", nudge: "$nudge", migrate: "$migrate" } as const;

export type EventTrigger = Extract<TriggerDef, { type: "event" }>;

/**
 * Runs callbacks one at a time per key, in arrival order. In-process: it only
 * orders event-trigger starts; correctness across processes comes from the
 * store (exclusive index, leases).
 */
export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(fn);
    const tail = current.catch(() => undefined);
    this.tails.set(key, tail);
    try {
      return await current;
    } finally {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

/** The node a side effect comes from, so a simulation can script results per step. */
export type EffectCaller = { signalId: string; instanceId: string; nodeId: string | null };

export type WithCaller<F> = F extends (...args: infer A) => infer R ? (...args: [...A, caller?: EffectCaller]) => R : never;

export type RuntimeAdapters = {
  callTool: WithCaller<NodeServices["callTool"]>;
  generate: WithCaller<NodeServices["generate"]>;
  classify: WithCaller<NodeServices["classify"]>;
  http: WithCaller<NodeServices["http"]>;
  /** Platform capabilities steps may ask for (capabilities.ts): voice, agent, channel, ... */
  capabilities?: Capabilities;
  /** Settles operations lost in a restart (run when the scheduler starts and every few minutes). */
  reconcile?: Reconciler;
  log?(level: "info" | "warn" | "error", message: string, data?: unknown): void;
};

export type StartInput = {
  signal: SignalRecord | string;
  subject: SubjectRef;
  input?: unknown;
  event?: unknown;
  /** Node to start at; the trigger's entry, else the first node with no incoming edge. */
  entry?: string;
  parent?: { id: string; nodeId: string; detach?: boolean } | null;
  /** Run the instance until it parks before returning. */
  runNow?: boolean;
  /** One active run per (signal, subject): throws ExclusiveConflictError when one exists. */
  exclusive?: boolean;
  /** Start a dry run (also when the signal is active). Runs of dry_run signals and children of dry runs are always dry. */
  dryRun?: boolean;
  /** What the run's state starts as (copied): a subflow sharing its parent's state, a simulation's starting state. Default empty. */
  state?: Record<string, unknown>;
};

export type EmitResult = {
  delivered: string[];
  started: string[];
  responses: Array<{ instanceId: string; response: unknown }>;
  /** With `requireHandler`: no runnable run took the event and none started. Logged as an error. */
  unhandled?: boolean;
};

export type EmitOptions = {
  /**
   * The event must reach a signal (customer messages, inbound calls). When
   * nothing handles it, the result says `unhandled` and the event log records
   * the error "unhandled": there is no fallback (mawared docs/workflow-first-plan.md).
   * Mail queued to a run that is not advancing (paused signal, a run left
   * stuck by a crash) does not count as handled.
   */
  requireHandler?: boolean;
};

/** One drive of one run: the lease token and what it holds while it runs. */
export type Drive = {
  owner: string;
  inst: Instance;
  signal: SignalRecord;
  version: SignalVersionRecord;
  /** Inbox mail consumed by this drive, deleted with its next save. */
  consumed: number[];
  /** Event mail whose interrupts and handlers ran, marked with the next save. */
  seen: number[];
  /** Highest inbox id this drive has looked at. */
  lastMailId: number;
  leaseUntil: number;
  afterUnlock: Array<() => Promise<unknown>>;
  /** The lease was lost: stop without writing. */
  lost: boolean;
};

export class LeaseLostError extends Error {
  constructor(id: string) {
    super(`Lost the lease of run ${id}`);
    this.name = "LeaseLostError";
  }
}

/** Run `fn` over items, at most `limit` at once. A failing item is reported to `onError` and does not stop the others. */
export async function inParallel<T>(items: T[], limit: number, fn: (item: T) => Promise<unknown>, onError: (item: T, err: unknown) => void): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (err) {
        onError(item, err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
}

/** A number in [0, 1) from a seed: the same seed always gives the same number. */
export function seededRandom(seed: string): number {
  return crypto.createHash("sha256").update(seed).digest().readUInt32BE(0) / 0x1_0000_0000;
}

/** A step's config with expressions resolved, except the keys its type evaluates itself (NodeTypeSpec.lazy). */
export function resolveConfig(node: NodeDef, lazy: NodeTypeSpec["lazy"], scope: Scope): Record<string, unknown> {
  const config = node.config ?? {};
  if (lazy === "all") return config;
  const keep = lazy ?? [];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) out[key] = keep.includes(key) ? value : resolveValue(value, scope);
  return out;
}

const SECRET_KEY = /^(authorization|cookie|set-cookie|x-api-key|api[-_]?key|token|access[-_]?token|secret|password|passwd|private[-_]?key)$/i

/** A copy with the values of credential-shaped keys (headers, tokens, passwords) blanked, for anything written to the journal. */
export function redactSecrets(v: unknown, depth = 0): unknown {
  if (depth > 8 || v === null || typeof v !== "object") return v
  if (Array.isArray(v)) return v.map((x) => redactSecrets(x, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) out[k] = SECRET_KEY.test(k) ? "[redacted]" : redactSecrets(x, depth + 1)
  return out
}

export function truthy(v: unknown): boolean {
  return Array.isArray(v) ? v.length > 0 : Boolean(v);
}

export function entryNode(def: SignalDefinition): string | null {
  const targets = new Set(def.edges.map((e) => e.target));
  return def.nodes.find((n) => !targets.has(n.id) && !getNodeType(n.type)?.inert)?.id ?? def.nodes[0]?.id ?? null;
}

/**
 * The step a port leads to. An ok-kind port with no edge falls back to the
 * step's "else" edge (a catch-all); error ports never do, so an unhandled
 * error still fails the run.
 */
export function nextFrom(def: SignalDefinition, nodeId: string, port: string): string | null {
  const direct = def.edges.find((e) => e.source === nodeId && (e.sourcePort ?? "out") === port)?.target;
  if (direct) return direct;
  if (port === "error") return null;
  const node = def.nodes.find((n) => n.id === nodeId);
  if (node && portsOf(node.type, node.config ?? {}).find((p) => p.id === port)?.kind === "error") return null;
  return def.edges.find((e) => e.source === nodeId && e.sourcePort === "else")?.target ?? null;
}

export function waitSummary(wait: WaitSpec | null): unknown {
  if (!wait) return null;
  switch (wait.kind) {
    case "timer":
      return { until: new Date(wait.until).toISOString() };
    case "event":
      return { event: wait.event, key: wait.key ?? null, timeoutAt: wait.timeoutAt ? new Date(wait.timeoutAt).toISOString() : null };
    case "resource":
      return { resource: wait.resource, window: wait.window ?? null };
    case "child":
      return { childId: wait.childId };
  }
}

/** Keep timeline rows small. */
export function summarize(v: unknown): unknown {
  const json = JSON.stringify(v ?? null);
  if (json.length <= 4000) return v ?? null;
  return { truncated: true, preview: json.slice(0, 4000) };
}
export abstract class RuntimeBase {
  readonly workerId = `wf-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  protected versionCache = new Map<string, SignalVersionRecord>();
  /** Orders "is there a run for this subject? else create one" within this process. */
  protected readonly subjectLocks = new KeyedMutex();

  constructor(
    readonly store: SignalStore,
    protected readonly adapters: RuntimeAdapters,
    protected readonly clock: () => number = () => Date.now(),
  ) {}

  now(): number {
    return this.clock();
  }

  protected token(): string {
    return `${this.workerId}:${crypto.randomBytes(6).toString("hex")}`;
  }

  // ─── Lookups ───────────────────────────────────────────────────────────────

  protected async resolveSignal(ref: SignalRecord | string): Promise<SignalRecord> {
    if (typeof ref === "object") return ref;
    const wf = (await this.store.getSignal(ref)) ?? (await this.store.getSignalBySlug(ref));
    if (!wf) throw new Error(`Signal "${ref}" not found`);
    return wf;
  }

  async version(id: string): Promise<SignalVersionRecord> {
    const cached = this.versionCache.get(id);
    if (cached) return cached;
    const v = await this.store.getVersion(id);
    if (!v) throw new Error(`Signal version ${id} not found`);
    this.versionCache.set(id, v);
    return v;
  }

  /** Event name -> triggers, rebuilt when the set of runnable signals or their versions change. */
  protected triggerIndex: { signature: string; byEvent: Map<string, Array<{ signal: SignalRecord; version: SignalVersionRecord; trigger: EventTrigger; order: number }>> } | null = null;

  /** Runs one scheduler pass drives at once (SIGNAL_CONCURRENCY, default 8). */
  concurrency = Math.max(1, Number(process.env.SIGNAL_CONCURRENCY ?? 8));

  /** Scheduler counters for /health and logs (this process). */
  readonly metrics = { ticks: 0, lastTickAt: 0, lastTickMs: 0, lastTickHandled: 0, stepTimeouts: 0, leaseLost: 0 };

  // ─── Node execution ────────────────────────────────────────────────────────

  /** Expression scope of a run. `settings` are its version's (SignalVersionRecord.settings). */
  scope(inst: Instance, settings: Record<string, unknown>, extra: Record<string, unknown> = {}): Scope {
    return {
      input: inst.context.input,
      state: inst.state,
      settings,
      nodes: inst.context.outputs,
      last: inst.context.last,
      event: inst.context.event,
      subject: { type: inst.subjectType, id: inst.subjectId },
      instance: {
        id: inst.id,
        createdAt: new Date(inst.createdAt).toISOString(),
        signal: inst.signalSlug,
        // What the instance is parked on (timer / event / resource / child), so
        // interrupts can avoid breaking into a live call.
        waiting: inst.status === "waiting" ? (inst.wait?.kind ?? null) : null,
        node: inst.currentNode,
      },
      $now: this.now(),
      ...extra,
    };
  }

  async timeline(inst: Instance, nodeId: string | null, type: string, data: unknown): Promise<void> {
    await this.store.appendEvent({ instanceId: inst.id, signalId: inst.signalId, nodeId, type, data: data ?? null, at: this.now() });
  }

  // ─── Defined by the layers above (run, emit, scheduler, services) ─────────
  abstract cancel(instanceId: string, reason: string): Promise<void>;
  abstract dispatchResources(): Promise<number>;
  abstract emit(event: EngineEvent, source?: EventSource, options?: EmitOptions): Promise<EmitResult>;
  protected abstract putMail(inst: Instance, mail: Omit<MailRecord, "instanceId" | "at">): Promise<number>;
  protected abstract scheduleTimeline(job: ScheduleJob, type: string, data: unknown): Promise<void>;
  abstract start(input: StartInput): Promise<Instance>;
}
