/*
 * A helper turn in flight. Turns run in this process, detached from the
 * request that started them: every UI chunk is buffered on the run, so a
 * reload (or a second tab) re-reads the turn from its first chunk and then
 * follows it live (`GET .../stream`), the way mawared's `turnRuns` does.
 * `helper_sessions.active_run_id` is what tells a client there is one.
 *
 * The reply is written once the model is done; a cancelled or failed turn
 * writes no assistant row, so the history never holds half an answer. A
 * finished run is kept a minute so a client that reconnects just after the
 * end still reads the whole thing, then it is dropped.
 */
import { generateId } from "ai";
import { streamHelperTurn, type ApprovalRequest, type ClientCallRequest, type ClientCallResult, type UIMessage, type UIMessageChunk } from "../ai.js";
import { HttpError } from "../http-error.js";
import { appendHelperMessage, clearActiveRun, getHelperSession, loadHelperMessages, setActiveRun, type HelperSessionRow } from "./store.js";
import type { HelperContext, HelperDef, HelperTarget } from "./types.js";

const KEEP_FINISHED_MS = 60_000;
/* How long a call waits for a person before it is declined. Under the engine's
   per-step timeout (`ai.ts` STEP_TIMEOUT_MS), which the wait counts against. */
const APPROVAL_WAIT_MS = 90_000;
/* The app answers a client tool in milliseconds; this is for a tab gone away. */
const CLIENT_WAIT_MS = 30_000;
const MAX_BUFFERED_CHUNKS = 20_000;

export type RunStatus = "running" | "completed" | "failed" | "cancelled";

export type HelperRunResult = { status: Exclude<RunStatus, "running">; text: string; object: unknown; error: string | null; usage: { inputTokens: number; outputTokens: number } };

class HelperRun {
  readonly id = generateId();
  readonly abort = new AbortController();
  status: RunStatus = "running";
  private readonly chunks: UIMessageChunk[] = [];
  private readonly listeners = new Set<(chunk: UIMessageChunk | null) => void>();
  readonly done: Promise<HelperRunResult>;
  private settle!: (r: HelperRunResult) => void;
  readonly sessionId: string;
  /** Calls waiting on the client — a person's approval (`approve:<id>`) or the
      app's answer to a client-side tool (`client:<id>`) — by key. */
  private readonly waits = new Map<string, (value: unknown) => void>();

  constructor(sessionId: string) {
    this.sessionId = sessionId;
    this.done = new Promise((resolve) => (this.settle = resolve));
  }

  push(chunk: UIMessageChunk): void {
    if (this.chunks.length < MAX_BUFFERED_CHUNKS) this.chunks.push(chunk);
    for (const l of this.listeners) l(chunk);
  }

  finish(result: HelperRunResult): void {
    this.status = result.status;
    for (const l of this.listeners) l(null);
    this.listeners.clear();
    this.settle(result);
  }

  /**
   * Ask a person about a call. The question goes out as a transient
   * `data-approval` part keyed by the call — buffered like every chunk, so a
   * reload or a second tab draws it — and so does the outcome. Resolves false
   * on a timeout or a cancelled turn: an unanswered destructive call never runs.
   */
  ask(request: ApprovalRequest): Promise<boolean> {
    const part = (state: "pending" | "approved" | "denied") =>
      this.push({
        type: "data-approval",
        id: request.toolCallId,
        data: { toolCallId: request.toolCallId, toolName: request.toolName, input: request.input, title: request.title, state },
        transient: true,
      } as UIMessageChunk);
    part("pending");
    return this.wait(`approve:${request.toolCallId}`, APPROVAL_WAIT_MS, false, (approved) => part(approved ? "approved" : "denied"));
  }

  /**
   * Ask the app to run a client-side tool (`HelperTool.execute`'s `callClient`):
   * the request goes out as a transient `data-client-call` part and the turn
   * waits for `POST …/tool-result`. No answer in time, or a cancelled turn, is
   * an error the model reads — the call never silently succeeds.
   */
  callClient(request: ClientCallRequest): Promise<ClientCallResult> {
    const part = (state: "pending" | "done") =>
      this.push({
        type: "data-client-call",
        id: request.toolCallId,
        data: { toolCallId: request.toolCallId, toolName: request.toolName, request: request.request, state },
        transient: true,
      } as UIMessageChunk);
    part("pending");
    return this.wait<ClientCallResult>(
      `client:${request.toolCallId}`,
      CLIENT_WAIT_MS,
      { ok: false, error: "the app did not answer (closed, or no longer listening)" },
      () => part("done"),
    );
  }

  /** Park until `settle(key, value)`, the timeout, or a cancelled turn (both answer `fallback`). */
  private wait<T>(key: string, ms: number, fallback: T, settled: (value: T) => void): Promise<T> {
    return new Promise<T>((resolve) => {
      const done = (value: unknown) => {
        if (!this.waits.delete(key)) return;
        clearTimeout(timer);
        this.abort.signal.removeEventListener("abort", onAbort);
        settled(value as T);
        resolve(value as T);
      };
      const onAbort = () => done(fallback);
      const timer = setTimeout(() => done(fallback), ms);
      this.waits.set(key, done);
      this.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private release(key: string, value: unknown): boolean {
    const done = this.waits.get(key);
    if (!done) return false;
    done(value);
    return true;
  }

  /** A person's answer. False when nothing waits on that call (answered, timed out, gone). */
  answer(toolCallId: string, approved: boolean): boolean {
    return this.release(`approve:${toolCallId}`, approved);
  }

  /** The app's answer to a client call. False when nothing waits on it. */
  respond(toolCallId: string, result: ClientCallResult): boolean {
    return this.release(`client:${toolCallId}`, result);
  }

  /** Every chunk so far, then live ones until the turn ends. */
  readable(): ReadableStream<UIMessageChunk> {
    let unsubscribe = () => {};
    return new ReadableStream<UIMessageChunk>({
      start: (controller) => {
        for (const c of this.chunks) controller.enqueue(c);
        if (this.status !== "running") return controller.close();
        const l = (chunk: UIMessageChunk | null) => {
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        };
        this.listeners.add(l);
        unsubscribe = () => this.listeners.delete(l);
      },
      cancel: () => unsubscribe(),
    });
  }
}

const runs = new Map<string, HelperRun>();
const bySession = new Map<string, HelperRun>();

export function runFor(sessionId: string): HelperRun | undefined {
  const run = bySession.get(sessionId);
  return run && run.status === "running" ? run : undefined;
}

/** The run a client asks to resume: the session's current one, or a just-finished one it can still read whole. */
export function resumable(sessionId: string): HelperRun | undefined {
  return bySession.get(sessionId);
}

/** Answer a call waiting for approval on the session's running turn. */
export function answerApproval(sessionId: string, toolCallId: string, approved: boolean): boolean {
  return runFor(sessionId)?.answer(toolCallId, approved) ?? false;
}

/** Answer a client call waiting on the session's running turn. */
export function respondClientCall(sessionId: string, toolCallId: string, result: ClientCallResult): boolean {
  return runFor(sessionId)?.respond(toolCallId, result) ?? false;
}

export function cancelRun(sessionId: string): boolean {
  const run = runFor(sessionId);
  if (!run) return false;
  run.abort.abort();
  return true;
}

function textOf(message: UIMessage | undefined): string {
  return (message?.parts ?? [])
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("")
    .trim();
}

/**
 * Save the user message and start a turn on it. Refuses (409) while the
 * conversation already has a turn running: a second one would race the first
 * for the history it reads.
 */
export async function startHelperTurn(args: {
  def: HelperDef<never>;
  session: HelperSessionRow;
  target: HelperTarget;
  ctx: HelperContext;
  message: UIMessage;
}): Promise<HelperRun> {
  const { def, session, target, ctx } = args;
  if (runFor(session.id)) throw new HttpError("this conversation already has a turn running", 409);
  await appendHelperMessage(session.id, args.message);
  const run = new HelperRun(session.id);
  runs.set(run.id, run);
  bySession.set(session.id, run);
  await setActiveRun(session.id, run.id, { profileId: target.profile.id, model: target.model });
  const overrides = session.overrides ?? {};
  void execute(run, { ...def, ...(overrides.system ? { system: overrides.system } : {}), ...(overrides.output ? { output: overrides.output } : {}) }, target, ctx);
  return run;
}

async function execute(run: HelperRun, def: HelperDef<never>, target: HelperTarget, ctx: HelperContext): Promise<void> {
  const empty = { inputTokens: 0, outputTokens: 0 };
  let result: HelperRunResult;
  try {
    const [history, system, tools] = await Promise.all([
      loadHelperMessages(run.sessionId),
      typeof def.system === "function" ? def.system(ctx) : def.system,
      def.tools ? def.tools(ctx) : undefined,
    ]);
    const end = await streamHelperTurn(
      {
        profile: target.profile,
        model: target.model,
        system,
        messages: history,
        tools,
        output: def.output,
        maxSteps: def.maxSteps ?? (tools && Object.keys(tools).length ? 40 : 1),
        maxOutputTokens: def.maxOutputTokens,
        signal: run.abort.signal,
        label: def.label,
        messageId: generateId(),
        approve: (request) => run.ask(request),
        callClient: (request) => run.callClient(request),
      },
      (chunk) => run.push(chunk),
    );
    if (end.status === "completed") {
      if (end.message.parts.length > 0) await appendHelperMessage(run.sessionId, end.message);
      result = { status: "completed", text: textOf(end.message), object: end.object, error: null, usage: end.usage };
    } else if (end.status === "aborted") {
      result = { status: "cancelled", text: "", object: null, error: "cancelled", usage: empty };
    } else {
      result = { status: "failed", text: "", object: null, error: end.error, usage: empty };
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    // Tell a streaming client the turn failed instead of leaving its stream open.
    run.push({ type: "error", errorText: text });
    result = { status: "failed", text: "", object: null, error: text, usage: empty };
  }
  await clearActiveRun(run.sessionId, run.id).catch((err) => console.error("[helpers] could not clear the active run", err));
  run.finish(result);
  setTimeout(() => {
    runs.delete(run.id);
    if (bySession.get(run.sessionId) === run) bySession.delete(run.sessionId);
  }, KEEP_FINISHED_MS).unref();
}

/** The session, or a 404 the route can throw. */
export async function requireSession(id: string): Promise<HelperSessionRow> {
  const session = await getHelperSession(id);
  if (!session) throw new HttpError("helper conversation not found", 404);
  return session;
}
