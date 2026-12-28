import type { Context, Hono } from "hono";
import { z } from "zod";
import { actorOfRequest } from "../harness-dispatch.js";
import { HttpError } from "../http-error.js";
import { getPlan, notePlan, setPlan, stepPlan } from "../plan-board.js";
import type { Session, SessionManager } from "../sessions.js";
import { BoardError } from "../boards.js";
import { CHECKLIST_STATUSES } from "../tasks-board.js";

const Step = z.object({ text: z.string().trim().min(1).max(500), status: z.enum(CHECKLIST_STATUSES).default("pending") });

const SetBody = z.object({
  todos: z
    .array(Step.extend({ steps: z.array(Step).optional() }))
    .min(1)
    /* The card's own limit, which sub-steps count against. */
    .refine((todos) => todos.reduce((n, t) => n + 1 + (t.steps?.length ?? 0), 0) <= 100, "at most 100 todos and sub-steps"),
  markdown: z.string().max(40_000).optional(),
  title: z.string().trim().min(1).max(500).optional(),
  expectedRev: z.string().max(64).optional(),
});

const StepBody = z
  .object({
    id: z.string().min(1).optional(),
    index: z.number().int().min(1).optional(),
    sub: z.number().int().min(1).optional(),
    status: z.enum(CHECKLIST_STATUSES),
    note: z.string().trim().min(1).max(2000).optional(),
  })
  .refine((b) => b.id !== undefined || b.index !== undefined, "name the todo by id or by index")
  .refine((b) => b.sub === undefined || (b.index !== undefined && b.id === undefined), "sub goes with index, not with id");

const NoteBody = z.object({ body: z.string().trim().min(1).max(20_000) });

/**
 * A thread's plan (`plan-board.ts`): `/api/sessions/:id/plan`.
 *
 * The `plan` MCP server reaches these through the `/hm` loopback, which stamps
 * who is writing (`x-harness-actor`); the app reads the same route to draw a
 * thread's plan. A plan answer carries the write's own result — a stale write is
 * `{applied: false}` and a 200, because the caller is meant to read what it was
 * refused against and write again.
 */
export function planRoutes(app: Hono, deps: { sessions: SessionManager }): void {
  const { sessions } = deps;

  const threadOf = (c: Context): Session => {
    const session = sessions.get(c.req.param("id") ?? "");
    if (!session || session.deletedAt !== null) throw new HttpError("not found", 404);
    /* A subagent's report goes to its caller, which keeps the plan. */
    if (session.parentSessionId) throw new HttpError("a subagent has no plan of its own — its report goes to its caller", 409);
    return session;
  };

  const guard = async (c: Context, run: () => Promise<Response>): Promise<Response> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof BoardError) return c.json({ error: err.message }, err.status === 404 ? 404 : 400);
      throw err;
    }
  };

  app.get("/api/sessions/:id/plan", (c) => guard(c, async () => c.json(await getPlan(threadOf(c)))));

  app.put("/api/sessions/:id/plan", (c) =>
    guard(c, async () => {
      const session = threadOf(c);
      const parsed = SetBody.safeParse(await c.req.json().catch(() => ({})));
      if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
      return c.json(await setPlan(session, parsed.data, actorOfRequest(c), (taskId) => sessions.setTaskId(session.id, taskId)));
    }),
  );

  app.post("/api/sessions/:id/plan/step", (c) =>
    guard(c, async () => {
      const session = threadOf(c);
      const parsed = StepBody.safeParse(await c.req.json().catch(() => ({})));
      if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
      return c.json({ applied: true, plan: await stepPlan(session, parsed.data, actorOfRequest(c)) });
    }),
  );

  app.post("/api/sessions/:id/plan/notes", (c) =>
    guard(c, async () => {
      const session = threadOf(c);
      const parsed = NoteBody.safeParse(await c.req.json().catch(() => ({})));
      if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
      return c.json({ applied: true, plan: await notePlan(session, parsed.data.body, actorOfRequest(c)) }, 201);
    }),
  );
}
