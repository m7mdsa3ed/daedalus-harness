import { z } from "zod";
import type { OutputField } from "./nodes/outputs.js";

/**
 * The event registry (mawared docs/workflow-engine-v2-plan.md, WS3). Every event the
 * platform raises is defined here once: what it means, its payload (checked at
 * emit), how it is delivered, and who may raise it. Builder completion, the
 * copilot and the event catalog read this; nothing else lists events.
 *
 * Delivery:
 * - broadcast: every run waiting for it, every interrupt and handler, and
 *   every matching trigger get it (the default for any unregistered event).
 * - claim: exactly one consumer handles it. A run of the subject that waits
 *   for it takes it first (keyed waits, then waits by subject, by signal
 *   claim priority); otherwise the highest-priority matching trigger. Other
 *   triggers see it only when they set `observe: true` (they must not reply).
 *
 * Owner:
 * - system: only the platform raises it (reserved prefix). POST /signals/events
 *   and the Emit step are refused; a forged turn.completed or call.ended would
 *   move a run that never asked for it.
 * - any: signals and integrations may raise it too.
 */

export type EventDelivery = "broadcast" | "claim";
export type EventOwner = "system" | "any";

export type EventDef = {
  name: string;
  description: string;
  delivery: EventDelivery;
  owner: EventOwner;
  /** Payload fields for the builder (completion, docs). */
  fields: OutputField[];
  /** Payload check at emit; extra keys are allowed. */
  payload?: z.ZodType;
};

/**
 * Names under these prefixes are platform events: only the platform may raise
 * them. A forged `turn.completed` or `ask.answered` would move a run that
 * never asked for it; a forged `thread.turn_ended` would start runs.
 */
export const RESERVED_PREFIXES = [
  "turn.",
  "schedule.",
  "subject.",
  "operation.",
  "ask.",
  "webhook.",
  "thread.",
  "git.",
  "board.",
  "pending.",
  "signal.",
  "step.",
] as const;

/** Run-local: raised to a run's own handlers when a step's error is continued or ignored (NodeDef.onError). Never delivered to another run. */
export const STEP_ERROR_EVENT = "step.error";

export function isReservedEventName(name: string): boolean {
  return RESERVED_PREFIXES.some((p) => name.startsWith(p));
}

const str = z.string();

const registry = new Map<string, EventDef>();

export function registerEvent(def: EventDef): void {
  registry.set(def.name, def);
}

export function getEventDef(name: string): EventDef | undefined {
  return registry.get(name);
}

export function listEvents(): EventDef[] {
  return [...registry.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function deliveryOf(name: string): EventDelivery {
  return registry.get(name)?.delivery ?? "broadcast";
}

/** Payload problems of an event, or null when it is fine (unregistered events are not checked). */
export function checkEventPayload(name: string, payload: unknown): string | null {
  const def = registry.get(name);
  if (!def?.payload) return null;
  const res = def.payload.safeParse(payload ?? {});
  if (res.success) return null;
  return res.error.issues.map((i) => `${i.path.join(".") || "payload"}: ${i.message}`).join("; ");
}

/** Builder metadata: event name -> payload fields (the shape GET /signals/meta has always returned). */
export function eventPayloadFields(): Record<string, OutputField[]> {
  return Object.fromEntries(listEvents().map((e) => [e.name, e.fields]));
}

// ─── Platform events ─────────────────────────────────────────────────────────

const THREAD_FIELDS: OutputField[] = [
  { name: "sessionId", description: "The thread (the event's subject is thread:<id>)" },
  { name: "projectId", description: "The thread's project" },
  { name: "title", description: "The thread's title" },
  { name: "agentId", description: "The agent the thread runs" },
  { name: "at", description: "ISO time" },
];

const PLATFORM: EventDef[] = [
  {
    name: "turn.completed",
    description: "An agent turn an Agent turn step started finished (keyed by turn id, addressed to the run).",
    delivery: "broadcast",
    owner: "system",
    payload: z.looseObject({ turnId: str, sessionId: str, status: z.enum(["completed", "failed", "cancelled"]) }),
    fields: [
      { name: "turnId", description: "Turn id (the event's key)" },
      { name: "sessionId", description: "The thread the turn ran in" },
      { name: "status", description: "completed | failed | cancelled" },
      { name: "text", description: "The agent's final prose" },
      { name: "object", description: "The reply parsed against the step's schema, when it had one" },
      { name: "error", description: "Failure message, or null" },
    ],
  },
  {
    name: "thread.turn_ended",
    description: "A top-level thread finished a turn. Carries the stop reason and usage, never transcript text.",
    delivery: "broadcast",
    owner: "system",
    payload: z.looseObject({ sessionId: str }),
    fields: [
      ...THREAD_FIELDS,
      { name: "turnId", description: "The turn" },
      { name: "stopReason", description: "end_turn | cancelled | max_tokens | refusal | error ..." },
      { name: "error", description: "The turn's error, or null" },
      { name: "tokens", description: "Tokens the turn billed, or null" },
    ],
  },
  { name: "thread.created", description: "A thread was created (its first message was sent).", delivery: "broadcast", owner: "system", payload: z.looseObject({ sessionId: str }), fields: THREAD_FIELDS },
  { name: "thread.trashed", description: "A thread was moved to the trash.", delivery: "broadcast", owner: "system", payload: z.looseObject({ sessionId: str }), fields: THREAD_FIELDS },
  {
    name: "pending.asked",
    description: "A thread is blocked on a permission or a question for a person.",
    delivery: "broadcast",
    owner: "system",
    payload: z.looseObject({ sessionId: str, kind: str }),
    fields: [...THREAD_FIELDS, { name: "kind", description: "permission | question" }, { name: "text", description: "What is asked, as the inbox shows it" }],
  },
  {
    name: "git.head_moved",
    description: "A project's checked-out branch moved to a new commit.",
    delivery: "broadcast",
    owner: "system",
    payload: z.looseObject({ projectId: str, head: str }),
    fields: [
      { name: "projectId", description: "The project (the event's subject is project:<id>)" },
      { name: "repo", description: "The repository path inside the project (\"\" for the project's own)" },
      { name: "branch", description: "The branch, or null when detached" },
      { name: "head", description: "The new commit" },
      { name: "previous", description: "The commit before, or null" },
      { name: "paths", description: "Worktree paths written while HEAD moved (up to 20); filter with globAny(event.paths, [...])" },
      { name: "pathsTruncated", description: "True when more paths changed than are listed" },
    ],
  },
  {
    name: "board.task_created",
    description: "A card was added to a task board.",
    delivery: "broadcast",
    owner: "system",
    payload: z.looseObject({ taskId: str, boardId: str }),
    fields: [
      { name: "taskId", description: "The card (the event's subject is task:<id>)" },
      { name: "boardId", description: "The board" },
      { name: "title", description: "The card's title" },
      { name: "statusId", description: "Its column" },
      { name: "priority", description: "lowest | low | medium | high | urgent" },
      { name: "type", description: "task | bug | story | epic" },
    ],
  },
  {
    name: "board.task_moved",
    description: "A card moved to another column.",
    delivery: "broadcast",
    owner: "system",
    payload: z.looseObject({ taskId: str, boardId: str, statusId: str }),
    fields: [
      { name: "taskId", description: "The card" },
      { name: "boardId", description: "The board" },
      { name: "title", description: "The card's title" },
      { name: "statusId", description: "The column it moved to" },
      { name: "from", description: "The column it left" },
    ],
  },
  {
    name: "operation.completed",
    description: "An async operation a step started finished (keyed by operation id): routes the waiting step on its port.",
    delivery: "broadcast",
    owner: "system",
    payload: z.looseObject({ operationId: str, status: z.enum(["completed", "failed", "cancelled"]) }),
    fields: [
      { name: "operationId", description: "Operation id (the event's key)" },
      { name: "status", description: "completed | failed | cancelled" },
      { name: "port", description: "Port the step continues on, when the provider chose one" },
      { name: "output", description: "What the operation returned" },
      { name: "error", description: "Failure message, or null" },
    ],
  },
  {
    name: "ask.answered",
    description: "A person answered an Ask a person step (approval or form), keyed by ask id.",
    delivery: "broadcast",
    owner: "system",
    payload: z.looseObject({ askId: str, outcome: str }),
    fields: [
      { name: "askId", description: "Ask id (the event's key)" },
      { name: "outcome", description: "approve | reject | submit | ..." },
      { name: "values", description: "Form values the person entered" },
      { name: "by", description: "Who answered" },
      { name: "at", description: "ISO time" },
    ],
  },
  {
    name: "schedule.due",
    description: "One of the run's scheduled jobs is due (addressed to the run; payload is the job).",
    delivery: "broadcast",
    owner: "system",
    payload: z.looseObject({ id: str, action: str }),
    fields: [
      { name: "id", description: "Job id" },
      { name: "action", description: "What the job is for (reminder, retry, ...)" },
      { name: "at", description: "When it was due (ISO)" },
      { name: "data", description: "The job's data" },
      { name: "key", description: "The job's key, or null" },
      { name: "source", description: "signal | agent | user | api" },
    ],
  },
  {
    name: "subject.missing",
    description: "A poll trigger no longer returns this subject (a PR closed, an issue unassigned).",
    delivery: "broadcast",
    owner: "system",
    payload: z.looseObject({ signal: str, trigger: str }),
    fields: [
      { name: "signal", description: "Signal slug of the poll trigger" },
      { name: "trigger", description: "Poll trigger id" },
    ],
  },
  {
    name: STEP_ERROR_EVENT,
    description: "A step of this run failed and its error was continued (onError: continue) or ignored (onError: ignore). Run-local: only the run's own event handlers see it.",
    delivery: "broadcast",
    owner: "system",
    fields: [
      { name: "node", description: "{ id, name, type } of the step that failed" },
      { name: "error", description: "The failure message" },
      { name: "ignored", description: "true: the run went on as if the step had completed; false: it took the error port" },
      { name: "info", description: "The step's errorInfo, resolved (null when it has none)" },
    ],
  },
  {
    name: "manual.goto",
    description: "An operator moved a run to a step.",
    delivery: "broadcast",
    owner: "system",
    fields: [{ name: "by", description: "Who moved the run" }],
  },
];

for (const def of PLATFORM) registerEvent(def);

/** Payload problems for an event raised from outside the platform: reserved names, then the payload. */
export function externalEmitProblem(name: string, payload: unknown): string | null {
  const def = registry.get(name);
  if (def ? def.owner === "system" : isReservedEventName(name)) return `"${name}" is a platform event; only the platform raises it`;
  return checkEventPayload(name, payload);
}
