import { performance } from "node:perf_hooks";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { WebSocket, WebSocketServer } from "ws";
import { loadConfig } from "./config.js";
import { HttpError } from "./http-error.js";
import { dbAvailable, isDbConnectionError, markDbDown } from "./db/index.js";

const DB_UNAVAILABLE = "database unavailable — reconnecting";
import { migrateLegacyPrompts } from "./legacy-prompts.js";
import { backfillPeakSchedules } from "./peak-schedules.js";
import { retitleBuiltinMcp } from "./library.js";
import { seedDefaultModelRoles } from "./model-roles.js";
import { seedDefaultThreadTags } from "./thread-tags.js";
import { getAgent, seedAgents } from "./registry.js";
import { seedPersonas } from "./persona-seeds.js";
import { ensureDefaultBoard } from "./boards.js";
import { SessionManager, threadNotifies, type Session } from "./sessions.js";
import { adoptAgents } from "./adopt-boot.js";
import { mark } from "./boot-timing.js";
import { durable, sandbox } from "./sandbox/index.js";
import { WorkflowEngine } from "./workflows/engine.js";
import { workflowRoutes } from "./workflows/routes.js";
import { harnessRoutes } from "./routes/harness.js";
import { inboxRoutes } from "./routes/inbox.js";
import { planRoutes } from "./routes/plan.js";
import { sqlRoutes } from "./routes/sql.js";
import { signalRoutes } from "./routes/signals.js";
import { SignalService } from "./signals/service.js";
import { agentDoorRoutes, signalsServerFor } from "./signals/agent-door.js";
import { TaskTailer } from "./tasks.js";
import { stopWatching } from "./workspace-watch.js";
import { attachTerminal, killProjectTerminals } from "./terminals.js";
import { attachBrowserViewer, shutdownBrowsers } from "./browsers.js";
import { BROWSER_CLOSE, BROWSER_SOCKET_PATH } from "./browser-protocol.js";
import { attachCdpRelay, onThreadBrowser, parseCdpRelayPath, relaySessions } from "./browser-cdp.js";
import { BROWSER_HOST_CLOSE, BROWSER_HOST_PATH, attachBrowserHost, closeBrowserHosts, recheckClaims, setClaimGate } from "./browser-hosts.js";
import { perfTests } from "./perf-tests.js";
import { serverEvents } from "./server-events.js";
import { onBoardWrite } from "./tasks-board.js";
import { getProject } from "./projects.js";
import { configureGatewayShim } from "./gateway-shim.js";
import { configureMcpShim } from "./mcp-shim.js";
import { configurePauseHooks } from "./pause-hooks.js";
import { configureOtlp } from "./model-calls/sources/otlp.js";
import { atWork, LiveCard } from "./live-card.js";
import { getPlan } from "./plan-board.js";
import { Push } from "./push.js";
import { askData, askKey, type Waiting } from "./push-ask.js";
import { addNotification } from "./notifications.js";
import { backfillSearchIndex } from "./search.js";
import { bearerToken } from "./routes/helpers.js";
import { miscRoutes } from "./routes/misc.js";
import { fimRoutes } from "./routes/fim.js";
import { aiHelperRoutes } from "./routes/ai-helpers.js";
import { bindApiApp } from "./harness-dispatch.js";
import { attachAssistantLive } from "./helpers/assistant-live.js";
import { pruneHelperSessions } from "./helpers/store.js";
import { sideModelRoutes } from "./routes/side-models.js";
import { searchProviderRoutes } from "./routes/search-providers.js";
import { transcriptionRoutes } from "./routes/transcription.js";
import { localSpeechRoutes } from "./routes/local-speech.js";
import { localSpeech } from "./local-speech.js";
import { migrateLegacyConfig } from "./search-providers.js";
import { profileRoutes } from "./routes/profiles.js";
import { spaceRoutes } from "./routes/spaces.js";
import { workspaceRoutes } from "./routes/workspace.js";
import { attachmentRoutes } from "./routes/attachments.js";
import { fileRoutes } from "./routes/files.js";
import { libraryRoutes } from "./routes/library.js";
import { sessionRoutes } from "./routes/sessions.js";
import { perfRoutes } from "./routes/perf.js";
import { prewarmRoutes } from "./routes/prewarm.js";
import { classifyRoutes } from "./routes/classify.js";
import { classifyLongCommand } from "./classify/long-command.js";
import { classifyTurnEnd } from "./classify/turn-end.js";
import { readLongCommandAdvice } from "./side-models.js";
import { taskRoutes } from "./routes/tasks.js";
import { mentionRoutes } from "./routes/mentions.js";
import { browserRoutes } from "./routes/browser.js";

mark("modules loaded");
const config = loadConfig();
// Index whatever was journaled before the FTS table existed. Once (a marker in
// search_meta), incremental, and before the server listens — so nothing is
// streaming into the journal while it walks. New events index at flush time.
await backfillSearchIndex();
mark("search index backfill");
/* Before anything can spawn: `{gatewayUrl}` in an agent's env is resolved at
   spawn from what this hands out, and a spawn that predates it would go to the
   gateway direct (correct, but without the shim's repair). */
configureGatewayShim({ port: config.port });
/* The same bargain for an MCP server that demands OAuth: the child is handed
   `/mx/<key>/<serverId>` and the token is attached here, per request. */
configureMcpShim({ port: config.port });
/* And for a runtime paused through its own hooks: they call `/ph/<key>/<id>`,
   which answers only while the thread is not paused (pause-hooks.ts). */
configurePauseHooks({ port: config.port });
/* And for Claude Code's telemetry: the `otlp` door attaches only once the
   receiver knows its port, and wipes the bodies a previous run left. */
configureOtlp({ port: config.port });
// Adds only the built-in agents this install has never been offered; a user's
// edits and deletions are left alone. See registry.seedAgents.
await seedAgents();
// Legacy saved prompts and personas become slash commands, once.
await migrateLegacyPrompts();
/* The built-in personas — roles a first message reveals, which is what the
   classifier picks from — and, once, the retirement of the first working-style
   set. Same rules as the agents: never a user's row. See persona-seeds.ts. */
{
  const { added, retired } = await seedPersonas();
  if (added || retired) mark(`personas: ${added} added, ${retired} retired`);
}
/* The published time-of-day rate cards onto models saved before `peak`
   existed, once, and only where the user has written no schedule of their own.
   See peak-schedules.ts for which families bill by the clock. */
mark(`peak schedules: ${await backfillPeakSchedules()} model(s)`);
await retitleBuiltinMcp();
/* `data/config.json`'s old `webSearch` block becomes a `custom` provider row,
   once — so an install that was searching before the backends moved into the
   database goes on searching. Idempotent, and silent with rows already there.
   See search-providers.ts. */
await migrateLegacyConfig();
/* The model-role vocabulary: the three defaults, seeded only into an install
   that has none. See model-roles.ts. */
await seedDefaultModelRoles();
/* The thread-tag vocabulary: builtins seeded per id (upsert), so an install
   that already holds custom tags still gains `deleted`/`closed`/… See
   thread-tags.ts. */
await seedDefaultThreadTags();
/* The tasks board's first board and its four columns, seeded only into an
   install that has none. This is also the boards migration: the seeded column
   ids are the exact strings pre-boards tasks hold in `tasks.status`, so those
   rows become legible without being rewritten. See boards.ensureDefaultBoard. */
await ensureDefaultBoard();
mark("seeds and migrations");
const push = new Push(config.fcm);
/** The failure's own line, or null. A push body is a sentence, so its
    whitespace is collapsed on the way into one. */
const errorLine = (error?: unknown): string | null => {
  const message =
    error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? ((error as { message: string }).message)
      : null;
  const flat = message?.replace(/\s+/g, " ").trim();
  return flat ? flat : null;
};
/** A notification body, from its parts: the thread is the "where", the message
    the user sent is the "what", and a failure's own line follows them. A long
    part is cut for the lock screen rather than left to be truncated there. */
const notifyBody = (...parts: (string | null | undefined)[]): string => {
  const one = (part: string) => {
    const flat = part.replace(/\s+/g, " ").trim();
    return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
  };
  return parts.filter((part): part is string => Boolean(part)).map(one).join(" — ");
};
/** Where it happened, each part on its own for a surface with room to set them apart (the Android app's full screen). */
const whereData = async (s: Session): Promise<Record<string, string>> => {
  const [agent, project] = await Promise.all([getAgent(s.agentId), getProject(s.projectId)]);
  return { sessionId: s.id, thread: s.title, ...(agent ? { agent: agent.name } : {}), ...(project ? { project: project.name } : {}) };
};
/** Unless it was answered while its notice was being written: nothing would take that one off a phone. */
const pushAsk = async (s: Session, ask: Waiting, title: string, event: string): Promise<void> => {
  const where = await whereData(s);
  if (!s.bridge?.pending.has(ask.requestId)) return;
  await push.send(title, s.title, { ...where, ...askData(s.id, ask), event });
};
let workflows: WorkflowEngine | null = null;
let signals: SignalService | null = null;
const sessions = new SessionManager(
  {
    /* A muted thread (explicitly, or hidden with no choice made) records
       nothing and pushes nothing; the transcript still shows the event. */
    onPermissionRequest: async (s, ask) => {
      if (!threadNotifies(s)) return;
      await addNotification("permission", s);
      pushAsk(s, ask, "Permission needed", "permissionNeeded").catch(console.error);
    },
    onElicitationRequest: async (s, ask) => {
      if (!threadNotifies(s)) return;
      await addNotification("question", s);
      pushAsk(s, ask, "The agent has a question", "questionAsked").catch(console.error);
    },
    onTurnEnd: async (s, error, promptText, reply) => {
      /* Not while the agent still has a workflow going. A native one answers its
         prompt at "launched" and works on, so a "Turn finished" here is the
         launch being announced as the end of the work — on the one surface
         (a lock screen) with nothing beside it to correct it. The run's own end
         opens a turn of its own, and that one notifies honestly. */
      if (!error && s.bridge?.background) return;
      if (!threadNotifies(s)) return;
      /* The thread is the row's title; the body is what the turn was about —
         the message the user sent, and the failure's own line when it failed.
         A notice that said only "Turn finished" told the reader nothing they
         could recognise on a lock screen. */
      const asked = promptText?.trim() ? promptText : null;
      /* A turn that closed on a question to the reader is waiting on them as
         surely as a permission is, so it is said as one: the `question` kind
         and the `questionAsked` event, which every surface already reads as
         blocking. Only a clean end is asked about, and only the decision lane
         answers (`classify/turn-end.ts`); any other outcome is the plain
         notice an unclassified turn always got. */
      if (!error && config.classifyTurnEnd !== false) {
        const verdict = await classifyTurnEnd(reply);
        if (!verdict.needsInput && verdict.failed) console.warn(`[classify] turn-end on ${s.id}: ${verdict.reason}`);
        if (verdict.needsInput) {
          await addNotification("question", s, notifyBody(verdict.line) || undefined);
          push
            .send("Needs your input", notifyBody(s.title, verdict.line), { ...(await whereData(s)), ...(verdict.line ? { detail: notifyBody(verdict.line) } : {}), event: "questionAsked" })
            .catch(console.error);
          return;
        }
      }
      const failed = errorLine(error);
      await addNotification(
        error ? "turn_failed" : "turn_finished",
        s,
        notifyBody(asked, failed) || undefined,
      );
      push
        .send(error ? "Turn failed" : "Turn finished", notifyBody(s.title, asked, failed), {
          sessionId: s.id,
          // The client reads this to decide whether the notification is one the
          // agent is BLOCKED on (lib/notification-shape).
          event: error ? "turnFailed" : "turnFinished",
        })
        .catch(console.error);
    },
    canGoToBackground: async (s, command) => {
      if (!threadNotifies(s) || !(await readLongCommandAdvice())) return false;
      const verdict = await classifyLongCommand(command);
      if (verdict.failed) console.warn(`[classify] long command on ${s.id}: ${verdict.reason}`);
      return verdict.background;
    },
    /* Said as a question, because it is one: the turn waits until the command
       ends or the reader moves it. */
    onBackgroundSuggested: async (s, label) => {
      const line = `This can go on in the background: ${label}`;
      await addNotification("question", s, line);
      push
        .send("Move a command to the background?", notifyBody(s.title, label), { sessionId: s.id, event: "questionAsked" })
        .catch(console.error);
    },
    // A thread whose process went away cannot be waiting on a workflow answer.
    // Guarded: the manager's own boot (a purge of an expired trash row) can
    // retire a thread before the engine below exists.
    onProcessGone: (s) => {
      workflows?.cancelForParent(s.id, "the thread's agent process ended");
      recheckClaims();
    },
    /* A desktop browser claim waits for agents mid-turn (browser-hosts.ts). */
    onTurnSettled: () => recheckClaims(),
  },
  config.sessionIdleMinutes,
  config.sessionJournalRetentionDays,
);
/* The events socket reads every thread's status from here. */
serverEvents.bind(sessions);
/* Every write to the board — a task, a comment, a link, a plan's todos — asks
   the connected clients to reread it. The plan reading in the composer hangs off
   the same key (`tasks`), so a plan updated from another device or by a plan_*
   tool refreshes here without anyone asking. */
onBoardWrite(() => serverEvents.invalidate({ key: "tasks" }));
/* Where each thread's agent is in a browser, for the devices that have it open now
   and those that will. */
onThreadBrowser((sessionId, browser) => sessions.setBrowser(sessionId, browser));
/* A desktop app's browser claim never moves an agent mid-turn: it waits while
   a thread with a relay on the project has a turn running (browser-hosts.ts). */
setClaimGate({
  busy: (projectId) =>
    relaySessions(projectId).filter((id) => {
      const s = sessions.get(id);
      return !!s && !s.exited && s.bridge?.promptActive === true;
    }),
});
/* No turn survives a restart, so a turn row still open at boot is one the
   old process never closed (turn-changes.ts, `closeOrphans`). */
await sessions.turnChanges.closeOrphans();
mark("turn-changes recovery");
/* The workflow engine (workflows/engine.ts). Wired both ways after construction: the
   manager hands every top-level thread the `workflow` MCP server pointed at
   the engine's loopback URL, and the engine drives the manager to run steps.
   Runs the last process left "running" are rebuilt from their journal here but
   NOT resumed (`resume: false`): a step spawns a child thread and a hosted
   agent that outlived the server must be adopted first, so
   `resumeRecovered()` runs after `adoptAgents` below. */
workflows = new WorkflowEngine(sessions, { port: config.port });
const workflowEngine = workflows;
sessions.setWorkflowRunner(workflows);
await workflows.recoverAtBoot({ resume: false });
mark("workflow recovery");
/* The signal engine (signals/): per-subject, durable, event-driven runs on its
   own tick. Started after adoption below, because its
   reconcile reads the turns adopted processes are still running. */
signals = new SignalService({ sessions });
/* A signal notice is pushed when it is loud — warn or error — and from a live
   run only: a dry run is rehearsal, and an info line is what the inbox is for.
   `path` is what the worker's tap opens (the run), since there is no thread.
   `urgent` is read by the Android app alone (Notice.java). */
signals.store.onNotified = (n, options) => {
  if (n.level !== "warn" && n.level !== "error" && !options.push) return;
  const ref = n.ref?.source === "signal" ? n.ref : null;
  if (ref?.dryRun) return;
  const title = n.title ?? "Signal";
  const where = ref?.signalName && ref.signalName !== title ? `${ref.signalName} — ` : "";
  // An ask is answered on the Asks tab; its notice alone has no buttons.
  const path = ref?.askId
    ? "/signals?tab=asks"
    : ref?.signalId
    ? `/signals/${encodeURIComponent(ref.signalId)}${ref.runId ? `/runs/${encodeURIComponent(ref.runId)}` : ""}`
    : n.ref?.source === "report"
      ? `/reports/${encodeURIComponent(n.ref.reportKey)}`
      : "/inbox";
  push.send(`${where}${title}`, n.body ?? "", { headline: title, ...(ref?.signalName ? { source: ref.signalName } : {}), event: n.level === "error" ? "signalError" : "signalWarn", path, notificationId: n.id, ...(options.fullScreen ? { urgent: "1" } : {}) }).catch(console.error);
};
/* A thread an Agent turn step spawned gets the `signals` MCP server, keyed to
   that thread: `emit_event` and `plan_job` reach only the run it belongs to. */
sessions.extraMcp = (s) => signalsServerFor(s, config.port);
/* Agent hosts that outlived the last server (DAEDALUS_SANDBOX=hosted; a no-op
   under direct). Reattached and their threads claimed now, before anything can
   spawn or sweep; the bridges are opened once we listen (below). */
await sessions.ready;
mark("session manager ready");
const adoption = await adoptAgents(sandbox, sessions);
mark(`agents adopted (${adoption.adopted})`);
// Adopted hosts have claimed their threads: the recovered workflow runs may spawn now.
workflows.resumeRecovered();
mark("workflow runs resumed");
signals.start();
mark("signals started");
/* What is at work now, for the phones that draw it (live-card.ts). It moves on
   what the events socket is told, of which only these hints can change it. */
const liveCard = new LiveCard({
  wanted: () => push.wantsLive(),
  threads: () =>
    Object.entries(sessions.threadStatuses())
      .flatMap(([id, status]) => {
        const s = atWork(status) ? sessions.get(id) : undefined;
        return s && !s.parentSessionId && s.closedAt === null && threadNotifies(s) ? [{ id, title: s.title, status, createdAt: s.createdAt }] : [];
      })
      .sort((a, b) => a.createdAt - b.createdAt),
  progress: async (id) => {
    const run = workflowEngine.liveProgress(id);
    const s = sessions.get(id);
    if (run || !s) return run;
    const { todos, progress } = await getPlan(s);
    const current = (todos.find((t) => t.status === "in_progress") ?? todos.find((t) => t.status === "pending"))?.text;
    return { name: "Step", ...progress, ...(current ? { current } : {}) };
  },
  asks: () => sessions.pendingAll().filter((p) => !p.parentSessionId).map((p) => askKey(p.sessionId, p.requestId)),
  send: (state, open) => push.sendLive(state, open),
});
serverEvents.onMoved = (hint) => {
  if (!hint || hint.key === "tasks" || hint.key === "workflowRun" || hint.key === "sessions" || hint.key === "pending") liveCard.changed();
};
// Tails background-task journals (files an agent disclosed in a tool result)
// and fans each new line out to the owning thread's peers — see tasks.ts.
const tasks = new TaskTailer((sessionId, transcriptDir, event) =>
  sessions.taskEvent(sessionId, transcriptDir, event),
);

const app = new Hono();
app.use("*", cors());

/**
 * Every route may throw — a bad spawn config, an unknown agent id, a
 * malformed request body. Hono's default is a bare 500 with the text
 * "Internal Server Error", which tells the client nothing it can show a person.
 * One handler turns all of it into the `{ error }` shape the rest of the API
 * already uses, so lib/errors on the other end has something to say.
 */
app.onError((err, c) => {
  console.error(`[${c.req.method} ${c.req.path}]`, err);
  /* The database went away under this request: say so as the same 503 the
     gate below answers while it is down, and let the next request re-check. */
  if (isDbConnectionError(err)) {
    markDbDown(err);
    return c.json({ error: DB_UNAVAILABLE }, 503);
  }
  const message = err instanceof Error ? err.message : String(err);
  /* An HttpError named its own status when it was thrown (every domain module's
     refusal class extends it — see http-error.ts); a JSON body that would not
     parse is a SyntaxError and the client's fault. Everything else really is a
     500. */
  const status =
    err instanceof HttpError ? (err.status as ContentfulStatusCode) : err instanceof SyntaxError ? 400 : 500;
  return c.json({ error: message || "internal error" }, status);
});

app.notFound((c) => c.json({ error: `no such endpoint: ${c.req.method} ${c.req.path}` }, 404));

app.use("/api/*", async (c, next) => {
  if (c.req.path === "/api/health") return next();
  const token = bearerToken(c.req.header("authorization"), c.req.query("token"));
  if (token !== config.token) return c.json({ error: "unauthorized" }, 401);
  return next();
});

/* While the database is unreachable every /api route answers at once with a
   503 rather than each one waiting out the pool's connect timeout; the check
   is also what notices it is back (db/index.ts `dbAvailable`). */
app.use("/api/*", async (c, next) => {
  if (c.req.path === "/api/health" || (await dbAvailable())) return next();
  return c.json({ error: DB_UNAVAILABLE }, 503);
});

/**
 * The journal read, compressed.
 *
 * A transcript is opened over HTTP now (`GET /api/sessions/:id/replay`), and
 * that document is the most compressible thing this server sends: the same
 * envelope keys over and over, one per streamed delta — which is the same
 * observation `perMessageDeflate` on the WebSocket below was already made for,
 * on the same bytes, before the read moved off the socket and left its
 * compression behind. Measured on this install's largest thread the body goes
 * from 17.9MB to 788KB, and on a phone that is the whole of the wait.
 *
 * Scoped to this path rather than `/api/*`: everything else here is a
 * small JSON object where a compression pass is a cost with nothing to show
 * for it, and the streaming routes (the terminal, the watch streams) must not
 * have a codec sitting between a line and the reader.
 */
app.use("/api/sessions/:id/replay", compress());
app.use("/api/sessions/:id/earlier", compress());

/* The routes, by domain (src/routes/). Registered after the middleware so
   everything under /api is behind the token; /api/health exempts itself above,
   and /gw/* + /mx/* + /wf/* + /hm/* + /sx/* + /cdp/* + /sg/* are outside /api with the key-in-path
   rule — as is /oauth/mcp/callback, which is unauthenticated by necessity
   (an authorization server redirects a browser there and no bearer survives
   that hop; its `state` is the credential instead, see routes/library.ts). The
   backup route additionally refuses `?token=` — see routes/misc.ts. */
miscRoutes(app, { config, sessions, push, liveCard });
fimRoutes(app);
aiHelperRoutes(app);
bindApiApp(app);
void pruneHelperSessions().catch((err) => console.error("[helpers] boot prune failed", err));
sideModelRoutes(app);
profileRoutes(app, { sessions });
  spaceRoutes(app);
  workspaceRoutes(app);
attachmentRoutes(app);
fileRoutes(app);
libraryRoutes(app, { sessions });
sessionRoutes(app, { sessions });
prewarmRoutes(app, { sessions });
perfRoutes(app, { perf: perfTests });
classifyRoutes(app, { sessions });
searchProviderRoutes(app);
transcriptionRoutes(app);
localSpeechRoutes(app);
taskRoutes(app, { sessions, tasks });
planRoutes(app, { sessions });
inboxRoutes(app, { sessions });
mentionRoutes(app, { sessions });
workflowRoutes(app, { engine: workflows, sessions });
harnessRoutes(app, { runner: workflows });
sqlRoutes(app);
signalRoutes(app, { service: signals });
agentDoorRoutes(app, { service: signals });
browserRoutes(app, { runner: workflows });

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`daedalus server on http://${info.address}:${info.port}`);
  console.log(`token: ${config.token}`);
  mark("listening");
  void adoption.bind().then(() => mark("threads bound"));
});

/**
 * Compression, with a threshold — because the two things this socket carries
 * are not the same payload.
 *
 * A replay frame is up to `REPLAY_CHUNK_BYTES` of ACP JSON: the same envelope
 * keys over and over, terminal output, both sides of a diff. It compresses
 * five to ten times over, and a long thread's replay is all of it — so this
 * matters most on the one connection that feels it, a phone behind
 * `pnpm dev:tunnel`. A live `update`, on the other hand, is a few hundred bytes
 * of streamed text arriving thousands of times a turn, where a deflate call per
 * message costs more than the bytes it saves.
 *
 * Hence `threshold`: below it a message goes out uncompressed, so the streaming
 * path is untouched and only the frames pay. The rest is ws's own advice about
 * per-connection zlib memory — a modest level and window, and a cap on how many
 * sockets may be compressing at once, since this process also owns every agent
 * child and must not spend a turn's latency deflating another thread's archive.
 */
const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: {
    threshold: 8 * 1024,
    concurrencyLimit: 10,
    zlibDeflateOptions: { level: 3, memLevel: 7 },
    // Both ends keep a sliding window per socket otherwise; this is a long-lived
    // connection per open thread, and the frames are self-similar enough that
    // the context buys little next to what it holds.
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
  },
});

/** The `/cdp` relay's sockets: loopback only, frames passed through verbatim,
    so no deflate (a trace or screenshot frame would cost CPU for nothing). */
const cdpWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });

/** Sockets that carry sound (`helpers/assistant-live.ts`): small frames many times
    a second that a deflate call would only make late. */
const liveWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 });

/**
 * Liveness, because nothing else pings — `ws` does not do it on its own, and a
 * socket that dies WITHOUT a close frame (a suspended laptop, a NAT idle
 * timeout, a quick tunnel dropping) stays `OPEN` on both ends forever. The
 * browser never hears a `close`, so its reconnect ladder never starts and the
 * thread merely goes quiet — the one failure the give-up message in
 * `actions.ts` cannot describe, because it never fires.
 *
 * It is also what keeps `peers.size` honest, which is load-bearing elsewhere:
 * the server pushes a notification only while a thread has no peer attached,
 * so one zombie peer silently suppresses every push to the phone.
 */
const WS_HEARTBEAT_MS = 30_000;
/** Sockets that have answered since the last round. A WeakSet rather than a
    field on the socket, so nothing is left to clean up when one is dropped. */
const wsAlive = new WeakSet<WebSocket>();
/** Called for every socket this server owns — thread and terminal alike. The
    browser answers a ping frame itself, so this buys the client nothing to
    implement; the client's own watchdog covers the other direction. */
function trackLiveness(ws: WebSocket): void {
  wsAlive.add(ws);
  ws.on("pong", () => wsAlive.add(ws));
}
const heartbeat = setInterval(() => {
  for (const ws of [...wss.clients, ...liveWss.clients]) {
    /* Missed a whole round: `terminate()` and not `close()`, since a half-open
       socket will not answer the closing handshake either — it would sit in
       CLOSING until the OS gave up, still counted as a peer. */
    if (!wsAlive.has(ws)) {
      ws.terminate();
      continue;
    }
    wsAlive.delete(ws);
    ws.ping();
  }
}, WS_HEARTBEAT_MS);
// Nothing about a heartbeat should hold the process open on its own.
heartbeat.unref();
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  /* The `/cdp` relay (browser-cdp.ts) is outside the bearer check, like `/hm`
     and `/bm`: the loopback key in the path is the credential, and the session
     id names the only thread the connection drives for. */
  const relayPath = parseCdpRelayPath(url.pathname);
  if (relayPath) {
    const caller = workflowEngine.resolveCaller(relayPath.key, relayPath.sessionId);
    if (!caller) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    cdpWss.handleUpgrade(req, socket, head, (ws) => {
      attachCdpRelay(
        ws,
        { projectId: caller.projectId, sessionId: caller.id, parentId: caller.parentSessionId },
        {
          isPaused: (sessionId) => sessions.get(sessionId)?.bridge?.paused === true,
          announce: (sessionId, projectId, tabId) => sessions.browserActivity(sessionId, projectId, tabId),
          awaitHost: (sessionId) => sessions.hasBrowserHost(sessionId) || serverEvents.hasBrowserHost,
        },
      );
    });
    return;
  }
  if (
    url.pathname !== "/ws" &&
    url.pathname !== "/terminal" &&
    url.pathname !== "/events" &&
    url.pathname !== "/assistant-live" &&
    url.pathname !== BROWSER_SOCKET_PATH &&
    url.pathname !== BROWSER_HOST_PATH
  ) {
    // Destroying the socket leaves the browser with a bare "connection failed".
    // An HTTP response at least names the problem in the network panel.
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return;
  }
  if (url.searchParams.get("token") !== config.token) {
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return;
  }
  if (url.pathname === "/assistant-live") {
    liveWss.handleUpgrade(req, socket, head, (ws) => {
      trackLiveness(ws);
      attachAssistantLive(ws);
    });
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    trackLiveness(ws);
    /* The server-wide events socket (server-events.ts): a subscriber to the
       whole server, never a peer of any thread — a peer would silence push. */
    if (url.pathname === "/events") {
      serverEvents.attach(ws, { browserHost: url.searchParams.get("browserHost") === "1" });
      perfTests.attach(ws, url.searchParams, req.headers["user-agent"] ?? null);
      return;
    }
    // The refusal reason rides the close frame — the client shows it verbatim
    // rather than guessing from the code.
    if (url.pathname === "/terminal") {
      const refused = attachTerminal(
        url.searchParams.get("terminalId") ?? "",
        url.searchParams.get("projectId") ?? "",
        ws,
      );
      if (refused) ws.close(4004, refused);
      return;
    }
    /* A desktop app offering its native browser for a project (browser-hosts.ts).
       Bearer-authenticated like the panel's own socket: whoever holds the
       token can already open that project's browser. */
    if (url.pathname === BROWSER_HOST_PATH) {
      const projectId = url.searchParams.get("projectId") ?? "";
      void getProject(projectId).then(
        (project) => {
          if (!project) ws.close(BROWSER_HOST_CLOSE.notFound, "no such project");
          else attachBrowserHost(projectId, ws);
        },
        (error: unknown) => {
          console.error(`[browser-host] attach failed for project ${projectId}:`, error);
          if (ws.readyState === WebSocket.OPEN) ws.close(1011, "Browser host attach failed; see server logs");
        },
      );
      return;
    }
    if (url.pathname === BROWSER_SOCKET_PATH) {
      const projectId = url.searchParams.get("projectId") ?? "";
      const sessionId = url.searchParams.get("sessionId") || null;
      void getProject(projectId).then(
        (project) => {
          if (!project) {
            ws.close(BROWSER_CLOSE.notFound, "no such project");
            return;
          }
          return attachBrowserViewer(projectId, sessionId, ws);
        },
        (error: unknown) => {
          console.error(`[browser] attach failed for project ${projectId}:`, error);
          if (ws.readyState === WebSocket.OPEN) ws.close(1011, "Browser attach failed; see server logs");
        },
      );
      return;
    }
    const sessionId = url.searchParams.get("sessionId") ?? "";
    const cursor = Number(url.searchParams.get("cursor") ?? 0) || 0;
    // Opt-in, because an older client would drop a `replay` frame it does not
    // know — and with it the `caught_up` inside, so the thread would hang
    // half-connected forever rather than merely render slowly.
    const batch = url.searchParams.get("batch") === "1";
    void sessions.attach(sessionId, ws, cursor, batch, url.searchParams.get("window") === "1", url.searchParams.get("browserHost") === "1").then(
      (refused) => {
        if (refused) ws.close(4004, refused);
      },
      (error: unknown) => {
        console.error(`[ws] attach failed for thread ${sessionId}:`, error);
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1011, "Thread attach failed; see server logs");
        }
      },
    );
  });
});

/**
 * One exit path for signals and fatal errors. The order matters: the watchers,
 * terminals and signals stop first, then the SessionManager retires
 * every live agent child (or, over a durable sandbox, detaches them and keeps
 * their adopt state for the next server) and flushes the journal rows still buffered for the
 * next tick — a bare `process.exit()` orphaned the children and dropped that
 * tick. The bounded drain afterwards is what lets the SIGTERM→SIGKILL
 * escalation timers in terminals actually fire before the process goes.
 */
const SHUTDOWN_DRAIN_MS = 2_000;
const DURABLE_SETTLE_MS = 150;
let shuttingDown = false;
async function shutdown(code: number): Promise<never> {
  if (shuttingDown) return new Promise<never>(() => {}); // first caller owns the exit
  shuttingDown = true;
  const shutdownStart = performance.now();
  const lap = (label: string) => console.log(`[shutdown] +${Math.round(performance.now() - shutdownStart)}ms ${label}`);
  lap("signal received");
  try {
    /* Before `stopWatching`, so the closers it fires cannot race a resubscribe:
       `stop()` is what tells the git watcher to stay down. Runs are not
       finished: leases expire and the next boot recovers them. */
    signals?.stop();
    stopWatching();
    killProjectTerminals();
    closeBrowserHosts();
    // Started here, awaited after the sessions: Chrome's graceful close is
    // what writes tabs.json, and it runs beside the agents' retirement.
    const browsersClosed = shutdownBrowsers();
    const speechStopped = localSpeech.shutdown();
    clearInterval(heartbeat);
    // The card stays as it is: a restart is over before the phone drops it.
    liveCard.stop();
    workflows?.shutdown();
    await sessions.shutdown();
    lap("sessions shut down");
    await browsersClosed;
    lap("browsers closed");
    await speechStopped;
    lap("local speech stopped");
  } catch (error) {
    console.error("[shutdown]", error);
  }
  /* The fixed wait is for direct children: `AcpConnection.kill` escalates SIGTERM
     to SIGKILL on a timer that has to fire before the process goes. Over a durable
     sandbox nothing is waiting on one — the agents are not ours to kill, the hosts
     keep them — and every second here is a second every client spends reconnecting
     to a server that is not there. The short beat lets the pty kills and the
     sockets' close frames leave the process. */
  await new Promise((resolve) => setTimeout(resolve, durable ? DURABLE_SETTLE_MS : SHUTDOWN_DRAIN_MS));
  lap("exiting");
  process.exit(code);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void shutdown(0));
}
// A rejected promise nowhere near a request handler still kills the process by
// default. Log it and keep serving — every session lives in this one process.
process.on("unhandledRejection", (reason) => console.error("[unhandled rejection]", reason));
// A thrown exception is different: the process state is no longer trustworthy.
// Take the orderly exit — retire the children, flush the journal — and let pm2
// restart us; sessions are revivable by design.
process.on("uncaughtException", (error) => {
  console.error("[uncaught exception]", error);
  void shutdown(1);
});
