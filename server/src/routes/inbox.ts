import type { Context, Hono } from "hono";
import { z } from "zod";
import { deliverToThread } from "../deliver.js";
import { actorOfRequest } from "../harness-dispatch.js";
import { HttpError } from "../http-error.js";
import { BUILTIN_MCP } from "../library.js";
import { threadNotifies, type Session, type SessionManager } from "../sessions.js";
import { AGENT_INBOX_KINDS, listInbox, postInbox, questionPrompt, removeInboxEntry } from "../thread-inbox.js";

const PostBody = z.object({
  kind: z.enum([...AGENT_INBOX_KINDS, "question"]),
  text: z.string().trim().min(1).max(4000),
  replyTo: z.string().min(1).max(64).optional(),
});

/**
 * A thread's inbox (`thread-inbox.ts`): `/api/sessions/:id/inbox`.
 *
 * The `inbox` MCP server posts here through the `/hm` loopback, which stamps
 * who is writing (`x-harness-actor`). That stamp also decides what may be
 * posted: a person asks, an agent says everything else, so neither can put
 * words in the other's mouth.
 *
 * A question is also said to the agent (`deliver.ts`), so it needs a thread whose
 * agent has the server: `canAsk` on the read says whether it does.
 */
export function inboxRoutes(app: Hono, deps: { sessions: SessionManager }): void {
  const threadOf = (c: Context): Session => {
    const session = deps.sessions.get(c.req.param("id") ?? "");
    if (!session || session.deletedAt !== null) throw new HttpError("not found", 404);
    if (session.parentSessionId) throw new HttpError("a subagent has no inbox of its own — its report goes to its caller", 409);
    return session;
  };

  const linked = (session: Session) => deps.sessions.effectiveLinks(session).mcpServerIds.includes(BUILTIN_MCP.inbox.id);

  app.get("/api/sessions/:id/inbox", async (c) => {
    const session = threadOf(c);
    return c.json({ items: await listInbox(session.id), canAsk: linked(session) });
  });

  app.post("/api/sessions/:id/inbox", async (c) => {
    const session = threadOf(c);
    const parsed = PostBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const author = actorOfRequest(c);
    if (author && parsed.data.kind === "question") throw new HttpError("a question is a person's to post; use blocker for what you need from them", 400);
    if (!author && parsed.data.kind !== "question") throw new HttpError("only the thread's agent posts that kind; a person posts a question", 400);
    if (!author && !linked(session)) throw new HttpError("link the Inbox server to this thread before asking its agent", 409);
    const entry = await postInbox(session, parsed.data, { author, notify: threadNotifies(session) });
    if (entry.kind === "question") {
      /* Stored first, because the agent answers by its id; taken back when it
         could not be said, so the feed never shows a question nobody received. */
      try {
        if (!(await deliverToThread(deps.sessions, session.id, questionPrompt(entry)))) throw new Error("the thread is gone");
      } catch (err) {
        await removeInboxEntry(entry);
        throw new HttpError(`the question did not reach the agent: ${err instanceof Error ? err.message : String(err)}`, 502);
      }
    }
    return c.json({ entry }, 201);
  });
}
