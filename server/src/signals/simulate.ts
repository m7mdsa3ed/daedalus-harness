import { MemoryStore } from "./memoryStore.js";
import { SignalRuntime, type EffectCaller, type RuntimeAdapters } from "./runtime.js";
import type { AgentTurnCompleted, StartAgentTurnInput, StartAgentTurnResult } from "./capabilities.js";
import type { ClassifyAnswer, ClassifyQuestion, ClassifyResult } from "./classify.js";
import { getNodeType, portsOf } from "./nodes/registry.js";
import { redactSecrets, resolveConfig, type Drive } from "./runtime/base.js";
import { toolAsyncSpec } from "./nodes/integration.js";
import type { NodeResult, Resume } from "./nodes/types.js";
import type { EngineEvent, Instance, NodeDef, SubjectRef, SignalDefinition, SignalEventRecord, SignalRecord, SignalVersionRecord } from "./types.js";

/**
 * Run signals against a fake clock with dummy outside effects. Uses the
 * production runtime and nodes on a MemoryStore, so what a simulation shows is
 * what production does. Every effect answers with DUMMY unless the script says
 * otherwise (globally or per node). Exposed in the builder ("Simulate") and
 * used by the tests to replay the spec's cadence tables.
 *
 * A step is scripted three ways, all under `script.nodes[<step id>]`:
 * - `results`: what the world answers it. For a step that calls out (tool,
 *   HTTP, AI, classify, agent turn, and a tool that starts a job, whose result
 *   is the job's output) each call takes the next one and the last repeats.
 *   For a step that waits on the world (Wait for event, Ask a person) each
 *   wait takes the next one as what it resumes with, and when the list runs
 *   out the wait is left to its own timeout: nobody answers for ever.
 * - `visits[n].input`: what the step reads on its n-th visit (state, last,
 *   event), set on the run right before it runs.
 * - `visits[n].port` / `.output`: the step does not run on that visit; it
 *   leaves on that port with that output. Any step can be replaced this way.
 */

/**
 * A scripted classification: `{ is_urgent: 0.9, department: "billing", churn: 3 }`
 * (noul score, choice value, score level) or full answer objects. Questions it
 * leaves out answer low: noul 0, the first option, the first level.
 */
function simulatedClassification(questions: ClassifyQuestion[], scripted: unknown): ClassifyResult {
  const given = scripted && typeof scripted === "object" && !Array.isArray(scripted) ? (scripted as Record<string, unknown>) : {};
  const answers: Record<string, ClassifyAnswer> = {};
  for (const q of questions) {
    const v = given[q.id];
    if (v && typeof v === "object") {
      answers[q.id] = v as ClassifyAnswer;
    } else if (q.type === "noul") {
      const value = typeof v === "number" ? v : v === true ? 1 : 0;
      answers[q.id] = { type: "noul", value, flag: value >= (q.threshold ?? 0.5) };
    } else if (q.type === "choice") {
      const value = typeof v === "string" ? v : q.options[0].value;
      answers[q.id] = { type: "choice", value, confidence: 1, probabilities: Object.fromEntries(q.options.map((o) => [o.value, o.value === value ? 1 : 0])) };
    } else {
      const level = typeof v === "number" ? v : q.levels[0].score;
      answers[q.id] = { type: "score", level, expected: level, confidence: 1, probabilities: Object.fromEntries(q.levels.map((l) => [String(l.score), l.score === level ? 1 : 0])), raw: level };
    }
  }
  return { model: "simulated", answers, usage: { inputTokens: 0, outputTokens: 0, cost: 0 } };
}

export type SimulationScript = {
  /** Tool responses by "server.tool"; a function sees the args. Unknown tools return {}. */
  tools?: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>;
  /** Structured AI step responses, in order; the last repeats. */
  ai?: unknown[];
  /** Agent replies (agent.run), in order; the last repeats. A string is the reply text. */
  replies?: ScriptedReply[];
  /** Events to inject at given times. */
  events?: Array<{ at: string; event: EngineEvent }>;
  /**
   * Per-step overrides by node id (`slug/nodeId` for a subflow's nodes); a
   * scripted step ignores the global lists above.
   */
  nodes?: Record<string, NodeScript>;
};

/** One agent reply: its text (or object, for a step with a schema), or { skipped } / { error } / { status: "failed" }, and how long it takes. */
export type ScriptedReply = string | { text?: string; object?: unknown; skipped?: string; status?: "completed" | "failed" | "cancelled"; error?: string; durationSeconds?: number };

export type NodeScript = {
  /**
   * Successive results of this step. A step that calls out takes one per call
   * and the last repeats: tool steps the tool's result (the job's output for a
   * tool that starts a job), AI steps the output, HTTP steps { status, body },
   * agent steps a ScriptedReply. A step that waits on the world takes one per
   * wait and the list does not repeat: Wait for event the event's payload, Ask
   * a person the outcome (or { outcome, values }).
   */
  results?: unknown[];
  /** Fail the step with this error instead (tool, AI and HTTP steps). */
  error?: string;
  /** Simulated minutes before a waiting step's result arrives (default 1). */
  afterMinutes?: number;
  /** Per visit of the step, first to last. A visit past the list, or a null, runs as usual. */
  visits?: Array<StepVisitScript | null>;
};

/** One visit of one step, scripted: what it reads, and optionally what it leaves with instead of running. */
export type StepVisitScript = {
  /**
   * Set on the run right before the step runs: `state` is merged over the
   * run's state (objects key by key, anything else replaced), `last` and
   * `event` replace what the step reads as the previous output and the event.
   */
  input?: { state?: Record<string, unknown>; last?: unknown; event?: unknown };
  /** With `port` or `output` the step is replaced: it leaves on this port (default: its first) without running. */
  port?: string;
  output?: unknown;
  /** A replaced step: simulated minutes it takes. */
  afterMinutes?: number;
};

/**
 * What a driven simulation stops at and asks about. step: a step being entered
 * (walks only, `drive.steps`). tool / http / ai / classify / reply: an outside
 * call. person: an Ask step waiting on `ask.answered`. event: a Wait for event.
 * operation: the job a tool step started (`async`), waiting on `operation.completed`.
 */
export type DriveKind = "step" | "tool" | "http" | "ai" | "classify" | "reply" | "person" | "event" | "operation";

/**
 * One answer in a driven simulation, in the order the questions came. The
 * value per kind: step a StepVisitScript (`{}` runs the step as it is), tool
 * the tool's result, http `{ status, body }`, ai the output, classify answers
 * by question id, reply a ScriptedReply, event the payload, person an outcome
 * or `{ outcome, values }`, operation the job's output. `{ timeout: true }` (that
 * key alone) leaves a wait to its own timeout. `error` fails the step (not
 * accepted for event and person; an operation's error fails the job).
 * `visit`, `at` and `on` are filled in by the simulator and never matched.
 */
export type DriveAnswer = {
  kind: DriveKind;
  nodeId: string;
  /** Slug of the signal the step is in; absent (or "simulated") for the one simulated. */
  signal?: string;
  value?: unknown;
  error?: string;
  /** The run's visit of the step (1 the first time; a retry or a resume is the same visit). */
  visit?: number;
  /** Simulated time the answer was taken. */
  at?: string;
  /** Waits: the event and key the step waited for. */
  on?: { event: string; key: string | null };
};

/** A step question's request: what the step would be handed on this visit, before any answer. */
export type StepPreview = {
  visit: number;
  /** Its settings with expressions resolved, as node.start records them (null when they did not resolve). */
  config: Record<string, unknown> | null;
  /** Why the settings did not resolve; the step will fail the same way when it runs. */
  error?: string;
  last: unknown;
  event: unknown;
  state: Record<string, unknown>;
  /** The starting scenario's own script for this visit; an answer is laid over it key by key. */
  scripted?: StepVisitScript;
};

/** What a driven simulation stopped at: the step and the exact request its effect made. */
export type DriveQuestion = {
  index: number;
  kind: DriveKind;
  at: string;
  instanceId: string;
  signal: string;
  nodeId: string;
  nodeName: string | null;
  nodeType: string | null;
  visit: number;
  /** step: StepPreview; tool: { server, tool, args }; http / ai / classify: the input; reply: the StartAgentTurnInput; waits: { event, key, timeoutAt }. */
  request: unknown;
  /** The answer given at this index was for another question (the draft changed): it and every later one were dropped. */
  diverged?: boolean;
};

export type SimulationInput = {
  definition: SignalDefinition;
  settings: Record<string, unknown>;
  /** Other signals the simulated one may run as subflows. */
  subflows?: Array<{ slug: string; definition: SignalDefinition; settings?: Record<string, unknown> }>;
  subject: SubjectRef;
  input?: unknown;
  /** What the run's state starts as (a part of a larger flow simulated on its own). Ignored when the run starts from an event. */
  state?: Record<string, unknown>;
  startAt: string;
  /** Stop after this much simulated time. */
  maxDays?: number;
  maxSteps?: number;
  script: SimulationScript;
  resources?: Array<{ name: string; capacity: number }>;
  /** Node to start at (a trigger's entry); default: the definition's entry. */
  entry?: string;
  /**
   * Start by emitting this event instead: the draft's event triggers decide
   * (their `when`, subject and input), as in production. Subflows' triggers
   * are left out so only the simulated signal starts.
   */
  startEvent?: EngineEvent;
  /**
   * Drive the run by hand: every outside effect takes the next answer, and the
   * run stops at the first one with none, returning it as `question`. The
   * script's answers are ignored (its per-visit `visits` and timed `events`
   * still apply). Replaying the answers is deterministic (fake clock), so undo
   * is dropping the last one. With `steps` every step entry is a question too
   * (a walk); `skipSteps` answers step questions past the given answers with
   * `{}` (recorded) and stops at the next effect instead.
   */
  drive?: { answers: DriveAnswer[]; steps?: boolean; skipSteps?: boolean };
};

/** An agent turn the run asked for (agent.run). */
export type SimulationTurn = { at: string; nodeId: string; thread: string; prompt: string; reply: string };

/** One node execution, in order, with what it called. The builder confirms these one by one. */
export type SimulationStep = {
  index: number;
  at: string;
  instanceId: string;
  /** Slug of the signal the step ran in ("simulated" is the one being edited). */
  signal: string;
  nodeId: string;
  nodeName: string | null;
  nodeType: string | null;
  /** done: moved on through `port`; wait: parked; end: finished the run; error / retry: failed. */
  kind: "done" | "wait" | "end" | "error" | "retry";
  port?: string;
  /** What the step was handed: its settings with expressions resolved (absent for a replaced step). */
  input?: unknown;
  output?: unknown;
  wait?: unknown;
  error?: string;
  /** The scenario answered or replaced this step (a result, an input, a port), rather than dummy data. */
  scripted?: boolean;
  toolCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }>;
  /** Agent turns the step asked for. */
  turns: SimulationTurn[];
  /** Instance state right after the step, so the builder can show what the step changed. */
  state: Record<string, unknown>;
  /** The node the instance moves to next (done steps only), from the definition's edges. */
  next: string | null;
};

export type SimulationResult = {
  instance: Instance | null;
  steps: SimulationStep[];
  timeline: Array<SignalEventRecord & { iso: string }>;
  toolCalls: Array<{ at: string; server: string; tool: string; args: Record<string, unknown> }>;
  /** Every agent turn the run asked for, in order. */
  turns: SimulationTurn[];
  notifications: Array<{ at: string; title: string; level: string }>;
  endedAt: string;
  /** With startEvent: set when no trigger of the draft started a run for it. */
  notStarted?: string;
  /** Driven runs: the question waiting for an answer, or null when the run went as far as it can. */
  question?: DriveQuestion | null;
  /** Driven runs: how many answers were used. */
  answered?: number;
  /** Driven runs: the answers the run used, in order, with `visit`, `at` (and `on` for waits) filled in. Send these back to go on. */
  answers?: DriveAnswer[];
};

/** What each outside effect returns when the script says nothing about it. */
export const DUMMY = {
  tool: {},
  ai: {},
  http: { status: 200, body: {} },
  reply: "(simulated reply)" as ScriptedReply,
};

/** Completion of a job a tool step started, as POST /signals/operations/:id/complete reports it. */
const OPERATION_EVENT = "operation.completed";
const ASK_EVENT = "ask.answered";
/** Answered by startTurn below, not by a step's results. */
const TURN_EVENT = "turn.completed";
/** Marks the timer a replaced step parks on for its afterMinutes. */
const REPLACED = "simReplaced";

/** `patch` over `target`: plain objects key by key, everything else replaced. */
function mergeInto(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    const current = target[key];
    if (value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object" && !Array.isArray(current)) {
      mergeInto(current as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      target[key] = structuredClone(value);
    }
  }
}

/** `{ a: { b: value } }` for the path "a.b": a started job's answer with its id where the step looks for it. */
function atPath(path: string, value: unknown): Record<string, unknown> {
  return path.split(".").reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>;
}

/** A scripted result as the payload its wait resumes with. */
function waitPayload(event: string, key: string | null, value: unknown): unknown {
  if (event === OPERATION_EVENT) return { operationId: key, status: "completed", output: value ?? null, error: null };
  if (event === ASK_EVENT) return typeof value === "string" ? { askId: key, outcome: value, by: "simulation" } : { askId: key, by: "simulation", ...((value ?? {}) as Record<string, unknown>) };
  return value ?? null;
}

/** A driven wait's answer that sends nothing, so the wait's own timeout decides: `{ timeout: true }`, that key alone. */
export function isTimeoutAnswer(value: unknown): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1 && (value as { timeout?: unknown }).timeout === true;
}

function stepKind(type: string): SimulationStep["kind"] | null {
  if (type === "node.done") return "done";
  if (type === "node.end") return "end";
  if (type === "node.error") return "error";
  if (type === "node.retry") return "retry";
  if (type.startsWith("wait.")) return "wait";
  return null;
}


export async function simulate(input: SimulationInput): Promise<SimulationResult> {
  let now = Date.parse(input.startAt);
  if (Number.isNaN(now)) throw new Error("startAt must be an ISO time");
  const clock = () => now;
  const store = new MemoryStore();
  for (const r of input.resources ?? []) store.setResource({ name: r.name, capacity: r.capacity, paused: false });

  // Simulated signals are keyed "1", "2", ... so a caller's signal id names its slug.
  const ROOT = "1";
  const idOf = (i: number) => String(i + 2);
  let versionN = 1;
  const add = (id: string, slug: string, definition: SignalDefinition, settings: Record<string, unknown>) => {
    const versionId = `v${versionN++}`;
    store.addSignal(
      { id, slug, name: slug, status: "active", settings, activeVersionId: versionId },
      { id: versionId, signalId: id, version: 1, definition },
    );
  };
  add(ROOT, "simulated", input.definition, input.settings);
  (input.subflows ?? []).forEach((s, i) => add(idOf(i), s.slug, input.startEvent ? { ...s.definition, triggers: [] } : s.definition, s.settings ?? input.settings));

  const toolCalls: SimulationResult["toolCalls"] = [];
  const turns: SimulationTurn[] = [];

  // Steps: every node-level timeline event, carrying the tool calls and turns
  // made since the previous one (a node's effects happen before its event).
  const slugById = new Map<string, string>([[ROOT, "simulated"]]);
  const defById = new Map<string, SignalDefinition>([[ROOT, input.definition]]);
  (input.subflows ?? []).forEach((s, i) => {
    slugById.set(idOf(i), s.slug);
    defById.set(idOf(i), s.definition);
  });
  const script = input.script;
  /** A step's key in script.nodes: its id, or `slug/id` for a subflow's step. */
  const scriptKey = (signalId: string, nodeId: string) => (signalId === ROOT ? nodeId : `${slugById.get(signalId)}/${nodeId}`);
  const scriptOf = (signalId: string, nodeId: string | null): NodeScript | null => (nodeId ? (script.nodes?.[scriptKey(signalId, nodeId)] ?? null) : null);

  // Driven runs: each effect takes the next answer or halts the run with a question.
  // Halting leaves the runtime awaiting a promise that never settles; the run
  // below races against `halted`, and the abandoned chain is cut off from
  // everything shared (every later effect and step entry also never settles).
  const drive = input.drive ?? null;
  let answerN = 0;
  const used: DriveAnswer[] = [];
  let question: DriveQuestion | null = null;
  let halt: () => void = () => {};
  const halted = new Promise<void>((resolve) => (halt = resolve));
  const never = <T>() => new Promise<T>(() => {});

  const steps: SimulationStep[] = [];
  // The run loop saves an instance only when it parks or ends, so the store
  // lags behind; timeline() sees the live instance, so take state from there.
  const liveState = new Map<string, Record<string, unknown>>();
  // The same live instances whole: a driven answer reads the run's visit of its step from them.
  const liveInst = new Map<string, Instance>();
  // What each step was handed on its current visit (node.start), and whether the scenario answered or replaced it.
  const stepInput = new Map<string, unknown>();
  const scriptedSteps = new Set<string>();
  const stepId = (instanceId: string, nodeId: string | null) => `${instanceId}:${nodeId ?? ""}`;
  let pendingTools: SimulationStep["toolCalls"] = [];
  let pendingTurns: SimulationTurn[] = [];
  const appendEvent = store.appendEvent.bind(store);
  store.appendEvent = async (event: SignalEventRecord) => {
    await appendEvent(event);
    // A halted run's abandoned chain (a step timing out much later) adds nothing to the answer.
    if (question) return;
    if (event.type === "node.start" && event.nodeId) {
      stepInput.set(stepId(event.instanceId, event.nodeId), (event.data as { config?: unknown } | null)?.config ?? null);
      return;
    }
    const kind = stepKind(event.type);
    if (!kind || !event.nodeId) return;
    const def = defById.get(event.signalId);
    const node = def?.nodes.find((n) => n.id === event.nodeId);
    const data = (event.data ?? {}) as Record<string, unknown>;
    const port = kind === "done" ? String(data.port ?? "out") : null;
    const next = port ? (def?.edges.find((e) => e.source === event.nodeId && (e.sourcePort ?? "out") === port)?.target ?? null) : null;
    // The live (unsaved) instance the runtime just logged for; see SimRuntime.
    const live = liveState.get(event.instanceId);
    const id = stepId(event.instanceId, event.nodeId);
    const handed = stepInput.get(id);
    steps.push({
      index: steps.length,
      at: new Date(event.at).toISOString(),
      instanceId: event.instanceId,
      signal: slugById.get(event.signalId) ?? String(event.signalId),
      nodeId: event.nodeId,
      nodeName: node?.name ?? null,
      nodeType: node?.type ?? null,
      kind,
      ...(kind === "done" ? { port: String(data.port ?? "out"), output: data.output ?? null } : {}),
      ...(kind === "end" ? { port: String(data.status ?? "completed"), output: data.output ?? null } : {}),
      ...(kind === "wait" ? { port: event.type.slice(5), wait: data } : {}),
      ...(kind === "error" || kind === "retry" ? { error: String(data.error ?? "") } : {}),
      ...(handed !== undefined && handed !== null ? { input: handed } : {}),
      ...(scriptedSteps.has(id) ? { scripted: true } : {}),
      toolCalls: pendingTools,
      turns: pendingTurns,
      state: structuredClone(live ?? {}),
      next,
    });
    // A parked step is the same visit when it resumes: keep what it was handed until it leaves.
    if (kind !== "wait" && kind !== "retry") {
      stepInput.delete(id);
      scriptedSteps.delete(id);
    }
    pendingTools = [];
    pendingTurns = [];
  };
  // Results that arrive later on the fake clock: agent replies, and what waiting steps resume with.
  const pendingCallEnds: Array<{ at: number; event: EngineEvent }> = [];
  let aiN = 0;
  let replyN = 0;
  let operationN = 0;

  // Per-step scripts: each scripted node walks its own results list.
  const nodeVisits = new Map<string, number>();
  const fromNode = (caller: EffectCaller | undefined): { found: true; value: unknown } | { found: false } => {
    if (!caller?.nodeId) return { found: false };
    const key = scriptKey(caller.signalId, caller.nodeId);
    const entry = script.nodes?.[key];
    if (!entry) return { found: false };
    if (entry.error) throw new Error(entry.error);
    if (!entry.results?.length) return { found: false };
    const n = nodeVisits.get(key) ?? 0;
    nodeVisits.set(key, n + 1);
    scriptedSteps.add(stepId(caller.instanceId, caller.nodeId));
    return { found: true, value: entry.results[Math.min(n, entry.results.length - 1)] };
  };
  const nodeOf = (caller: EffectCaller | undefined): NodeDef | null => (caller?.nodeId ? (defById.get(caller.signalId)?.nodes.find((n) => n.id === caller.nodeId) ?? null) : null);

  /**
   * Driven runs: the answer at the next index when it is for this question,
   * recorded with its visit and time; else the run halts on the question and
   * this answers null. Past the given answers a walk with skipSteps runs a
   * step as it is.
   */
  const answerFor = (kind: DriveKind, signalId: string, instanceId: string, nodeId: string, request: unknown, visit: number, on?: DriveAnswer["on"]): DriveAnswer | null => {
    if (question) return null;
    const signal = slugById.get(signalId) ?? signalId;
    const given: DriveAnswer | undefined = drive!.answers[answerN];
    const record = (a: Pick<DriveAnswer, "value" | "error">): DriveAnswer => {
      const out: DriveAnswer = {
        kind,
        nodeId,
        ...(signal !== "simulated" ? { signal } : {}),
        ...(a.value !== undefined ? { value: structuredClone(a.value) } : {}),
        ...(a.error !== undefined ? { error: a.error } : {}),
        visit,
        at: new Date(now).toISOString(),
        ...(on ? { on } : {}),
      };
      used.push(out);
      return out;
    };
    if (given && given.kind === kind && given.nodeId === nodeId && (given.signal ?? "simulated") === signal) {
      answerN++;
      return record(given);
    }
    if (!given && kind === "step" && drive!.skipSteps) return record({ value: {} });
    const node = defById.get(signalId)?.nodes.find((n) => n.id === nodeId) ?? null;
    question = {
      index: used.length,
      kind,
      at: new Date(now).toISOString(),
      instanceId,
      signal,
      nodeId,
      nodeName: node?.name ?? null,
      nodeType: node?.type ?? null,
      visit,
      request: structuredClone(request),
      ...(given ? { diverged: true } : {}),
    };
    halt();
    return null;
  };
  /** A driven effect's answer for the calling step, or null when the run halted on it. */
  const driven = (kind: DriveKind, caller: EffectCaller | undefined, request: unknown): DriveAnswer | null => {
    if (!caller?.nodeId) throw new Error(`A ${kind} effect ran with no step to ask about`);
    const visit = liveInst.get(caller.instanceId)?.context.visits[caller.nodeId] ?? 1;
    const a = answerFor(kind, caller.signalId, caller.instanceId, caller.nodeId, request, visit);
    if (a) scriptedSteps.add(stepId(caller.instanceId, caller.nodeId));
    return a;
  };

  const adapters: RuntimeAdapters = {
    async callTool(server, tool, args, caller) {
      const job = toolAsyncSpec(nodeOf(caller)?.config?.async);
      if (drive && !job) {
        // Asked first, recorded once answered: a halted call never happened.
        const a = driven("tool", caller, { server, tool, args });
        if (!a) return never();
        toolCalls.push({ at: new Date(now).toISOString(), server, tool, args });
        pendingTools.push({ server, tool, args });
        if (a.error !== undefined) throw new Error(a.error);
        const value = a.value === undefined ? DUMMY.tool : a.value;
        return typeof value === "string" ? value : JSON.stringify(value);
      }
      if (drive && question) return never();
      // Recorded before the scripted tool runs, so a tool that throws still shows as called.
      toolCalls.push({ at: new Date(now).toISOString(), server, tool, args });
      pendingTools.push({ server, tool, args });
      // A tool that starts a job answers with the job's id now; the job's output is the step's
      // result, delivered when the step is parked on it (answerWaits), so the list is not spent here.
      // Driven, the job is the question (operation), not its start.
      if (job) {
        const failing = drive ? undefined : scriptOf(caller!.signalId, caller!.nodeId)?.error;
        if (failing) throw new Error(failing);
        return JSON.stringify(atPath(job.idPath, `sim-job-${++operationN}`));
      }
      const own = fromNode(caller);
      const entry = script.tools?.[`${server}.${tool}`];
      const value = (own.found ? own.value : typeof entry === "function" ? (entry as (a: Record<string, unknown>) => unknown)(args) : entry) ?? DUMMY.tool;
      return typeof value === "string" ? value : JSON.stringify(value);
    },
    async generate(genInput, caller) {
      if (drive) {
        const a = driven("ai", caller, genInput);
        if (!a) return never();
        if (a.error !== undefined) throw new Error(a.error);
        const value = a.value === undefined ? DUMMY.ai : a.value;
        return { text: typeof value === "string" ? value : JSON.stringify(value), object: value };
      }
      const own = fromNode(caller);
      const list = script.ai?.length ? script.ai : [DUMMY.ai];
      const value = own.found ? own.value : list[Math.min(aiN++, list.length - 1)];
      return { text: typeof value === "string" ? value : JSON.stringify(value), object: value };
    },
    async classify(classifyInput, caller) {
      if (drive) {
        const a = driven("classify", caller, classifyInput);
        if (!a) return never();
        if (a.error !== undefined) throw new Error(a.error);
        return simulatedClassification(classifyInput.questions, a.value ?? null);
      }
      const own = fromNode(caller);
      return simulatedClassification(classifyInput.questions, own.found ? own.value : null);
    },
    async http(httpInput, caller) {
      if (drive) {
        const a = driven("http", caller, httpInput);
        if (!a) return never();
        if (a.error !== undefined) throw new Error(a.error);
        const res = (a.value ?? {}) as { status?: number; body?: unknown };
        return { status: Number(res.status ?? 200), body: res.body ?? {} };
      }
      const own = fromNode(caller);
      const res = (own.found ? (own.value ?? {}) : DUMMY.http) as { status?: number; body?: unknown };
      return { status: Number(res.status ?? 200), body: res.body ?? {} };
    },
  };
  const startTurn = async (turn: StartAgentTurnInput, caller?: EffectCaller): Promise<StartAgentTurnResult> => {
    let scripted: ScriptedReply;
    if (drive) {
      const a = driven("reply", caller, turn);
      if (!a) return never();
      if (a.error !== undefined) throw new Error(a.error);
      scripted = (a.value ?? DUMMY.reply) as ScriptedReply;
    } else {
      const own = fromNode(caller);
      const list: ScriptedReply[] = script.replies?.length ? script.replies : [DUMMY.reply];
      scripted = own.found ? (own.value as ScriptedReply) : list[Math.min(replyN, list.length - 1)];
    }
    replyN++;
    const reply = typeof scripted === "string" ? { text: scripted } : (scripted ?? {});
    if (reply.skipped) return { skipped: reply.skipped };
    const turnId = `sim-turn-${replyN}`;
    const sessionId = turn.thread === "session" && turn.sessionId ? turn.sessionId : turn.thread === "run" ? `sim-thread-${turn.instanceId}` : `sim-thread-${turnId}`;
    const status = reply.status ?? (reply.error ? "failed" : "completed");
    const text = status === "completed" ? (reply.text ?? (reply.object !== undefined ? JSON.stringify(reply.object) : "")) : "";
    const record: SimulationTurn = { at: new Date(now).toISOString(), nodeId: caller?.nodeId ?? turn.nodeId, thread: sessionId, prompt: turn.prompt, reply: text };
    turns.push(record);
    pendingTurns.push(record);
    const payload: AgentTurnCompleted = {
      turnId,
      sessionId,
      status,
      text,
      ...(reply.object !== undefined ? { object: reply.object } : {}),
      error: reply.error ?? null,
    };
    const at = now + (reply.durationSeconds ?? 5) * 1000;
    pendingCallEnds.push({ at, event: { name: TURN_EVENT, key: turnId, instanceId: turn.instanceId, payload } });
    return { turnId, sessionId };
  };
  let recordN = 0;
  const records = {
    addKnowledge: async () => ({ id: `sim-knowledge-${++recordN}` }),
    createTask: async () => ({ id: `sim-task-${++recordN}` }),
    writeReport: async (input: { key: string }) => ({ id: `sim-report-${++recordN}`, key: input.key }),
  };
  adapters.capabilities = { thread: { startTurn }, records };

  // Walks: each visit's answer to its step question. A retry and a resume are the same visit and take it again.
  const stepAnswers = new Map<string, { error: string } | { script: StepVisitScript }>();

  class SimRuntime extends SignalRuntime {
    override async timeline(inst: Instance, nodeId: string | null, type: string, data: unknown): Promise<void> {
      liveState.set(inst.id, inst.state);
      liveInst.set(inst.id, inst);
      return super.timeline(inst, nodeId, type, data);
    }

    /**
     * Driven runs: a step the run halted in never settles, and the guard's real
     * timers (lease heartbeat, step timeout) would keep the abandoned run alive
     * and wake it minutes later. The halt ends the guard; the step stays parked
     * outside it, with no timer.
     */
    protected override async withStepGuard<T>(d: Drive, node: NodeDef, run: () => Promise<T>): Promise<T> {
      if (!drive) return super.withStepGuard(d, node, run);
      if (question) return never();
      try {
        const result = await super.withStepGuard(d, node, () =>
          Promise.race([
            run(),
            halted.then((): never => {
              throw new Error("simulation halted");
            }),
          ]),
        );
        return question ? never() : result;
      } catch (err) {
        if (question) return never();
        throw err;
      }
    }

    /** What a step question shows: the step's settings resolved as node.start records them, and what it reads. */
    private preview(inst: Instance, version: SignalVersionRecord, node: NodeDef, visit: number, scripted: StepVisitScript | null): StepPreview {
      let config: Record<string, unknown> | null = null;
      let error: string | undefined;
      try {
        config = redactSecrets(resolveConfig(node, getNodeType(node.type)?.lazy, this.scope(inst, version.settings))) as Record<string, unknown>;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      return {
        visit,
        config,
        ...(error !== undefined ? { error } : {}),
        last: inst.context.last ?? null,
        event: inst.context.event ?? null,
        state: inst.state,
        ...(scripted ? { scripted } : {}),
      };
    }

    /** The scenario's say on this visit of the step: what it reads, and whether it runs at all. */
    protected override async executeNode(inst: Instance, signal: SignalRecord, version: SignalVersionRecord, node: NodeDef, resume: Resume | null): Promise<NodeResult> {
      if (drive && question) return never();
      const visit = (inst.context.visits[node.id] ?? 1) - 1;
      let scripted = scriptOf(inst.signalId, node.id)?.visits?.[visit] ?? null;
      // A walk asks at every entry of a step of the graph (handler steps run as they are).
      if (drive?.steps && version.definition.nodes.includes(node)) {
        const spot = `${inst.id}:${node.id}:${visit + 1}`;
        let given = stepAnswers.get(spot);
        if (given === undefined && resume === null) {
          const a = answerFor("step", inst.signalId, inst.id, node.id, this.preview(inst, version, node, visit + 1, scripted), visit + 1);
          if (!a) return never();
          given = a.error !== undefined ? { error: a.error } : { script: (a.value ?? {}) as StepVisitScript };
          stepAnswers.set(spot, given);
        }
        if (given && "error" in given) throw new Error(given.error);
        // Laid over the scenario's own script for the visit, key by key: `{}` leaves it as it is.
        if (given && Object.keys(given.script).length > 0) scripted = { ...(scripted ?? {}), ...given.script };
      }
      if (!scripted) return super.executeNode(inst, signal, version, node, resume);
      const id = stepId(inst.id, node.id);
      if (resume === null && scripted.input) {
        const given = scripted.input;
        if (given.state && typeof given.state === "object" && !Array.isArray(given.state)) mergeInto(inst.state, given.state);
        if ("last" in given) inst.context.last = structuredClone(given.last ?? null);
        if ("event" in given) inst.context.event = structuredClone(given.event ?? null);
        scriptedSteps.add(id);
      }
      if (!("port" in scripted) && !("output" in scripted)) return super.executeNode(inst, signal, version, node, resume);
      scriptedSteps.add(id);
      const leave: NodeResult = { kind: "next", port: scripted.port ?? portsOf(node.type, node.config ?? {})[0]?.id ?? "out", output: structuredClone(scripted.output ?? null) };
      if (resume?.kind === "timer" && resume.data?.[REPLACED] === true) return leave;
      const minutes = Number(scripted.afterMinutes ?? 0);
      if (minutes > 0) return { kind: "wait.timer", until: this.now() + minutes * 60_000, data: { [REPLACED]: true } };
      return leave;
    }
  }
  const runtime = new SimRuntime(store, adapters, clock);
  const scheduled = (script.events ?? []).map((e) => ({ at: Date.parse(e.at), event: e.event })).sort((a, b) => a.at - b.at);

  // Steps parked on an event take their script's next result as what they resume with, each wait once.
  // Driven, each parked spot asks once instead. Returns false when the run halted on a question.
  const waitCursor = new Map<string, number>();
  const answered = new Map<string, string>();
  const answerWaits = (): boolean => {
    for (const inst of store.instances.values()) {
      const wait = inst.status === "waiting" ? inst.wait : null;
      if (!wait || wait.kind !== "event") {
        answered.delete(inst.id);
        continue;
      }
      if (wait.event === TURN_EVENT) continue;
      const identity = `${wait.node}:${inst.context.visits[wait.node] ?? 0}:${wait.event}:${wait.key ?? ""}`;
      if (answered.get(inst.id) === identity) continue;
      const key = scriptKey(inst.signalId, wait.node);
      if (drive) {
        // Something already on its way answers it (an agent reply's completion, an earlier answer).
        if (pendingCallEnds.some((c) => c.event.instanceId === inst.id && c.event.name === wait.event && (c.event.key ?? null) === (wait.key ?? null))) continue;
        const kind: DriveKind = wait.event === ASK_EVENT ? "person" : wait.event === OPERATION_EVENT ? "operation" : "event";
        const on = { event: wait.event, key: wait.key ?? null };
        const request = { ...on, timeoutAt: wait.timeoutAt ? new Date(wait.timeoutAt).toISOString() : null };
        const a = answerFor(kind, inst.signalId, inst.id, wait.node, request, inst.context.visits[wait.node] ?? 1, on);
        if (!a) return false;
        answered.set(inst.id, identity);
        scriptedSteps.add(stepId(inst.id, wait.node));
        let payload: unknown;
        if (a.error !== undefined) {
          if (kind !== "operation") throw new Error(`${key}: a ${kind === "person" ? "person's answer" : "waited-for event"} cannot fail; answer with ${kind === "person" ? "an outcome" : "the payload"}, or { "timeout": true }`);
          payload = { operationId: wait.key ?? null, status: "failed", output: null, error: a.error };
        } else if (isTimeoutAnswer(a.value)) {
          // Nobody answers: the wait's own timeout decides.
          continue;
        } else {
          payload = waitPayload(wait.event, wait.key ?? null, a.value ?? null);
        }
        // A minute later, as a scripted result arrives, so the walk saved as a scenario keeps its times.
        pendingCallEnds.push({ at: now + 60_000, event: { name: wait.event, key: wait.key ?? null, instanceId: inst.id, payload } });
        continue;
      }
      const entry = script.nodes?.[key];
      const n = waitCursor.get(key) ?? 0;
      let value: unknown;
      if (wait.event === OPERATION_EVENT) {
        // A job is a call that answers late: its results repeat like any call's, and an unscripted one finishes with dummy output.
        value = entry?.results?.length ? entry.results[Math.min(n, entry.results.length - 1)] : DUMMY.tool;
        waitCursor.set(key, n + 1);
        if (entry?.results?.length) scriptedSteps.add(stepId(inst.id, wait.node));
      } else if (entry?.results && n < entry.results.length) {
        value = entry.results[n];
        waitCursor.set(key, n + 1);
        scriptedSteps.add(stepId(inst.id, wait.node));
      } else {
        // Nobody answers: the wait's own timeout decides, or the simulation ends with the run parked.
        answered.set(inst.id, identity);
        continue;
      }
      answered.set(inst.id, identity);
      const minutes = Number(entry?.afterMinutes ?? 1);
      pendingCallEnds.push({ at: now + (minutes > 0 ? minutes : 0) * 60_000, event: { name: wait.event, key: wait.key ?? null, instanceId: inst.id, payload: waitPayload(wait.event, wait.key ?? null, value) } });
    }
    return true;
  };

  let root: Instance | null = null;
  let notStarted: string | undefined;
  const run = async () => {
    if (input.startEvent) {
      const emitted = await runtime.emit(input.startEvent);
      const started = emitted.started[0] ? await store.getInstance(emitted.started[0]) : null;
      if (!started) {
        notStarted = `No trigger started a run for "${input.startEvent.name}": check the trigger's event name, its condition, and whether a run for the subject already exists.`;
        return;
      }
      root = started;
    } else {
      root = await runtime.start({ signal: "simulated", subject: input.subject, input: input.input ?? null, entry: input.entry, ...(input.state ? { state: input.state } : {}) });
    }
    const deadline = now + (input.maxDays ?? 30) * 86_400_000;
    const maxSteps = input.maxSteps ?? 5000;

    for (let step = 0; step < maxSteps; step++) {
      await runtime.dispatchResources();
      const inst = await store.getInstance(root.id);
      if (!inst || !["running", "waiting"].includes(inst.status)) break;
      if (!answerWaits()) return;

      // Next thing that happens: a timer, a turn result, an injected event, or a resource window opening.
      const candidates: number[] = [];
      for (const i of store.instances.values()) if (i.status === "waiting" && i.nextRunAt !== null) candidates.push(i.nextRunAt);
      for (const c of pendingCallEnds) candidates.push(c.at);
      // Scheduled jobs fire on the fake clock like timers.
      for (const j of store.schedule) if (j.status === "pending") candidates.push(j.at);
      for (const e of scheduled) candidates.push(e.at);
      const windowOpen = await runtime.nextResourceWindowOpening();
      if (windowOpen !== null) candidates.push(windowOpen);
      if (candidates.length === 0) break;
      const nextAt = Math.max(now, Math.min(...candidates));
      if (nextAt > deadline) break;
      now = nextAt;

      for (const due of pendingCallEnds.filter((c) => c.at <= now)) {
        pendingCallEnds.splice(pendingCallEnds.indexOf(due), 1);
        await runtime.emit(due.event);
      }
      for (const due of scheduled.filter((e) => e.at <= now)) {
        scheduled.splice(scheduled.indexOf(due), 1);
        await runtime.emit(due.event);
      }
      // One run at a time: a simulation is a deterministic replay (order of resource grants, scripted answers).
      await runtime.tick(100, 1);
    }
  };
  await Promise.race([run(), halted]);

  const rootId = (root as Instance | null)?.id ?? [...store.instances.keys()][0] ?? null;
  const stored = rootId ? await store.getInstance(rootId) : null;
  // A halted run stopped mid-step, before the store saw it: take the live state.
  const instance = stored && question ? { ...stored, state: structuredClone(liveState.get(stored.id) ?? stored.state) } : stored;
  return {
    instance,
    steps,
    timeline: store.events.map((e) => ({ ...e, iso: new Date(e.at).toISOString() })),
    toolCalls,
    turns,
    notifications: store.notifications.map((n) => ({ at: new Date(n.at).toISOString(), title: n.title, level: n.level })),
    endedAt: new Date(now).toISOString(),
    ...(notStarted ? { notStarted } : {}),
    ...(drive ? { question, answered: used.length, answers: used } : {}),
  };
}
