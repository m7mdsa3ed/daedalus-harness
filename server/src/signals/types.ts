/**
 * Signal engine types. A signal is a versioned graph of nodes run once per
 * subject (a lead, a contact, a phone number...). See mawared docs/workflow-engine.md.
 */

// ─── Definition (what the builder edits) ─────────────────────────────────────

export type Position = { x: number; y: number };

export type NodeDef = {
  id: string;
  type: string;
  /** Label shown on the canvas. */
  name?: string;
  /** Node parameters. Strings starting with "=" are expressions, "{{ }}" are templates. */
  config: Record<string, unknown>;
  position?: Position;
  /**
   * What a failure of the step does, after its retries: fail the instance
   * (default), follow the "error" port (continue), or go on through the step's
   * first non-error port as if it had completed (ignore; its output is
   * { error, failed: true }). A failure is a throw or an error-kind port.
   * continue and ignore raise the run-local "step.error" event to the run's
   * own handlers (definition.on).
   */
  onError?: "fail" | "continue" | "ignore";
  /** Values handed to the step.error handlers as event.info: templates / =expressions over the step's scope plus `error`. */
  errorInfo?: unknown;
  /**
   * State writes applied when the step completes (next or end; not when it
   * failed or parks), before the link is followed. Same ops as the set step;
   * expressions also see `last` / `output` (this step's output) and `port`.
   */
  assign?: StateOp[];
  /** Retry a failing node before applying onError. */
  retry?: RetryPolicy;
  /** Fail the step when it runs longer than this (default SIGNAL_STEP_TIMEOUT_MS, 4 minutes). Waits do not count: a parked step has returned. */
  timeoutSeconds?: number;
  /** Editor-only: id of the section (SignalDefinition.sections) the builder groups the step under. Ignored by the runtime. */
  section?: string;
  notes?: string;
};

/** A named part of a signal: how the builder frames, groups and focuses steps. Editor-only; the runtime ignores it. */
export type SectionDef = { id: string; title: string; description?: string; color?: string };

/** One state write (the set step's ops, NodeDef.assign). The default op is "set"; "unset" removes the path. */
export type StateOp = { path: string; op?: "set" | "inc" | "append" | "unset" | "merge" | "setIfEmpty"; value?: unknown };

/**
 * Retries of a failing step. The delay grows by `backoff` each attempt (1 =
 * fixed), capped at maxDelaySeconds. `on`: "throw" (the step threw, default)
 * and/or "errorPort" (the step returned an error-kind port, e.g. HTTP 5xx).
 */
export type RetryPolicy = { max: number; delaySeconds: number; backoff?: number; maxDelaySeconds?: number; on?: Array<"throw" | "errorPort"> };

export type EdgeDef = {
  id: string;
  source: string;
  /** Output port of the source node; "out" when omitted. */
  sourcePort?: string;
  target: string;
  /** Editor-only: the builder's routed path. Ignored by the runtime. */
  route?: Array<{ x: number; y: number }>;
  /** What this link means, drawn on it in the builder (like a branch name). Ignored by the runtime. */
  label?: string;
};

export type SubjectRef = { type: string; id: string };

/** Editor-only fields of a trigger: where the builder draws its card and the routed path of its link. Ignored by the runtime. */
/** Editor-only fields every trigger may carry: its card position, its routed link and its description. Ignored by the runtime. */
type TriggerLayout = { position?: Position; route?: Array<{ x: number; y: number }>; notes?: string };

export type TriggerDef = TriggerLayout &
  (
  | {
      id: string;
      type: "manual";
      entry?: string;
      /** JSON Schema of the input a manual start must give (checked by POST /:id/start). */
      inputSchema?: Record<string, unknown> | null;
    }
  | {
      id: string;
      type: "webhook";
      /**
       * How a caller proves itself. token: a bearer token minted per trigger
       * (`Authorization: Bearer`, or in the path). hmac: a shared secret per
       * trigger; requests carry `X-Signature: sha256=<hex HMAC-SHA256 of the
       * raw body>` (or GitHub's `X-Hub-Signature-256`). Either credential lives
       * in signal_trigger_state, never in the definition. Default token.
       */
      auth?: "token" | "hmac";
      /**
       * HMAC triggers only: how the sender signs. `body` (default) is
       * HMAC-SHA256 of the raw body, in `X-Signature` / `X-Hub-Signature-256`,
       * optionally prefixed `sha256=`. `timestamp-body` signs
       * `v0:{timestamp}:{raw body}` (Zoom's `x-zm-signature` +
       * `x-zm-request-timestamp`, in the `prefix=` form): the header names do
       * not matter, the signed string is the capability a sender may need.
       */
      signature?: "body" | "timestamp-body";
      /**
       * Answer a sender's registration handshake instead of starting a run:
       * when the body is a JSON object whose `event` equals `whenEvent`, reply
       * `{ [tokenField]: <body[tokenField]>, [responseField]: HMAC-SHA256(secret, body[tokenField]) }`
       * (Zoom's `endpoint.url_validation`: `plainToken` → `encryptedToken`)
       * and start nothing. The handshake is unsigned by the sender, so it is
       * answered only on a trigger whose stored secret is minted; an unknown
       * token field answers 400. Null/absent: no handshake lane.
       */
      validationChallenge?: { whenEvent: string; tokenField: string; responseField: string } | null;
      /**
       * Template install prompt only (editor-only otherwise): the wording for
       * this trigger's secret when a template installer asks for the values
       * the template needs. `{ label, hint? }` — e.g. Zoom's "Webhook Secret
       * Token". The value itself is never stored here; it lands in
       * signal_trigger_state like any minted credential.
       */
      secretPrompt?: { label: string; hint?: string } | null;
      /** JSON Schema of the body; a body that does not match is refused (422). */
      payloadSchema?: Record<string, unknown> | null;
      /** Subject the run is for: expressions over `body` (and `headers`). */
      subject: { type: string; id: string };
      /** Instance input: an expression or object of expressions over `body`; default the body. */
      input?: unknown;
      /** What to do when the subject already has an active run (as event triggers). */
      onExisting?: "skip" | "signal" | "restart" | "parallel";
      /** Answer the request with the run's `respond` value (as set before the run first parks) instead of 202. */
      sync?: boolean;
      entry?: string;
    }
  | {
      id: string;
      type: "event";
      /** Event name, e.g. "call.inbound", "call.missed", "lead.assigned". */
      event: string;
      /** Expression over `event` that must be true. */
      when?: string;
      /** Subject the instance runs for: expressions over `event`. */
      subject: { type: string; id: string };
      /** Instance input: an expression or object of expressions over `event`. */
      input?: unknown;
      /** Run inline and answer the event's caller with the `respond` output (inbound calls). */
      sync?: boolean;
      /** What to do when the subject already has an active instance. */
      onExisting?: "skip" | "signal" | "restart" | "parallel";
      /** Higher runs first (default 0). Among sync triggers, the first that responds answers the event. */
      priority?: number;
      /**
       * For claimed events (message.received, call.inbound): also start for an
       * event another signal handles, to watch it (log, notify, sync a CRM).
       * An observing run must not reply. Ignored for broadcast events.
       */
      observe?: boolean;
      entry?: string;
    }
  | {
      id: string;
      type: "schedule";
      /** Every N minutes (drifts with the scheduler tick), or use cron. */
      everyMinutes?: number;
      /** Cron expression (minute hour day month weekday) in `tz`; overrides everyMinutes. */
      cron?: string;
      /** Timezone of the cron expression, resolved against `settings` (`=settings.tz` works); default SIGNAL_DEFAULT_TZ, else the server's. */
      tz?: string;
      /** Cron only: a minute missed while the server was off. once: run the latest if within 7 days; none: skip it; absent: run it however old. */
      catchup?: "once" | "none";
      /**
       * Cron only: a random offset of 0..N-1 minutes after the cron's own
       * minute, so the slot lands somewhere inside the span instead of always
       * on the minute. **Every occurrence draws its own offset** — it is keyed
       * by the slot, not by the day or by the run, so two days in a row are
       * unrelated while one slot keeps the offset it drew for its whole life.
       * `0 12 * * *` with `jitterMinutes: 60` fires once a day somewhere in
       * 12:00-12:59 local.
       */
      jitterMinutes?: number;
      /** Only fire inside this window (subject-less, so in this timezone). */
      window?: { start: string; end: string; days?: number[]; tz: string };
      subject?: { type: string; id: string };
      input?: unknown;
      entry?: string;
    }
  | {
      id: string;
      type: "poll";
      everyMinutes: number;
      /** What returns the current list of subjects: an MCP tool, or an HTTP request. */
      source: PollSource;
      /** Expression over `result` (the tool's answer, or the HTTP body) returning the list. */
      items: string;
      /** Expressions over `item`. */
      subject: { type: string; id: string };
      input?: unknown;
      /** Emit `subject.missing` to active instances whose subject left the list. */
      signalMissing?: boolean;
      /**
       * A subject whose last run ended is not restarted until this many minutes
       * have passed (0 = never restart). Unset: restart on the next poll.
       */
      restartAfterMinutes?: number;
      /**
       * Expression over `item` naming what changed (a head sha, an updated_at).
       * Remembered per subject: an item whose revision is unchanged since the
       * last poll starts and signals nothing. Unset: every poll counts.
       */
      revision?: string;
      entry?: string;
    }
  );

/** A poll trigger's MCP source. `kind` is optional: triggers saved before HTTP sources have none. */
export type PollMcpSource = { kind?: "mcp"; server: string; tool: string; args?: Record<string, unknown> };

/**
 * A poll trigger's HTTP source, sent through the same `http` adapter the HTTP
 * step uses. Templates see `settings` and `$now`. A non-2xx answer fails the poll.
 */
export type PollHttpSource = {
  kind: "http";
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  /**
   * Authorization read from a signal setting at poll time, so the secret is not
   * in the definition. bearer: `Authorization: Bearer <v>`; basic: `v` is
   * `user:pass`; header: `<header>: <v>`.
   */
  credential?: { setting: string; scheme?: "bearer" | "basic" | "header"; header?: string };
};

export type PollSource = PollMcpSource | PollHttpSource;

export type InterruptDef = {
  id: string;
  /** Event name that triggers the interrupt for the instance of the event's subject. */
  event: string;
  /** Expression over `event`, `state`, `subject`. */
  when?: string;
  action: "cancel" | "goto";
  goto?: string;
  /** Editor-only: where the builder draws its card. Ignored by the runtime. */
  position?: Position;
};

/**
 * An event handler: steps that run beside the main flow when the event
 * reaches the run, without moving it (unlike an interrupt, which jumps).
 * Steps run in order, see the event as `event`, and must not wait; a failing
 * step is logged and the rest are skipped, the run carries on. Agent events
 * (agent.reply `events`) arrive as `agent.<name>`.
 */
export type EventHandlerDef = {
  id: string;
  event: string;
  /** Expression over `event`, `state`, `settings`. */
  when?: string;
  steps: NodeDef[];
  /** Editor-only: where the builder draws its card. Ignored by the runtime. */
  position?: Position;
};


/**
 * Current definition format. There is one, so a stored definition is only
 * checked, never upgraded; a second format brings an upgrade chain with it.
 */
export const DEFINITION_SCHEMA_VERSION = 1;

/** A stored definition as the runtime reads it; refuses a format newer than this server. */
export function readDefinition(raw: unknown): SignalDefinition {
  const def = (raw ?? { nodes: [], edges: [], triggers: [] }) as SignalDefinition;
  const version = typeof def.schemaVersion === "number" ? def.schemaVersion : DEFINITION_SCHEMA_VERSION;
  if (version > DEFINITION_SCHEMA_VERSION) {
    throw new Error(`Signal definition format ${version} is newer than this server understands (${DEFINITION_SCHEMA_VERSION})`);
  }
  return def.schemaVersion === DEFINITION_SCHEMA_VERSION ? def : { ...def, schemaVersion: DEFINITION_SCHEMA_VERSION };
}

export type SignalDefinition = {
  /** Definition format version (DEFINITION_SCHEMA_VERSION); missing = 1. */
  schemaVersion?: number;
  /** JSON Schema of the signal's settings: drives the settings form and publish validation. */
  settingsSchema?: Record<string, unknown> | null;
  nodes: NodeDef[];
  edges: EdgeDef[];
  triggers: TriggerDef[];
  interrupts?: InterruptDef[];
  on?: EventHandlerDef[];
  /**
   * Steps that run when a run fails (quick, handler-safe steps: notify, tool,
   * emit, set), before it ends. They see the error as event.error and the
   * failing step as event.node.
   */
  onFailure?: NodeDef[];
  /** A run older than this many days fails (cleanup of runs stuck on a wait nobody answers). */
  maxAgeDays?: number;
  /** Editor-only: the sections steps belong to (NodeDef.section), in the order the canvas bands them. Ignored by the runtime. */
  sections?: SectionDef[];
  /** Editor-only: which way the builder lays the graph out. Ignored by the runtime. */
  layout?: { direction: "right" | "down" };
};

/**
 * draft: never runs. active: runs. dry_run: runs, skips external writes.
 * draining: existing runs finish, triggers start nothing new.
 * paused: nothing advances; timers, jobs and inbox mail wait for a resume.
 */
export type SignalStatus = "active" | "paused" | "dry_run" | "draft" | "draining";

/** Statuses whose runs advance: timers fire, events and mail are acted on. */
export const RUNNABLE_STATUSES: readonly SignalStatus[] = ["active", "dry_run", "draining"];
/** Statuses whose triggers start runs. */
export const STARTING_STATUSES: readonly SignalStatus[] = ["active", "dry_run"];

export function isRunnableStatus(status: string): boolean {
  return (RUNNABLE_STATUSES as readonly string[]).includes(status);
}

export function isStartingStatus(status: string): boolean {
  return (STARTING_STATUSES as readonly string[]).includes(status);
}

/** The parts of a signal row the runtime needs. */
export type SignalRecord = {
  id: string;
  slug: string;
  name: string;
  status: SignalStatus;
  /** Draft settings (what the builder edits). Runs read their version's settings. */
  settings: Record<string, unknown>;
  activeVersionId: string | null;
};

export type SignalVersionRecord = {
  id: string;
  signalId: string;
  version: number;
  definition: SignalDefinition;
  /** Settings published with this version: what its runs read as settings.*. */
  settings: Record<string, unknown>;
};

// ─── Runtime ─────────────────────────────────────────────────────────────────

export type InstanceStatus = "running" | "waiting" | "completed" | "failed" | "cancelled";

export type WaitSpec =
  | { kind: "timer"; node: string; port: string; until: number; data?: Record<string, unknown> }
  | {
      kind: "event";
      node: string;
      event: string;
      /** Matches events with this key; without one, events for the instance's subject. */
      key?: string | null;
      port: string;
      timeoutAt?: number | null;
      timeoutPort?: string;
      /** Also resume on this port when one of the run's scheduled jobs is due (schedule.due). */
      schedulePort?: string | null;
      data?: Record<string, unknown>;
    }
  | {
      kind: "resource";
      node: string;
      resource: string;
      port: string;
      /** Only dispatched while this window is open in tz. */
      window?: { start: string; end: string; days?: number[]; tz: string } | null;
      data?: Record<string, unknown>;
    }
  | { kind: "child"; node: string; childId: string; port: string; failPort: string; /** Wait for all of these (foreach, parallel). */ childIds?: string[]; data?: Record<string, unknown> };

export type InstanceContext = {
  input: unknown;
  /** Last output of each node. */
  outputs: Record<string, unknown>;
  /** How many times each node was entered (loops, idempotency keys). */
  visits: Record<string, number>;
  /** Retries used by the current failing node. */
  retries: Record<string, number>;
  /** Output of the previous node. */
  last: unknown;
  /** Event that started or last resumed the instance. */
  event: unknown;
  /** Answer for a sync trigger (`respond` node). */
  response?: unknown;
  /** Output the instance ended with. */
  result?: unknown;
  /**
   * The named outcome an End step finished the run with (end.outcome). A
   * parent's subflow step routes on it when it lists the child's outcomes.
   */
  outcome?: string | null;
  /**
   * What the run was resumed with when it was taken (persisted with status
   * "running"), so a run whose process died mid-step is replayed from there.
   */
  pending?: unknown;
  /** Times the run was taken over after its process died (recovery sweep). */
  recoveries?: number;
  /**
   * The wait the run last resumed from, while it is running: events for it
   * are kept in the inbox for the run's next matching wait instead of missed.
   */
  lastWait?: { event: string; key: string | null } | null;
  /** Subflow children: what happens when the parent ends early (cancel or detach). */
  parentLink?: "cancel" | "detach";
  /**
   * A dry run: writes are skipped (ctx.effect), AI replies go to a shadow
   * session, and its children, the runs its events start and its operations
   * are dry too. Set at start (the signal is in dry_run, the parent is dry, or the
   * caller asked for one); a signal switched to dry_run makes its runs dry.
   */
  dryRun?: boolean;
};

export type Instance = {
  id: string;
  signalId: string;
  signalSlug: string;
  versionId: string;
  subjectType: string;
  subjectId: string;
  status: InstanceStatus;
  currentNode: string | null;
  state: Record<string, unknown>;
  context: InstanceContext;
  wait: WaitSpec | null;
  /** Timer due time or event timeout (ms). */
  nextRunAt: number | null;
  /** Resource the instance waits for. */
  resource: string | null;
  priority: unknown;
  queuedAt: number | null;
  error: string | null;
  parentId: string | null;
  parentNodeId: string | null;
  /**
   * At most one active exclusive run per (signal, subject), enforced by the
   * store (a unique index in Postgres). Set for trigger starts that must not
   * duplicate (onExisting skip / signal, poll and schedule triggers).
   */
  exclusive?: boolean;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
};

export type SignalEventRecord = {
  instanceId: string;
  signalId: string;
  nodeId: string | null;
  type: string;
  data: unknown;
  at: number;
};

/**
 * The run's inbox (signal_mailbox): everything that reaches a run goes
 * through it, so nothing is applied to a stale copy and nothing is dropped
 * while the run is busy. Event mail is named after the event; control mail
 * uses reserved names (runtime.ts MAIL): $cancel, $interrupt, $goto, $child,
 * on:<event> (event handlers).
 */
/**
 * wake: the operator woke the run early; nudge: re-check the run's wait (a
 * child ended, a resource was granted); migrate: move to a newer published
 * version at the next safe point (payload { versionId }).
 */
export type MailKind = "event" | "cancel" | "goto" | "wake" | "nudge" | "migrate";
export type MailHold = "taken" | "none";
export type MailRecord = {
  id?: number;
  instanceId: string;
  /** event: the event name; cancel / goto / child / resource: "$<kind>". */
  kind?: MailKind;
  name: string;
  key: string | null;
  payload: unknown;
  /**
   * Event mail only. taken: kept until a wait.event takes it or the run ends
   * (addressed events, events the run waits for, signal triggers). none: only
   * the run's interrupts and handlers act on it, then it is dropped.
   */
  hold?: MailHold;
  /** Its interrupts and handlers already ran (kept mail waiting for a later wait). */
  seen?: boolean;
  at: number;
};

/** Thrown by createInstance when an exclusive run of the (signal, subject) is already active. */
export class ExclusiveConflictError extends Error {
  constructor(readonly signalId: string, readonly subjectType: string, readonly subjectId: string) {
    super(`An active run of signal ${signalId} already exists for ${subjectType}:${subjectId}`);
    this.name = "ExclusiveConflictError";
  }
}

/** One timed job of a run's schedule (signal_schedule). Times are epoch ms. */
export type ScheduleStatus = "pending" | "done" | "cancelled" | "failed";
export type ScheduleSource = "signal" | "agent" | "user" | "api";
export type ScheduleJob = {
  id: string;
  instanceId: string;
  signalId: string;
  at: number;
  /** What the signal routes on: follow_up, call.retry, reminder, ... */
  action: string;
  /** Free-form: sessionId, leadId, prompt, reason. The schedule never reads it. */
  data: unknown;
  /** Adding a job with the same instance + key replaces the pending one. */
  key: string | null;
  /** Event names that cancel the job when delivered to the run. */
  cancelOn: string[];
  source: ScheduleSource;
  nodeId: string | null;
  status: ScheduleStatus;
  createdAt: number;
  firedAt: number | null;
  cancelledAt: number | null;
  /** Failure message, or the reason a job was cancelled (replaced, run_ended, event:<name>, ...). */
  error: string | null;
};

/**
 * Which pending jobs of a run to cancel. Fields given must all match;
 * `all` matches every pending job. An empty filter matches nothing.
 */
export type ScheduleCancelFilter = { id?: string; key?: string; action?: string; event?: string; all?: boolean };

export type EngineEvent = {
  name: string;
  key?: string | null;
  subject?: SubjectRef | null;
  /** Deliver to one instance only. */
  instanceId?: string | null;
  payload?: unknown;
};

/**
 * Who raised an event, for the event log. `system`: the platform (call reports,
 * poll triggers); `signal`: an Emit event node; `api`: POST /signals/events.
 */
export type EventSource = {
  kind: "system" | "signal" | "api";
  origin?: string | null;
  signalId?: string | null;
  instanceId?: string | null;
  /** Raised by a dry run: reaches only dry runs, and the runs it starts are dry. */
  dryRun?: boolean;
};

/** One row of the event log: the event, its source, and what it reached. */
export type EventLogRecord = {
  name: string;
  source: EventSource["kind"];
  origin: string | null;
  key: string | null;
  subjectType: string | null;
  subjectId: string | null;
  payload: unknown;
  signalId: string | null;
  instanceId: string | null;
  delivered: string[];
  started: string[];
  error: string | null;
  at: number;
};

export type AskRecord = {
  id: string;
  instanceId: string;
  signalId: string;
  nodeId: string;
  kind: "approval" | "form";
  title: string;
  body: string;
  fields: unknown[];
  outcomes: string[];
  assignee: string | null;
  data: unknown;
  status: "open" | "done" | "cancelled" | "expired";
  outcome: string | null;
  values: unknown;
  completedBy: string | null;
  createdAt: number;
  dueAt: number | null;
  completedAt: number | null;
};

export type ResourceRecord = { name: string; capacity: number; paused: boolean; description?: string | null };

export type OutboxRecord = {
  key: string;
  status: "pending" | "done" | "failed";
  result: unknown;
};

export type NotificationInput = {
  signalId: string | null;
  instanceId: string | null;
  /** The step that raised it, so a click can land on it in the run. */
  nodeId?: string | null;
  /** Raised by a dry run: recorded, never pushed. */
  dryRun?: boolean;
  /** Push it to devices whatever its level (warn and error are pushed anyway). */
  push?: boolean;
  /** Fill the screen of a locked phone with it. Pushed whatever its level, since there is no other way there. */
  fullScreen?: boolean;
  level: "info" | "warn" | "error";
  title: string;
  body?: string;
  data?: unknown;
};
