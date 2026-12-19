/*
 * Live answers for a walked simulation. A walk stops at a step's outside
 * effect with the exact request the step made (DriveQuestion.request); "Run
 * for real" hands that request to the server's own adapters (the MCP tool,
 * HTTP, the decision lane, the AI step's model, an agent turn in a real
 * thread) and shapes what comes back as the answer the simulator takes for
 * that effect (DriveAnswer.value). The answer is then the tester's to edit,
 * and the walk replays with it like any other: the real effect runs once,
 * never on a replay.
 *
 * Jobs, because an agent turn takes minutes: start one, read it until it is
 * done. Kept in memory for an hour after they end; a restart loses them.
 * An agent turn runs as a dry run (the signal's dry-run policy, a thread of
 * its own) whenever it can; a step that continues an existing thread cannot
 * be dry, and runs only when the caller says `allowWrites`.
 */
import { randomBytes } from "node:crypto";
import type { AgentTurnCompleted, CapabilityCaller, StartAgentTurnInput, StartAgentTurnResult } from "./capabilities.js";
import { parseToolResult } from "./nodes/integration.js";
import type { RuntimeAdapters } from "./runtime.js";

export const LIVE_KINDS = ["tool", "http", "classify", "ai", "reply"] as const;
export type LiveKind = (typeof LIVE_KINDS)[number];

export type LiveDeps = {
  callTool: RuntimeAdapters["callTool"];
  generate: RuntimeAdapters["generate"];
  classify: RuntimeAdapters["classify"];
  http: RuntimeAdapters["http"];
  /**
   * Start an agent turn in a real thread; `onCompleted` gets its
   * `turn.completed` payload. Absent: this server runs no agent threads.
   */
  startTurn?: (input: StartAgentTurnInput, caller: CapabilityCaller, onCompleted: (done: AgentTurnCompleted) => void) => Promise<StartAgentTurnResult>;
  now?: () => number;
  /** An agent turn with no result after this long fails (default 30 minutes). */
  timeoutMs?: number;
};

export type LiveJob = {
  id: string;
  kind: LiveKind;
  status: "running" | "done" | "failed" | "cancelled";
  startedAt: number;
  endedAt: number | null;
  /** The answer for the effect, shaped as the simulator takes it for this kind (DriveAnswer.value). */
  value?: unknown;
  error?: string;
  /** Where it is or what it did, in words ("Agent turn t_... in thread s_... (dry run)"). */
  detail: string | null;
};

/** Whose job it is (the signal the walk is of), and whether an effect that cannot run dry may write. */
export type LiveStart = { signalId: string; allowWrites?: boolean };

const KEEP_MS = 60 * 60_000;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export class LiveRuns {
  private readonly deps: LiveDeps;
  private readonly jobs = new Map<string, { job: LiveJob; signalId: string }>();

  constructor(deps: LiveDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Start running one effect for real; read it with get(). */
  start(kind: LiveKind, request: unknown, opts: LiveStart): LiveJob {
    this.prune();
    const job: LiveJob = { id: `sml_${randomBytes(9).toString("base64url")}`, kind, status: "running", startedAt: this.now(), endedAt: null, detail: null };
    this.jobs.set(job.id, { job, signalId: opts.signalId });
    void this.execute(job, request, opts).then(
      (value) => this.finish(job, { status: "done", value }),
      (err: unknown) => this.finish(job, { status: "failed", error: err instanceof Error ? err.message : String(err) }),
    );
    return { ...job };
  }

  /** A job of this signal, or null (unknown, of another signal, or ended over an hour ago). */
  get(id: string, signalId: string): LiveJob | null {
    this.prune();
    const held = this.jobs.get(id);
    return held && held.signalId === signalId ? { ...held.job } : null;
  }

  /** Stop waiting for a job. What it started (an agent turn under way, a tool call sent) is not undone. */
  cancel(id: string, signalId: string): LiveJob | null {
    const held = this.jobs.get(id);
    if (!held || held.signalId !== signalId) return null;
    if (held.job.status === "running") Object.assign(held.job, { status: "cancelled", endedAt: this.now() });
    return { ...held.job };
  }

  private finish(job: LiveJob, end: Pick<LiveJob, "status" | "value" | "error">): void {
    // A cancelled job keeps its state: the tester moved on.
    if (job.status !== "running") return;
    Object.assign(job, end, { endedAt: this.now() });
  }

  private prune(): void {
    const cutoff = this.now() - KEEP_MS;
    for (const [id, held] of this.jobs) if (held.job.endedAt !== null && held.job.endedAt < cutoff) this.jobs.delete(id);
  }

  private async execute(job: LiveJob, request: unknown, opts: LiveStart): Promise<unknown> {
    if (!isRecord(request)) throw new Error("The request to run is not an object");
    // A run of its own name: nothing the effect records (an AI step's conversation, a thread row) lands on a real run.
    const caller: CapabilityCaller = { signalId: opts.signalId, instanceId: `simlive_${job.id}`, nodeId: typeof request.nodeId === "string" ? request.nodeId : null };
    const deps = this.deps;
    switch (job.kind) {
      case "tool": {
        const { server, tool, args } = request;
        if (typeof server !== "string" || typeof tool !== "string") throw new Error("A tool request needs { server, tool, args }");
        job.detail = `${server}.${tool}`;
        // A tool may write; nothing says which, so it runs only when the caller says so.
        if (!opts.allowWrites) throw new Error("A tool call may change real data: send allowWrites: true to run it for real");
        return parseToolResult(await deps.callTool(server, tool, isRecord(args) ? args : {}, caller));
      }
      case "http": {
        if (typeof request.url !== "string" || typeof request.method !== "string") throw new Error("An HTTP request needs { method, url }");
        job.detail = `${request.method} ${request.url}`;
        if (request.method.toUpperCase() !== "GET" && !opts.allowWrites) throw new Error(`A ${request.method} request may change real data: send allowWrites: true to run it for real`);
        const res = await deps.http(request as Parameters<LiveDeps["http"]>[0], caller);
        return { status: res.status, body: res.body };
      }
      case "classify": {
        if (!Array.isArray(request.questions)) throw new Error("A classify request needs { state, questions }");
        // The simulator takes full answer objects by question id as they are.
        const res = await deps.classify(request as Parameters<LiveDeps["classify"]>[0], caller);
        job.detail = `Classified by ${res.model}`;
        return res.answers;
      }
      case "ai": {
        if (typeof request.prompt !== "string") throw new Error("An AI request needs { prompt }");
        const res = await deps.generate(request as Parameters<LiveDeps["generate"]>[0], caller);
        return res.object ?? res.text;
      }
      case "reply":
        return this.reply(job, request as unknown as StartAgentTurnInput, caller, opts);
    }
  }

  private async reply(job: LiveJob, turn: StartAgentTurnInput, caller: CapabilityCaller, opts: LiveStart): Promise<unknown> {
    if (typeof turn.prompt !== "string" || !turn.thread) throw new Error("A reply request is the step's agent turn: { thread, prompt, ... }");
    if (!this.deps.startTurn) throw new Error("This server runs no agent threads: an agent turn cannot run for real here");
    // A dry run never writes into an existing thread (threads.ts), so a step that continues one cannot be dry.
    const dry = turn.thread !== "session";
    if (!dry && !opts.allowWrites) {
      job.detail = `Cannot run dry: the step continues the existing thread ${turn.sessionId ?? "(none named)"}, and a dry run does not write into one.`;
      throw new Error("This agent turn cannot run as a dry run (it continues an existing thread): send allowWrites: true to run it in that thread for real");
    }
    const startedAt = this.now();
    let done: (payload: AgentTurnCompleted) => void = () => {};
    const completed = new Promise<AgentTurnCompleted>((resolve) => (done = resolve));
    const started = await this.deps.startTurn({ ...turn, instanceId: caller.instanceId, dryRun: dry, simulation: true }, caller, (payload) => done(payload));
    if ("skipped" in started) return { skipped: started.skipped };
    job.detail = dry
      ? `Agent turn ${started.turnId} in thread ${started.sessionId} (dry run: a thread of its own, the signal's dry-run policy)`
      : `Agent turn ${started.turnId} in the existing thread ${started.sessionId} (not dry: it writes into that thread)`;
    const payload = await this.within(completed, "The agent did not reply");
    const durationSeconds = Math.max(1, Math.round((this.now() - startedAt) / 1000));
    if (payload.status !== "completed") return { status: payload.status, ...(payload.error ? { error: payload.error } : {}), durationSeconds };
    return { text: payload.text, ...(payload.object !== undefined ? { object: payload.object } : {}), durationSeconds };
  }

  private within<T>(promise: Promise<T>, what: string): Promise<T> {
    const ms = this.deps.timeoutMs ?? 30 * 60_000;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} within ${Math.max(1, Math.round(ms / 60_000))} minutes`)), ms);
      timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }
}
