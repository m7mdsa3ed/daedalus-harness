/*
 * The loopback the `signals` MCP server calls: `/sx/<key>/<sessionId>/…`,
 * outside the bearer check like `/hm` and `/wf`, with a key derived per thread
 * (`derive("sx", sessionId)`), so a thread can only ever speak for itself.
 *
 * A thread speaks for the run its newest `signal_threads` row names, and an
 * event is accepted only when the step that spawned the turn declared it
 * (`agent.run` `events`); its payload is checked against the declared schema.
 * Accepted events reach the run as `agent.<name>`, addressed to it.
 */
import { timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db, signalThreads } from "../db/index.js";
import { derive } from "../loopback-secret.js";
import { harnessMcpServer, type Session, type StdioMcpServer } from "../sessions.js";
import { schemaProblems } from "./settingsSchema.js";
import { newId, type SignalService } from "./service.js";
import { copilot, CopilotError } from "./copilot.js";
import { EditError } from "./edits.js";
import { describeNodeTypes } from "./nodes/registry.js";
import { EXPRESSION_ROOTS, FUNCTION_DOCS } from "./functionDocs.js";
import { listEvents } from "./events.js";

export const SIGNALS_SERVER_NAME = "signals";

const keyFor = (sessionId: string) => derive("sx", sessionId);

function keyMatches(given: string, sessionId: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(keyFor(sessionId));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The run (and step) a thread belongs to, or null for a thread no signal spawned. */
async function ownerOf(sessionId: string) {
  const [row] = await db.select().from(signalThreads).where(eq(signalThreads.sessionId, sessionId)).orderBy(desc(signalThreads.startedAt)).limit(1);
  return row ?? null;
}

/** The `signals` server for a thread a signal spawned; null for every other thread. */
export async function signalsServerFor(session: Pick<Session, "id">, port: number): Promise<StdioMcpServer | null> {
  const url = { name: "SIGNALS_URL", value: `http://127.0.0.1:${port}/sx/${keyFor(session.id)}/${session.id}` };
  /* A builder's copilot thread: the draft-editing tools instead of the run's. */
  if (copilot.signalOf(session.id)) return harnessMcpServer(SIGNALS_SERVER_NAME, "signals-mcp", [url, { name: "SIGNALS_MODE", value: "copilot" }]);
  if (!(await ownerOf(session.id))) return null;
  return harnessMcpServer(SIGNALS_SERVER_NAME, "signals-mcp", [url]);
}

type Declared = { name: string; description?: string; schema?: Record<string, unknown> | null };

export function agentDoorRoutes(app: Hono, deps: { service: SignalService }): void {
  const { service } = deps;

  app.post("/sx/:key/:sessionId/emit", async (c) => {
    const sessionId = c.req.param("sessionId");
    if (!keyMatches(c.req.param("key"), sessionId)) return c.json({ error: "not found" }, 404);
    const parsed = z.object({ name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), payload: z.record(z.string(), z.unknown()).default({}) }).safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "name must be lower_snake_case and payload an object" }, 400);
    const owner = await ownerOf(sessionId);
    if (!owner) return c.json({ error: "this thread was not started by a signal" }, 404);
    const inst = await service.store.getInstance(owner.instanceId);
    if (!inst || (inst.status !== "running" && inst.status !== "waiting")) return c.json({ error: "the signal run has ended" }, 409);
    const version = await service.store.getVersion(inst.versionId);
    const node = version?.definition.nodes.find((n) => n.id === owner.nodeId);
    const declared = (Array.isArray(node?.config?.events) ? (node!.config!.events as Declared[]) : []).find((e) => e?.name === parsed.data.name);
    if (!declared) return c.json({ error: `"${parsed.data.name}" is not an event this turn may report` }, 422);
    const problems = schemaProblems(declared.schema ?? null, parsed.data.payload, "payload");
    if (problems.length) return c.json({ error: problems.join("; ") }, 422);
    const res = await service.runtime.emit(
      { name: `agent.${parsed.data.name}`, instanceId: inst.id, payload: { ...parsed.data.payload, sessionId, nodeId: owner.nodeId } },
      { kind: "system", origin: `agent:${sessionId}`, signalId: inst.signalId, instanceId: inst.id, ...(inst.context.dryRun ? { dryRun: true } : {}) },
    );
    service.kick();
    return c.json({ ok: true, delivered: res.delivered.length });
  });

  // ── copilot mode ──
  app.post("/sx/:key/:sessionId/draft", async (c) => {
    const sessionId = c.req.param("sessionId");
    if (!keyMatches(c.req.param("key"), sessionId)) return c.json({ error: "not found" }, 404);
    const signalId = copilot.signalOf(sessionId);
    if (!signalId) return c.json({ error: "this thread is not a signal copilot" }, 404);
    const copy = copilot.workingCopy(signalId);
    if (!copy) return c.json({ error: "the builder is not open on this signal; ask the person to open it" }, 409);
    const pending = copilot.list(signalId).filter((p) => p.status === "pending").length;
    return c.json({ signalId, ...copy, pendingProposals: pending, note: pending ? "This includes your proposals the person has not applied yet." : undefined });
  });

  app.post("/sx/:key/:sessionId/reference", async (c) => {
    const sessionId = c.req.param("sessionId");
    if (!keyMatches(c.req.param("key"), sessionId) || !copilot.signalOf(sessionId)) return c.json({ error: "not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { type?: string };
    const types = describeNodeTypes();
    if (body.type) {
      const one = types.find((t) => t.type === body.type);
      return one ? c.json(one) : c.json({ error: `no step type "${body.type}"` }, 404);
    }
    return c.json({
      stepTypes: types.map((t) => ({ type: t.type, category: t.category, label: t.label, description: t.description, handlerSafe: t.handlerSafe })),
      roots: EXPRESSION_ROOTS,
      functions: FUNCTION_DOCS.map((f) => f.signature),
      events: listEvents().map((e) => ({ name: e.name, description: e.description, owner: e.owner })),
    });
  });

  app.post("/sx/:key/:sessionId/propose", async (c) => {
    const sessionId = c.req.param("sessionId");
    if (!keyMatches(c.req.param("key"), sessionId)) return c.json({ error: "not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { summary?: unknown; ops?: unknown };
    try {
      const p = copilot.propose(sessionId, String(body.summary ?? ""), body.ops);
      return c.json({
        proposal: p.id,
        changes: p.changes,
        issues: p.issues,
        note: "Shown to the person as a card; they apply it into the editor. Later proposals build on this one.",
      });
    } catch (err) {
      if (err instanceof EditError || err instanceof CopilotError) return c.json({ error: err.message }, 422);
      throw err;
    }
  });

  app.post("/sx/:key/:sessionId/plan", async (c) => {
    const sessionId = c.req.param("sessionId");
    if (!keyMatches(c.req.param("key"), sessionId)) return c.json({ error: "not found" }, 404);
    const parsed = z
      .object({ action: z.string().min(1).max(80), inMinutes: z.number().min(0).optional(), at: z.string().optional(), data: z.record(z.string(), z.unknown()).optional() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const owner = await ownerOf(sessionId);
    if (!owner) return c.json({ error: "this thread was not started by a signal" }, 404);
    const inst = await service.store.getInstance(owner.instanceId);
    if (!inst || (inst.status !== "running" && inst.status !== "waiting")) return c.json({ error: "the signal run has ended" }, 409);
    const now = Date.now();
    const at = parsed.data.inMinutes !== undefined ? now + parsed.data.inMinutes * 60_000 : parsed.data.at ? Date.parse(parsed.data.at) : NaN;
    if (!Number.isFinite(at)) return c.json({ error: "give inMinutes or an ISO `at`" }, 400);
    if (inst.context.dryRun) return c.json({ ok: true, dryRun: true, at: new Date(at).toISOString() });
    const added = await service.store.addScheduleJob({
      id: newId("job"),
      instanceId: inst.id,
      signalId: inst.signalId,
      at,
      action: parsed.data.action,
      data: parsed.data.data ?? null,
      key: null,
      cancelOn: [],
      source: "agent",
      nodeId: owner.nodeId,
      status: "pending",
      createdAt: now,
      firedAt: null,
      cancelledAt: null,
      error: null,
    });
    await service.runtime.timeline(inst, owner.nodeId, "schedule.added", { id: added.job.id, action: added.job.action, at: new Date(at).toISOString(), source: "agent" });
    service.kick();
    return c.json({ ok: true, job: added.job.id, at: new Date(at).toISOString() });
  });
}
