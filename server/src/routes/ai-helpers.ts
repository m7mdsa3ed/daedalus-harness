/*
 * AI helper conversations over HTTP (`server/src/helpers/`).
 *
 *   POST /api/helpers/:helper/sessions          open a conversation (scope, data, optional profile/model)
 *   GET  /api/helpers/:helper/sessions?scope=   a scope's conversations, newest first
 *   GET  /api/helper-sessions/:sid              one conversation with its messages and active run
 *   POST /api/helper-sessions/:sid/messages     a message, answered as a UI message stream
 *   GET  /api/helper-sessions/:sid/stream       resume the running (or just-finished) turn; 204 when none
 *   POST /api/helper-sessions/:sid/cancel       stop the running turn
 *   POST /api/helper-sessions/:sid/approve      answer a call waiting for a person ({ toolCallId, approve })
 *   POST /api/helper-sessions/:sid/tool-result  the app's answer to a client call ({ toolCallId, result } or { toolCallId, error })
 *   DELETE /api/helper-sessions/:sid            forget a conversation
 *
 * Template calls (a commit draft, a version note) are not routes of their own
 * here: the route that gathers the input calls `callHelper` and answers its
 * own shape plus the `helperSessionId`, which a follow-up posts to `/messages`.
 */
import type { Hono } from "hono";
import { createUIMessageStreamResponse } from "ai";
import { z } from "zod";
import type { UIMessage } from "../ai.js";
import { openHelperSession, sendHelperMessage } from "../helpers/call.js";
import { getHelper, listHelpers } from "../helpers/registry.js";
import { answerApproval, cancelRun, requireSession, respondClientCall, resumable } from "../helpers/runs.js";
import { deleteHelperSession, listHelperSessions, loadHelperMessages } from "../helpers/store.js";
import { HttpError } from "../http-error.js";
import { db, signals as signalsTable } from "../db/index.js";
import { eq } from "drizzle-orm";

const MAX_MESSAGE_CHARS = 64_000;
const MAX_DATA_CHARS = 512_000;

const OpenSchema = z.object({
  scope: z.string().max(200).default(""),
  signalId: z.string().nullish(),
  profileId: z.string().nullish(),
  model: z.string().nullish(),
  title: z.string().max(200).optional(),
  data: z.record(z.string(), z.unknown()).default({}),
});

const MessageSchema = z.object({
  message: z.object({
    id: z.string().min(1),
    role: z.literal("user"),
    parts: z.array(z.record(z.string(), z.unknown())).min(1),
    metadata: z.unknown().optional(),
  }),
  data: z.record(z.string(), z.unknown()).default({}),
});

/** A signal scope must name a signal that exists: it is the row the conversation cascades with. */
async function checkSignal(signalId: string | null | undefined): Promise<void> {
  if (!signalId) return;
  const [row] = await db.select({ id: signalsTable.id }).from(signalsTable).where(eq(signalsTable.id, signalId)).limit(1);
  if (!row) throw new HttpError("signal not found", 404);
}

export function aiHelperRoutes(app: Hono): void {
  app.get("/api/helpers", (c) => c.json({ helpers: listHelpers() }));

  app.post("/api/helpers/:helper/sessions", async (c) => {
    const def = getHelper(c.req.param("helper"));
    const parsed = OpenSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new HttpError("invalid helper session", 400);
    if (JSON.stringify(parsed.data.data).length > MAX_DATA_CHARS) throw new HttpError("helper context is too large", 413);
    await checkSignal(parsed.data.signalId);
    const session = await openHelperSession(def.id, { scope: parsed.data.scope, signalId: parsed.data.signalId ?? null }, parsed.data);
    return c.json({ session }, 201);
  });

  app.get("/api/helpers/:helper/sessions", async (c) => {
    const def = getHelper(c.req.param("helper"));
    return c.json({ sessions: await listHelperSessions(def.id, c.req.query("scope") ?? "") });
  });

  app.get("/api/helper-sessions/:sid", async (c) => {
    const session = await requireSession(c.req.param("sid"));
    return c.json({ session, messages: await loadHelperMessages(session.id) });
  });

  app.post("/api/helper-sessions/:sid/messages", async (c) => {
    const parsed = MessageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HttpError("a user message is required", 400);
    if (JSON.stringify(parsed.data.message).length > MAX_MESSAGE_CHARS) throw new HttpError("message is too large", 413);
    if (JSON.stringify(parsed.data.data).length > MAX_DATA_CHARS) throw new HttpError("helper context is too large", 413);
    const run = await sendHelperMessage(c.req.param("sid"), parsed.data.message as UIMessage, parsed.data.data);
    // A closed request does not stop the turn: it keeps running and a reload resumes it. Stop is its own route.
    return createUIMessageStreamResponse({ stream: run.readable(), headers: { "x-helper-run": run.id } });
  });

  app.get("/api/helper-sessions/:sid/stream", async (c) => {
    const session = await requireSession(c.req.param("sid"));
    const run = resumable(session.id);
    if (!run) return c.body(null, 204);
    return createUIMessageStreamResponse({ stream: run.readable(), headers: { "x-helper-run": run.id } });
  });

  app.post("/api/helper-sessions/:sid/cancel", async (c) => {
    const session = await requireSession(c.req.param("sid"));
    return c.json({ cancelled: cancelRun(session.id) });
  });

  const ApproveSchema = z.object({ toolCallId: z.string().min(1), approve: z.boolean() });
  app.post("/api/helper-sessions/:sid/approve", async (c) => {
    const session = await requireSession(c.req.param("sid"));
    const parsed = ApproveSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HttpError("toolCallId and approve are required", 400);
    if (!answerApproval(session.id, parsed.data.toolCallId, parsed.data.approve)) {
      throw new HttpError("nothing is waiting on that call", 404);
    }
    return c.json({ ok: true });
  });

  /* What a client tool returned, or why it could not. Capped like a message:
     it goes into the model's context. */
  const ResultSchema = z.union([
    z.object({ toolCallId: z.string().min(1), result: z.unknown() }),
    z.object({ toolCallId: z.string().min(1), error: z.string().max(4_000) }),
  ]);
  app.post("/api/helper-sessions/:sid/tool-result", async (c) => {
    const session = await requireSession(c.req.param("sid"));
    const raw = await c.req.text();
    if (raw.length > MAX_MESSAGE_CHARS) throw new HttpError("tool result is too large", 413);
    let body: unknown = null;
    try {
      body = JSON.parse(raw);
    } catch {
      /* answered as a 400 below */
    }
    const parsed = ResultSchema.safeParse(body);
    if (!parsed.success) throw new HttpError("toolCallId and a result or an error are required", 400);
    const answer = "error" in parsed.data ? { ok: false as const, error: parsed.data.error } : { ok: true as const, result: parsed.data.result };
    if (!respondClientCall(session.id, parsed.data.toolCallId, answer)) throw new HttpError("nothing is waiting on that call", 404);
    return c.json({ ok: true });
  });

  app.delete("/api/helper-sessions/:sid", async (c) => {
    const sid = c.req.param("sid");
    cancelRun(sid);
    if (!(await deleteHelperSession(sid))) throw new HttpError("helper conversation not found", 404);
    return c.json({ deleted: true });
  });
}
