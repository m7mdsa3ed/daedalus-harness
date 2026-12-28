/*
 * The signal builder's Assistant (mawared `workflows/copilot.ts`, ported).
 *
 * A helper conversation scoped to one signal. The builder sends its live,
 * possibly unsaved draft with every message (`data.draft`); the tools read
 * that, never the saved copy, so proposals start from what is on screen.
 *
 * Nothing here writes the signal. `propose_changes` validates edit ops and
 * answers what they change; the builder draws each call as a card, and a
 * person applies it into the editor (where undo works) and saves. Proposals
 * made in one turn stack on a working copy, so the model can build a graph in
 * several small steps and simulate the result.
 */
import { eq } from "drizzle-orm";
import { db, signals as signalsTable } from "../db/index.js";
import { mcpCatalogFor } from "../mcp-check.js";
import { mcpServers as mcpLibrary } from "../library.js";
import { listProfiles } from "../profiles.js";
import { getProject } from "../projects.js";
import { mcpServersFor } from "../sessions.js";
import { signalCatalog, subflowDrafts } from "../signals/catalog.js";
import { applyEdits, editOpSchema } from "../signals/edits.js";
import { EXPRESSION_ROOTS, FIELD_LOCALS, FUNCTION_DOCS } from "../signals/functionDocs.js";
import { describeNodeTypes, getNodeType, portsOf } from "../signals/nodes/registry.js";
import { BUILDER_SCHEMAS, EVENT_PAYLOADS, TIME_RULE_SCHEMA } from "../signals/schemas.js";
import { simulate } from "../signals/simulate.js";
import { readDefinition, type SignalDefinition } from "../signals/types.js";
import { validateDefinition } from "../signals/validate.js";
import type { HelperTool } from "../ai.js";
import { HttpError } from "../http-error.js";
import { SUGGEST_FOLLOWUPS_INSTRUCTIONS, SUGGEST_REPLIES_INSTRUCTIONS } from "../personas.js";
import { signalHelperModel } from "./models.js";
import type { HelperContext, HelperDef } from "./types.js";

type Draft = { definition: SignalDefinition; settings: Record<string, unknown> };

const SYSTEM = [
  "You help a person build one signal in the builder they have open. A signal is a durable, per-subject flow: triggers start runs, steps run in order along their ports, and a run can wait for time, events or people.",
  "Read the signal with get_workflow before proposing anything. Use list_node_types and describe_node_type for step fields, and get_reference for expressions, what exists to wire into, and JSON shapes.",
  "Change the signal only with propose_changes. Proposals are NOT applied: all of this turn's proposals become one card the person applies or discards together, and nothing is saved until they save. Keep each proposal to one coherent change (a few steps and their wiring) with a one-sentence summary; later proposals in this turn build on earlier ones. Fix validation errors a proposal reports with another proposal.",
  "Use simulate_workflow to check a flow you built before saying it works.",
  "Config strings starting with = are expressions (=input.repo); {{path}} interpolates into text. Answer briefly; the cards carry the detail.",
  /* The thread's own closing blocks, word for word: the builder draws them as
     the same follow-up and quick-reply cards a thread does. The messages are
     about this signal — its steps, its triggers, what to build or check next. */
  SUGGEST_FOLLOWUPS_INSTRUCTIONS,
  SUGGEST_REPLIES_INSTRUCTIONS,
].join("\n\n");

function liveDraft(ctx: HelperContext): Draft | null {
  const raw = ctx.data.draft as { definition?: unknown; settings?: unknown } | undefined;
  if (!raw?.definition) return null;
  const def = raw.definition as Partial<SignalDefinition>;
  if (!Array.isArray(def.nodes) || !Array.isArray(def.edges) || !Array.isArray(def.triggers)) return null;
  const settings = raw.settings && typeof raw.settings === "object" && !Array.isArray(raw.settings) ? (raw.settings as Record<string, unknown>) : {};
  return { definition: readDefinition(raw.definition), settings };
}

/** The draft as the model should read it: steps with their wiring, no editor-only layout. */
function describeDraft(draft: Draft) {
  const { definition: def, settings } = draft;
  return {
    triggers: def.triggers,
    interrupts: def.interrupts ?? [],
    eventHandlers: (def.on ?? []).map(({ position: _p, ...h }) => h),
    onFailure: def.onFailure ?? [],
    ...(def.maxAgeDays ? { maxAgeDays: def.maxAgeDays } : {}),
    ...(def.settingsSchema ? { settingsSchema: def.settingsSchema } : {}),
    ...(def.sections?.length ? { sections: def.sections } : {}),
    settings,
    steps: def.nodes.map((n) => {
      const next = Object.fromEntries(def.edges.filter((e) => e.source === n.id).map((e) => [e.sourcePort ?? "out", e.target]));
      return {
        id: n.id,
        type: n.type,
        ...(n.name ? { name: n.name } : {}),
        config: n.config ?? {},
        ...(n.notes ? { notes: n.notes } : {}),
        ...(n.onError ? { onError: n.onError } : {}),
        ...(n.errorInfo !== undefined && n.errorInfo !== null ? { errorInfo: n.errorInfo } : {}),
        ...(n.assign?.length ? { assign: n.assign } : {}),
        ...(n.retry ? { retry: n.retry } : {}),
        ...(n.section ? { section: n.section } : {}),
        ports: portsOf(n.type, n.config ?? {}).map((p) => p.id),
        next,
      };
    }),
    issues: validateDefinition(def),
  };
}

const compact = (value: unknown, max = 600): unknown => {
  const text = JSON.stringify(value);
  if (text === undefined || text.length <= max) return value;
  return `${text.slice(0, max)}... (${text.length} chars)`;
};

const OBJECT = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

async function tools(ctx: HelperContext): Promise<Record<string, HelperTool>> {
  if (!ctx.signalId) throw new HttpError("the signal assistant needs a signal", 400);
  const [row] = await db.select().from(signalsTable).where(eq(signalsTable.id, ctx.signalId)).limit(1);
  if (!row) throw new HttpError("the signal no longer exists", 404);

  // This turn's working copy: the live draft (or the saved one), with every proposal made so far in the turn on top.
  let working: Draft = liveDraft(ctx) ?? { definition: readDefinition(row.draft), settings: row.settings };

  return {
    get_workflow: {
      description:
        "Read the signal being edited, as it is on screen (including proposals made earlier in this turn): triggers, interrupts, event handlers, on-failure steps, run age limit, settings and their schema, every step with its config, failure policy (onError, errorInfo, retry), state writes (assign), ports and where each port leads (`next`), and the validation issues. Call this before proposing changes.",
      inputSchema: OBJECT(),
      execute: () => ({
        signal: { slug: row.slug, name: row.name, description: row.description, status: row.status, published: row.activeVersionId !== null },
        ...describeDraft(working),
      }),
    },

    list_node_types: {
      description:
        "List every step type: type, category, what it does and its output ports. quick: true marks types an event handler or on-failure list may use (they never wait). Use describe_node_type for a type's fields.",
      inputSchema: OBJECT(),
      execute: () =>
        describeNodeTypes().map((t) => ({
          type: t.type,
          category: t.category,
          label: t.label,
          description: t.description,
          ports: t.ports === "dynamic" ? "depends on config" : t.ports.map((p: { id: string }) => p.id),
          ...(t.handlerSafe ? { quick: true } : {}),
        })),
    },

    describe_node_type: {
      description:
        "Fields of one step type (key, kind, required, help, why, where the value comes from, an example and the JSON shape of json fields), its ports and what it outputs to later steps as nodes.<id>.",
      inputSchema: OBJECT({ type: { type: "string", description: "A type from list_node_types" } }, ["type"]),
      execute: ({ type }: { type: string }) => {
        const spec = getNodeType(type);
        if (!spec) throw new Error(`Unknown step type "${type}". Call list_node_types.`);
        return {
          type: spec.type,
          description: spec.description,
          ...(spec.guide ? { guide: spec.guide } : {}),
          ports: typeof spec.ports === "function" ? "Depends on config (e.g. switch cases); read them back from get_workflow after adding the step." : spec.ports.map((p) => p.id),
          fields: spec.fields.map((f) => ({
            key: f.key,
            label: f.label,
            kind: f.kind,
            ...(f.required ? { required: true } : {}),
            ...(f.default !== undefined ? { default: f.default } : {}),
            ...(f.expression === false ? { expression: false } : {}),
            ...(f.options ? { options: f.options.map((o) => o.value) } : {}),
            ...(f.help ? { help: f.help } : {}),
            ...(f.why ? { why: f.why } : {}),
            ...(f.how ? { how: f.how } : {}),
            ...(f.example !== undefined ? { example: f.example } : {}),
            ...(f.hint ? { hint: f.hint } : {}),
            ...(f.examples?.length ? { examples: f.examples } : {}),
            ...(f.source ? { choicesFrom: f.source } : {}),
            ...(f.schema ? { schema: f.schema } : {}),
            ...(FIELD_LOCALS[`${type}.${f.key}`] ? { extraNames: FIELD_LOCALS[`${type}.${f.key}`] } : {}),
          })),
          output: spec.outputs ?? null,
        };
      },
    },

    get_reference: {
      description:
        "Reference material. topic `expressions`: the expression language (scope names, every function with its signature) and time rules. topic `platform`: what exists to wire into: other signals (for subflows), resources, event names and payloads, MCP servers in the library (for tool steps), and profiles with their models (for AI and agent steps). topic `shapes`: JSON shapes of triggers, interrupts, forms and the simulation script.",
      inputSchema: OBJECT({ topic: { type: "string", enum: ["expressions", "platform", "shapes"] } }, ["topic"]),
      execute: async ({ topic }: { topic: "expressions" | "platform" | "shapes" }) => {
        if (topic === "expressions") {
          return {
            syntax:
              "A config string starting with = is an expression (=state.attempts + 1). {{ }} inside a string is a template (\"Hi {{input.name}}\"); a string that is only one {{ }} keeps the value's type. Other strings are literal. No method calls: use the functions.",
            roots: EXPRESSION_ROOTS,
            functions: FUNCTION_DOCS.map((f) => `${f.signature}: ${f.description}`),
            timeRule: TIME_RULE_SCHEMA,
          };
        }
        if (topic === "shapes") return BUILDER_SCHEMAS;
        const [catalog, servers, profiles] = await Promise.all([signalCatalog(), mcpLibrary.list(), listProfiles()]);
        return {
          ...catalog,
          eventPayloads: EVENT_PAYLOADS,
          mcpServers: servers.map((s) => ({ id: s.id, name: s.name })),
          profiles: profiles.map((p) => ({ id: p.id, name: p.name, models: p.models.filter((m) => !m.kind || m.kind === "chat").map((m) => m.id) })),
        };
      },
    },

    list_mcp_tools: {
      description: "Tools one MCP server in the library exposes, with their input schemas, for `tool` steps and poll triggers.",
      inputSchema: OBJECT({ server: { type: "string", description: "Server name or id from get_reference platform" } }, ["server"]),
      execute: async ({ server }: { server: string }) => {
        const rows = await mcpLibrary.list();
        const lib = rows.find((r) => r.id === server) ?? rows.find((r) => r.name === server);
        if (!lib) throw new Error(`No MCP server named "${server}" in the library (Settings > MCP servers).`);
        const project = await getProject(row.projectId);
        const { servers, skipped } = await mcpServersFor({ mcpServerIds: [lib.id] }, project ?? { id: row.projectId });
        if (skipped.length) throw new Error(`MCP server "${lib.name}" needs to be connected first (Settings > MCP servers).`);
        const def = servers[0];
        if (!def) throw new Error(`MCP server "${lib.name}" only exists inside a thread and cannot be listed here.`);
        const listing = await mcpCatalogFor(lib.id, def);
        if (!listing.ok) throw new Error(listing.error ?? `MCP server "${lib.name}" did not answer.`);
        return listing.tools.map((t) => ({ name: t.name, description: t.description ?? null, inputSchema: compact(t.inputSchema, 2000) }));
      },
    },

    propose_changes: {
      description:
        "Propose edits to the signal. They are NOT applied: the person sees them as a card and applies or discards them. Ops run in order on the draft as it stands after your earlier proposals in this turn. Keep each proposal to one coherent change. Ops: add_node {node:{id,type,name?,config?}}, update_node {id, name?, config?, replaceConfig?}, remove_node {id}, connect {from, port?, to}, disconnect {from, port?}, set_triggers {triggers}, set_interrupts {interrupts}, set_handler {handler:{id,event,when?,steps}}, remove_handler {id}, set_on_failure {steps}, set_options {maxAgeDays?, settingsSchema?, sections?}, set_settings {settings, replace?}. Any step (add_node node, update_node) can also set: retry; onError (continue: take its error port; ignore: go on as if it had completed, for a write that must not stop the run), with errorInfo for the handler on the step.error event that reports such failures in one place; assign (state writes from its output when it completes, instead of a Set state step after it). Returns the change list and the validation issues of the result; fix errors with another proposal.",
      inputSchema: OBJECT(
        {
          summary: { type: "string", minLength: 1, maxLength: 500, description: "One sentence for the person: what this proposal does and why" },
          ops: { type: "array", minItems: 1, maxItems: 60, items: { type: "object", properties: { op: { type: "string" } }, required: ["op"] } },
        },
        ["summary", "ops"],
      ),
      execute: ({ summary, ops }: { summary: string; ops: unknown }) => {
        const parsed = editOpSchema.array().min(1).safeParse(ops);
        if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
        const result = applyEdits(working.definition, working.settings, parsed.data);
        working = { definition: result.definition, settings: result.settings };
        const issues = validateDefinition(result.definition);
        return {
          summary,
          changes: result.changes,
          touched: result.touched,
          steps: result.definition.nodes.length,
          errors: issues.filter((i) => i.level === "error").map((i) => i.message),
          warnings: issues.filter((i) => i.level === "warning").map((i) => i.message),
        };
      },
    },

    simulate_workflow: {
      description:
        "Run the working draft (with your proposals) on a fake clock with scripted tool responses, AI outputs and replies, and read the path it took. The real engine runs; nothing is called or written. Refuses while there are validation errors.",
      inputSchema: OBJECT({
        subject: { type: "object", properties: { type: { type: "string" }, id: { type: "string" } }, required: ["type", "id"], description: "Default { type: \"test\", id: \"1\" }" },
        input: { description: "The run's input (what a trigger would pass)" },
        state: { type: "object", description: "What the run's state starts as, for a part of a larger flow simulated on its own" },
        startAt: { type: "string", description: "ISO start time; default now" },
        maxDays: { type: "number", exclusiveMinimum: 0, maximum: 120 },
        script: { type: "object", description: "tools (by \"server.tool\"), ai, replies, events, nodes: see get_reference shapes" },
      }),
      execute: async (args: { subject?: { type: string; id: string }; input?: unknown; state?: Record<string, unknown>; startAt?: string; maxDays?: number; script?: Record<string, unknown> }) => {
        const errors = validateDefinition(working.definition).filter((i) => i.level === "error");
        if (errors.length > 0) return { ran: false, errors: errors.map((i) => i.message) };
        const result = await simulate({
          definition: working.definition,
          settings: working.settings,
          subflows: await subflowDrafts(working.definition),
          subject: args.subject ?? { type: "test", id: "1" },
          input: args.input ?? null,
          ...(args.state ? { state: args.state } : {}),
          startAt: args.startAt ?? new Date().toISOString(),
          maxDays: args.maxDays,
          script: (args.script ?? {}) as never,
        });
        const steps = result.steps.slice(0, 150).map((s) => ({
          at: s.at,
          ...(s.signal !== "simulated" ? { signal: s.signal } : {}),
          step: s.nodeId,
          kind: s.kind,
          ...(s.port ? { port: s.port } : {}),
          ...(s.error ? { error: s.error } : {}),
          ...(s.output !== undefined ? { output: compact(s.output, 300) } : {}),
          ...(s.toolCalls.length ? { toolCalls: s.toolCalls.map((t) => `${t.server}.${t.tool}`) } : {}),
        }));
        return {
          ran: true,
          status: result.instance?.status ?? (result.notStarted ? "not started" : "unknown"),
          ...(result.notStarted ? { notStarted: result.notStarted } : {}),
          error: result.instance?.error ?? null,
          state: compact(result.instance?.state ?? {}, 1500),
          steps,
          ...(result.steps.length > steps.length ? { moreSteps: result.steps.length - steps.length } : {}),
          notifications: result.notifications,
          endedAt: result.endedAt,
        };
      },
    },
  };
}

export const signalCopilot: HelperDef = {
  id: "signal-copilot",
  label: "signal assistant",
  system: SYSTEM,
  tools,
  model: (ctx) => signalHelperModel(ctx.signalId ?? null),
  maxSteps: 40,
  maxOutputTokens: 8_192,
};
