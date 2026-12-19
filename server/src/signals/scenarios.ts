/*
 * A saved simulation scenario: one named way to run a signal's draft on the
 * fake clock. The row (signal_simulations) holds three things:
 * - `input`: what the run starts with (input.*);
 * - `setup`: how it starts and what reaches it on the way, everything of a
 *   simulation that is not a step's script;
 * - `overrides`: the script's `nodes`, per step (simulate.ts NodeScript).
 * Templates ship theirs in the same shape (templates.ts), the Simulate panel
 * edits it, and `scenarioRun` is the one place it becomes a simulate call.
 */
import { z } from "zod";
import { localParts } from "./calendar.js";
import type { NodeScript, SimulationInput, SimulationResult } from "./simulate.js";

const subject = z.object({ type: z.string().min(1), id: z.union([z.string(), z.number()]).transform(String) });
const event = z.object({ name: z.string().min(1), key: z.string().nullish(), subject: subject.nullish(), payload: z.unknown().optional() });
const isoTime = z.string().refine((s) => !Number.isNaN(Date.parse(s)), "must be an ISO time, e.g. 2026-12-01T09:00:00+02:00");

/**
 * What a scenario says must come out of its run, so it is a regression check as
 * well as an example (checkScenario below). Everything is optional and strict:
 * a key this does not know is refused rather than silently never checked.
 *
 * A matcher is a plain value read as: a string, number, boolean or null equals
 * it; an object matches when every key it names matches (a subset, so a run may
 * carry more); a list matches item by item and in full; "*" is any value that
 * is set; and an object with a `$` key is one of the matchers `$in` (a list of
 * values, one of them), `$match` (a regular expression over a text), `$equals`
 * (exactly this JSON), `$keys` (exactly these keys), `$absent` (the key is not
 * there), `$local` ("MM-DD HH:mm" in the zone `tz` beside it, else the scenario's,
 * of an ISO time) and `$same` (equals the value at a dotted path of the run:
 * `tools.<tool>.<n>.args.<key>`, `result.<key>`, `state.<key>`, `response.<key>`;
 * a negative n counts from the end).
 */
const toolExpect = z.strictObject({
  /** A tool's name, bare (`place_call`) or with its server (`crm.place_call`). */
  tool: z.string().min(1),
  /** Only the calls whose arguments match this are looked at. */
  where: z.unknown().optional(),
  /** How many calls there are (after `where`). */
  count: z.number().int().min(0).optional(),
  /** When each call was made, local "MM-DD HH:mm" in `tz`, in order and in full. */
  at: z.array(z.string()).optional(),
  tz: z.string().optional(),
  /** The call at this place (negative: from the end; default the first) has arguments matching `args`. */
  nth: z.number().int().optional(),
  args: z.unknown().optional(),
  /** The calls' arguments, one matcher each, in order and in full. */
  calls: z.array(z.unknown()).optional(),
});

export const scenarioExpectSchema = z.strictObject({
  /** The zone a `$local` and `at` read times in when they name none. Default Africa/Cairo. */
  tz: z.string().optional(),
  status: z.enum(["completed", "failed", "cancelled"]).optional(),
  outcome: z.string().optional(),
  /** The run's result and its answer to the trigger (`respond`), matched as above. */
  result: z.unknown().optional(),
  response: z.unknown().optional(),
  /** The run's state at the end: dotted paths to matchers. */
  state: z.record(z.string(), z.unknown()).optional(),
  /** Steps that ran (`id`, or `slug/id` for a step of another signal) and steps that never did. */
  visits: z.array(z.string()).optional(),
  skips: z.array(z.string()).optional(),
  /** When the simulation ended, local "MM-DD HH:mm". */
  ended: z.string().optional(),
  /** The names of every tool call, in order and in full. */
  order: z.array(z.string()).optional(),
  tools: z.array(toolExpect).optional(),
});

export type ScenarioExpect = z.infer<typeof scenarioExpectSchema>;

export const scenarioSetupSchema = z.object({
  /** The simulated clock's start. A flow with calling hours or a cadence is only repeatable with one. Default: now. */
  startAt: isoTime.optional(),
  /** Who the run is for. Default { type: "test", id: "1" }. */
  subject: subject.optional(),
  /** What the run's state starts as: a part of a larger flow tried on its own. */
  state: z.record(z.string(), z.unknown()).optional(),
  /** The step to start at (a trigger's entry). Default: the draft's entry. */
  entry: z.string().min(1).optional(),
  /** Start by raising this event, so the draft's event triggers decide (their condition, subject and input); `input` is then unused. */
  startEvent: event.optional(),
  /** Stop after this much simulated time (default 30 days). */
  maxDays: z.number().positive().max(120).optional(),
  /** Events raised at given times while the run is under way. */
  events: z.array(z.object({ at: isoTime, event })).optional(),
  /** What must come out of the run (checkScenario). Not part of how the run starts: scenarioRun ignores it. */
  expect: scenarioExpectSchema.optional(),
});

export type ScenarioSetup = z.infer<typeof scenarioSetupSchema>;

/** A scenario as it is stored and shipped. */
export type Scenario = {
  name: string;
  description?: string;
  input?: unknown;
  setup?: ScenarioSetup | null;
  overrides?: Record<string, NodeScript>;
};

/** The parts of a simulate call a scenario decides; the caller adds the definition, settings and subflows. */
export function scenarioRun(scenario: Pick<Scenario, "input" | "setup" | "overrides">, now: () => string = () => new Date().toISOString()): Pick<SimulationInput, "subject" | "input" | "state" | "startAt" | "maxDays" | "entry" | "startEvent" | "script"> {
  const setup = scenario.setup ?? {};
  return {
    subject: setup.subject ?? { type: "test", id: "1" },
    input: scenario.input ?? null,
    ...(setup.state ? { state: setup.state } : {}),
    startAt: setup.startAt ?? now(),
    ...(setup.maxDays ? { maxDays: setup.maxDays } : {}),
    ...(setup.entry ? { entry: setup.entry } : {}),
    ...(setup.startEvent ? { startEvent: { ...setup.startEvent, key: setup.startEvent.key ?? null, subject: setup.startEvent.subject ?? null } } : {}),
    script: { nodes: scenario.overrides ?? {}, ...(setup.events?.length ? { events: setup.events.map((e) => ({ at: e.at, event: { ...e.event, key: e.event.key ?? null, subject: e.event.subject ?? null } })) } : {}) },
  };
}

// ─── Checks ──────────────────────────────────────────────────────────────────

export type ScenarioCheck = { label: string; ok: boolean; expected?: unknown; actual?: unknown };

const DEFAULT_TZ = "Africa/Cairo";
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Key-order independent JSON, so two objects with the same content compare equal. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (isRecord(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
  return v === undefined ? "undefined" : JSON.stringify(v);
}
const deepSame = (a: unknown, b: unknown) => canon(a) === canon(b);

/** An ISO time as the flow's documents write it: "12-02 13:00" in a zone. */
export function localLabel(iso: string, tz: string): string {
  const p = localParts(Date.parse(iso), tz);
  return `${p.dateKey.slice(5)} ${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}`;
}

/** The value at a dotted path; a number segment indexes a list (negative: from the end). */
function pathValue(from: unknown, path: string): unknown {
  let at: unknown = from;
  for (const key of path.split(".")) {
    if (Array.isArray(at) && /^-?\d+$/.test(key)) at = at.at(Number(key));
    else if (isRecord(at)) at = at[key];
    else return undefined;
  }
  return at;
}

type MatchEnv = { tz: string; view: unknown };

/** Whether `actual` is what the matcher `expected` asks for (see scenarioExpectSchema). An unknown `$` matcher never matches. */
export function matches(expected: unknown, actual: unknown, env: MatchEnv): boolean {
  if (isRecord(expected) && Object.keys(expected).some((k) => k.startsWith("$"))) {
    if ("$in" in expected) return Array.isArray(expected.$in) && expected.$in.some((v) => deepSame(v, actual));
    if ("$match" in expected) return typeof expected.$match === "string" && typeof actual === "string" && new RegExp(expected.$match).test(actual);
    if ("$equals" in expected) return deepSame(expected.$equals, actual);
    if ("$keys" in expected) return Array.isArray(expected.$keys) && isRecord(actual) && deepSame([...expected.$keys].sort(), Object.keys(actual).sort());
    if ("$absent" in expected) return actual === undefined;
    if ("$local" in expected) return typeof expected.$local === "string" && typeof actual === "string" && localLabel(actual, typeof expected.tz === "string" ? expected.tz : env.tz) === expected.$local;
    if ("$same" in expected) return typeof expected.$same === "string" && deepSame(pathValue(env.view, expected.$same), actual);
    return false;
  }
  if (expected === "*") return actual !== undefined && actual !== null;
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => matches(e, actual[i], env));
  if (isRecord(expected)) return isRecord(actual) && Object.entries(expected).every(([k, v]) => matches(v, actual[k], env));
  return expected === actual;
}

/** Every `$` matcher an expectation uses that this does not know, as dotted paths: a typo would otherwise fail only when the run is checked. */
export function unknownMatchers(value: unknown, path = "expect"): string[] {
  const known = new Set(["$in", "$match", "$equals", "$keys", "$absent", "$local", "$same"]);
  if (Array.isArray(value)) return value.flatMap((v, i) => unknownMatchers(v, `${path}[${i}]`));
  if (!isRecord(value)) return [];
  const own = Object.keys(value).filter((k) => k.startsWith("$") && !known.has(k)).map((k) => `${path}.${k}`);
  return [...own, ...Object.entries(value).flatMap(([k, v]) => (k === "$equals" ? [] : unknownMatchers(v, `${path}.${k}`)))];
}

const toolName = (c: { server: string; tool: string }, wanted: string) => c.tool === wanted || `${c.server}.${c.tool}` === wanted;

/**
 * What a run came to against what its scenario said it must: one check per
 * statement, each with what was expected and what there was. No expectation, no
 * checks. A run that did not start fails the first of them, since nothing else
 * it says would be about this run.
 */
export function checkScenario(expectation: ScenarioExpect | null | undefined, res: SimulationResult): ScenarioCheck[] {
  if (!expectation) return [];
  const tz = expectation.tz ?? DEFAULT_TZ;
  const calls = res.toolCalls;
  const context = (res.instance?.context ?? {}) as { result?: unknown; response?: unknown; outcome?: unknown };
  const tools: Record<string, Array<{ args: Record<string, unknown>; at: string }>> = {};
  for (const c of calls) (tools[c.tool] ??= []).push({ args: c.args, at: c.at });
  const view = { result: context.result, response: context.response, state: res.instance?.state, tools };
  const env: MatchEnv = { tz, view };
  const out: ScenarioCheck[] = [];
  const check = (label: string, ok: boolean, expected?: unknown, actual?: unknown) => out.push({ label, ok, ...(expected === undefined ? {} : { expected }), ...(actual === undefined ? {} : { actual }) });
  const matching = (label: string, expected: unknown, actual: unknown) => check(label, matches(expected, actual, env), expected, actual);

  check("the run started", res.notStarted === undefined, undefined, res.notStarted);
  if (expectation.status !== undefined) check(`the run ${expectation.status}`, res.instance?.status === expectation.status, expectation.status, res.instance?.error ? `${res.instance?.status}: ${res.instance.error}` : res.instance?.status);
  if (expectation.outcome !== undefined) check(`the outcome is ${expectation.outcome}`, context.outcome === expectation.outcome, expectation.outcome, context.outcome);
  if (expectation.result !== undefined) matching("the result", expectation.result, context.result);
  if (expectation.response !== undefined) matching("the answer to the trigger", expectation.response, context.response);
  for (const [path, matcher] of Object.entries(expectation.state ?? {})) matching(`state.${path}`, matcher, pathValue(res.instance?.state, path));

  const ran = (id: string) => res.steps.some((s) => (s.kind === "done" || s.kind === "end") && (id.includes("/") ? `${s.signal}/${s.nodeId}` === id : s.nodeId === id));
  for (const id of expectation.visits ?? []) check(`${id} ran`, ran(id));
  for (const id of expectation.skips ?? []) check(`${id} did not run`, !ran(id));
  if (expectation.ended !== undefined) check("the simulation ended at", localLabel(res.endedAt, tz) === expectation.ended, expectation.ended, localLabel(res.endedAt, tz));
  if (expectation.order !== undefined) check("the tools were called in this order", deepSame(expectation.order, calls.map((c) => c.tool)), expectation.order, calls.map((c) => c.tool));

  for (const want of expectation.tools ?? []) {
    const named = calls.filter((c) => toolName(c, want.tool));
    const kept = want.where === undefined ? named : named.filter((c) => matches(want.where, c.args, env));
    const what = want.where === undefined ? want.tool : `${want.tool} (${JSON.stringify(want.where)})`;
    if (want.count !== undefined) check(`${what}: ${want.count} call${want.count === 1 ? "" : "s"}`, kept.length === want.count, want.count, kept.length);
    if (want.at !== undefined) {
      const zone = want.tz ?? tz;
      const times = kept.map((c) => localLabel(c.at, zone));
      check(`${what}: made at`, deepSame(want.at, times), want.at, times);
    }
    if (want.calls !== undefined) matching(`${what}: the calls`, want.calls, kept.map((c) => c.args));
    if (want.args !== undefined) {
      const nth = want.nth ?? 0;
      matching(`${what}: call ${nth < 0 ? `${-nth} from the end` : nth + 1}`, want.args, kept.at(nth)?.args);
    }
  }
  return out;
}
