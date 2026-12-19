/*
 * Signals over HTTP: definitions, runs, asks, events, resources and the public
 * webhook door. Ported from mawared `routes/workflows.ts` onto Hono and text
 * ids. Every route under `/api/signals` is behind the bearer check; `/sg` is
 * not, and authenticates per trigger (token or HMAC, signals/webhooks.ts).
 *
 * Static paths are registered before `/api/signals/:id`, which would otherwise
 * take them.
 */
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context, Hono } from "hono";
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, lt, ne, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  signalAsks,
  signalEventLog,
  signalEvents,
  signalInstances,
  signalResourceHolders,
  signalResources,
  signalSchedule,
  signals as signalsTable,
  signalSimulationRuns,
  signalSimulations,
  signalTriggerState,
  signalVersions,
  type SignalRow,
} from "../db/index.js";
import { emptyLinks, readLinks, SIGNAL_LINKS, writeLinks, type LinkSet } from "../db/links.js";
import { ASK_EVERYTHING, AutonomySchema, type AutonomyPolicy } from "../autonomy.js";
import { applyEdits, EditError, editOpSchema } from "../signals/edits.js";
import { externalEmitProblem, listEvents } from "../signals/events.js";
import { EXPRESSION_ROOTS, FIELD_LOCALS, FUNCTION_DOCS } from "../signals/functionDocs.js";
import { BUILDER_SCHEMAS, EVENT_PAYLOADS } from "../signals/schemas.js";
import { handlerStepTypes, listNodeTypes } from "../signals/nodes/registry.js";
import { callHelper } from "../helpers/call.js";
import { deleteSignalNotifications, notificationsOfRun } from "../notifications.js";
import { describeNodeTypes, getNodeType } from "../signals/nodes/registry.js";
import { toSignalRecord } from "../signals/pgStore.js";
import { signalSlugsUsed } from "../signals/references.js";
import { newId, type SignalService } from "../signals/service.js";
import { schemaProblems, validateSettings } from "../signals/settingsSchema.js";
import { simulate, type DriveKind, type NodeScript } from "../signals/simulate.js";
import { checkScenario, scenarioRun, scenarioSetupSchema, type Scenario } from "../signals/scenarios.js";
import { LIVE_KINDS } from "../signals/simLive.js";
import { runPath, scenarioFromWalk } from "../signals/walk.js";
import { comparablePath, scenarioFromRun, type RunRecord } from "../signals/fromRun.js";
import { SignalThreads } from "../signals/threads.js";
import { DEFINITION_SCHEMA_VERSION, readDefinition, type SignalDefinition } from "../signals/types.js";
import { validateDefinition } from "../signals/validate.js";
import { handleWebhook, hashToken, WebhookError, WEBHOOK_MAX_BYTES } from "../signals/webhooks.js";
import { serverEvents } from "../server-events.js";
import { SIGNAL_TEMPLATES, templateClosure, templateSteps, type SignalTemplate } from "../signals/templates.js";
import { signalCatalog, subflowDrafts } from "../signals/catalog.js";

const definitionSchema = z.object({
  schemaVersion: z.number().int().positive().max(DEFINITION_SCHEMA_VERSION).optional(),
  settingsSchema: z.record(z.string(), z.unknown()).nullish(),
  nodes: z.array(z.record(z.string(), z.unknown())),
  edges: z.array(z.record(z.string(), z.unknown())),
  triggers: z.array(z.record(z.string(), z.unknown())),
  interrupts: z.array(z.record(z.string(), z.unknown())).optional(),
  // Event handlers (SignalDefinition.on). Listed so a save keeps them: zod drops unknown keys.
  on: z.array(z.record(z.string(), z.unknown())).optional(),
  onFailure: z.array(z.record(z.string(), z.unknown())).optional(),
  // Builder sections (SignalDefinition.sections); a step's own `section` passes with its record.
  sections: z.array(z.object({ id: z.string().min(1), title: z.string(), description: z.string().optional(), color: z.string().optional() })).optional(),
  layout: z.object({ direction: z.enum(["right", "down"]) }).optional(),
});

const statusSchema = z.enum(["draft", "active", "paused", "dry_run", "draining"]);
const subjectSchema = z.object({ type: z.string().min(1), id: z.union([z.string(), z.number()]).transform(String) });
const linksSchema = { mcpServerIds: z.array(z.string()).optional(), skillIds: z.array(z.string()).optional(), commandIds: z.array(z.string()).optional() };

/** Bounds on a sender-generated HMAC secret: long enough to be a secret, short enough to be one. */
const MIN_SUPPLIED_SECRET = 16;
const MAX_SUPPLIED_SECRET = 512;

const EMPTY_DEFINITION: SignalDefinition = { schemaVersion: DEFINITION_SCHEMA_VERSION, nodes: [], edges: [], triggers: [{ id: "manual", type: "manual" }] };

const createSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "lowercase letters, digits and dashes"),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  details: z.string().optional(),
  definition: definitionSchema.optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  projectId: z.string().min(1),
  autonomy: AutonomySchema.optional(),
  ...linksSchema,
});

const updateSchema = createSchema.omit({ slug: true }).partial().extend({ draft: definitionSchema.optional() });

const json = (c: Context, status: number, error: string, details?: unknown) =>
  c.json({ error, ...(details !== undefined ? { details } : {}) }, status as 400);

async function signalByParam(c: Context): Promise<SignalRow | null> {
  const ref = c.req.param("id") ?? "";
  const [byId] = await db.select().from(signalsTable).where(eq(signalsTable.id, ref)).limit(1);
  if (byId) return byId;
  const [bySlug] = await db.select().from(signalsTable).where(eq(signalsTable.slug, ref)).limit(1);
  return bySlug ?? null;
}

function linksOf(input: { mcpServerIds?: string[]; skillIds?: string[]; commandIds?: string[] }): LinkSet {
  return { ...emptyLinks(), mcpServerIds: input.mcpServerIds ?? [], skillIds: input.skillIds ?? [], commandIds: input.commandIds ?? [] };
}

/** A signal as the client reads it: the row, its links, the draft read through the format. */
async function signalView(row: SignalRow) {
  const links = (await readLinks(SIGNAL_LINKS, [row.id])).get(row.id) ?? emptyLinks();
  return { ...row, draft: readDefinition(row.draft), ...links };
}

function issuesOf(definition: SignalDefinition, settings: Record<string, unknown>) {
  return [...validateDefinition(definition), ...validateSettings(definition.settingsSchema, settings)];
}

/** The next version of a signal (definition and the settings published with it). */
async function publishVersion(signalId: string, definition: SignalDefinition, settings: Record<string, unknown>, note: string) {
  const [last] = await db
    .select({ version: signalVersions.version })
    .from(signalVersions)
    .where(eq(signalVersions.signalId, signalId))
    .orderBy(desc(signalVersions.version))
    .limit(1);
  const id = newId("v");
  const version = (last?.version ?? 0) + 1;
  await db.insert(signalVersions).values({ id, signalId, version, definition: definition as unknown as Record<string, unknown>, settings, note, createdAt: Date.now() });
  return { id, version };
}

const scheduleTimeSchema = z.object({ at: z.union([z.string().min(1), z.number()]).optional(), in: z.number().min(0).optional() });
const scheduleAddSchema = scheduleTimeSchema.extend({
  action: z.string().min(1),
  data: z.unknown().optional(),
  key: z.string().min(1).nullish(),
  cancelOn: z.array(z.string().min(1)).default([]),
});
function scheduleAt(body: z.infer<typeof scheduleTimeSchema>, now: number): number | null {
  if (body.in !== undefined) return now + body.in * 60_000;
  if (body.at === undefined) return null;
  const ms = typeof body.at === "number" ? body.at : Date.parse(body.at);
  return Number.isFinite(ms) ? ms : null;
}

const eventSchema = z.object({
  name: z.string().min(1),
  key: z.string().nullish(),
  subject: subjectSchema.nullish(),
  instanceId: z.string().nullish(),
  payload: z.unknown().optional(),
});

/** A saved simulation scenario: the Simulate panel's input, run setup and per-step scripts (signals/scenarios.ts). */
const simulationSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).optional(),
  input: z.unknown().optional(),
  setup: scenarioSetupSchema.nullish(),
  overrides: z.record(z.string(), z.unknown()).optional(),
});

/** How a saved scenario starts a run (its name aside): what `/simulate` takes to start like one. */
const scenarioStartSchema = simulationSchema.pick({ input: true, setup: true, overrides: true });

const DRIVE_KINDS = ["step", "tool", "http", "ai", "classify", "reply", "person", "event", "operation"] as const satisfies readonly DriveKind[];

/** A step question's answer: one visit's script (simulate.ts StepVisitScript). */
const stepVisitSchema = z.strictObject({
  input: z.strictObject({ state: z.record(z.string(), z.unknown()).optional(), last: z.unknown().optional(), event: z.unknown().optional() }).optional(),
  port: z.string().min(1).optional(),
  output: z.unknown().optional(),
  afterMinutes: z.number().min(0).optional(),
});

/** One answer of a driven run. What the simulator fills in (visit, at, on) is accepted back and never matched. */
const driveAnswerSchema = z
  .object({
    kind: z.enum(DRIVE_KINDS),
    nodeId: z.string().min(1),
    signal: z.string().min(1).optional(),
    value: z.unknown().optional(),
    error: z.string().min(1).optional(),
    visit: z.number().int().positive().optional(),
    at: z.string().optional(),
    on: z.object({ event: z.string(), key: z.string().nullable() }).optional(),
  })
  .superRefine((a, ctx) => {
    if (a.kind === "step" && a.value !== undefined) {
      const parsed = stepVisitSchema.safeParse(a.value);
      if (!parsed.success) for (const issue of parsed.error.issues) ctx.addIssue({ code: "custom", path: ["value", ...issue.path.map((k) => (typeof k === "symbol" ? String(k) : k))], message: issue.message });
    }
    if ((a.kind === "event" || a.kind === "person") && a.error !== undefined) {
      ctx.addIssue({ code: "custom", path: ["error"], message: 'a waited-for event or a person\'s answer cannot fail: answer with the payload or outcome, or { "timeout": true }' });
    }
  });

const driveSchema = z.object({ answers: z.array(driveAnswerSchema).max(2000), steps: z.boolean().optional(), skipSteps: z.boolean().optional() });

const simulateSchema = z.object({
  definition: definitionSchema.optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  subject: subjectSchema.default({ type: "test", id: "1" }),
  input: z.unknown().optional(),
  state: z.record(z.string(), z.unknown()).optional(),
  startAt: z.string().optional(),
  maxDays: z.number().positive().max(120).optional(),
  script: z.record(z.string(), z.unknown()).default({}),
  entry: z.string().optional(),
  startEvent: z.object({ name: z.string().min(1), key: z.string().nullish(), subject: subjectSchema.nullish(), payload: z.unknown().optional() }).optional(),
  /** Start as this saved scenario would (its input, setup and overrides) instead of the fields above; the answer carries its checks. */
  scenario: scenarioStartSchema.optional(),
  /** Drive the run answer by answer (simulate.ts SimulationInput.drive). */
  drive: driveSchema.optional(),
  /** Keep what this run produced (signal_simulation_runs) and answer its `runId`; the scenario it came from is named for the list. */
  save: z.object({ scenarioId: z.string().max(200).optional(), scenarioName: z.string().max(200).optional() }).optional(),
});

/** Newest simulation runs kept per signal; older ones go when a new one is saved. */
const SIMULATION_RUNS_KEPT = 30;

/** What an answer to each kind of driven question looks like (DriveAnswer.value), as the suggest route tells the model. */
const SIM_ANSWER_SHAPES: Record<DriveKind, string> = {
  step: '{} to run the step as it is; { "input": { "state"?, "last"?, "event"? } } to set what it reads (state merged key by key, last and event replaced); add "port" and/or "output" to skip running it and leave on that port with that output',
  tool: "the tool's result exactly as the following steps read it (an object, a list or a string)",
  http: '{ "status": <number>, "body": <the response body> }',
  ai: "the model's output: an object matching the step's schema when it has one, else a string",
  classify: "{ <question id>: a 0..1 score (yes/no questions), an option value (choice) or a level number (score) }",
  reply: 'the agent\'s reply text as a string, or { "text"?, "object"? (for a step with an output schema), "durationSeconds"? }, or { "skipped": "<why>" }, or { "status": "failed", "error": "<why>" }',
  event: 'the event\'s payload as the step reads it (event.*), or { "timeout": true } to let the wait time out',
  person: 'the outcome the person picks (e.g. "approve"), or { "outcome", "values" } for a form, or { "timeout": true } to let the ask time out',
  operation: 'the job\'s output as the step reads it, or { "timeout": true } to let the wait time out',
};

/** JSON of a value, cut to n characters for a prompt. */
const clip = (v: unknown, n: number) => {
  const s = JSON.stringify(v ?? null);
  return s.length > n ? `${s.slice(0, n)}...(truncated)` : s;
};

export function signalRoutes(app: Hono, deps: { service: SignalService }): void {
  const { service } = deps;
  const { runtime, store } = service;
  const changed = () => {
    service.kick();
    serverEvents.invalidate({ key: "signals" });
  };

  // ─── Catalogue ─────────────────────────────────────────────────────────────

  app.get("/api/signals/node-types", (c) => c.json({ nodeTypes: describeNodeTypes(), functions: FUNCTION_DOCS, roots: EXPRESSION_ROOTS, schemas: BUILDER_SCHEMAS, events: listEvents().map(({ payload: _p, ...e }) => e) }));
  app.get("/api/signals/catalog", async (c) => c.json(await signalCatalog()));

  /** The expression editor's metadata (mawared workflowsMeta): functions, roots, per-field locals, step outputs, event payloads, value schemas. */
  app.get("/api/signals/meta", (c) =>
    c.json({
      functions: FUNCTION_DOCS,
      roots: EXPRESSION_ROOTS,
      locals: FIELD_LOCALS,
      outputs: Object.fromEntries(listNodeTypes().filter((s) => s.outputs).map((s) => [s.type, s.outputs])),
      events: EVENT_PAYLOADS,
      eventDefs: listEvents().map((e) => ({ name: e.name, description: e.description, delivery: e.delivery, owner: e.owner })),
      schemas: BUILDER_SCHEMAS,
      handlerStepTypes: handlerStepTypes(),
      builtinMcp: [],
    }),
  );
  app.get("/api/signals/health", async (c) => c.json(await service.health()));

  app.post("/api/signals/edits/apply", async (c) => {
    const parsed = z
      .object({ definition: definitionSchema, settings: z.record(z.string(), z.unknown()).default({}), ops: z.array(editOpSchema).min(1) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    try {
      const result = applyEdits(parsed.data.definition as unknown as SignalDefinition, parsed.data.settings, parsed.data.ops);
      return c.json({ ...result, issues: validateDefinition(result.definition) });
    } catch (err) {
      if (err instanceof EditError) return json(c, 422, err.message);
      throw err;
    }
  });

  app.get("/api/signals/templates", async (c) => {
    const slugs = SIGNAL_TEMPLATES.map((t) => t.slug);
    const existing = slugs.length ? await db.select({ id: signalsTable.id, slug: signalsTable.slug }).from(signalsTable).where(inArray(signalsTable.slug, slugs)) : [];
    return c.json({
      templates: SIGNAL_TEMPLATES.map((t) => {
        const { definition, ...rest } = t;
        return {
          ...rest,
          // What install must ask for: the settings schema to fill, and each
          // listed trigger's secret prompt (label/hint only — never a value).
          settingsSchema: definition.settingsSchema ?? null,
          triggerSecrets: (t.askSecrets ?? []).flatMap((triggerId) => {
            const trigger = definition.triggers.find((d): d is Extract<typeof d, { type: "webhook" }> => d.id === triggerId && d.type === "webhook");
            return trigger ? [{ triggerId, label: trigger.secretPrompt?.label ?? `Webhook secret (${triggerId})`, hint: trigger.secretPrompt?.hint ?? null }] : [];
          }),
          trigger: definition.triggers[0]?.type ?? "manual",
          steps: templateSteps(t),
          // The scenarios travel as names: the gallery says what can be tried, install writes them.
          scenarios: (t.scenarios ?? []).map((s) => ({ name: s.name, description: s.description ?? "" })),
          requires: templateClosure(t.slug).slice(1).map((r) => ({ slug: r.slug, name: r.name })),
          existing: existing.find((e) => e.slug === t.slug)?.id ?? null,
        };
      }),
    });
  });

  /** One template as a draft signal with its scenarios. The caller has checked the slug is free. */
  async function insertTemplate(template: SignalTemplate, slug: string, projectId: string, settings: Record<string, unknown>, now: number): Promise<string> {
    const id = newId("sg");
    await db.insert(signalsTable).values({
      id,
      slug,
      name: template.name,
      description: template.description,
      details: template.details,
      draft: template.definition as unknown as Record<string, unknown>,
      settings,
      projectId,
      autonomy: ASK_EVERYTHING,
      createdAt: now,
      updatedAt: now,
    });
    const scenarios = (template.scenarios ?? []).map((s, i) => ({
      id: newId("sim"),
      signalId: id,
      name: s.name,
      description: s.description ?? "",
      input: s.input ?? null,
      overrides: (s.overrides ?? {}) as Record<string, unknown>,
      setup: (s.setup ?? null) as Record<string, unknown> | null,
      // Listed oldest first: keep the template's order.
      createdAt: now + i,
      updatedAt: now + i,
    }));
    if (scenarios.length > 0) await db.insert(signalSimulations).values(scenarios);
    return id;
  }

  /**
   * Install a template as a draft signal on the given owner. A slug that exists
   * is a 409: nothing is overwritten. The installer may fill what the template
   * needs — `settings` against its settingsSchema, and `triggerSecrets`
   * ({triggerId: secret}) for the triggers it listed in askSecrets; each given
   * secret is stored exactly as the mint route stores a supplied one (hmac
   * only, 16–512 chars, no whitespace) and never echoed back. The template's
   * scenarios are saved with it, and the templates it `requires` (the signals
   * it runs as subflows) are installed beside it under their own slugs when the
   * workspace has none by that slug — one already there is left as it is.
   */
  app.post("/api/signals/templates/:slug/install", async (c) => {
    const template = SIGNAL_TEMPLATES.find((t) => t.slug === c.req.param("slug"));
    if (!template) return json(c, 404, "Template not found");
    const parsed = z
      .object({
        projectId: z.string().min(1),
        slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/).optional(),
        settings: z.record(z.string(), z.unknown()).optional(),
        triggerSecrets: z.record(z.string(), z.string()).optional(),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    // The settings are checked now, at the door the installer fills: a value
    // the schema refuses is refused here, not discovered at publish.
    const settings = { ...(template.settings ?? {}), ...(parsed.data.settings ?? {}) };
    const settingIssues = validateSettings(template.definition.settingsSchema ?? null, settings);
    if (settingIssues.length) return json(c, 422, "Settings do not match the template's schema", settingIssues.map((i) => i.message));
    const secrets: Array<{ triggerId: string; secret: string }> = [];
    for (const [triggerId, secret] of Object.entries(parsed.data.triggerSecrets ?? {})) {
      if (!secret) continue;
      if (!(template.askSecrets ?? []).includes(triggerId)) return json(c, 422, `Template ${template.slug} does not ask for a secret on trigger ${triggerId}`);
      if (secret.length < MIN_SUPPLIED_SECRET || secret.length > MAX_SUPPLIED_SECRET || /\s/.test(secret)) return json(c, 422, `secret for trigger ${triggerId} must be ${MIN_SUPPLIED_SECRET}-${MAX_SUPPLIED_SECRET} characters with no whitespace`);
      secrets.push({ triggerId, secret });
    }
    const slug = parsed.data.slug ?? template.slug;
    const [exists] = await db.select({ id: signalsTable.id }).from(signalsTable).where(eq(signalsTable.slug, slug)).limit(1);
    if (exists) return json(c, 409, `A signal "${slug}" already exists`, { id: exists.id });
    const now = Date.now();
    const id = await insertTemplate(template, slug, parsed.data.projectId, settings, now);
    // A required template keeps its own slug: that is the name the subflow steps call it by.
    const alongside: Array<{ id: string; slug: string; name: string }> = [];
    for (const required of templateClosure(template.slug).slice(1)) {
      const [there] = await db.select({ id: signalsTable.id }).from(signalsTable).where(eq(signalsTable.slug, required.slug)).limit(1);
      if (there) continue;
      alongside.push({ id: await insertTemplate(required, required.slug, parsed.data.projectId, { ...(required.settings ?? {}) }, now), slug: required.slug, name: required.name });
    }
    for (const { triggerId, secret } of secrets) {
      await db
        .insert(signalTriggerState)
        .values({ signalId: id, triggerId, hmacSecret: secret, secretCreatedAt: now })
        .onConflictDoUpdate({ target: [signalTriggerState.signalId, signalTriggerState.triggerId], set: { hmacSecret: secret, secretCreatedAt: now } });
    }
    changed();
    const [row] = await db.select().from(signalsTable).where(eq(signalsTable.id, id)).limit(1);
    return c.json({ signal: await signalView(row!), alongside }, 201);
  });

  // ─── Runs ──────────────────────────────────────────────────────────────────

  /** Runs across every signal (or one), newest activity first. */
  app.get("/api/signals/runs", async (c) => {
    const q = c.req.query();
    const status = q.status ? q.status.split(",") : null;
    const limit = Math.min(Number(q.limit ?? 100) || 100, 500);
    const where: SQL[] = [];
    if (status) where.push(inArray(signalInstances.status, status));
    if (q.signalId) where.push(eq(signalInstances.signalId, q.signalId));
    if (q.subject) where.push(eq(signalInstances.subjectId, q.subject));
    const rows = await db
      .select({
        id: signalInstances.id,
        signalId: signalInstances.signalId,
        slug: signalsTable.slug,
        signalName: signalsTable.name,
        subjectType: signalInstances.subjectType,
        subjectId: signalInstances.subjectId,
        status: signalInstances.status,
        currentNode: signalInstances.currentNode,
        waitKind: signalInstances.waitKind,
        waitEvent: signalInstances.waitEvent,
        nextRunAt: signalInstances.nextRunAt,
        resource: signalInstances.resource,
        error: signalInstances.error,
        parentId: signalInstances.parentId,
        versionId: signalInstances.versionId,
        dryRun: sql<boolean>`coalesce((${signalInstances.context}->>'dryRun')::boolean, false)`,
        createdAt: signalInstances.createdAt,
        updatedAt: signalInstances.updatedAt,
      })
      .from(signalInstances)
      .innerJoin(signalsTable, eq(signalsTable.id, signalInstances.signalId))
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(signalInstances.updatedAt))
      .limit(limit);
    return c.json({ runs: rows });
  });

  app.get("/api/signals/runs/:runId", async (c) => {
    const inst = await store.getInstance(c.req.param("runId"));
    if (!inst) return json(c, 404, "Run not found");
    const [timeline, held, jobs, threads, asks, notifications] = await Promise.all([
      db.select().from(signalEvents).where(eq(signalEvents.instanceId, inst.id)).orderBy(asc(signalEvents.id)).limit(2000),
      store.heldBy(inst.id),
      store.listScheduleJobs(inst.id),
      SignalThreads.ofRun(inst.id),
      db.select().from(signalAsks).where(eq(signalAsks.instanceId, inst.id)).orderBy(desc(signalAsks.createdAt)),
      notificationsOfRun(inst.id),
    ]);
    const version = await store.getVersion(inst.versionId);
    return c.json({ run: inst, timeline, held, jobs, threads, asks, notifications, definition: version?.definition ?? null, version: version?.version ?? null });
  });

  /**
   * Save a real run as a scenario of its signal (signals/fromRun.ts): its
   * effect steps pinned to what they gave, what its waits resumed with, the
   * runs it started. The scenario is run once on the version and settings the
   * run ran, so the answer says whether it takes the run's path.
   */
  app.post("/api/signals/runs/:runId/scenario", async (c) => {
    const inst = await store.getInstance(c.req.param("runId"));
    if (!inst) return json(c, 404, "Run not found");
    const parsed = z
      .object({ name: z.string().trim().min(1).max(120), description: z.string().max(1000).optional(), expect: z.boolean().default(true) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const [row] = await db.select().from(signalsTable).where(eq(signalsTable.id, inst.signalId)).limit(1);
    if (!row) return json(c, 404, "Signal not found");

    // The run and every run below it, each with the version it ran.
    const tree = [inst];
    for (let level = [inst.id]; level.length > 0; ) {
      const ids = (await db.select({ id: signalInstances.id }).from(signalInstances).where(inArray(signalInstances.parentId, level)).orderBy(asc(signalInstances.createdAt))).map((r) => r.id);
      const found = (await Promise.all(ids.map((id) => store.getInstance(id)))).filter((i): i is NonNullable<typeof i> => i !== null);
      tree.push(...found);
      level = found.map((i) => i.id);
    }
    const versions = new Map<string, Awaited<ReturnType<typeof store.getVersion>>>();
    for (const id of new Set(tree.map((i) => i.versionId))) versions.set(id, await store.getVersion(id));
    const records: RunRecord[] = tree.flatMap((i) => {
      const v = versions.get(i.versionId);
      return v ? [{ instance: i, slug: i.signalSlug, definition: readDefinition(v.definition) }] : [];
    });
    const [main, ...children] = records;
    const version = versions.get(inst.versionId);
    if (!main || main.instance.id !== inst.id || !version) return json(c, 409, "The version this run ran is gone: it cannot be made into a scenario");
    const events = await db
      .select({ instanceId: signalEvents.instanceId, nodeId: signalEvents.nodeId, type: signalEvents.type, data: signalEvents.data, at: signalEvents.at })
      .from(signalEvents)
      .where(inArray(signalEvents.instanceId, tree.map((i) => i.id)))
      .orderBy(asc(signalEvents.id))
      .limit(20000);

    const made = scenarioFromRun({ name: parsed.data.name, description: parsed.data.description }, main, children, events, { expect: parsed.data.expect });
    const notes = [...made.notes];
    if (records.length < tree.length) notes.push("A run under this one has no version left: its steps are not in the scenario.");
    if (events.length >= 20000) notes.push("The run's timeline is longer than 20000 entries: only the first are read.");
    if (!isDeepStrictEqual(version.settings ?? {}, row.settings ?? {})) notes.push("The signal's settings changed since this run: the scenario runs with the draft's (the check below used the run's).");
    const scenario = simulationSchema.safeParse(made.scenario);
    if (!scenario.success) return json(c, 422, "The run does not make a valid scenario", scenario.error.issues);
    const simulation = await insertSimulation(row.id, scenario.data);

    // On what the run ran: its version and settings, and the versions of the runs it started (drafts for the signals it did not reach).
    // The first run of each slug, as scenarioFromRun keeps.
    const ran = new Map<string, { definition: SignalDefinition; settings: Record<string, unknown> }>();
    for (const ch of children) if (!ran.has(ch.slug)) ran.set(ch.slug, { definition: ch.definition, settings: versions.get(ch.instance.versionId)?.settings ?? {} });
    const definition = readDefinition(version.definition);
    const subflows = (await subflowDrafts(definition)).map((s) => ({ slug: s.slug, ...(ran.get(s.slug) ?? { definition: s.definition, settings: s.settings }) }));
    for (const [slug, child] of ran) if (!subflows.some((s) => s.slug === slug)) subflows.push({ slug, ...child });
    let replay: Awaited<ReturnType<typeof simulate>>;
    try {
      replay = await simulate({ definition, settings: version.settings ?? {}, subflows, ...scenarioRun({ input: scenario.data.input, setup: scenario.data.setup ?? null, overrides: scenario.data.overrides as Record<string, NodeScript> | undefined }) });
    } catch (err) {
      notes.push(`The scenario was saved but did not run: ${err instanceof Error ? err.message : String(err)}`);
      return c.json({ simulation, notes, checks: [], reproduces: false }, 201);
    }
    const real = comparablePath(made.path);
    const replayed = comparablePath(runPath(replay));
    // A run still going is the start of the replay: past where it is now, the scenario takes the default answers.
    const reproduces = inst.status === "running" || inst.status === "waiting" ? real.every((p, i) => replayed[i] === p) : isDeepStrictEqual(real, replayed);
    return c.json({ simulation, notes, checks: checkScenario(scenario.data.setup?.expect, replay), reproduces }, 201);
  });

  app.post("/api/signals/runs/:runId/cancel", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    await runtime.cancel(c.req.param("runId"), String(body.reason ?? "cancelled by user"));
    changed();
    return c.json({ cancelled: true });
  });

  /** Wake a waiting run now (skips its timer, or times its event wait out). */
  app.post("/api/signals/runs/:runId/wake", async (c) => {
    const inst = await store.getInstance(c.req.param("runId"));
    if (!inst) return json(c, 404, "Run not found");
    if (inst.status !== "waiting" || !inst.wait) return json(c, 409, "Run is not waiting");
    if (inst.wait.kind !== "timer" && inst.wait.kind !== "event") return json(c, 409, `Cannot wake a run waiting for a ${inst.wait.kind}`);
    await runtime.resume(inst.id, { kind: inst.wait.kind === "timer" ? "timer" : "timeout", data: inst.wait.data, forced: true });
    changed();
    return c.json({ run: await store.getInstance(inst.id) });
  });

  /** Jump a run to a node of its version (operator override). */
  app.post("/api/signals/runs/:runId/goto", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { node?: string };
    const node = String(body.node ?? "");
    if (!node) return json(c, 400, "node is required");
    const inst = await store.getInstance(c.req.param("runId"));
    if (!inst) return json(c, 404, "Run not found");
    if (inst.status !== "running" && inst.status !== "waiting") return json(c, 409, `Run is ${inst.status}`);
    try {
      await runtime.interrupt(inst.id, "goto", node, { name: "manual.goto", payload: { by: "user" } });
    } catch (err) {
      return json(c, 422, err instanceof Error ? err.message : String(err));
    }
    changed();
    return c.json({ run: await store.getInstance(inst.id) });
  });

  app.get("/api/signals/runs/:runId/jobs", async (c) => c.json({ jobs: await store.listScheduleJobs(c.req.param("runId")) }));

  app.post("/api/signals/runs/:runId/jobs", async (c) => {
    const parsed = scheduleAddSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const inst = await store.getInstance(c.req.param("runId"));
    if (!inst) return json(c, 404, "Run not found");
    if (inst.status !== "running" && inst.status !== "waiting") return json(c, 409, "Run is not live");
    const now = Date.now();
    const at = scheduleAt(parsed.data, now);
    if (at === null) return json(c, 400, "at (date) or in (minutes) is required");
    const added = await store.addScheduleJob({
      id: newId("job"),
      instanceId: inst.id,
      signalId: inst.signalId,
      at,
      action: parsed.data.action,
      data: parsed.data.data ?? null,
      key: parsed.data.key ?? null,
      cancelOn: parsed.data.cancelOn,
      source: "user",
      nodeId: null,
      status: "pending",
      createdAt: now,
      firedAt: null,
      cancelledAt: null,
      error: null,
    });
    await runtime.timeline(inst, null, "schedule.added", { id: added.job.id, action: added.job.action, at: new Date(at).toISOString(), key: added.job.key, replaced: added.replaced.map((j) => j.id), source: "user" });
    changed();
    return c.json(added, 201);
  });

  app.delete("/api/signals/runs/:runId/jobs/:jobId", async (c) => {
    const runId = c.req.param("runId");
    const job = await store.getScheduleJob(c.req.param("jobId"));
    if (!job || job.instanceId !== runId) return json(c, 404, "Job not found");
    if (job.status !== "pending") return json(c, 409, `Job is ${job.status}`);
    const [cancelled] = await store.cancelScheduleJobs(runId, { id: job.id }, "cancelled by user", Date.now());
    changed();
    return c.json({ job: cancelled ?? (await store.getScheduleJob(job.id)) });
  });

  /** Pending jobs of every live run, soonest first (the Scheduled tab). */
  app.get("/api/signals/jobs/pending", async (c) => {
    const q = c.req.query();
    const where: SQL[] = [eq(signalSchedule.status, "pending"), inArray(signalInstances.status, ["running", "waiting"])];
    if (q.signalId) where.push(eq(signalSchedule.signalId, q.signalId));
    if (q.action) where.push(eq(signalSchedule.action, q.action));
    if (q.withinHours) where.push(lt(signalSchedule.at, Date.now() + Number(q.withinHours) * 3_600_000));
    const rows = await db
      .select({
        id: signalSchedule.id,
        instanceId: signalSchedule.instanceId,
        signalId: signalSchedule.signalId,
        at: signalSchedule.at,
        action: signalSchedule.action,
        data: signalSchedule.data,
        key: signalSchedule.key,
        source: signalSchedule.source,
        createdAt: signalSchedule.createdAt,
        slug: signalsTable.slug,
        signalName: signalsTable.name,
        subjectType: signalInstances.subjectType,
        subjectId: signalInstances.subjectId,
      })
      .from(signalSchedule)
      .innerJoin(signalInstances, eq(signalInstances.id, signalSchedule.instanceId))
      .innerJoin(signalsTable, eq(signalsTable.id, signalSchedule.signalId))
      .where(and(...where))
      .orderBy(asc(signalSchedule.at))
      .limit(Math.min(Number(q.limit ?? 500) || 500, 1000));
    return c.json({ jobs: rows });
  });

  // ─── Asks ──────────────────────────────────────────────────────────────────

  app.get("/api/signals/asks", async (c) => {
    const status = c.req.query("status") ?? "open";
    const rows = await db
      .select({ ask: signalAsks, slug: signalsTable.slug, signalName: signalsTable.name })
      .from(signalAsks)
      .leftJoin(signalsTable, eq(signalsTable.id, signalAsks.signalId))
      .where(status === "all" ? undefined : eq(signalAsks.status, status as "open"))
      .orderBy(desc(signalAsks.createdAt))
      .limit(200);
    return c.json({ asks: rows.map((r) => ({ ...r.ask, slug: r.slug, signalName: r.signalName })) });
  });

  /** Answer an ask: the waiting step continues on the outcome's port. */
  app.post("/api/signals/asks/:askId/answer", async (c) => {
    const parsed = z.object({ outcome: z.string().min(1), values: z.record(z.string(), z.unknown()).optional() }).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const ask = await store.getAsk(c.req.param("askId"));
    if (!ask) return json(c, 404, "Ask not found");
    if (!ask.outcomes.includes(parsed.data.outcome)) return json(c, 422, `Outcome must be one of ${ask.outcomes.join(", ")}`);
    const missing = (ask.fields as Array<{ key?: string; required?: boolean }>).filter((f) => f.required && f.key && (parsed.data.values?.[f.key] ?? "") === "").map((f) => f.key);
    if (missing.length) return json(c, 422, `Required: ${missing.join(", ")}`);
    const done = await store.answerAsk(ask.id, parsed.data.outcome, parsed.data.values ?? null, "user", Date.now());
    if (!done) return json(c, 409, `Ask is ${ask.status}`);
    const result = await runtime.emit(
      { name: "ask.answered", key: ask.id, instanceId: ask.instanceId, payload: { askId: ask.id, outcome: parsed.data.outcome, values: parsed.data.values ?? null, by: "user", at: new Date().toISOString() } },
      { kind: "system", origin: "ask:user" },
    );
    changed();
    return c.json({ ask: done, delivered: result.delivered });
  });

  // ─── Events ────────────────────────────────────────────────────────────────

  /** Raise an event from outside (an integration, a script, the UI). Platform names are refused. */
  app.post("/api/signals/events", async (c) => {
    const parsed = eventSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid event", parsed.error.issues);
    const problem = externalEmitProblem(parsed.data.name, parsed.data.payload);
    if (problem) return json(c, 422, problem);
    const result = await runtime.emit(parsed.data, { kind: "api", origin: "api" });
    changed();
    return c.json(result);
  });

  /** Report that an async operation finished. 404 when no run waits for it. */
  app.post("/api/signals/operations/:operationId/complete", async (c) => {
    const parsed = z
      .object({ status: z.enum(["completed", "failed", "cancelled"]).default("completed"), port: z.string().min(1).optional(), output: z.unknown().optional(), error: z.string().nullish() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const operationId = c.req.param("operationId");
    const waiting = await store.instancesWaitingFor({ name: "operation.completed", key: operationId });
    if (waiting.length === 0) return json(c, 404, `No run is waiting for operation ${operationId}`);
    const result = await runtime.emit({ name: "operation.completed", key: operationId, payload: { operationId, ...parsed.data, error: parsed.data.error ?? null } }, { kind: "system", origin: "operation-api" });
    changed();
    return c.json(result);
  });

  /** The event log, newest first: every event with its source and what it reached. */
  app.get("/api/signals/events/log", async (c) => {
    const parsed = z
      .object({
        name: z.string().trim().min(1).optional(),
        source: z.enum(["system", "signal", "api"]).optional(),
        subject: z.string().trim().min(1).optional(),
        signalId: z.string().optional(),
        unmatched: z.enum(["1", "true"]).optional(),
        errors: z.enum(["1", "true"]).optional(),
        before: z.coerce.number().int().optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      })
      .safeParse(c.req.query());
    if (!parsed.success) return json(c, 400, "Invalid query", parsed.error.issues);
    const q = parsed.data;
    const conditions: SQL[] = [];
    if (q.name) conditions.push(q.name.includes("*") ? like(signalEventLog.name, q.name.replaceAll("*", "%")) : eq(signalEventLog.name, q.name));
    if (q.source) conditions.push(eq(signalEventLog.source, q.source));
    if (q.subject) {
      const sep = q.subject.indexOf(":");
      conditions.push(sep > 0 ? and(eq(signalEventLog.subjectType, q.subject.slice(0, sep)), eq(signalEventLog.subjectId, q.subject.slice(sep + 1)))! : eq(signalEventLog.subjectId, q.subject));
    }
    if (q.signalId) conditions.push(eq(signalEventLog.signalId, q.signalId));
    if (q.unmatched) conditions.push(sql`jsonb_array_length(${signalEventLog.delivered}) = 0 and jsonb_array_length(${signalEventLog.started}) = 0`);
    if (q.errors) conditions.push(isNotNull(signalEventLog.error));
    if (q.before !== undefined) conditions.push(lt(signalEventLog.id, q.before));
    const rows = await db
      .select()
      .from(signalEventLog)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(signalEventLog.id))
      .limit(q.limit + 1);
    const events = rows.slice(0, q.limit);
    const runIds = [...new Set(events.flatMap((e) => [...e.delivered, ...e.started, ...(e.instanceId ? [e.instanceId] : [])]))];
    const runs = runIds.length
      ? await db
          .select({ id: signalInstances.id, signalId: signalInstances.signalId, slug: signalsTable.slug, subjectType: signalInstances.subjectType, subjectId: signalInstances.subjectId, status: signalInstances.status })
          .from(signalInstances)
          .innerJoin(signalsTable, eq(signalsTable.id, signalInstances.signalId))
          .where(inArray(signalInstances.id, runIds))
      : [];
    return c.json({ events, hasMore: rows.length > q.limit, runs: Object.fromEntries(runs.map(({ id, ...r }) => [id, r])) });
  });

  // ─── Resources and notifications ───────────────────────────────────────────

  app.get("/api/signals/resources", async (c) => {
    const rows = await db.select().from(signalResources).orderBy(asc(signalResources.name));
    const holders = await db.select().from(signalResourceHolders);
    const queued = await db
      .select({ resource: signalInstances.resource, n: sql<number>`count(*)::int` })
      .from(signalInstances)
      .where(and(eq(signalInstances.status, "waiting"), isNotNull(signalInstances.resource)))
      .groupBy(signalInstances.resource);
    return c.json({
      resources: rows.map((r) => ({ ...r, holders: holders.filter((h) => h.resource === r.name), queued: queued.find((q) => q.resource === r.name)?.n ?? 0 })),
    });
  });

  app.put("/api/signals/resources/:name", async (c) => {
    const parsed = z
      .object({ capacity: z.number().int().min(0), paused: z.boolean().optional(), description: z.string().nullish() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid resource", parsed.error.issues);
    const name = c.req.param("name");
    const { capacity, paused, description } = parsed.data;
    const [row] = await db
      .insert(signalResources)
      .values({ name, capacity, paused: paused ?? false, description: description ?? null })
      .onConflictDoUpdate({ target: signalResources.name, set: { capacity, ...(paused !== undefined ? { paused } : {}), ...(description !== undefined ? { description } : {}) } })
      .returning();
    changed();
    return c.json({ resource: row });
  });


  // ─── Signals ───────────────────────────────────────────────────────────────

  app.get("/api/signals", async (c) => {
    const rows = await db.select().from(signalsTable).orderBy(asc(signalsTable.name));
    const counts = await db
      .select({ signalId: signalInstances.signalId, status: signalInstances.status, n: sql<number>`count(*)::int` })
      .from(signalInstances)
      .groupBy(signalInstances.signalId, signalInstances.status);
    const versionIds = rows.map((r) => r.activeVersionId).filter((v): v is string => v !== null);
    const versions = versionIds.length ? await db.select({ id: signalVersions.id, version: signalVersions.version }).from(signalVersions).where(inArray(signalVersions.id, versionIds)) : [];
    return c.json({
      signals: rows.map((s) => ({
        id: s.id,
        slug: s.slug,
        name: s.name,
        description: s.description,
        status: s.status,
        projectId: s.projectId,
        activeVersion: versions.find((v) => v.id === s.activeVersionId)?.version ?? null,
        updatedAt: s.updatedAt,
        runs: Object.fromEntries(counts.filter((x) => x.signalId === s.id).map((x) => [x.status, x.n])),
      })),
    });
  });

  app.post("/api/signals", async (c) => {
    const parsed = createSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const d = parsed.data;
    const [exists] = await db.select({ id: signalsTable.id }).from(signalsTable).where(eq(signalsTable.slug, d.slug)).limit(1);
    if (exists) return json(c, 409, `A signal "${d.slug}" already exists`);
    const now = Date.now();
    const id = newId("sg");
    await db.transaction(async (tx) => {
      await tx.insert(signalsTable).values({
        id,
        slug: d.slug,
        name: d.name,
        description: d.description ?? "",
        details: d.details ?? "",
        draft: { ...((d.definition ?? EMPTY_DEFINITION) as Record<string, unknown>), schemaVersion: DEFINITION_SCHEMA_VERSION },
        settings: d.settings ?? {},
        projectId: d.projectId,
        autonomy: (d.autonomy as AutonomyPolicy | undefined) ?? ASK_EVERYTHING,
        createdAt: now,
        updatedAt: now,
      });
      await writeLinks(tx, SIGNAL_LINKS, id, linksOf(d));
    });
    changed();
    const [row] = await db.select().from(signalsTable).where(eq(signalsTable.id, id)).limit(1);
    return c.json({ signal: await signalView(row!) }, 201);
  });

  app.get("/api/signals/:id", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const [versions, triggers] = await Promise.all([
      db
        .select({ id: signalVersions.id, version: signalVersions.version, note: signalVersions.note, createdAt: signalVersions.createdAt })
        .from(signalVersions)
        .where(eq(signalVersions.signalId, row.id))
        .orderBy(desc(signalVersions.version)),
      db.select().from(signalTriggerState).where(eq(signalTriggerState.signalId, row.id)),
    ]);
    const [live] = row.activeVersionId ? await db.select({ settings: signalVersions.settings }).from(signalVersions).where(eq(signalVersions.id, row.activeVersionId)).limit(1) : [];
    const view = await signalView(row);
    return c.json({
      signal: view,
      versions,
      // Credentials never leave: only whether a trigger has one, and since when.
      triggerState: triggers.map(({ tokenHash, hmacSecret, seen: _s, ...t }) => ({ ...t, hasToken: Boolean(tokenHash), hasSecret: Boolean(hmacSecret) })),
      liveSettings: live?.settings ?? null,
      issues: issuesOf(view.draft, row.settings),
    });
  });

  app.patch("/api/signals/:id", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const parsed = updateSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const d = parsed.data;
    const draft = d.draft ?? d.definition;
    await db.transaction(async (tx) => {
      await tx
        .update(signalsTable)
        .set({
          ...(d.name ? { name: d.name } : {}),
          ...(d.description !== undefined ? { description: d.description } : {}),
          ...(d.details !== undefined ? { details: d.details } : {}),
          ...(draft ? { draft: { ...(draft as Record<string, unknown>), schemaVersion: DEFINITION_SCHEMA_VERSION } } : {}),
          ...(d.settings ? { settings: d.settings } : {}),
          ...(d.projectId ? { projectId: d.projectId } : {}),
          ...(d.autonomy ? { autonomy: d.autonomy as AutonomyPolicy } : {}),
          updatedAt: Date.now(),
        })
        .where(eq(signalsTable.id, row.id));
      if (d.mcpServerIds || d.skillIds || d.commandIds) {
        const current = (await readLinks(SIGNAL_LINKS, [row.id])).get(row.id) ?? emptyLinks();
        await writeLinks(tx, SIGNAL_LINKS, row.id, {
          ...current,
          ...(d.mcpServerIds ? { mcpServerIds: d.mcpServerIds } : {}),
          ...(d.skillIds ? { skillIds: d.skillIds } : {}),
          ...(d.commandIds ? { commandIds: d.commandIds } : {}),
        });
      }
    });
    serverEvents.invalidate({ key: "signals" });
    const [updated] = await db.select().from(signalsTable).where(eq(signalsTable.id, row.id)).limit(1);
    const view = await signalView(updated!);
    return c.json({ signal: view, issues: issuesOf(view.draft, updated!.settings) });
  });

  /**
   * A signal's settings, without the builder: `POST /api/signals/:id/settings`.
   *
   * The draft settings are what the builder edits and what a publish snapshots
   * onto the new version, so the two things a person outside the builder can
   * ask for are exactly those: `{settings}` saves them onto the draft, and
   * `{settings, publish: true}` saves and publishes a new version in one step,
   * answering the same shape as `/publish` (`version`, `warnings`). Saved
   * settings are checked against `definition.settingsSchema` first, the same
   * check publish enforces — a settings form that saves values publish would
   * refuse is a trap, so it refuses them up front.
   *
   * `dryRun` says the values must parse without writing anything, which is what
   * a form's live validation wants.
   */
  app.post("/api/signals/:id/settings", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const body = z
      .object({ settings: z.record(z.string(), z.unknown()), publish: z.boolean().optional(), note: z.string().max(500).optional(), dryRun: z.boolean().optional() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return json(c, 400, "Invalid request", body.error.issues);
    const definition = readDefinition(row.draft);
    const errors = validateSettings(definition.settingsSchema, body.data.settings);
    if (errors.length > 0) return json(c, 422, "These settings do not match the signal's settings schema", errors);
    if (body.data.dryRun) return c.json({ ok: true, issues: issuesOf(definition, body.data.settings) });

    await db.update(signalsTable).set({ settings: body.data.settings, updatedAt: Date.now() }).where(eq(signalsTable.id, row.id));
    if (!body.data.publish) {
      serverEvents.invalidate({ key: "signals" });
      const [updated] = await db.select().from(signalsTable).where(eq(signalsTable.id, row.id)).limit(1);
      return c.json({ signal: await signalView(updated!), issues: issuesOf(definition, body.data.settings) });
    }
    const version = await publishVersion(row.id, definition, body.data.settings, String(body.data.note ?? ""));
    await db.update(signalsTable).set({ activeVersionId: version.id, draft: definition as unknown as Record<string, unknown>, updatedAt: Date.now() }).where(eq(signalsTable.id, row.id));
    serverEvents.invalidate({ key: "signals" });
    const [updated] = await db.select().from(signalsTable).where(eq(signalsTable.id, row.id)).limit(1);
    return c.json({ signal: await signalView(updated!), version, warnings: issuesOf(definition, body.data.settings).filter((i) => i.level === "warning") });
  });

  /**
   * Delete a signal with its versions, runs and history. Refused (409) while it
   * has live runs or another signal runs it as a subflow, unless `?force=1`:
   * then live runs are cancelled through the runtime first.
   */
  app.delete("/api/signals/:id", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const force = c.req.query("force") === "1" || c.req.query("force") === "true";
    const live = await store.listActiveInstances(row.id);
    const others = await db.select({ id: signalsTable.id, slug: signalsTable.slug, draft: signalsTable.draft, settings: signalsTable.settings }).from(signalsTable).where(ne(signalsTable.id, row.id));
    const referencedBy = others.filter((o) => signalSlugsUsed(readDefinition(o.draft), o.settings).has(row.slug)).map((o) => o.slug);
    if (!force && (live.length > 0 || referencedBy.length > 0)) {
      const reasons: string[] = [];
      if (live.length) reasons.push(`it has ${live.length} live run${live.length === 1 ? "" : "s"}`);
      if (referencedBy.length) reasons.push(`it is run by ${referencedBy.join(", ")}`);
      return json(c, 409, `"${row.slug}" cannot be deleted yet: ${reasons.join(" and ")}.`, { liveRuns: live.length, referencedBy });
    }
    if (row.status !== "draft" && row.status !== "paused") await db.update(signalsTable).set({ status: "paused" }).where(eq(signalsTable.id, row.id));
    for (const inst of live) await runtime.cancel(inst.id, `signal ${row.slug} deleted`);
    const instanceIds = db.select({ id: signalInstances.id }).from(signalInstances).where(eq(signalInstances.signalId, row.id));
    await db.transaction(async (tx) => {
      await tx.delete(signalResourceHolders).where(inArray(signalResourceHolders.instanceId, instanceIds));
      await tx.delete(signalEvents).where(eq(signalEvents.signalId, row.id));
      await tx.delete(signalAsks).where(eq(signalAsks.signalId, row.id));
      await tx.delete(signalsTable).where(eq(signalsTable.id, row.id));
    });
    await deleteSignalNotifications({ signalId: row.id });
    changed();
    return c.json({ deleted: true, cancelled: live.length, referencedBy });
  });

  app.post("/api/signals/:id/validate", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { definition?: unknown };
    const parsed = definitionSchema.safeParse(body.definition ?? body);
    if (!parsed.success) return json(c, 400, "Invalid definition", parsed.error.issues);
    return c.json({ issues: validateDefinition(parsed.data as unknown as SignalDefinition) });
  });

  /**
   * Publish the draft and its settings as a new immutable version. Runs keep
   * theirs unless `migrate`: then each moves at its next safe point when the
   * step it is at still exists with the same type.
   */
  app.post("/api/signals/:id/publish", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const body = (await c.req.json().catch(() => ({}))) as { note?: string; status?: string; migrate?: boolean };
    const definition = readDefinition(row.draft);
    const issues = issuesOf(definition, row.settings);
    const errors = issues.filter((i) => i.level === "error");
    if (errors.length > 0) return json(c, 422, "Fix the errors before publishing", errors);
    const status = statusSchema.safeParse(body.status);
    if (status.success && status.data === "active" && !row.dryRunCompleted && row.autonomy.permissions.default === "allow") {
      return json(c, 409, "This signal grants blanket `allow`: complete one dry run before activating it");
    }
    const version = await publishVersion(row.id, definition, row.settings, String(body.note ?? ""));
    await db
      .update(signalsTable)
      .set({ activeVersionId: version.id, draft: definition as unknown as Record<string, unknown>, ...(status.success ? { status: status.data } : {}), updatedAt: Date.now() })
      .where(eq(signalsTable.id, row.id));
    const migrating = body.migrate === true ? await runtime.migrateRuns(row.id, version.id) : 0;
    changed();
    const [updated] = await db.select().from(signalsTable).where(eq(signalsTable.id, row.id)).limit(1);
    return c.json({ signal: await signalView(updated!), version, migrating, warnings: issues.filter((i) => i.level === "warning") });
  });

  app.get("/api/signals/:id/versions/:versionId", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const [version] = await db.select().from(signalVersions).where(and(eq(signalVersions.signalId, row.id), eq(signalVersions.id, c.req.param("versionId")))).limit(1);
    if (!version) return json(c, 404, "Version not found");
    return c.json({ version: { ...version, definition: readDefinition(version.definition) } });
  });

  /** Copy a published version back into the draft. */
  app.post("/api/signals/:id/versions/:versionId/restore", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const [version] = await db.select().from(signalVersions).where(and(eq(signalVersions.signalId, row.id), eq(signalVersions.id, c.req.param("versionId")))).limit(1);
    if (!version) return json(c, 404, "Version not found");
    await db.update(signalsTable).set({ draft: readDefinition(version.definition) as unknown as Record<string, unknown>, settings: version.settings, updatedAt: Date.now() }).where(eq(signalsTable.id, row.id));
    serverEvents.invalidate({ key: "signals" });
    const [updated] = await db.select().from(signalsTable).where(eq(signalsTable.id, row.id)).limit(1);
    return c.json({ signal: await signalView(updated!) });
  });

  app.post("/api/signals/:id/status", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const body = (await c.req.json().catch(() => ({}))) as { status?: string };
    const parsed = statusSchema.safeParse(body.status);
    if (!parsed.success) return json(c, 400, "status must be draft, active, paused, dry_run or draining");
    if (parsed.data !== "draft" && !row.activeVersionId) return json(c, 422, "Publish the signal first");
    if (parsed.data === "active" && !row.dryRunCompleted && row.autonomy.permissions.default === "allow") {
      return json(c, 409, "This signal grants blanket `allow`: complete one dry run before activating it");
    }
    await db.update(signalsTable).set({ status: parsed.data, updatedAt: Date.now() }).where(eq(signalsTable.id, row.id));
    changed();
    const [updated] = await db.select().from(signalsTable).where(eq(signalsTable.id, row.id)).limit(1);
    return c.json({ signal: await signalView(updated!) });
  });

  app.post("/api/signals/:id/start", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const parsed = z.object({ subject: subjectSchema, input: z.unknown().optional(), entry: z.string().optional(), dryRun: z.boolean().optional() }).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    if (!row.activeVersionId) return json(c, 422, "Publish the signal first");
    const version = await runtime.version(row.activeVersionId);
    const manual = version.definition.triggers.filter((t): t is Extract<typeof t, { type: "manual" }> => t.type === "manual");
    const trigger = manual.find((t) => !parsed.data.entry || (t.entry ?? null) === parsed.data.entry) ?? manual[0];
    if (trigger?.inputSchema) {
      const problems = schemaProblems(trigger.inputSchema, parsed.data.input ?? {}, "inputSchema");
      if (problems.length) return json(c, 422, "Invalid input", problems);
    }
    try {
      const inst = await runtime.start({ signal: toSignalRecord(row), subject: parsed.data.subject, input: parsed.data.input ?? null, entry: parsed.data.entry, dryRun: parsed.data.dryRun });
      changed();
      return c.json({ run: inst }, 201);
    } catch (err) {
      return json(c, 422, err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/signals/:id/triggers/:triggerId/run", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    if (!row.activeVersionId) return json(c, 422, "Publish the signal first");
    // A draft is published-or-not in words the page can act on, and it is a
    // refusal rather than a failure: 502 here read as a broken gateway.
    if (row.status === "draft") return json(c, 409, "This signal is a draft. Publish it and activate it before running a trigger by hand.");
    const version = await runtime.version(row.activeVersionId);
    const trigger = version.definition.triggers.find((t) => t.id === c.req.param("triggerId"));
    if (!trigger) return json(c, 404, "Trigger not found");
    try {
      const res = await service.runTrigger(toSignalRecord(row), trigger);
      changed();
      return c.json(res);
    } catch (err) {
      // The trigger ran and *the run* failed (the poll's request, a child): the
      // caller's own request was fine, which 502 says and 422 does not.
      return json(c, 502, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * Mint a webhook trigger's credential, shown once. `token` (the default)
   * stores only its hash; `hmac` stores the secret, because verifying a
   * signature needs it, and never reads it back. Minting again replaces it.
   * An `hmac` trigger may instead be given `secret`: a sender that generates
   * its own signing secret (ClickUp answers webhook creation with one) cannot
   * be handed ours. A supplied secret is not echoed back.
   */
  app.post("/api/signals/:id/triggers/:triggerId/secret", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const body = (await c.req.json().catch(() => ({}))) as { kind?: string; secret?: unknown };
    const kind = body.kind === "hmac" ? "hmac" : "token";
    const supplied = body.secret !== undefined && body.secret !== null;
    if (supplied) {
      if (kind !== "hmac") return json(c, 422, "Only an hmac trigger takes a supplied secret");
      if (typeof body.secret !== "string" || body.secret.length < MIN_SUPPLIED_SECRET || body.secret.length > MAX_SUPPLIED_SECRET || /\s/.test(body.secret)) {
        return json(c, 422, `secret must be ${MIN_SUPPLIED_SECRET}-${MAX_SUPPLIED_SECRET} characters with no whitespace`);
      }
    }
    const triggerId = c.req.param("triggerId");
    const secret = supplied ? (body.secret as string) : randomBytes(24).toString("base64url");
    const now = Date.now();
    const set = kind === "token" ? { tokenHash: hashToken(secret), secretCreatedAt: now } : { hmacSecret: secret, secretCreatedAt: now };
    await db
      .insert(signalTriggerState)
      .values({ signalId: row.id, triggerId, ...set })
      .onConflictDoUpdate({ target: [signalTriggerState.signalId, signalTriggerState.triggerId], set });
    const url = `/sg/${row.slug}/${triggerId}`;
    return c.json(supplied ? { kind, supplied: true, url } : { kind, secret, url }, 201);
  });

  app.delete("/api/signals/:id/triggers/:triggerId/secret", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    await db
      .update(signalTriggerState)
      .set({ tokenHash: null, hmacSecret: null, secretCreatedAt: null })
      .where(and(eq(signalTriggerState.signalId, row.id), eq(signalTriggerState.triggerId, c.req.param("triggerId"))));
    return c.json({ ok: true });
  });

  /** Draft a version note from what changed since the live version. */
  app.post("/api/signals/:id/version-note", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const body = (await c.req.json().catch(() => ({}))) as { draft?: unknown };
    const draft = body.draft ? readDefinition(body.draft) : readDefinition(row.draft);
    const [live] = row.activeVersionId ? await db.select({ definition: signalVersions.definition }).from(signalVersions).where(eq(signalVersions.id, row.activeVersionId)).limit(1) : [];
    const before = live ? readDefinition(live.definition) : null;
    const changes: string[] = [];
    const byId = <T extends { id: string }>(kind: string, a: T[], b: T[]) => {
      const old = new Map(a.map((x) => [x.id, x]));
      const next = new Map(b.map((x) => [x.id, x]));
      for (const [id, x] of next) {
        const prev = old.get(id);
        if (!prev) changes.push(`added ${kind} ${id}: ${JSON.stringify(x).slice(0, 400)}`);
        else if (JSON.stringify(prev) !== JSON.stringify(x)) changes.push(`changed ${kind} ${id}: ${JSON.stringify(x).slice(0, 400)}`);
      }
      for (const id of old.keys()) if (!next.has(id)) changes.push(`removed ${kind} ${id}`);
    };
    byId("step", before?.nodes ?? [], draft.nodes);
    byId("trigger", before?.triggers ?? [], draft.triggers);
    byId("interrupt", before?.interrupts ?? [], draft.interrupts ?? []);
    byId("handler", before?.on ?? [], draft.on ?? []);
    const edges = (d: SignalDefinition | null) => new Set((d?.edges ?? []).map((e) => `${e.source}${e.sourcePort ? "." + e.sourcePort : ""} -> ${e.target}`));
    const [ea, eb] = [edges(before), edges(draft)];
    for (const e of eb) if (!ea.has(e)) changes.push(`added connection ${e}`);
    for (const e of ea) if (!eb.has(e)) changes.push(`removed connection ${e}`);
    if (before && changes.length === 0) return c.json({ note: "No changes since the live version.", changes: 0 });
    try {
      const answer = await callHelper(
        "version-note",
        { text: [`Signal: ${row.name} (${row.slug})`, before ? "Changes since the live version:" : "First version. Contents:", changes.slice(0, 60).join("\n").slice(0, 12000)].join("\n") },
        { scope: `signal:${row.id}`, signalId: row.id, signal: c.req.raw.signal },
      );
      return c.json({ note: answer.text, changes: changes.length, helperSessionId: answer.sessionId });
    } catch (err) {
      return json(c, 502, `Could not write the note: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  /** Run the draft (or a given definition) on a fake clock with dummy outside effects (overridable per node). */
  app.post("/api/signals/:id/simulate", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const parsed = simulateSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const definition = parsed.data.definition ? readDefinition(parsed.data.definition) : readDefinition(row.draft);
    const errors = validateDefinition(definition).filter((i) => i.level === "error");
    if (errors.length > 0) return json(c, 422, "Fix the errors before simulating", errors);
    const drive = parsed.data.drive ? { drive: parsed.data.drive } : {};
    try {
      const scenario = parsed.data.scenario;
      if (scenario) {
        // Started as the scenario would be; a driven run keeps only its visits and setup (simulate.ts).
        const result = await simulate({
          definition,
          settings: parsed.data.settings ?? row.settings,
          subflows: await subflowDrafts(definition),
          ...scenarioRun({ input: scenario.input, setup: scenario.setup ?? null, overrides: scenario.overrides as Record<string, NodeScript> | undefined }),
          ...drive,
        });
        // A run stopped at a question has not come to anything yet: no checks until it does.
        const checks = result.question ? [] : checkScenario(scenario.setup?.expect, result);
        const answer = checks.length > 0 ? { ...result, checks } : result;
        return c.json(parsed.data.save ? { ...answer, runId: await saveSimulationRun(row.id, answer, parsed.data.save) } : answer);
      }
      const result = await simulate({
        definition,
        settings: parsed.data.settings ?? row.settings,
        subflows: await subflowDrafts(definition),
        subject: parsed.data.subject,
        input: parsed.data.input ?? null,
        ...(parsed.data.state ? { state: parsed.data.state } : {}),
        startAt: parsed.data.startAt ?? new Date().toISOString(),
        maxDays: parsed.data.maxDays,
        script: parsed.data.script as never,
        entry: parsed.data.entry,
        startEvent: parsed.data.startEvent,
        ...drive,
      });
      return c.json(parsed.data.save ? { ...result, runId: await saveSimulationRun(row.id, result, parsed.data.save) } : result);
    } catch (err) {
      return json(c, 422, err instanceof Error ? err.message : String(err));
    }
  });

  // ─── Walks ─────────────────────────────────────────────────────────────────
  // A walked (driven) simulation saved as a scenario, its effects run for real, and values a model suggests.

  /**
   * Save a walk as a scenario: the walk is replayed to read each answer's
   * visit and time (walk.ts), saved, and run again as the scenario, so the
   * answer says whether the saved scenario takes the walk's path. A walk that
   * stopped at a question is the start of the saved run: past it the scenario
   * takes the default answers.
   */
  app.post("/api/signals/:id/simulate/save-walk", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const parsed = z
      .object({
        definition: definitionSchema.optional(),
        settings: z.record(z.string(), z.unknown()).optional(),
        walk: simulationSchema.pick({ name: true, description: true, input: true, setup: true, overrides: true }),
        answers: z.array(driveAnswerSchema).max(2000),
        /** Whether the walk asked at every step; default: it did when an answer is a step's. */
        steps: z.boolean().optional(),
        /** Add what the run came to (status, outcome, steps run) as the scenario's expectation. */
        expect: z.boolean().default(true),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const definition = parsed.data.definition ? readDefinition(parsed.data.definition) : readDefinition(row.draft);
    const errors = validateDefinition(definition).filter((i) => i.level === "error");
    if (errors.length > 0) return json(c, 422, "Fix the errors before saving a simulation", errors);
    const base = { definition, settings: parsed.data.settings ?? row.settings, subflows: await subflowDrafts(definition) };
    const { walk, answers } = parsed.data;
    const notes: string[] = [];
    // A scenario with no start time starts "now" on every run: pin the walk's, so the saved run keeps its times.
    const setup = { ...(walk.setup ?? {}), startAt: walk.setup?.startAt ?? new Date().toISOString() };
    if (!walk.setup?.startAt) notes.push(`The walk had no start time: the scenario starts at ${setup.startAt}, so its times repeat.`);
    const overrides = walk.overrides as Record<string, NodeScript> | undefined;

    let walked: Awaited<ReturnType<typeof simulate>>;
    try {
      walked = await simulate({ ...base, ...scenarioRun({ input: walk.input, setup, overrides }), drive: { answers, steps: parsed.data.steps ?? answers.some((a) => a.kind === "step") } });
    } catch (err) {
      return json(c, 422, err instanceof Error ? err.message : String(err));
    }
    if (walked.question?.diverged) return json(c, 409, `The draft changed since this walk: answer #${walked.question.index + 1} no longer fits. Walk again from there before saving.`, { question: walked.question });

    const made = scenarioFromWalk({ name: walk.name, description: walk.description, input: walk.input, setup, overrides }, walked.answers ?? [], walked, parsed.data.expect);
    notes.push(...made.notes);
    const scenario = simulationSchema.safeParse(made.scenario);
    if (!scenario.success) return json(c, 422, "The walk does not make a valid scenario", scenario.error.issues);
    const simulation = await insertSimulation(row.id, scenario.data);
    let replay: Awaited<ReturnType<typeof simulate>>;
    try {
      replay = await simulate({ ...base, ...scenarioRun({ input: scenario.data.input, setup: scenario.data.setup ?? null, overrides: scenario.data.overrides as Record<string, NodeScript> | undefined }) });
    } catch (err) {
      notes.push(`The scenario was saved but did not run: ${err instanceof Error ? err.message : String(err)}`);
      return c.json({ simulation, notes, checks: [], reproduces: false }, 201);
    }
    const walkedPath = runPath(walked);
    const replayPath = runPath(replay);
    const reproduces = walked.question ? walkedPath.every((s, i) => replayPath[i] === s) : isDeepStrictEqual(walkedPath, replayPath);
    return c.json({ simulation, notes, checks: checkScenario(scenario.data.setup?.expect, replay), reproduces }, 201);
  });

  /** Run one effect a walk stopped at for real (signals/simLive.ts): answers a job to read until it is done. */
  app.post("/api/signals/:id/simulate/live", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const parsed = z
      .object({ kind: z.enum(LIVE_KINDS), request: z.record(z.string(), z.unknown()), allowWrites: z.boolean().optional() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const job = service.live.start(parsed.data.kind, parsed.data.request, { signalId: row.id, allowWrites: parsed.data.allowWrites === true });
    console.log(`[signals] ${row.slug}: simulation ${job.kind} run for real (${job.id})`);
    return c.json({ job }, 202);
  });

  app.get("/api/signals/:id/simulate/live/:jobId", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const job = service.live.get(c.req.param("jobId"), row.id);
    if (!job) return json(c, 404, "Live run not found (it ended over an hour ago, or the server restarted)");
    return c.json({ job });
  });

  app.delete("/api/signals/:id/simulate/live/:jobId", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const job = service.live.cancel(c.req.param("jobId"), row.id);
    if (!job) return json(c, 404, "Live run not found");
    return c.json({ job });
  });

  /**
   * A value for a simulation from the builder's helper model: the input a run
   * starts with, the payload of the event that starts it, or the answer to the
   * question a driven run stopped at. The value travels as JSON text and is
   * parsed here, as `/simulations/generate` does.
   */
  app.post("/api/signals/:id/simulate/suggest", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const parsed = z
      .object({
        definition: definitionSchema.optional(),
        settings: z.record(z.string(), z.unknown()).optional(),
        brief: z.string().max(4000).default(""),
        target: z.enum(["input", "event", "answer"]),
        /** target answer: the DriveQuestion the run stopped at. */
        question: z.record(z.string(), z.unknown()).optional(),
        /** The run so far (SimulationStep[]), so an answer fits what came before. */
        steps: z.array(z.unknown()).max(500).optional(),
        /** target event: the start event's name (default: the draft's event triggers). target input: the entry it starts at. */
        event: z.string().optional(),
        entry: z.string().optional(),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const { target, question, steps, brief, event, entry } = parsed.data;
    if (target === "answer" && !question) return json(c, 400, "question is required for an answer");
    const definition = parsed.data.definition ? readDefinition(parsed.data.definition) : readDefinition(row.draft);
    const settings = parsed.data.settings ?? row.settings;
    const kind = String(question?.kind ?? "");
    const canFail = target === "answer" && kind !== "event" && kind !== "person";
    const nodes = definition.nodes.map((n) => ({ id: n.id, type: n.type, name: n.name, simulate: getNodeType(n.type)?.simulate?.kind ?? null, config: n.config }));
    const manual = definition.triggers.flatMap((t) => (t.type === "manual" && t.inputSchema ? [t.inputSchema] : []));
    const eventTriggers = definition.triggers.filter((t) => t.type === "event");
    const ask =
      target === "input"
        ? `Produce the input object the run starts with (what the steps read as input.*)${entry ? `, starting at step "${entry}"` : ""}.${manual.length ? ` It must match this schema: ${clip(manual[0], 4000)}` : ""}`
        : target === "event"
          ? `Produce the payload of the start event${event ? ` "${event}"` : ""}, so the matching event trigger's condition passes and the steps get every field they read (event.*). The event triggers: ${clip(eventTriggers, 6000)}`
          : `The run stopped at this ${kind} question and needs its answer:\n${clip(question, 6000)}\nShape of the value: ${SIM_ANSWER_SHAPES[kind as DriveKind] ?? "any JSON"}${canFail ? "" : "\nThis kind cannot fail: leave error empty."}`;
    let answer: { valueJson?: unknown; reason?: unknown; error?: unknown };
    try {
      const result = await callHelper(
        "simulation-answer",
        {
          text: [
            `Signal: ${row.name} (${row.slug})${row.description ? ` - ${row.description}` : ""}`,
            `What the user wants to try: ${brief.trim() || "(nothing said: the happy path)"}`,
            `Steps: ${clip(nodes, 20000)}`,
            `Connections: ${definition.edges.map((e) => `${e.source}${e.sourcePort ? "." + e.sourcePort : ""} -> ${e.target}`).join(", ").slice(0, 4000)}`,
            `Settings: ${clip(settings, 4000)}`,
            steps?.length ? `The run so far: ${clip(steps, 12000)}` : "",
            ask,
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
        { scope: `signal:${row.id}`, signalId: row.id, signal: c.req.raw.signal },
      );
      answer = (result.object ?? {}) as typeof answer;
    } catch (err) {
      return json(c, 502, `Could not suggest a value: ${err instanceof Error ? err.message : String(err)}`);
    }
    const reason = typeof answer.reason === "string" ? answer.reason : "";
    if (canFail && typeof answer.error === "string" && answer.error.trim()) return c.json({ error: answer.error.trim(), reason });
    if (typeof answer.valueJson !== "string" || !answer.valueJson.trim()) return json(c, 502, "Could not suggest a value: the model answered no value");
    try {
      return c.json({ value: JSON.parse(answer.valueJson), reason });
    } catch {
      return json(c, 502, "Could not suggest a value: the model answered invalid JSON");
    }
  });

  // ─── Saved simulations ─────────────────────────────────────────────────────

  /** Keep a simulation's answer for the Runs panel; the oldest past the cap go. Answers the new run's id. */
  async function saveSimulationRun(signalId: string, result: Awaited<ReturnType<typeof simulate>>, from: { scenarioId?: string; scenarioName?: string }): Promise<string> {
    const id = newId("simrun");
    await db.insert(signalSimulationRuns).values({
      id,
      signalId,
      scenarioId: from.scenarioId ?? null,
      scenarioName: from.scenarioName ?? "",
      status: result.instance?.status ?? "not_started",
      stepCount: result.steps.length,
      error: result.instance?.error ?? result.notStarted ?? null,
      result: result as unknown as Record<string, unknown>,
      createdAt: Date.now(),
    });
    const stale = await db
      .select({ id: signalSimulationRuns.id })
      .from(signalSimulationRuns)
      .where(eq(signalSimulationRuns.signalId, signalId))
      .orderBy(desc(signalSimulationRuns.createdAt))
      .offset(SIMULATION_RUNS_KEPT);
    if (stale.length > 0) await db.delete(signalSimulationRuns).where(inArray(signalSimulationRuns.id, stale.map((r) => r.id)));
    return id;
  }

  /** A signal's saved simulation runs, newest first, without their results: what the Runs panel lists as simulations. */
  app.get("/api/signals/:id/simulation-runs", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const runs = await db
      .select({
        id: signalSimulationRuns.id,
        scenarioId: signalSimulationRuns.scenarioId,
        scenarioName: signalSimulationRuns.scenarioName,
        status: signalSimulationRuns.status,
        stepCount: signalSimulationRuns.stepCount,
        error: signalSimulationRuns.error,
        createdAt: signalSimulationRuns.createdAt,
      })
      .from(signalSimulationRuns)
      .where(eq(signalSimulationRuns.signalId, row.id))
      .orderBy(desc(signalSimulationRuns.createdAt));
    return c.json({ runs });
  });

  /** One saved run with its whole result, the shape `/simulate` answered. */
  app.get("/api/signals/:id/simulation-runs/:runId", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const run = (await db.select().from(signalSimulationRuns).where(and(eq(signalSimulationRuns.signalId, row.id), eq(signalSimulationRuns.id, c.req.param("runId")))).limit(1))[0];
    if (!run) return json(c, 404, "Simulation run not found");
    return c.json({ run });
  });

  app.delete("/api/signals/:id/simulation-runs/:runId", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const deleted = await db
      .delete(signalSimulationRuns)
      .where(and(eq(signalSimulationRuns.signalId, row.id), eq(signalSimulationRuns.id, c.req.param("runId"))))
      .returning({ id: signalSimulationRuns.id });
    if (deleted.length === 0) return json(c, 404, "Simulation run not found");
    return c.json({ deleted: true });
  });

  const simulationsOf = (signalId: string) =>
    db.select().from(signalSimulations).where(eq(signalSimulations.signalId, signalId)).orderBy(asc(signalSimulations.createdAt));
  const simulationById = async (signalId: string, simId: string) =>
    (await db.select().from(signalSimulations).where(and(eq(signalSimulations.signalId, signalId), eq(signalSimulations.id, simId))).limit(1))[0];
  async function insertSimulation(signalId: string, d: z.infer<typeof simulationSchema>) {
    const now = Date.now();
    const id = newId("sim");
    await db.insert(signalSimulations).values({ id, signalId, name: d.name, description: d.description ?? "", input: d.input ?? null, overrides: d.overrides ?? {}, setup: d.setup ?? null, createdAt: now, updatedAt: now });
    return (await simulationById(signalId, id))!;
  }

  /** A signal's saved scenarios, oldest first: what the Simulate panel offers to run. */
  app.get("/api/signals/:id/simulations", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    return c.json({ simulations: await simulationsOf(row.id) });
  });

  app.post("/api/signals/:id/simulations", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const parsed = simulationSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid simulation", parsed.error.issues);
    return c.json({ simulation: await insertSimulation(row.id, parsed.data) }, 201);
  });

  app.patch("/api/signals/:id/simulations/:simId", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const parsed = simulationSchema.partial().safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid simulation", parsed.error.issues);
    if (!(await simulationById(row.id, c.req.param("simId")))) return json(c, 404, "Simulation not found");
    const { name, description, input, overrides, setup } = parsed.data;
    await db
      .update(signalSimulations)
      .set({
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(input !== undefined ? { input } : {}),
        ...(overrides !== undefined ? { overrides } : {}),
        // null clears it (the run starts now, with the input); absent keeps it.
        ...(setup !== undefined ? { setup } : {}),
        updatedAt: Date.now(),
      })
      .where(and(eq(signalSimulations.signalId, row.id), eq(signalSimulations.id, c.req.param("simId"))));
    return c.json({ simulation: await simulationById(row.id, c.req.param("simId")) });
  });

  app.delete("/api/signals/:id/simulations/:simId", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const deleted = await db
      .delete(signalSimulations)
      .where(and(eq(signalSimulations.signalId, row.id), eq(signalSimulations.id, c.req.param("simId"))))
      .returning({ id: signalSimulations.id });
    if (deleted.length === 0) return json(c, 404, "Simulation not found");
    return c.json({ deleted: true });
  });

  /**
   * Run a saved scenario against the draft (or a given definition and
   * settings): the scenario decides the start, the input and every step's
   * script; nothing real is called.
   */
  app.post("/api/signals/:id/simulations/:simId/run", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const scenario = await simulationById(row.id, c.req.param("simId"));
    if (!scenario) return json(c, 404, "Simulation not found");
    const parsed = z.object({ definition: definitionSchema.optional(), settings: z.record(z.string(), z.unknown()).optional() }).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const definition = parsed.data.definition ? readDefinition(parsed.data.definition) : readDefinition(row.draft);
    const errors = validateDefinition(definition).filter((i) => i.level === "error");
    if (errors.length > 0) return json(c, 422, "Fix the errors before simulating", errors);
    const setup = scenarioSetupSchema.safeParse(scenario.setup ?? {});
    if (!setup.success) return json(c, 422, "The scenario's setup is not valid", setup.error.issues);
    try {
      const result = await simulate({
        definition,
        settings: parsed.data.settings ?? row.settings,
        subflows: await subflowDrafts(definition),
        ...scenarioRun({ input: scenario.input, setup: setup.data, overrides: scenario.overrides as Record<string, NodeScript> }),
      });
      // A scenario that says what must come out answers with what did: one check per statement.
      const checks = checkScenario(setup.data.expect, result);
      return c.json(checks.length > 0 ? { ...result, checks } : result);
    } catch (err) {
      return json(c, 422, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * Draft a scenario with the builder's helper model from the (possibly unsaved)
   * definition and an optional brief, and save it. The model answers the input
   * and overrides as JSON text: free-form objects are what structured output
   * handles worst across providers, so they are parsed here and refused if bad.
   */
  app.post("/api/signals/:id/simulations/generate", async (c) => {
    const row = await signalByParam(c);
    if (!row) return json(c, 404, "Signal not found");
    const parsed = z
      .object({ definition: definitionSchema.optional(), settings: z.record(z.string(), z.unknown()).optional(), brief: z.string().max(4000).default("") })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return json(c, 400, "Invalid request", parsed.error.issues);
    const definition = parsed.data.definition ? readDefinition(parsed.data.definition) : readDefinition(row.draft);
    const existing = await simulationsOf(row.id);
    const steps = definition.nodes.map((n) => ({ id: n.id, type: n.type, name: n.name, simulate: getNodeType(n.type)?.simulate?.kind ?? null, config: n.config }));
    const inputSchemas = definition.triggers.flatMap((t) => (t.type === "manual" && t.inputSchema ? [t.inputSchema] : []));
    let answer: unknown;
    try {
      const result = await callHelper(
        "simulation-scenario",
        {
          text: [
            `Signal: ${row.name} (${row.slug})${row.description ? ` - ${row.description}` : ""}`,
            inputSchemas.length ? `Manual start input schema: ${JSON.stringify(inputSchemas[0])}` : "",
            `Steps: ${JSON.stringify(steps).slice(0, 16000)}`,
            `Connections: ${definition.edges.map((e) => `${e.source}${e.sourcePort ? "." + e.sourcePort : ""} -> ${e.target}`).join(", ").slice(0, 4000)}`,
            existing.length ? `Existing scenarios: ${existing.map((s) => `${s.name}: ${s.description}`).join("; ").slice(0, 2000)}` : "",
            parsed.data.brief.trim() ? `What the user wants this scenario to test: ${parsed.data.brief.trim()}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        },
        { scope: `signal:${row.id}`, signalId: row.id, signal: c.req.raw.signal },
      );
      answer = result.object;
    } catch (err) {
      return json(c, 502, `Could not write the scenario: ${err instanceof Error ? err.message : String(err)}`);
    }
    const draft = answer as { name?: unknown; description?: unknown; inputJson?: unknown; overridesJson?: unknown };
    const readJson = (text: unknown): unknown => {
      if (typeof text !== "string" || !text.trim()) return {};
      return JSON.parse(text);
    };
    let input: unknown;
    let overrides: unknown;
    try {
      input = readJson(draft.inputJson);
      overrides = readJson(draft.overridesJson);
    } catch {
      return json(c, 502, "Could not write the scenario: the model answered invalid JSON");
    }
    const scenario = simulationSchema.safeParse({
      name: typeof draft.name === "string" && draft.name.trim() ? draft.name.trim().slice(0, 120) : "AI scenario",
      description: typeof draft.description === "string" ? draft.description.trim().slice(0, 1000) : "",
      input,
      // A step id the draft does not have would be silently ignored by the simulator; drop it here instead. `slug/nodeId` names a subflow's step.
      overrides: overrides && typeof overrides === "object" && !Array.isArray(overrides)
        ? Object.fromEntries(Object.entries(overrides).filter(([k]) => k.includes("/") || definition.nodes.some((n) => n.id === k)))
        : {},
    });
    if (!scenario.success) return json(c, 502, "Could not write the scenario: the model's answer did not fit", scenario.error.issues);
    return c.json({ simulation: await insertSimulation(row.id, scenario.data) }, 201);
  });

  // ─── The webhook door ──────────────────────────────────────────────────────

  /**
   * `/sg/<signal>/<trigger>`, outside the bearer check like `/rt`. The trigger
   * authenticates the caller: its token (`Authorization: Bearer`, or `?token=`
   * for a sender that cannot set headers) or an HMAC over the raw body
   * (`X-Signature: sha256=...`, GitHub's `X-Hub-Signature-256`, or a
   * timestamped `v0:{timestamp}:{body}` in `x-zm-signature` +
   * `x-zm-request-timestamp`). A trigger may also declare a validation
   * challenge (Zoom's `endpoint.url_validation`), answered with HMAC of the
   * token and no run started. A bad credential, an unknown signal and an
   * unknown trigger all answer 404.
   */
  app.post("/sg/:signal/:trigger", async (c) => {
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > WEBHOOK_MAX_BYTES) return c.json({ error: "Body too large" }, 413);
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    const ref = c.req.param("signal");
    const [row] = await db.select().from(signalsTable).where(eq(signalsTable.slug, ref)).limit(1);
    const signal = row ?? (await db.select().from(signalsTable).where(eq(signalsTable.id, ref)).limit(1))[0];
    if (!signal?.activeVersionId) return c.json({ error: "No such webhook" }, 404);
    const triggerId = c.req.param("trigger");
    const [state] = await db
      .select()
      .from(signalTriggerState)
      .where(and(eq(signalTriggerState.signalId, signal.id), eq(signalTriggerState.triggerId, triggerId)))
      .limit(1);
    const header = c.req.header("authorization");
    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((value, key) => {
      if (key !== "authorization" && key !== "cookie") headers[key] = value;
    });
    try {
      const res = await handleWebhook({
        runtime,
        signal: toSignalRecord(signal),
        version: await runtime.version(signal.activeVersionId),
        triggerId,
        rawBody,
        headers,
        credential: {
          token: header?.startsWith("Bearer ") ? header.slice(7) : (c.req.query("token") ?? null),
          timestamp: c.req.header("x-zm-request-timestamp") ?? null,
          signature: c.req.header("x-signature") ?? c.req.header("x-hub-signature-256") ?? c.req.header("x-zm-signature") ?? null,
          stored: { tokenHash: state?.tokenHash ?? null, hmacSecret: state?.hmacSecret ?? null },
        },
      });
      if (res.status === "challenge") return c.json(res.response ?? {}, 200);
      changed();
      return c.json(res, res.status === "started" ? 201 : 200);
    } catch (err) {
      if (err instanceof WebhookError) return json(c, err.status, err.message);
      throw err;
    }
  });
}
