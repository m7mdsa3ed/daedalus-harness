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
import type { NodeScript, SimulationInput } from "./simulate.js";

const subject = z.object({ type: z.string().min(1), id: z.union([z.string(), z.number()]).transform(String) });
const event = z.object({ name: z.string().min(1), key: z.string().nullish(), subject: subject.nullish(), payload: z.unknown().optional() });
const isoTime = z.string().refine((s) => !Number.isNaN(Date.parse(s)), "must be an ISO time, e.g. 2026-12-01T09:00:00+02:00");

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
