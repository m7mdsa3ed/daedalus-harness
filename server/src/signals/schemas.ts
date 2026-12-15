import type { OutputField } from "./nodes/outputs.js";
import { eventPayloadFields } from "./events.js";
import { FORM_SCHEMA_SCHEMA } from "./form-schema.js";
import type { FieldSource } from "./nodes/types.js";

/**
 * Shapes of the JSON values a signal holds (node fields, triggers,
 * interrupts, the simulation script), so the builder renders them as forms
 * instead of asking people to know the JSON. Plain JSON schema plus builder
 * hints:
 * - `x-kind`: how a value is edited. expression: a bare expression (no "=");
 *   template: text with {{ }}; textarea: multi-line template; schema: a JSON
 *   schema built in a form; toolArgs: arguments of the MCP tool named by the
 *   sibling `server` and `tool` keys.
 * - `x-source` / `x-dependsOn`: pick from live data, like FieldSpec.source.
 * - `x-fixed`: the engine reads the value as is, so no "=" expressions. Applies
 *   to everything inside it.
 * - `x-literal`: this object or list is never one expression as a whole (the
 *   engine reads its keys or items directly); its parts may still be.
 * - `x-hint`: one line of how-to under the description; `examples` (standard
 *   JSON Schema) are offered as chips that fill the field. The builder also
 *   shows both in the JSON view's field reference.
 * Served as JSON: keep them acyclic.
 */
export type JsonSchema = {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  oneOf?: JsonSchema[];
  default?: unknown;
  additionalProperties?: boolean | JsonSchema;
  "x-kind"?: "expression" | "template" | "textarea" | "schema" | "toolArgs";
  "x-source"?: FieldSource | "statePaths";
  "x-dependsOn"?: string;
  "x-fixed"?: boolean;
  "x-literal"?: boolean;
  /** Sample values, shown as chips that fill the field (JSON Schema `examples`). */
  examples?: unknown[];
  /** One line of how-to under the description (builder extension). */
  "x-hint"?: string;
  /** One line of meaning per `enum` value, same order; drawn on its choice card. */
  "x-enumDescriptions"?: string[];
  /** A lucide icon name (kebab-case) for this schema's choice card; the client's ICONS table lists the ones it draws. */
  "x-icon"?: string;
  /** Groups the key under a heading in the form; "Advanced" sits last and starts folded (builder extension). */
  "x-section"?: string;
};

/** A key that takes any JSON value: every type listed, so the form offers a kind picker. */
export const ANY_TYPE: JsonSchema["type"] = ["string", "number", "integer", "boolean", "array", "object", "null"];

/** The key that names which variant of a oneOf an object is. */
function tag(value: string, description: string): JsonSchema {
  return { type: "string", const: value, description };
}

// ─── Node fields ─────────────────────────────────────────────────────────────

export const STATE_OPS_SCHEMA: JsonSchema = {
  type: "array",
  "x-literal": true,
  items: {
    type: "object",
    title: "Operation",
    "x-literal": true,
    properties: {
      path: { title: "Path", type: "string", description: "State path, e.g. followUp.attempts", "x-hint": "Dots reach into objects; a new path is created on first write.", examples: ["attempts", "followUp.attempts", "lastBucket"], "x-source": "statePaths", "x-fixed": true },
      op: { title: "Operation", type: "string", default: "set", enum: ["set", "inc", "append", "merge", "unset", "setIfEmpty"], "x-enumDescriptions": ["Replace the value", "Add to a number (default 1)", "Push onto a list", "Shallow-merge into an object", "Remove the key", "Set only when empty; never overwrites"], description: "set when empty", "x-hint": "inc adds value (default 1); append pushes onto a list; setIfEmpty never overwrites.", "x-fixed": true },
      value: { title: "Value", type: ANY_TYPE, description: "The value (inc: the amount)", "x-hint": "Start with = for an expression; anything else is stored as is.", examples: [1, "=last.bucket", "=addMinutes(now(), 30)"] },
    },
    required: ["path"],
  },
  examples: [[{ path: "attempts", op: "inc", value: 1 }, { path: "lastBucket", value: "=last.bucket" }]],
};

export const SWITCH_CASES_SCHEMA: JsonSchema = {
  type: "array",
  "x-literal": true,
  items: {
    type: "object",
    title: "Case",
    "x-literal": true,
    properties: {
      port: { title: "Port", type: "string", description: "Output port this case leads to", "x-hint": "Short and snake_case: it names the link on the canvas.", examples: ["answered", "retry", "late"], "x-fixed": true },
      label: { title: "Label", "x-section": "Advanced", type: "string", description: "Label on the canvas (default: the port)", examples: ["Answered", "Try again"], "x-fixed": true },
      equals: { title: "Equals", type: ANY_TYPE, description: "Matches when Value equals this (or one of a list)", "x-hint": "A list matches any of its values.", examples: ["answered", ["busy", "didnt_ring"]] },
      when: { title: "Only when", type: "string", "x-kind": "expression", description: "Or: a condition; sees `value`", "x-hint": "Use instead of equals for ranges and combined checks.", examples: ["value >= 3", "localHour(now(), state.tz) >= 18"] },
    },
    required: ["port"],
  },
  examples: [[{ port: "answered", equals: "answered" }, { port: "retry", equals: ["busy", "didnt_ring"] }]],
};

const BASIC_RULES: JsonSchema[] = [
  {
    type: "object",
    title: "Offset",
    "x-icon": "timer",
    description: "Base time plus an offset, then moved into the calling window.",
    "x-hint": "The offsets add up: hours 1 and minutes 30 is 90 minutes.",
    examples: [{ kind: "offset", minutes: 30 }, { kind: "offset", days: 1, clamp: "window" }],
    properties: {
      kind: tag("offset", "Rule kind: an offset from the base time"),
      minutes: { title: "Minutes", type: "number", description: "Minutes to add", examples: [30, 90] },
      hours: { title: "Hours", type: "number", description: "Hours to add", examples: [2, 24] },
      days: { title: "Days", type: "number", description: "Days to add", examples: [1, 7] },
      clamp: { title: "Clamp", "x-section": "Advanced", type: "string", enum: ["window", "none"], "x-enumDescriptions": ["Move the time into the calling window", "Keep the exact time, even at night"], default: "window", description: "window (default): move into the calling window", "x-hint": "none keeps the exact time even at night." },
    },
    required: ["kind"],
  },
  {
    type: "object",
    title: "Window opening",
    "x-icon": "calendar-range",
    description: "Start of the next window opening at or after the base time.",
    examples: [{ kind: "window" }],
    properties: { kind: tag("window", "Rule kind: the next window opening") },
    required: ["kind"],
  },
  {
    type: "object",
    title: "Slot, N days later",
    "x-icon": "clock",
    description: "A time-of-day slot some local days after the base time.",
    "x-hint": "Slots come from the calendar (settings.calendar.slots).",
    examples: [{ kind: "slot", slot: "next", dayOffset: 1 }, { kind: "slot", slot: "named", slotId: "morning", dayOffset: 0 }],
    properties: {
      kind: tag("slot", "Rule kind: a time-of-day slot"),
      slot: { title: "Slot", type: "string", enum: ["next", "same", "first", "unused", "named"], "x-enumDescriptions": ["The slot after the previous one", "The same slot as last time", "The day's first slot", "The first slot not used today", "The slot named in Slot id"], description: "next: after the previous slot; unused: first slot not used today; named: Slot id" },
      slotId: { title: "Slot ID", type: "string", description: "With named: the slot's id", examples: ["morning", "evening"] },
      dayOffset: { title: "Day offset", type: "integer", description: "Local days after the base (0 = same day)", examples: [0, 1, 2] },
      allowCurrent: { title: "Allow current slot", "x-section": "Advanced", type: "boolean", default: false, description: "Allow the slot that is open right now" },
    },
    required: ["kind", "slot"],
  },
  {
    type: "object",
    title: "Same-day retry",
    "x-icon": "rotate-ccw",
    description: "Retry today: the preferred gap, or halfway to the window end, never sooner than the minimum.",
    examples: [{ kind: "sameDayRetry", preferredMinutes: 60, minMinutes: 20 }],
    properties: {
      kind: tag("sameDayRetry", "Rule kind: retry later today"),
      preferredMinutes: { title: "Preferred gap (minutes)", type: "number", description: "Gap to aim for", examples: [60, 120] },
      minMinutes: { title: "Minimum gap (minutes)", type: "number", description: "Never sooner than this", examples: [20, 30] },
      lateAfter: { title: "Late after", "x-section": "Advanced", type: "string", description: "HH:MM local; after it, base + minMinutes even past the window end", examples: ["17:30"] },
    },
    required: ["kind", "preferredMinutes", "minMinutes"],
  },
];

export const TIME_RULE_SCHEMA: JsonSchema = {
  title: "Time rule",
  description: "When the next attempt happens, in the subject's local time.",
  "x-hint": "Pick a kind; prefer tries several rules and keeps the first that lands today.",
  examples: [{ kind: "slot", slot: "next", dayOffset: 1 }, { kind: "offset", minutes: 30 }],
  oneOf: [
    ...BASIC_RULES,
    {
      type: "object",
      title: "First that fits today",
      "x-icon": "list-ordered",
      description: "The first rule whose time falls on the same local day; else the last rule's time.",
      examples: [{ kind: "prefer", rules: [{ kind: "sameDayRetry", preferredMinutes: 60, minMinutes: 20 }, { kind: "slot", slot: "first", dayOffset: 1 }] }],
      properties: {
        kind: tag("prefer", "Rule kind: the first rule that lands today"),
        rules: { title: "Rules", type: "array", description: "Rules tried in order; the first whose time falls today wins", items: { oneOf: BASIC_RULES } },
      },
      required: ["kind", "rules"],
    },
  ],
};


export const HEADERS_SCHEMA: JsonSchema = {
  title: "Headers",
  type: "object",
  description: "Header name to value",
  "x-hint": "Keep secrets in signal settings and template them in with {{ }}.",
  examples: [{ Authorization: "Bearer {{settings.apiToken}}" }, { "Content-Type": "application/json" }],
  additionalProperties: { type: "string" },
};

export const OUTPUT_SCHEMA_SCHEMA: JsonSchema = {
  ...FORM_SCHEMA_SCHEMA,
  "x-kind": "schema",
  description: "The shape the answer must have.",
  "x-hint": "Mark the fields later steps branch on as required.",
  examples: [{ type: "object", properties: { summary: { type: "string" }, sentiment: { type: "string", enum: ["positive", "neutral", "negative"] } }, required: ["summary"] }],
};

const classifyOption: JsonSchema = {
  type: "object",
  properties: {
    value: { title: "Value", type: "string", description: "Value the answer returns", examples: ["billing", "technical"] },
    description: { title: "Description", type: "string", description: "When this option applies", "x-hint": "Concrete cues beat labels: list what a message in this bucket says.", examples: ["Invoices, refunds, double charges"] },
  },
  required: ["value"],
};
const classifyLevel: JsonSchema = {
  type: "object",
  properties: {
    score: { title: "Score", type: "number", description: "Level the answer returns", examples: [1, 2, 3] },
    description: { title: "Description", type: "string", description: "What this level means", examples: ["High risk; angry or demanding a refund"] },
  },
  required: ["score"],
};

export const CLASSIFY_QUESTIONS_SCHEMA: JsonSchema = {
  type: "array",
  description: "Questions scored in one call; each answer is read by its id",
  items: {
    type: "object",
    properties: {
      id: { title: "ID", type: "string", description: "Answer key, e.g. is_urgent", "x-hint": "Read later as nodes.<step>.<id>.", examples: ["is_urgent", "department", "churn_risk"] },
      type: { title: "Type", type: "string", enum: ["noul", "choice", "score"], "x-enumDescriptions": ["Yes/no likelihood from 0 to 1", "One option from a list", "A level on a scale"], description: "noul = yes/no likelihood 0-1, choice = one option, score = a level" },
      question: { title: "Question", type: "string", "x-kind": "textarea", description: "What to judge", "x-hint": "One question each; ask about the text, not about what to do.", examples: ["Does the user express immediate urgency or frustration?"] },
      threshold: { title: "Threshold", "x-section": "Advanced", type: "number", default: 0.5, description: "noul: flag is true at or above this (default 0.5)", examples: [0.5, 0.7] },
      options: { title: "Options", type: "array", items: classifyOption, description: "choice: the options" },
      levels: { title: "Levels", type: "array", items: classifyLevel, description: "score: the levels, lowest first" },
    },
    required: ["id", "type", "question"],
  },
  "x-hint": "All questions are scored in one call; add up to a handful.",
  examples: [[{ id: "is_urgent", type: "noul", question: "Does the user express immediate urgency or frustration?" }]],
};

// ─── Triggers and interrupts ─────────────────────────────────────────────────

const triggerId: JsonSchema = { title: "ID", type: "string", description: "Unique within this signal", examples: ["opened", "nightly"], "x-fixed": true };
const entry: JsonSchema = { title: "Start step", "x-section": "Advanced", type: "string", "x-source": "nodes", description: "Step to start at (default: the one with no incoming link)", "x-hint": "Set it when two triggers should start at different steps.", "x-fixed": true };
const everyMinutes: JsonSchema = { title: "Every (minutes)", type: "integer", description: "How often it runs", examples: [5, 15, 60], "x-fixed": true };

function subjectOf(scope: string, required: boolean): JsonSchema {
  return {
    title: "Subject",
    type: "object",
    "x-literal": true,
    description: `Who the instance runs for${required ? "" : " (default: one per run)"}. Expressions see ${scope}.`,
    properties: {
      type: { title: "Type", type: "string", description: "e.g. lead, phone", examples: ["lead", "pr", "issue"] },
      id: { title: "ID", type: "string", description: `e.g. =${scope === "item" ? "item" : "event"}.id`, examples: [`=${scope === "item" ? "item" : scope}.id`] },
    },
    "x-hint": "One run per subject at a time: pick what the flow is about.",
    required: ["type", "id"],
  };
}

export const TRIGGERS_SCHEMA: JsonSchema = {
  type: "array",
  "x-literal": true,
  items: {
    "x-literal": true,
    oneOf: [
      {
        type: "object",
        title: "Manual",
        "x-icon": "mouse-pointer-click",
        description: "Started from the builder or POST /signals/:id/start.",
        properties: {
          id: triggerId,
          type: tag("manual", "Trigger kind: started by hand or by the API"),
          inputSchema: { title: "Input schema", type: "object", "x-kind": "schema", description: "JSON Schema of the input a manual start must give (checked on start)", examples: [{ type: "object", properties: { leadId: { type: "string" } }, required: ["leadId"] }], "x-fixed": true },
          entry,
        },
        required: ["id", "type"],
      },
      {
        type: "object",
        title: "Webhook",
        "x-icon": "webhook",
        description: "Starts a run from a POST to /sg/<signal>/<trigger>, authenticated by the trigger's own bearer token or an HMAC of the body (mint the credential on the signal's Triggers tab).",
        properties: {
          id: { title: "ID", ...triggerId, description: "Unique within this signal; part of the URL (letters, digits, - and _)", examples: ["github", "stripe"] },
          type: tag("webhook", "Trigger kind: an incoming HTTP POST"),
          auth: { title: "Authentication", type: "string", enum: ["token", "hmac"], default: "token", description: "How a caller proves it may start a run", "x-enumDescriptions": ["Authorization: Bearer <token> header with the trigger's token", "X-Signature or X-Hub-Signature-256 HMAC over the raw body"], "x-hint": "GitHub and Stripe sign their bodies: pick hmac for them.", "x-fixed": true },
          signature: { title: "Signature scheme", type: "string", enum: ["body", "timestamp-body"], default: "body", description: "HMAC triggers only: what the sender signs", "x-enumDescriptions": ["HMAC-SHA256 of the raw body (X-Signature / X-Hub-Signature-256)", "HMAC-SHA256 of `v0:{timestamp}:{raw body}` (Zoom's x-zm-signature + x-zm-request-timestamp)"], "x-hint": "Zoom signs v0:timestamp:body; GitHub and Stripe sign the body alone.", "x-fixed": true },
          validationChallenge: { title: "Validation challenge", type: "object", description: "Answer the sender's registration handshake (proof the endpoint holds the secret) instead of starting a run. { whenEvent, tokenField, responseField }", examples: [{ whenEvent: "endpoint.url_validation", tokenField: "plainToken", responseField: "encryptedToken" }], "x-fixed": true },
          payloadSchema: { title: "Body schema", type: "object", "x-kind": "schema", description: "JSON Schema of the body; other bodies are refused (422)", "x-fixed": true },
          subject: { title: "Subject", ...subjectOf("body", true), properties: { type: { title: "Type", type: "string", description: "e.g. order", examples: ["order", "pr"] }, id: { title: "ID", type: "string", description: "e.g. =body.id", examples: ["=body.id", "=body.pull_request.number"] } } },
          input: { title: "Input", type: ANY_TYPE, description: "The instance's input (default: the body); expressions see body and headers", examples: [{ number: "=body.pull_request.number", repo: "=body.repository.full_name" }] },
          onExisting: { title: "If already running", "x-section": "Advanced", type: "string", enum: ["skip", "signal", "restart", "parallel"], "x-enumDescriptions": ["Ignore it; the running instance carries on", "Wake the running instance's waits only", "Cancel the running instance and start over", "Start another instance beside it"], default: "skip", description: "When the subject already runs: skip (default), signal (raises webhook.<id> on it), restart or parallel", "x-fixed": true },
          sync: { title: "Answer synchronously", "x-section": "Advanced", type: "boolean", default: false, description: "Answer the request with the run's respond value instead of 202", "x-fixed": true },
          entry,
        },
        required: ["id", "type", "subject"],
      },
      {
        type: "object",
        title: "Event",
        "x-icon": "radio-tower",
        description: "Starts an instance when an event arrives (a call, another signal's Emit, POST /signals/events).",
        properties: {
          id: triggerId,
          type: tag("event", "Trigger kind: an event arriving"),
          event: { title: "Event", type: "string", "x-source": "events", description: "Event name", examples: ["thread.finished", "git.head_moved"], "x-fixed": true },
          when: { title: "Only when", type: "string", "x-kind": "expression", description: "Only when this is true; sees event and settings", examples: ['event.action == "opened"'] },
          subject: subjectOf("event", true),
          input: { title: "Input", type: ANY_TYPE, description: "The instance's input (default: the event payload); expressions see event" },
          sync: { title: "Answer synchronously", "x-section": "Advanced", type: "boolean", default: false, description: "Run inline and answer the caller (inbound calls)", "x-fixed": true },
          onExisting: { title: "If already running", "x-section": "Advanced", type: "string", enum: ["skip", "signal", "restart", "parallel"], "x-enumDescriptions": ["Ignore it; the running instance carries on", "Wake the running instance's waits only", "Cancel the running instance and start over", "Start another instance beside it"], default: "skip", description: "When the subject already runs: skip (default) ignores the event; signal only wakes its waits; restart cancels it and starts over; parallel starts another", "x-fixed": true },
          priority: { title: "Priority", "x-section": "Advanced", type: "number", default: 0, description: "Higher runs first (default 0). Among sync triggers, the first one that responds answers the event and later ones are skipped", "x-fixed": true },
          observe: { title: "Observe only", "x-section": "Advanced", type: "boolean", default: false, description: "Claimed events only (message.received, call.inbound): also start when another signal handles the event, to watch it. Must not reply." },
          entry,
        },
        required: ["id", "type", "event", "subject"],
      },
      {
        type: "object",
        title: "Schedule",
        "x-icon": "calendar-clock",
        description: "Starts an instance on a cron schedule, or every N minutes (optionally only inside a window).",
        properties: {
          id: triggerId,
          type: tag("schedule", "Trigger kind: a cron or a fixed interval"),
          cron: { title: "Cron", type: "string", description: "minute hour day month weekday, e.g. 0 19 * * 1-5 (19:00 on weekdays). Overrides everyMinutes.", examples: ["0 9 * * 1-5", "*/30 * * * *", "0 0 * * 0"], "x-fixed": true },
          tz: { title: "Timezone", type: "string", description: "Timezone of the cron expression, e.g. Africa/Cairo, or =settings.tz to read it from settings. Empty uses the server default.", examples: ["UTC", "Africa/Cairo", "Europe/London", "=settings.tz"] },
          catchup: { title: "Catch up", type: "string", enum: ["once", "none"], description: "Cron only: a scheduled minute missed while the server was off. once: run the latest if it is within 7 days; none: skip it. Empty: run it however old.", "x-fixed": true },
          jitterMinutes: {
            title: "Random delay",
            type: "integer",
            description: "Cron only: fire 0 to this many minutes after the cron's own minute, drawn once a day, so it never lands on the same minute. 0 12 * * * with 60 fires once between 12:00 and 12:59.",
            examples: [30, 60, 120],
            "x-fixed": true,
          },
          everyMinutes,
          window: {
            title: "Active window",
            type: "object",
            description: "Only fire inside these local hours",
            "x-fixed": true,
            properties: {
              start: { title: "Start", type: "string", description: "HH:MM", examples: ["09:00"] },
              end: { title: "End", type: "string", description: "HH:MM (exclusive)", examples: ["18:00"] },
              days: { title: "Days", type: "array", items: { type: "integer" }, default: [1, 2, 3, 4, 5, 6, 7], description: "ISO weekdays, 1 = Monday ... 7 = Sunday (default: all)", examples: [[1, 2, 3, 4, 5]] },
              tz: { title: "Timezone", type: "string", description: "IANA timezone, e.g. Africa/Cairo, or =settings.tz", examples: ["Africa/Cairo", "=settings.tz"] },
            },
            required: ["start", "end", "tz"],
          },
          subject: subjectOf("settings", false),
          input: { title: "Input", type: ANY_TYPE, description: "The instance's input" },
          entry,
        },
        required: ["id", "type"],
      },
      {
        type: "object",
        title: "Poll",
        "x-icon": "refresh-cw",
        description: "Every N minutes, calls an MCP tool or an HTTP endpoint and starts an instance for each subject it lists.",
        properties: {
          id: triggerId,
          type: tag("poll", "Trigger kind: a periodic list of subjects"),
          everyMinutes,
          source: {
            title: "Source",
            description: "What lists the subjects: an MCP tool or an HTTP request",
            oneOf: [
              {
                type: "object",
                title: "MCP tool",
                "x-icon": "plug",
                "x-literal": true,
                description: "Calls a library MCP tool; result is its parsed answer.",
                properties: {
                  kind: tag("mcp", "Source kind: an MCP tool"),
                  server: { title: "MCP server", type: "string", "x-source": "mcpServers", description: "MCP server that owns the tool" },
                  tool: { title: "Tool", type: "string", "x-source": "mcpTools", "x-dependsOn": "server", description: "A tool that returns a list" },
                  args: { title: "Arguments", type: "object", "x-kind": "toolArgs", description: "Arguments the tool takes" },
                },
                required: ["kind", "server", "tool"],
              },
              {
                type: "object",
                title: "HTTP request",
                "x-icon": "globe",
                description: "Requests a URL; result is the parsed response body. A non-2xx answer fails the poll.",
                properties: {
                  kind: tag("http", "Source kind: an HTTP request"),
                  method: { title: "Method", type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"], "x-enumDescriptions": ["Read; no body", "Send a body to create or trigger", "Replace with the body", "Update part with the body", "Remove"], default: "GET", description: "HTTP method (default GET)" },
                  url: { title: "URL", type: "string", description: "http(s) URL; {{settings.x}} templates work", examples: ["https://api.example.com/items?state=open"] },
                  headers: { ...HEADERS_SCHEMA, "x-section": "Request" },
                  body: { title: "Body", "x-section": "Request", type: ANY_TYPE, description: "JSON body (not sent for GET)" },
                  credential: {
                      "x-section": "Request",
                    title: "Credential",
                    type: "object",
                    description: "Authorization read from a signal setting at poll time",
                    properties: {
                      setting: { title: "Setting", type: "string", description: "Signal setting holding the secret", examples: ["apiToken"] },
                      scheme: { title: "Scheme", type: "string", enum: ["bearer", "basic", "header"], "x-enumDescriptions": ["Authorization: Bearer <setting>", "Basic auth; the setting is user:pass", "A header of your naming carries the setting"], default: "bearer", description: "bearer: Authorization: Bearer; basic: the setting is user:pass; header: a header of your naming" },
                      header: { title: "Header name", type: "string", description: "Header name for scheme header", examples: ["X-Api-Key"] },
                    },
                    required: ["setting"],
                  },
                },
                required: ["kind", "url"],
              },
            ],
          },
          items: { title: "Items", type: "string", "x-kind": "expression", description: "The list inside the result (tool answer or HTTP body), e.g. result.rows", examples: ["result.rows", "result.items", "result"] },
          subject: subjectOf("item", true),
          input: { title: "Input", type: ANY_TYPE, description: "The instance's input (default: the item); expressions see item" },
          signalMissing: { title: "Signal missing subjects", "x-section": "Advanced", type: "boolean", default: false, description: "Emit subject.missing to instances whose subject left the list", "x-fixed": true },
          revision: { title: "Revision", "x-section": "Advanced", type: "string", "x-kind": "expression", description: "Expression over item naming what changed (head sha, updated_at): an unchanged item starts and signals nothing", examples: ["item.head.sha", "item.updated_at"], "x-fixed": true },
          restartAfterMinutes: { title: "Restart after (minutes)", "x-section": "Advanced", type: "integer", description: "A subject whose run ended is not restarted for this many minutes (0 = never). Unset: restarted on the next poll.", examples: [0, 1440] },
          entry,
        },
        required: ["id", "type", "everyMinutes", "source", "items", "subject"],
      },
    ],
  },
};

export const INTERRUPTS_SCHEMA: JsonSchema = {
  type: "array",
  "x-literal": true,
  items: {
    type: "object",
    title: "Interrupt",
    "x-literal": true,
    properties: {
      id: { title: "ID", type: "string", description: "Unique within this signal", examples: ["closed", "opted_out"], "x-fixed": true },
      event: { title: "Event", type: "string", "x-source": "events", description: "Event for this instance's subject", examples: ["webhook.github", "subject.missing"], "x-fixed": true },
      when: { title: "Only when", type: "string", "x-kind": "expression", description: "Only when this is true; sees event, state, settings, subject", examples: ['event.action == "closed"'] },
      action: { title: "Action", type: "string", enum: ["cancel", "goto"], "x-enumDescriptions": ["End the run", "Move the run to a step"], description: "cancel ends the run; goto moves it to a step", "x-fixed": true },
      goto: { title: "Go to step", type: "string", "x-source": "nodes", description: "With goto: the step to move to", "x-fixed": true },
    },
    required: ["id", "event", "action"],
  },
  description: "Events for the run's subject that cancel the run or move it to a step.",
  "x-hint": "They act wherever the run is; use a handler instead to react without moving it.",
  examples: [[{ id: "closed", event: "webhook.github", when: 'event.action == "closed"', action: "cancel" }]],
};

// ─── Simulation ──────────────────────────────────────────────────────────────

export const SIMULATION_SCRIPT_SCHEMA: JsonSchema = {
  type: "object",
  "x-fixed": true,
  properties: {
    tools: { title: "Tool results", type: "object", description: 'Tool results by "server.tool"', examples: [{ "github.get_pull_request": { number: 12, state: "open" } }], additionalProperties: true },
    ai: { title: "AI outputs", type: "array", description: "AI step outputs in order; the last one repeats", examples: [[{ summary: "Looks good", sentiment: "positive" }]], items: {} },
    replies: {
      title: "Agent replies",
      type: "array",
      description: "Agent replies (Agent turn steps) in order; the last one repeats. A string is the reply text",
      examples: [["Reviewed: two nits, approve.", { object: { verdict: "approve", summary: "LGTM" } }]],
      items: {
        title: "Reply",
        oneOf: [
          { type: "string", title: "Text" },
          {
            type: "object",
            title: "Reply",
            properties: {
              text: { title: "Text", type: "string", "x-kind": "textarea", description: "The reply text" },
              object: { title: "Object", type: ANY_TYPE, description: "The parsed reply, for a step with an output schema" },
              skipped: { title: "Skipped", type: "string", description: "Skip the turn with this reason" },
              status: { title: "Status", type: "string", enum: ["completed", "failed", "cancelled"], "x-enumDescriptions": ["The turn finished normally", "The turn ended in an error", "The turn was stopped"], default: "completed", description: "How the turn ended (default completed)" },
              error: { title: "Error", type: "string", description: "Error message, for a failed turn" },
              durationSeconds: { title: "Duration (seconds)", type: "number", description: "How long the turn takes in the simulated clock" },
            },
          },
        ],
      },
    },
    nodes: {
      title: "Step results",
      type: "object",
      description: 'Per-step results by node id ("slug/id" for a step of a subflow); a scripted step ignores the lists above',
      additionalProperties: {
        type: "object",
        properties: {
          results: {
            title: "Results",
            type: "array",
            description:
              "Successive results of the step. A step that calls out (tool, AI, HTTP, agent turn) takes one per call and the last repeats; a tool that starts a job takes the job's output. A step that waits (Wait for event: the event's payload; Ask a person: the outcome or { outcome, values }) takes one per wait, and when the list runs out the wait's own timeout decides",
            items: {},
          },
          error: { title: "Error", type: "string", description: "Fail the step with this error (tool, AI and HTTP steps)" },
          afterMinutes: { title: "After (minutes)", type: "number", description: "Simulated minutes before a waiting step's result arrives (default 1)" },
          visits: {
            title: "Visits",
            type: "array",
            description: "Per visit of the step, first to last. A visit past the list, or a null, runs as usual",
            items: {
              type: ["object", "null"],
              properties: {
                input: {
                  title: "Input",
                  type: "object",
                  description: "Set on the run right before the step runs",
                  properties: {
                    state: { title: "State", type: "object", description: "Merged over the run's state (objects key by key, anything else replaced)", additionalProperties: true },
                    last: { title: "Previous output", type: ANY_TYPE, description: "Replaces what the step reads as the previous step's output" },
                    event: { title: "Event", type: ANY_TYPE, description: "Replaces what the step reads as the event" },
                  },
                },
                port: { title: "Leave on", type: "string", description: "Replace the step: it leaves on this port without running (default: its first port, when an output is given)" },
                output: { title: "Output", type: ANY_TYPE, description: "Replace the step: it does not run and this is its output" },
                afterMinutes: { title: "Takes (minutes)", type: "number", description: "A replaced step: simulated minutes it takes" },
              },
            },
          },
        },
      },
    },
    events: {
      title: "Events",
      type: "array",
      description: "Events injected at given times",
      items: {
        type: "object",
        title: "Event",
        properties: {
          at: { title: "At", type: "string", description: "ISO time", examples: ["2026-01-05T10:00:00Z"] },
          event: {
            title: "Event",
            type: "object",
            description: "The event delivered at that time",
            properties: {
              name: { title: "Name", type: "string", "x-source": "events", description: "Event name" },
              key: { title: "Key", type: "string", description: "Wakes only the waits with the same key" },
              subject: {
                title: "Subject",
                type: "object",
                description: "Who the event is about (default: the run's subject)",
                properties: { type: { title: "Type", type: "string", description: "e.g. lead" }, id: { title: "ID", type: "string", description: "e.g. 42" } },
              },
              payload: { title: "Payload", type: ANY_TYPE, description: "Data the receivers read as event.*" },
            },
            required: ["name"],
          },
        },
        required: ["at", "event"],
      },
    },
  },
};

export const BUILDER_SCHEMAS = { triggers: TRIGGERS_SCHEMA, interrupts: INTERRUPTS_SCHEMA, simulationScript: SIMULATION_SCRIPT_SCHEMA, formSchema: FORM_SCHEMA_SCHEMA };

/** Payloads of the platform events (event registry, events.ts): what event.* holds in triggers, interrupts and waits. */
export const EVENT_PAYLOADS: Record<string, OutputField[]> = eventPayloadFields();
