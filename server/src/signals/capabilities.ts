import type { EngineEvent } from "./types.js";
import type { SignalStore } from "./store.js";

/**
 * Capabilities: what steps can ask the platform to do beyond tools, models
 * and HTTP. The engine knows none of them: a step asks
 * `ctx.services.capability("thread")`, and whoever wired the runtime
 * (service.ts in production, simulate.ts, tests) supplied an implementation.
 *
 * Every method receives the calling step last, so a simulation can script
 * results per step.
 */

/** The step a capability call comes from. */
export type CapabilityCaller = { signalId: string; instanceId: string; nodeId: string | null };

/** Where an `agent.run` step's turn runs. */
export type ThreadMode = "run" | "new" | "session";

export type StartAgentTurnInput = {
  instanceId: string;
  nodeId: string;
  /** run: the run's own thread, made on first use and continued after. new: a fresh thread. session: `sessionId`. */
  thread: ThreadMode;
  sessionId?: string | null;
  /** The author's instruction. */
  prompt: string;
  /** Data for the turn, rendered inside the untrusted-payload wrapper. */
  context?: unknown;
  /** JSON Schema the reply must match (one repair turn). */
  schema?: Record<string, unknown> | null;
  model?: string | null;
  effort?: string | null;
  /** The pair a `run` or `new` thread spawns on (empty: the project's default); `session` keeps the thread's own. */
  spawn?: {
    profileId?: string | null;
    agentId?: string | null;
    modeId?: string | null;
    personaId?: string | null;
    configChoices?: Record<string, string | boolean> | null;
    worktree?: boolean;
  } | null;
  /** Thread title suffix, e.g. the subject. */
  title?: string | null;
  /** Tag ids to put on the thread the turn runs in (`thread-tags.ts`).
      Every signal thread also carries `signal` and its subject's source tag
      (github, bugsnag, …) automatically; these are the step's own. */
  tags?: string[] | null;
  /** Events the agent may report back through `emit_event` while the turn runs. */
  events?: Array<{ name: string; description: string; schema?: Record<string, unknown> | null }>;
  dryRun?: boolean;
  /** A simulation's "Run for real" of one step (simLive.ts): its dry turn does not count as the signal's completed dry run. */
  simulation?: boolean;
};

/** started: wait for `turn.completed` keyed by `turnId`. skipped: why no turn ran. */
export type StartAgentTurnResult = { turnId: string; sessionId: string } | { skipped: string };

/** Payload of "turn.completed". */
export type AgentTurnCompleted = {
  turnId: string;
  sessionId: string;
  status: "completed" | "failed" | "cancelled";
  /** The final prose of the turn. */
  text: string;
  /** The reply parsed against the step's schema, when it had one. */
  object?: unknown;
  error: string | null;
  tokens?: number;
};

/** The engine resource the harness caps live signal threads with (capacity = the cap). */
export const THREADS_RESOURCE = "signal:threads";

/** Agent turns in real harness threads. A turn's result arrives as `turn.completed` keyed by its turn id. */
export type ThreadCapability = {
  startTurn(input: StartAgentTurnInput, caller?: CapabilityCaller): Promise<StartAgentTurnResult>;
  /** A resource every turn holds while it runs: `agent.run` queues on it beyond its capacity. Absent: no cap (simulations, tests). */
  readonly resource?: string;
};

/** Harness records a step writes: a knowledge entry in the signal's project, a card on the task board. */
export type RecordsCapability = {
  addKnowledge(input: { title: string; content: string; tags: string[] }, caller?: CapabilityCaller): Promise<{ id: string }>;
  createTask(input: { title: string; description: string | null; boardId?: string; statusId?: string; labels: string[] }, caller?: CapabilityCaller): Promise<{ id: string }>;
  /** Upsert the one durable inbox row for a report key (notifications.ts addOrUpdateReport). */
  writeReport(input: { key: string; title: string; body?: string | null; data?: unknown }, caller?: CapabilityCaller): Promise<{ id: string; key: string }>;
};

export type Capabilities = {
  thread?: ThreadCapability;
  records?: RecordsCapability;
  /** Anything a pack or provider adds (looked up by name). */
  [name: string]: unknown;
};

/**
 * Settles operations a restart lost: given the store, returns completion
 * events for waits whose operation will never report (a turn whose thread is
 * gone). Called when the scheduler starts and periodically.
 */
export type Reconciler = (store: SignalStore) => Promise<EngineEvent[]>;

export class MissingCapabilityError extends Error {
  constructor(name: string) {
    super(`No "${name}" provider is configured for signals`);
    this.name = "MissingCapabilityError";
  }
}

/**
 * A capability with the calling step bound as the last argument of each
 * method, so steps call `thread.startTurn(input)` and the provider still sees
 * who asked.
 */
export function bindCapability<T>(impl: T, caller: () => CapabilityCaller): T {
  if (!impl || typeof impl !== "object") return impl;
  return new Proxy(impl as object, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, [...args, caller()]) : value;
    },
  }) as T;
}
