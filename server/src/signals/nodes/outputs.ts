/**
 * What each node type puts in `nodes.<id>` (and `last`), for builder
 * autocomplete. `passthrough` nodes hand on the previous step's output;
 * `dynamic` ones depend on config (set ops, compute value,
 * tool pick), which the builder derives from the node itself.
 */
export type OutputField = { name: string; description: string };
export type NodeOutputDoc = { passthrough?: boolean; dynamic?: string; fields?: OutputField[] };


/** A schedule job as nodes output it (also the payload of schedule.due). */
export const SCHEDULE_JOB: OutputField[] = [
  { name: "id", description: "Job id" },
  { name: "at", description: "When it is due, ISO" },
  { name: "action", description: "What the job is for (follow_up, reminder, ...)" },
  { name: "data", description: "Free-form data set when it was scheduled" },
  { name: "key", description: "Replace key, or null" },
  { name: "cancelOn", description: "Event names that cancel it" },
  { name: "status", description: "pending | done | cancelled | failed" },
  { name: "source", description: "signal | agent | user | api" },
];

export const NODE_OUTPUTS: Record<string, NodeOutputDoc> = {
  set: { dynamic: "Each op's path with its new value." },
  compute: { dynamic: "The computed value." },
  script: { dynamic: "The script's return value; { error } on the error port." },
  if: { passthrough: true },
  switch: { passthrough: true },
  wait: { passthrough: true },
  "wait.event": { dynamic: "The event's payload (null on timeout)." },
  "resource.acquire": { passthrough: true },
  "resource.release": { passthrough: true },
  subflow: {
    dynamic: "The child's end output when waiting; { childId } without waiting; { started } with items.",
    fields: [
      { name: "childId", description: "Started child instance (fire and forget)" },
      { name: "started", description: "Child ids started for items" },
    ],
  },
  emit: { passthrough: true },
  respond: { dynamic: "The response value." },
  note: { passthrough: true },
  notify: { passthrough: true },
  "time.next": {
    fields: [
      { name: "at", description: "Computed time, ISO" },
      { name: "slot", description: "Slot id of that time, or null" },
      { name: "localDate", description: "Local day YYYY-MM-DD" },
      { name: "localTime", description: "Local time HH:MM" },
    ],
  },
  tool: { dynamic: "The tool's parsed result, or what Output (pick) keeps of it." },
  http: {
    fields: [
      { name: "status", description: "HTTP status code" },
      { name: "body", description: "Parsed response body" },
    ],
  },
  "ai.classify": {
    dynamic: "One answer per question id: noul { value, flag }, choice { value, confidence, probabilities }, score { level, expected, confidence, probabilities }; plus model and usage.",
  },
  "schedule.add": {
    fields: [
      ...SCHEDULE_JOB,
      { name: "replaced", description: "Ids of pending jobs with the same key that this one replaced" },
    ],
  },
  "schedule.cancel": {
    fields: [
      { name: "count", description: "How many pending jobs were cancelled" },
      { name: "ids", description: "Their ids" },
    ],
  },
  raise: { dynamic: "Passes the previous step's output through unchanged." },
  "schedule.next": { dynamic: "The earliest pending job (due port), null on none.", fields: SCHEDULE_JOB },
  "schedule.done": { fields: SCHEDULE_JOB },

  select: {
    fields: [
      { name: "item", description: "The chosen item (null on none)" },
      { name: "candidates", description: "How many items passed the filter" },
    ],
  },
};
