/*
 * A routine, said as a signal. Pure: no database, no side effects, so the
 * backup import uses it for an old bundle's routines.
 *
 * Shape: triggers -> [resource.acquire] -> agent.run -> [resource.release] ->
 * onFinish actions in order. The routine ran its actions after any settled run
 * (completed, failed or cancelled), recorded an action's failure and went on, so
 * every agent port leads to the actions and each action continues on error.
 */
import type { AutonomyPolicy } from "../autonomy.js";
import { DEFINITION_SCHEMA_VERSION, type EdgeDef, type NodeDef, type SignalDefinition, type TriggerDef } from "./types.js";

/** A routine's body as an old row or backup holds it. */
export type RoutineBodyLike =
  | { kind: "prompt"; text: string }
  | { kind: "workflow"; definition?: Record<string, unknown>; ref?: { name: string }; args?: Record<string, unknown> };

/** One of a routine's `onFinish` actions as an old row or backup holds it. */
export type RoutineActionLike =
  | { kind: "push" }
  | { kind: "knowledge"; title?: string }
  | { kind: "task"; boardId?: string; statusId?: string; title?: string }
  | { kind: "routine"; routineId: string }
  | { kind: "signal"; event: string };

export type RoutineLike = {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  projectId: string;
  profileId: string;
  agentId: string;
  model: string;
  effort: string;
  configChoices: Record<string, string | boolean>;
  body: RoutineBodyLike;
  output: Record<string, unknown> | null;
  onFinish: RoutineActionLike[];
  overlap: "skip" | "queue";
  autonomy: AutonomyPolicy;
  dryRunCompleted: boolean;
  runsIn: "thread" | "session";
  sessionId: string | null;
  continueThread: boolean;
  catchup: "once" | "none";
  ephemeral: boolean;
  worktree?: boolean | null;
  links: { mcpServerIds: string[]; skillIds: string[]; commandIds: string[] };
};

export type RoutineTriggerLike = {
  id: string;
  kind: "schedule" | "api" | "git" | "manual";
  enabled: boolean;
  cron: string | null;
  tz: string | null;
  atMs: number | null;
  intervalMs: number | null;
  condition: { gitChangedSince?: "lastRun" } | null;
  branch: string | null;
  paths: string[];
};

export type RoutineConversion = {
  routineId: string;
  /** Set when the routine cannot be converted at all; it is left as it is. */
  skip: string | null;
  slug: string;
  name: string;
  description: string;
  status: "active" | "paused";
  projectId: string;
  autonomy: AutonomyPolicy;
  dryRunCompleted: boolean;
  links: { mcpServerIds: string[]; skillIds: string[]; commandIds: string[] };
  settings: Record<string, unknown>;
  definition: SignalDefinition;
  unsupported: string[];
};

export const routineSlug = (routineId: string) => `routine-${routineId.slice(0, 8).toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;

/** The routine's push body: the answer's first non-blank line (200 chars), else "the run <status>". */
const FIRST_LINE = '=coalesce(trim(first(split(trim(str(nodes.agent.text)), "\\n"))), "the run " + str(nodes.agent.status))';

const quote = (s: string) => JSON.stringify(s);

export function routineToSignal(routine: RoutineLike, triggers: RoutineTriggerLike[], lastRunSessionId: string | null): RoutineConversion {
  const unsupported: string[] = [];
  const subject = { type: "routine", id: routine.id };
  const queue = routine.overlap === "queue";
  const onExisting = queue ? ("parallel" as const) : ("skip" as const);
  const out: RoutineConversion = {
    routineId: routine.id,
    skip: null,
    slug: routineSlug(routine.id),
    name: routine.name,
    description: routine.description ?? "",
    status: routine.enabled ? "active" : "paused",
    projectId: routine.projectId,
    autonomy: routine.autonomy,
    dryRunCompleted: routine.dryRunCompleted,
    links: { mcpServerIds: [...routine.links.mcpServerIds], skillIds: [...routine.links.skillIds], commandIds: [...routine.links.commandIds] },
    settings: {},
    definition: { schemaVersion: DEFINITION_SCHEMA_VERSION, nodes: [], edges: [], triggers: [] },
    unsupported,
  };

  if (routine.body.kind !== "prompt") {
    out.skip = "a workflow body cannot be converted; the routine is left as it is";
    unsupported.push(`${routine.name}: ${out.skip}`);
    return out;
  }
  if (routine.ephemeral) unsupported.push(`${routine.name}: ephemeral routine (the signal is a normal, listed one)`);

  const defTriggers: TriggerDef[] = [];
  for (const t of triggers) {
    const id = `t-${t.id}`.slice(0, 40);
    if (!t.enabled) unsupported.push(`${routine.name}: trigger ${t.id} was disabled and is not carried over`);
    if (!t.enabled) continue;
    if (t.kind === "schedule") {
      if (t.condition?.gitChangedSince) unsupported.push(`${routine.name}: schedule condition gitChangedSince is dropped (the signal fires every time)`);
      if (t.cron) {
        defTriggers.push({ id, type: "schedule", cron: t.cron, ...(t.tz ? { tz: t.tz } : {}), catchup: routine.catchup, subject });
      } else if (t.intervalMs) {
        const minutes = t.intervalMs / 60_000;
        if (!Number.isInteger(minutes)) unsupported.push(`${routine.name}: interval ${t.intervalMs}ms is not a whole minute; rounded to ${Math.max(1, Math.round(minutes))}`);
        defTriggers.push({ id, type: "schedule", everyMinutes: Math.max(1, Math.round(minutes)), subject });
      } else {
        unsupported.push(`${routine.name}: one-off schedule${t.atMs ? ` at ${new Date(t.atMs).toISOString()}` : ""} is not carried over`);
      }
    } else if (t.kind === "api") {
      defTriggers.push({ id, type: "webhook", auth: "token", subject, onExisting });
      unsupported.push(`${routine.name}: api trigger ${t.id}: a new token must be minted`);
    } else if (t.kind === "git") {
      const conds = [`event.projectId == ${quote(routine.projectId)}`];
      if (t.branch) conds.push(`event.branch == ${quote(t.branch)}`);
      if (t.paths.length) conds.push(`globAny(event.paths, ${JSON.stringify(t.paths)})`);
      defTriggers.push({ id, type: "event", event: "git.head_moved", when: conds.join(" && "), subject, onExisting });
    } else {
      defTriggers.push({ id, type: "manual" });
    }
  }
  if (!defTriggers.some((t) => t.type === "manual")) defTriggers.push({ id: "manual", type: "manual" });

  // The agent turn.
  const agent: Record<string, unknown> = { prompt: routine.body.text, context: "=input.text", title: routine.name };
  if (routine.runsIn === "session" && routine.sessionId) {
    Object.assign(agent, { thread: "session", sessionId: routine.sessionId });
  } else if (routine.continueThread && lastRunSessionId) {
    Object.assign(agent, { thread: "session", sessionId: lastRunSessionId });
  } else {
    if (routine.continueThread) unsupported.push(`${routine.name}: continueThread with no earlier run; the first run starts a new thread and later runs do not continue it`);
    else if (routine.runsIn === "session") unsupported.push(`${routine.name}: runsIn session with no thread id; runs in a new thread`);
    Object.assign(agent, { thread: "new", agentId: routine.agentId, profileId: routine.profileId });
    if (routine.model) agent.model = routine.model;
    if (routine.effort) agent.effort = routine.effort;
    if (Object.keys(routine.configChoices).length) agent.configChoices = routine.configChoices;
    if (routine.worktree) agent.worktree = true;
  }
  if (routine.continueThread) unsupported.push(`${routine.name}: continueThread follows one fixed thread (the newest run's), not each run's own`);
  if (routine.output) agent.schema = routine.output;

  const nodes: NodeDef[] = [];
  const edges: EdgeDef[] = [];
  let x = 0;
  const add = (node: Omit<NodeDef, "position">) => {
    nodes.push({ ...node, position: { x, y: 0 } });
    x += 280;
  };
  const link = (source: string, target: string, sourcePort?: string) =>
    edges.push({ id: `e-${source}-${sourcePort ?? "out"}-${target}`, source, target, ...(sourcePort ? { sourcePort } : {}) });

  const resource = `routine:${routine.id}`;
  if (queue) add({ id: "acquire", type: "resource.acquire", name: "Wait for the previous run", config: { resource, onBusy: "wait" } });
  add({ id: "agent", type: "agent.run", name: routine.name, config: agent });
  if (queue) link("acquire", "agent");

  // Every settled turn goes on, as the routine's finish hook ran for any status.
  let tails: Array<[string, string | undefined]> = [["agent", "completed"], ["agent", "failed"], ["agent", "cancelled"]];
  if (queue) {
    add({ id: "release", type: "resource.release", name: "Let the next run in", config: { resource } });
    for (const [s, p] of tails) link(s, "release", p);
    tails = [["release", undefined]];
  }

  routine.onFinish.forEach((action, i) => {
    const id = `finish-${i + 1}`;
    let node: Omit<NodeDef, "position"> | null = null;
    if (action.kind === "push") {
      node = { id, type: "notify", config: { level: "info", title: `${routine.name} finished`, body: FIRST_LINE, push: true } };
    } else if (action.kind === "knowledge") {
      node = { id, type: "knowledge.add", config: { title: action.title || routine.name, content: "=coalesce(nodes.agent.object, nodes.agent.text)", tags: ["routine"] } };
    } else if (action.kind === "task") {
      const title = action.title || `=${quote(`${routine.name}: `)} + ${FIRST_LINE.slice(1)}`;
      node = {
        id,
        type: "task.create",
        config: { title, description: "=nodes.agent.text", ...(action.boardId ? { boardId: action.boardId } : {}), ...(action.statusId ? { statusId: action.statusId } : {}), labels: ["routine"] },
      };
    } else if (action.kind === "signal") {
      node = {
        id,
        type: "emit",
        config: {
          event: action.event,
          subject,
          payload: { routineId: routine.id, status: "=nodes.agent.status", output: "=nodes.agent.text", verdict: "=nodes.agent.object", sessionId: "=nodes.agent.sessionId" },
        },
      };
    } else {
      unsupported.push(`${routine.name}: onFinish chain to routine ${action.routineId} is dropped`);
    }
    if (!node) return;
    // A finish action that fails is reported (the run's step.error handlers) and the next one still runs;
    // the last one failing no longer fails a run whose turn already settled.
    add({ ...node, onError: "ignore" });
    for (const [s, p] of tails) link(s, id, p);
    tails = [[id, undefined]];
  });

  out.definition = { schemaVersion: DEFINITION_SCHEMA_VERSION, nodes, edges, triggers: defTriggers };
  return out;
}
