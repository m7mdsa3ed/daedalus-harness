/*
 * A real run as a scenario. A run's timeline holds how it started (`started`:
 * subject, input, entry, and the event it started with), what each step was
 * handed (node.start), where it went and what it gave back (node.done /
 * node.end, outputs over 4 KB cut to a preview) and how it failed
 * (node.error), but not what an outside effect answered. So:
 *
 * - every visit of a step whose type calls out (simulate kind tool, http,
 *   classify, reply) is pinned to the port and output it really gave
 *   (`visits[i] = { port, output }`): the saved run calls nothing;
 * - an effect step that failed on every visit gets that error instead;
 * - a step that is not an effect and parked on an event (Wait for event, Ask a
 *   person, another step waiting on an operation) and resumed gives what it
 *   resumed with as its `results`, in order (a tool step's job is pinned with
 *   the tool step);
 * - the other steps run, from the run's own start, so the scenario checks
 *   the logic between the effects;
 * - a run that ended gives its status, outcome and the steps it ran as the
 *   expectation.
 */
import { getNodeType } from "./nodes/registry.js";
import type { NodeScript, StepVisitScript } from "./simulate.js";
import type { ScenarioExpect, ScenarioSetup } from "./scenarios.js";
import { scenarioKey, visitList, type WalkScenario } from "./walk.js";
import type { Instance, NodeDef, SignalDefinition } from "./types.js";

/** One run of the tree: the main run or a run it started, with the definition of the version it ran. */
export type RunRecord = { instance: Instance; slug: string; definition: SignalDefinition };

/** A timeline entry of any run of the tree, in the order they were written. */
export type RunEvent = { instanceId: string; nodeId: string | null; type: string; data: unknown; at: number };

export type RunScenario = WalkScenario & {
  /** The path the real run took (it and the runs it started), as `runPath` writes a simulation's. */
  path: string[];
};

const EFFECT_KINDS = new Set(["tool", "http", "classify", "reply", "ai"]);
const ASK_EVENT = "ask.answered";
const iso = (ms: number) => new Date(ms).toISOString();
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isPreview = (v: unknown) => isRecord(v) && v.truncated === true && typeof v.preview === "string";

/** A path entry as `runPath` writes a simulated step: "key:kind:port". */
export function pathEntry(key: string, type: string, data: Record<string, unknown>): string | null {
  if (type === "node.done") return `${key}:done:${String(data.port ?? "out")}`;
  if (type === "node.end") return `${key}:end:${String(data.status ?? "completed")}`;
  if (type === "node.error") return `${key}:error:`;
  if (type === "node.retry") return `${key}:retry:`;
  if (type.startsWith("wait.")) return `${key}:wait:${type.slice(5)}`;
  return null;
}

/** A path without its waits and retries: a pinned step neither waits nor retries, so those differ between a run and its scenario by design. */
export function comparablePath(path: string[]): string[] {
  return path.filter((p) => !p.includes(":wait:") && !p.includes(":retry:"));
}

type Outcome = { port: string; output: unknown } | { error: string } | null;

type StepRecord = {
  outcomes: Map<number, Outcome>;
  results: unknown[];
  timedOutAt: number | null;
};

export function scenarioFromRun(
  meta: { name: string; description?: string },
  main: RunRecord,
  children: RunRecord[],
  events: RunEvent[],
  options: { expect: boolean; now?: number },
): RunScenario {
  const notes: string[] = [];
  const runs = new Map<string, RunRecord & { signal: string }>([[main.instance.id, { ...main, signal: "simulated" }]]);
  // A step of a run it started is keyed by that signal's slug, and visits count per run: only the first run of each slug can be kept.
  const seenSlugs = new Set<string>();
  for (const child of children) {
    if (seenSlugs.has(child.slug)) {
      notes.push(`${child.slug} ran more than once under this run: only its first run's answers are kept (a scenario counts a signal's visits per run of it).`);
      continue;
    }
    seenSlugs.add(child.slug);
    runs.set(child.instance.id, { ...child, signal: child.slug });
  }

  const started = events.find((e) => e.instanceId === main.instance.id && e.type === "started");
  const startData = isRecord(started?.data) ? started.data : {};
  const startAt = started?.at ?? main.instance.createdAt;
  const entry = typeof startData.entry === "string" ? startData.entry : null;
  const endAt = main.instance.completedAt ?? options.now ?? Date.now();
  const setup: ScenarioSetup = {
    startAt: iso(startAt),
    subject: { type: main.instance.subjectType, id: main.instance.subjectId },
    ...(entry ? { entry } : {}),
    maxDays: Math.min(120, Math.max(1, Math.ceil((endAt - startAt) / 86_400_000) + 1)),
  };
  const input = "input" in startData ? (startData.input ?? null) : (main.instance.context.input ?? null);

  const records = new Map<string, StepRecord>();
  const record = (key: string) => {
    let r = records.get(key);
    if (!r) records.set(key, (r = { outcomes: new Map(), results: [], timedOutAt: null }));
    return r;
  };
  // Per run and step: its current visit, whether the next entry is a retry of it, and the event wait it parked on.
  const visitOf = new Map<string, number>();
  const retrying = new Set<string>();
  const parked = new Map<string, string>();
  const lastDone = new Map<string, number>();
  const path: string[] = [];
  const unpinnedHandlers = new Set<string>();
  events.forEach((e, i) => {
    if (e.type === "node.done" && e.nodeId) lastDone.set(`${e.instanceId}:${e.nodeId}`, i);
  });

  events.forEach((e, i) => {
    const run = runs.get(e.instanceId);
    if (!run || !e.nodeId) return;
    const spot = `${e.instanceId}:${e.nodeId}`;
    const data = isRecord(e.data) ? e.data : {};
    const key = scenarioKey(run.signal, e.nodeId);
    const entryOf = pathEntry(key, e.type, data);
    if (entryOf) path.push(entryOf);

    const inGraph = run.definition.nodes.some((n) => n.id === e.nodeId);
    const node: NodeDef | undefined = run.definition.nodes.find((n) => n.id === e.nodeId);
    const kind = node ? (getNodeType(node.type)?.simulate?.kind ?? null) : null;
    const effect = kind !== null && EFFECT_KINDS.has(kind);
    if (!inGraph) {
      // A handler's or failure step: its visits are not counted per run, so it cannot be pinned per visit.
      if (e.type === "node.done" && !unpinnedHandlers.has(key)) {
        unpinnedHandlers.add(key);
        notes.push(`${key}: a handler or failure step is not pinned; the saved run runs it with the default answers.`);
      }
      return;
    }

    if (e.type === "node.start") {
      if (retrying.has(spot)) retrying.delete(spot);
      else visitOf.set(spot, (visitOf.get(spot) ?? 0) + 1);
      return;
    }
    const visit = visitOf.get(spot) ?? 1;
    if (e.type === "node.retry") {
      retrying.add(spot);
      return;
    }
    if (e.type === "wait.event") {
      parked.set(spot, String(data.event ?? ""));
      return;
    }
    if (e.type === "node.error") {
      // An ignored error goes on through an ok port (a node.done follows); otherwise this visit failed, unless a node.done follows on the error port.
      if (effect && data.ignored !== true) record(key).outcomes.set(visit, { error: String(data.error ?? "failed") });
      return;
    }
    if (e.type !== "node.done" || data.interrupted === true) return;
    const port = String(data.port ?? "out");

    // What it gave back: whole when the timeline kept it whole, or when this is the step's last output (the run keeps that one whole).
    let output: unknown = data.output ?? null;
    if (isPreview(output)) {
      const whole = lastDone.get(spot) === i ? run.instance.context.outputs?.[e.nodeId] : undefined;
      if (whole === undefined) {
        notes.push(`${key}, visit ${visit}: its output was over 4 KB and only a preview was kept; it is not pinned, so the saved run ${effect ? "takes the default answer" : "takes what it computes"} there.`);
        output = undefined;
      } else output = whole;
    }

    const waited = parked.get(spot);
    parked.delete(spot);
    if (effect) {
      record(key).outcomes.set(visit, output === undefined ? null : { port, output: structuredClone(output) });
      return;
    }
    if (waited === undefined) return;
    const r = record(key);
    const timedOut = port === "timeout";
    if (timedOut) {
      r.timedOutAt ??= visit;
      return;
    }
    // A wait that a scheduled job woke resumed on its own: nothing to answer.
    if (port === "due") return;
    if (output === undefined) return;
    if (r.timedOutAt !== null) {
      notes.push(`${key}, visit ${visit}: an earlier wait of this step timed out (visit ${r.timedOutAt}), and a scenario's results cannot skip one: the saved run answers that earlier wait with this one's.`);
      r.timedOutAt = null;
    }
    if (waited === ASK_EVENT || kind === "person") {
      const done = isRecord(output) ? output : {};
      r.results.push(done.values !== undefined && done.values !== null ? { outcome: done.outcome ?? port, values: done.values } : (done.outcome ?? port));
    } else {
      // A Wait for event resumes with the payload, and the step gives it back as it is.
      r.results.push(structuredClone(output));
    }
  });

  const overrides: Record<string, NodeScript> = {};
  for (const [key, r] of records) {
    const errors = [...r.outcomes.entries()].filter((entry): entry is [number, { error: string }] => !!entry[1] && "error" in entry[1]);
    const pins = new Map<number, StepVisitScript | null>();
    let error: string | undefined;
    if (errors.length > 0 && errors.length === r.outcomes.size) {
      // Failed on every visit: the step fails as a whole.
      error = errors[0][1].error;
    } else {
      for (const [visit, o] of r.outcomes) {
        if (o && "error" in o) {
          notes.push(`${key}, visit ${visit}: it failed ("${o.error}"), and a scenario fails a whole step or none of it: the saved run runs it there with the default answer.`);
          pins.set(visit, null);
        } else pins.set(visit, o ? { port: o.port, output: o.output } : null);
      }
    }
    const visits = visitList(pins);
    const script: NodeScript = {
      ...(r.results.length ? { results: r.results } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(visits ? { visits } : {}),
    };
    if (Object.keys(script).length) overrides[key] = script;
  }

  // The event the run started with: in its started entry, or, for a run from before that was recorded, still in the run while no wait replaced it.
  const waitedMain = events.some((e) => e.instanceId === main.instance.id && e.type === "mail.delivered");
  const startEvent = "event" in startData ? startData.event : waitedMain ? undefined : (main.instance.context.event ?? undefined);
  if (entry && startEvent !== undefined && startEvent !== null) {
    if (isPreview(startEvent)) notes.push("The event the run started with was over 4 KB and only a preview was kept: steps that read event.* at the start see none.");
    else {
      const script = (overrides[entry] ??= {});
      const visits = script.visits ?? [];
      visits[0] = { ...(visits[0] ?? {}), input: { ...(visits[0]?.input ?? {}), event: structuredClone(startEvent) } };
      script.visits = visits;
    }
  } else if (!("event" in startData) && waitedMain && main.definition.triggers.some((t) => t.type === "event")) {
    notes.push("This run is older than the record of the event it started with, and a wait replaced it since: steps that read event.* at the start see none.");
  }

  const status = main.instance.status;
  let expected: ScenarioExpect | undefined;
  if (options.expect) {
    if (status === "completed" || status === "failed") {
      const outcome = main.instance.context.outcome;
      const visits = [...new Set(path.filter((p) => p.includes(":done:") || p.includes(":end:")).map((p) => p.slice(0, p.indexOf(":"))))];
      expected = { status, ...(typeof outcome === "string" && outcome ? { outcome } : {}), visits };
    } else {
      notes.push(`The run is ${status}: no expectation was added (only a completed or failed run says how it ends).`);
    }
  }

  return {
    scenario: {
      name: meta.name,
      description: meta.description ?? "",
      input,
      setup: expected ? { ...setup, expect: expected } : setup,
      overrides,
    },
    notes,
    path,
  };
}
