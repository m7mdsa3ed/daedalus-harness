import type { Hono } from "hono";
import { z } from "zod";
import { getAgent } from "../registry.js";
import { getProfile, resolveProfileAgent } from "../profiles.js";
import { getProject } from "../projects.js";
import { ahead, draftFacts } from "../classify/index.js";
import { factsKey } from "../classify/ahead.js";
import { classifyFirstMessage } from "../classify/pipeline.js";
import type { SessionManager } from "../sessions.js";
import { UUID_RE } from "./helpers.js";

/**
 * A draft's first message, classified behind the keystrokes
 * (`classify/ahead.ts`).
 *
 * The same bargain as `POST /api/prewarm`: the draft still creates no row and
 * sends no prompt, the route answers before the decision model has, and
 * nothing here is an error the reader sees. What exists afterwards is one
 * answer held against this draft id and the exact facts it was asked about —
 * which `POST /api/sessions` takes if the send is about the same words, and
 * ignores otherwise.
 *
 * Resolved in create's order with create's words, so a draft whose profile or
 * project has gone reads the same here as it will on send.
 */
const AskSchema = z.object({
  id: z.string(),
  profileId: z.string().min(1),
  agentId: z.string().min(1).optional(),
  projectId: z.string().min(1),
  model: z.string().optional(),
  personaId: z.string().nullable().optional(),
  handPicked: z.array(z.string()).optional(),
  text: z.string(),
  attachmentIds: z.array(z.string()).optional(),
});

/** How long a suggestion read may wait on an answer still in flight: the
    decision call's own ceiling, so one read can see it through. */
const SUGGESTION_WAIT_MAX_MS = 5_000;

export function classifyRoutes(app: Hono, deps: { sessions: SessionManager }): void {
  const { sessions } = deps;

  app.post("/api/classify", async (c) => {
    const parsed = AskSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "id, profileId, projectId and text are required" }, 400);
    const body = parsed.data;
    const profile = await getProfile(body.profileId);
    if (!profile) return c.json({ error: "unknown profile" }, 404);
    const agentId = resolveProfileAgent(profile, body.agentId);
    if (!agentId || !(await getAgent(agentId))) return c.json({ error: "unknown agent for this profile" }, 404);
    const project = await getProject(body.projectId);
    if (!project) return c.json({ error: "unknown project" }, 404);
    if (!UUID_RE.test(body.id)) return c.json({ error: "id must be a UUID" }, 400);
    /* A thread that exists has had its first message: there is nothing left
       to classify, and an ask now would only be dropped by nothing. */
    if (sessions.get(body.id)) return c.json({ ok: false });

    const { draft, key } = await draftFacts({
      profile,
      agentId,
      project,
      model: body.model,
      personaId: body.personaId ?? null,
      handPicked: body.handPicked,
      text: body.text,
      attachmentIds: body.attachmentIds ?? [],
      suggestProject: true,
    });
    /* Not awaited: the answer is the send's to read. `classifyFirstMessage`
       never rejects, so this cannot become an unhandled rejection. */
    ahead.ask(body.id, key, (signal) => classifyFirstMessage(draft, { signal }));
    /* `key` is what the composer hands back to read the suggestion: a
       fingerprint of the facts, so a read about words since moved finds nothing. */
    return c.json({ ok: true, key: factsKey(key) });
  });

  /* The project suggestion for a draft, if one stands (`classify/project.ts`).
     Read by the composer's chip after an ask, waiting a little for one still in
     flight. Never applied here and never consumed: the send still takes the
     same answer for the persona and the model, and ignores the project. A
     suggestion is `null` whenever there is none — no pick, the words moved, an
     answer not back yet — because a chip that is absent is the whole of what
     the reader should see. */
  app.get("/api/classify/:id/project", async (c) => {
    const key = c.req.query("key") ?? "";
    const wait = Math.min(Math.max(Number(c.req.query("wait") ?? 0) || 0, 0), SUGGESTION_WAIT_MAX_MS);
    const held = key ? await ahead.peek(c.req.param("id"), key, wait) : null;
    const project = held?.project;
    return c.json({
      suggestion:
        project?.picked
          ? { projectId: project.picked, reason: project.said ?? "", probability: project.probability ?? null }
          : null,
    });
  });

  /* Forget it — the box was emptied, the draft's tab closed or the draft
     deleted. Idempotent and always `ok`; the TTL is the guarantee. */
  app.delete("/api/classify/:id", (c) => {
    ahead.drop(c.req.param("id"));
    return c.json({ ok: true });
  });
}
