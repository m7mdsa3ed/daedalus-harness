import type { z } from "zod";
import type {
  Instance,
  NodeDef,
  NotificationInput,
  ScheduleCancelFilter,
  ScheduleJob,
  ScheduleSource,
  AskRecord,
  SignalRecord,
  SignalVersionRecord,
} from "../types.js";
import type { Scope } from "../expr.js";
import type { JsonSchema } from "../schemas.js";
import type { ClassifyQuestion, ClassifyResult } from "../classify.js";

/**
 * What a node executor returns. Ports name outgoing edges ("out", "true",
 * "busy", ...). A node either continues on a port or parks the instance.
 */
export type NodeResult =
  | { kind: "next"; port?: string; output?: unknown }
  | { kind: "wait.timer"; until: number; port?: string; output?: unknown; data?: Record<string, unknown> }
  | {
      kind: "wait.event";
      event: string;
      key?: string | null;
      timeoutAt?: number | null;
      port?: string;
      timeoutPort?: string;
      /** Also resume on this port when a scheduled job of the run is due. */
      schedulePort?: string | null;
      output?: unknown;
      data?: Record<string, unknown>;
    }
  | {
      kind: "wait.resource";
      resource: string;
      priority: unknown;
      window?: { start: string; end: string; days?: number[]; tz: string } | null;
      port?: string;
      output?: unknown;
      data?: Record<string, unknown>;
    }
  | { kind: "wait.child"; childId: string; port?: string; failPort?: string; /** Wait for all of these; resumes when every one ended. */ childIds?: string[]; data?: Record<string, unknown> }
  | { kind: "end"; status?: "completed" | "failed" | "cancelled"; output?: unknown; error?: string; /** Named outcome for a parent's subflow ports. */ outcome?: string };

/** How a resumed node continues: the waiting node is re-entered with this. */
export type Resume =
  /** forced: wake before the time (operator wake, the creator entering a new run). */
  | { kind: "timer"; data?: Record<string, unknown>; forced?: boolean }
  | { kind: "event"; payload: unknown; data?: Record<string, unknown>; name?: string; key?: string | null }
  | { kind: "timeout"; data?: Record<string, unknown>; forced?: boolean }
  | { kind: "resource"; data?: Record<string, unknown> }
  | {
      kind: "child";
      status: string;
      result: unknown;
      /** A lone child's named outcome (end.outcome), null when it ended without one. */
      outcome?: string | null;
      /** Why the (first) failed child failed. */
      error?: string | null;
      /** Every child of a multi-child wait, in start order. */
      children?: Array<{ id: string; status: string; result: unknown; outcome?: string | null; error?: string | null }>;
      /** A lone child's state as it ended (a subflow sharing state reads it back). */
      state?: Record<string, unknown>;
      data?: Record<string, unknown>;
    };

/** Services nodes can use. Implemented by the runtime; faked in simulations. */
export type NodeServices = {
  now(): number;
  /** This run is a dry run (InstanceContext.dryRun, or its signal is in dry_run). Prefer ctx.effect over checking it. */
  dryRun: boolean;
  /** Call an MCP tool on a configured server (by name). */
  callTool(server: string, tool: string, args: Record<string, unknown>): Promise<unknown>;
  /** Run a model step and return text or structured JSON. */
  generate(input: {
    /** Profile and model; both or neither (the decision/completion default). */
    profileId?: string | null;
    model?: string | null;
    system?: string;
    prompt: string;
    schema?: Record<string, unknown> | null;
    temperature?: number;
  }): Promise<{ text: string; object: unknown }>;
  /** Score a state against typed questions with a classification model. */
  classify(input: {
    profileId?: string | null;
    model?: string | null;
    state: unknown;
    questions: ClassifyQuestion[];
  }): Promise<ClassifyResult>;
  http(input: { method: string; url: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number }): Promise<{
    status: number;
    body: unknown;
  }>;
  /**
   * A platform capability by name (capabilities.ts): thread (agent turns in
   * harness threads), records (knowledge and tasks), or one a pack registered.
   * Throws MissingCapabilityError when none is configured.
   */
  capability<K extends keyof KnownCapabilities>(name: K): KnownCapabilities[K];
  capability<T = unknown>(name: string): T;
  /** Run this run's event handlers (definition.on) for an event now, inline. Returns how many ran. */
  raise(name: string, payload: unknown): Promise<number>;
  emit(event: { name: string; key?: string | null; subject?: { type: string; id: string } | null; payload?: unknown }): Promise<void>;
  /**
   * Create a child run parked at its entry; the runtime runs it after the
   * parent parks. `detach`: the child keeps running when the parent ends.
   */
  startChild(input: { signal: string; subject: { type: string; id: string }; input: unknown; parent: Instance; nodeId: string; detach?: boolean; /** The child's starting state (copied); default empty. */ state?: Record<string, unknown> }): Promise<string>;
  counters: {
    get(keys: string[]): Promise<Record<string, number>>;
    increment(key: string, by: number): Promise<number>;
  };
  resources: {
    /** Take free capacity now, without queueing. */
    tryAcquire(resource: string, instanceId: string, options?: { jumpQueue?: boolean }): Promise<boolean>;
    release(resource: string, instanceId: string): Promise<boolean>;
    /** Pause or resume dispatching a resource (the kill switch). */
    setPaused(resource: string, paused: boolean): Promise<void>;
  };
  notify(input: NotificationInput): Promise<void>;
  /** Hand work to a person: an approval or a form (signal_tasks). Its answer arrives as ask.answered keyed by the task id. */
  createAsk(input: Omit<AskRecord, "id" | "instanceId" | "signalId" | "status" | "outcome" | "values" | "completedBy" | "createdAt" | "completedAt"> & { /** Fill a locked phone's screen; false is an ordinary push. */ fullScreen: boolean }): Promise<string>;
  /** Atomic counter ops: add while staying within a maximum, or set a value. */
  countersAtomic: {
    incrementIfBelow(key: string, by: number, max: number): Promise<number | null>;
    set(key: string, value: number): Promise<number>;
  };
  /** The run's own schedule of timed jobs (mawared docs/follow-up-schedule-plan.md). */
  schedule: {
    /** Add a pending job (replaces a pending one with the same key). */
    add(input: ScheduleAddInput): Promise<{ job: ScheduleJob; replaced: ScheduleJob[] }>;
    cancel(filter: ScheduleCancelFilter, reason: string): Promise<ScheduleJob[]>;
    next(action?: string | null): Promise<ScheduleJob | null>;
    /** Every job of this run (any status), earliest first. */
    list(): Promise<ScheduleJob[]>;
    get(id: string): Promise<ScheduleJob | null>;
    /** Mark a job handled: done, or failed with an error. Returns the job after the change. */
    done(id: string, error?: string | null): Promise<ScheduleJob | null>;
  };

  /**
   * Run a side effect once per key; a retried node gets the stored result.
   * An effect that started but never recorded its result (a crash mid-call)
   * has an unknown outcome: it fails the step, unless `rerunUnknown` says the
   * effect is safe to repeat (model calls, starting a turn).
   */
  once<T>(key: string, fn: () => Promise<T>, options?: { rerunUnknown?: boolean }): Promise<T>;
  log(level: "info" | "warn" | "error", message: string, data?: unknown): Promise<void>;
};

/** Capabilities steps of the built-in packs use (capabilities.ts). */
export type KnownCapabilities = {
  thread: import("../capabilities.js").ThreadCapability;
  records: import("../capabilities.js").RecordsCapability;
};

export type ScheduleAddInput = {
  at: number;
  action: string;
  data?: unknown;
  key?: string | null;
  cancelOn?: string[];
  source?: ScheduleSource;
};

export type NodeContext = {
  instance: Instance;
  node: NodeDef;
  signal: SignalRecord;
  version: SignalVersionRecord;
  /** Node config with expressions resolved against the scope. */
  config: Record<string, unknown>;
  /** The node config before resolution (for nodes that evaluate lazily). */
  rawConfig: Record<string, unknown>;
  scope: Scope;
  services: NodeServices;
  /** Set when the node is re-entered after a wait. */
  resume: Resume | null;
  /** Evaluate an expression or template against the scope (plus extra vars). */
  evaluate(value: unknown, extra?: Record<string, unknown>): unknown;
  /** Stable key for idempotent side effects of this node visit. */
  effectKey(suffix?: string): string;
  /**
   * The one way a step writes outside the engine. Live: `run` once per visit
   * (and `suffix`), the result stored for replays. Dry run: `dry` instead,
   * logged on the timeline. `once: false` for writes that are safe to repeat.
   */
  effect<T>(run: () => Promise<T>, options: EffectOptions<T>): Promise<T>;
  /** Deterministic random in [0, 1): seeded by run, step, visit and call order, so replays pick the same. */
  random(): number;
};

export type EffectOptions<T> = {
  /** What the step gets in a dry run instead of running the write. */
  dry: () => T | Promise<T>;
  /** Timeline label of the skipped write, e.g. "github.create_issue". */
  label?: string;
  /** Distinguishes several writes of one visit. */
  suffix?: string;
  /** Run once per visit and keep the result (default true). */
  once?: boolean;
  /** With once: an interrupted write is safe to repeat (default false: it fails the step). */
  rerunUnknown?: boolean;
};

/**
 * ok: a normal outcome; an unconnected ok port completes the run (a warning at
 * publish). error: a failure; an unconnected error port fails the run.
 */
export type PortKind = "ok" | "error";
export type PortDef = { id: string; label?: string; kind?: PortKind };

/** What a step does outside the engine: drives dry runs and `once` uniformly. */
export type NodeEffects = "none" | "read" | "write";

/**
 * How the builder draws a step: an icon name (lucide, kebab-case), a one-line
 * summary template over its config ({{path}}; a path through a list joins its
 * items), and for config-driven ports the rule the builder computes them with
 * (the runtime uses NodeTypeSpec.ports).
 */
export type NodeUi = { icon?: string; summary?: string; ports?: DynamicPortsUi };

/**
 * Ports from a list in the config: one per item of config[from] (item[idKey],
 * labelled item[labelKey]; plain strings are their own id), else `fallback`
 * (by the value of config[fallbackBy.key] when given), then `append`.
 */
export type DynamicPortsUi = {
  from: string;
  idKey?: string;
  labelKey?: string;
  fallback?: PortDef[];
  fallbackBy?: { key: string; values: Record<string, PortDef[]> };
  /** No fallback while config[fallbackUnless] holds something (Run signal: outcomes it returns are not ports). */
  fallbackUnless?: string;
  append?: PortDef[];
};

/** Builder help for a step type: why it exists, when to reach for it, and a worked example. */
export type StepGuide = {
  /** The problem the step solves: what goes wrong without it. */
  why: string;
  /** Typical uses, one short line each. */
  useCases: string[];
  /** A realistic config, valid as is, with the situation it fits and how its ports are wired. */
  example: { scenario: string; config: Record<string, unknown> };
};

/**
 * Everything about one step type, in one place (mawared docs/workflow-engine-v2-plan.md,
 * WS4). The runtime, validation, simulation, copilot and builder read only
 * this: adding a step type is one `defineNode` call in one file.
 */
export type NodeTypeSpec = {
  type: string;
  category: "flow" | "data" | "time" | "ai" | "integration" | "people";
  label: string;
  description: string;
  /** Builder help: why, use cases, a worked example. */
  guide?: StepGuide;
  /** Static output ports; nodes with config-driven ports compute them in `ports`. */
  ports: PortDef[] | ((config: Record<string, unknown>) => PortDef[]);
  /** Config fields, rendered as a form. */
  fields: FieldSpec[];
  /**
   * Validates the stored config at publish and in copilot edits. Fields that
   * accept expressions must accept strings starting with "=" (see expr()).
   */
  schema?: z.ZodType;
  /**
   * Config resolution before execute. "all": every key arrives raw (the step
   * evaluates what it needs, e.g. branch conditions). A list: those keys arrive
   * raw, the rest resolved. Default: everything resolved.
   */
  lazy?: "all" | string[];
  /** What the step puts in nodes.<id> / last (builder completion). */
  outputs?: { passthrough?: boolean; dynamic?: string; fields?: Array<{ name: string; description: string }> };
  /** Safe in an event handler (definition.on): quick, never waits or ends. */
  handlerSafe?: boolean;
  /** External effect: write steps run once per visit and are skipped in dry runs. Default none. */
  effects?: NodeEffects;
  /** A step that never runs (canvas comment): no entry, no dead-end warnings. */
  inert?: boolean;
  /** Ports that may stay unconnected without a publish warning (besides error-kind ports). */
  optionalPorts?: string[] | ((config: Record<string, unknown>) => string[]);
  /** Step-specific publish checks beyond the schema. */
  validate?: (node: NodeDef) => Array<{ level: "error" | "warning"; message: string }>;
  /** Signal slugs the step runs (references, simulation subflows, delete checks). */
  signalsUsed?: (config: Record<string, unknown>) => string[];
  /** Event names the step listens for or raises (event catalog). */
  eventsUsed?: (config: Record<string, unknown>) => Array<{ name: string; kind: "wait" | "emit" }>;
  /**
   * What a simulation scripts for this step: the kind of answer its `results`
   * are read as. tool / http / ai / classify / reply: what the outside call
   * returns. event: the payload a wait resumes with. person: an ask's answer
   * (an outcome, or { outcome, values }). `as`: a different kind when the
   * config matches. A step with none has no outside answer; a simulation can
   * still replace it (simulate.ts, StepVisitScript).
   */
  simulate?: { kind: string; as?: Array<{ kind: string; when: Record<string, unknown> }> };
  ui?: NodeUi;
  execute(ctx: NodeContext): Promise<NodeResult>;
};

/** Define a step type. Identity today; the single place to add defaults later. */
export function defineNode(spec: NodeTypeSpec): NodeTypeSpec {
  return spec;
}

/**
 * Where a field's choices come from in the builder. Static `options` are
 * enough for enums; these read live data so people pick instead of type.
 */
export type FieldSource =
  | "mcpServers"
  | "mcpTools"
  | "signals"
  | "resources"
  | "profiles"
  | "agents"
  | "agentModes"
  | "personas"
  | "nodes"
  | "events";

export type FieldWhen = { key: string; in?: string[]; notIn?: string[] };

export type FieldSpec = {
  key: string;
  label: string;
  kind: "text" | "textarea" | "number" | "boolean" | "select" | "expression" | "json" | "code" | "list";
  options?: Array<{ value: string; label: string; description?: string }>;
  placeholder?: string;
  /** One line under the field: what it is. */
  help?: string;
  required?: boolean;
  /** boolean: what the step does while the key is absent, which the builder draws. Default false. */
  default?: boolean;
  /** Whether the value may be an expression ("=..."). */
  expression?: boolean;
  /** Live choices in the builder. */
  source?: FieldSource;
  /** Another field of the same node the choices depend on (mcpTools -> server). */
  dependsOn?: string;
  /** Why the field exists: what goes wrong without it. */
  why?: string;
  /** Where the value comes from (page, setting, earlier node). */
  how?: string;
  /** A value the builder can insert as is. */
  example?: unknown;
  /** One line of how-to, shown under the field with a bulb (what to type, a gotcha). */
  hint?: string;
  /** More values to offer as chips beside `example` (alternatives, other shapes). */
  examples?: unknown[];
  /** Groups fields in the inspector; "Advanced" starts collapsed. */
  section?: string;
  /**
   * The field applies only while another field of the same node holds one of
   * `in` (or none of `notIn`); an absent value reads as "". The builder hides
   * it otherwise and drops a value it held, so a setting the step would ignore
   * cannot be picked. Validation stays the backstop for definitions written
   * elsewhere (the API, the copilot, an import).
   */
  when?: FieldWhen;
  /** Shape of a json field's value, rendered as a form (see schemas.ts). */
  schema?: JsonSchema;
  /**
   * A purpose-built builder editor for the value, instead of the generic one:
   * toolArgs (arguments of the step's server/tool), subflowInput (the called
   * signal's input), eventPayload (keys the event's waits read), jsonSchema
   * (a JSON Schema, checked), stateOps (set operations with state path
   * completion), cadence (rows of delay + item; edits the settings key an
   * =settings.<key> expression points at), schedulePolicy (quiet hours, daily
   * cap, delay bounds as a form; same settings rule), agentPair (agent.run's
   * agent/profile/model/effort/mode/persona/options as the composer's panel),
   * decisionTable (a decision step's `inputs` and `rules` as one grid: a
   * column per input, a row per rule; set on `inputs`, which owns `rules` too).
   */
  editor?: "toolArgs" | "subflowInput" | "eventPayload" | "jsonSchema" | "stateOps" | "cadence" | "schedulePolicy" | "agentPair" | "decisionTable";
};
