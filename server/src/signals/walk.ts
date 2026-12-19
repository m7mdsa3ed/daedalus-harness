/*
 * A walked simulation as a scenario. A walk (the builder's Simulate, driven
 * with `drive.steps`) runs the draft question by question: every step it
 * enters (what the step reads, whether it runs or leaves with a given port and
 * output) and every outside effect (a tool's answer, an HTTP response, an AI
 * output, an agent's reply, an event, a person's answer, a job's output). The
 * answers map onto the scenario format (scenarios.ts, NodeScript in
 * simulate.ts) one to one:
 *
 * - a step answer is that visit's `visits` entry (null for a visit that set
 *   nothing, trailing nulls dropped);
 * - effect and wait answers are the step's `results`, in order: a wait is
 *   answered from its results here, so a delivered event is a result and a
 *   wait left to time out is the end of the list;
 * - an effect's error is the step's `error`, which fails the whole step, so it
 *   is kept only when every answer of that step failed.
 *
 * What the format cannot say is returned as notes. A walk that ran to its end
 * can also give what it came to as the scenario's expectation.
 */
import type { DriveAnswer, NodeScript, SimulationResult, SimulationStep, StepVisitScript } from "./simulate.js";
import { isTimeoutAnswer } from "./simulate.js";
import type { ScenarioExpect, ScenarioSetup } from "./scenarios.js";

/** How the walk started: the scenario's name and description, and the start a walk shares with a saved scenario. */
export type WalkMeta = {
  name: string;
  description?: string;
  input?: unknown;
  setup?: ScenarioSetup | null;
  /** The scenario the walk started like: its per-visit `visits` ran under the walk and are kept (its results and errors were not used). */
  overrides?: Record<string, NodeScript>;
};

export type WalkScenario = {
  scenario: { name: string; description: string; input: unknown; setup: ScenarioSetup | null; overrides: Record<string, NodeScript> };
  /** What the scenario format cannot keep of the walk, in words. */
  notes: string[];
};

/** A step's key in `overrides`: its id, or `slug/id` for a step of another signal (a subflow). */
export function scenarioKey(signal: string | undefined, nodeId: string): string {
  return signal && signal !== "simulated" ? `${signal}/${nodeId}` : nodeId;
}

const WAIT_KINDS = new Set(["event", "person", "operation"]);
const isEmpty = (v: object | null | undefined) => !v || Object.keys(v).length === 0;

/** Entries 1..last of a per-visit list, null where nothing is set, trailing nulls dropped; undefined when none is set. */
export function visitList(byVisit: Map<number, StepVisitScript | null>): Array<StepVisitScript | null> | undefined {
  const last = Math.max(0, ...byVisit.keys());
  const list: Array<StepVisitScript | null> = [];
  for (let v = 1; v <= last; v++) list.push(byVisit.get(v) ?? null);
  while (list.length && list[list.length - 1] === null) list.pop();
  return list.length ? list : undefined;
}

type StepRecord = {
  visits: Map<number, StepVisitScript | null>;
  results: unknown[];
  /** Effect answers: how many went through, the errors by visit. */
  passed: number;
  errors: Array<{ visit: number; error: string; kind: string }>;
  /** A wait left to its timeout: nothing more can be listed after it. */
  timedOutAt: number | null;
};

/**
 * The scenario a walk makes. `answers` are the ones the simulator gave back
 * (they carry each visit and time); `ran` is the walk's run, read for the
 * expectation when `expect` is set and the run did not stop at a question.
 */
export function scenarioFromWalk(meta: WalkMeta, answers: DriveAnswer[], ran: SimulationResult | null, expect: boolean): WalkScenario {
  const notes: string[] = [];
  const steps = new Map<string, StepRecord>();
  const record = (key: string) => {
    let r = steps.get(key);
    if (!r) steps.set(key, (r = { visits: new Map(), results: [], passed: 0, errors: [], timedOutAt: null }));
    return r;
  };

  // The starting scenario's visits ran under the walk: they stay unless an answer replaced one.
  const base = meta.overrides ?? {};
  for (const [key, script] of Object.entries(base)) {
    (script.visits ?? []).forEach((v, i) => {
      if (v) record(key).visits.set(i + 1, structuredClone(v));
    });
    if (script.results?.length || script.error) notes.push(`${key}: the starting scenario's results and error were not used by the walk and are not kept.`);
    if (script.afterMinutes !== undefined) notes.push(`${key}: the starting scenario's afterMinutes was not used by the walk (an answer arrives a minute later) and is not kept.`);
  }

  for (const a of answers) {
    const key = scenarioKey(a.signal, a.nodeId);
    const visit = a.visit ?? 1;
    const r = record(key);
    if (a.kind === "step") {
      if (a.error !== undefined) {
        notes.push(`${key}, visit ${visit}: the step was failed by hand ("${a.error}"); a scenario cannot fail a step on one visit, so it runs there.`);
        continue;
      }
      const given = (a.value ?? {}) as StepVisitScript;
      if (!isEmpty(given)) r.visits.set(visit, { ...(r.visits.get(visit) ?? {}), ...structuredClone(given) });
      continue;
    }
    if (a.error !== undefined) {
      r.errors.push({ visit, error: a.error, kind: a.kind });
      continue;
    }
    if (WAIT_KINDS.has(a.kind) && isTimeoutAnswer(a.value)) {
      r.timedOutAt ??= visit;
      continue;
    }
    if (r.timedOutAt !== null) {
      notes.push(`${key}, visit ${visit}: an earlier wait of this step was left to time out (visit ${r.timedOutAt}), and a scenario's results cannot skip one: the saved run answers that earlier wait with this answer.`);
      r.timedOutAt = null;
    }
    r.passed++;
    r.results.push(structuredClone(a.value ?? null));
  }

  const overrides: Record<string, NodeScript> = {};
  for (const [key, r] of steps) {
    let error: string | undefined;
    if (r.errors.length > 0) {
      if (r.passed === 0) {
        // Every answer of the step failed: the step fails as a whole, every visit and retry.
        error = r.errors[0].error;
        if (r.errors.some((e) => e.kind === "operation")) notes.push(`${key}: the job failed in the walk; the saved run fails the tool call that starts it instead.`);
      } else {
        for (const e of r.errors) notes.push(`${key}, visit ${e.visit}: the failed answer is not kept (a scenario fails a whole step or none of it); the saved run takes the answers that went through.`);
      }
    }
    const visits = visitList(r.visits);
    const script: NodeScript = {
      ...(r.results.length ? { results: r.results } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(visits ? { visits } : {}),
    };
    if (!isEmpty(script)) overrides[key] = script;
  }

  let setup: ScenarioSetup | null = meta.setup ? structuredClone(meta.setup) : null;
  if (expect) {
    const status = ran?.instance?.status;
    if (ran && !ran.question && (status === "completed" || status === "failed")) {
      const outcome = ran.instance?.context.outcome;
      const expected: ScenarioExpect = {
        status,
        ...(typeof outcome === "string" && outcome ? { outcome } : {}),
        visits: ranSteps(ran.steps),
      };
      setup = { ...(setup ?? {}), expect: expected };
    } else {
      notes.push(ran?.question ? "The walk stopped before the run ended: no expectation was added." : `The run is ${status ?? "not started"}: no expectation was added (only a completed or failed run says how it ends).`);
    }
  }

  return {
    scenario: { name: meta.name, description: meta.description ?? "", input: meta.input ?? null, setup, overrides },
    notes,
  };
}

/** The steps a run went through (left on a port or ended), each once, as `checkScenario`'s `visits` name them. */
export function ranSteps(steps: SimulationStep[]): string[] {
  return [...new Set(steps.filter((s) => s.kind === "done" || s.kind === "end").map((s) => scenarioKey(s.signal, s.nodeId)))];
}

/** A run's path, "key:kind:port" per step, for telling whether a saved walk or run replays the same way. */
export function runPath(result: SimulationResult): string[] {
  return result.steps.map((s) => `${scenarioKey(s.signal, s.nodeId)}:${s.kind}:${s.port ?? ""}`);
}
