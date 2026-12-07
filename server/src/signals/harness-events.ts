/*
 * The harness's own events, raised into the signal engine (phase 4).
 *
 * | thread.turn_ended          | a top-level thread's turn settled            | thread:<id>  |
 * | thread.created / .trashed  | the manager's create / trash                 | thread:<id>  |
 * | pending.asked              | a permission or question parked for the user | thread:<id>  |
 * | board.task_created / moved | tasks-board.ts                               | task:<id>    |
 * | git.head_moved             | a watched project's HEAD moved               | project:<id> |
 *
 * All are owner `system` and broadcast; they carry ids, stop reasons and usage, never transcript content.
 * A thread a signal spawned is a thread like any other: its turns are emitted
 * too, which is what lets one signal react to another's agent work.
 *
 * `git.head_moved` is git-watch.ts: it watches only the projects some runnable
 * signal's active version triggers on it for, so an install with no such
 * signal holds no watch handles.
 */
import { eq } from "drizzle-orm";
import { db, signals as signalsTable } from "../db/index.js";
import { onBoardChange, type BoardChange } from "../tasks-board.js";
import type { HarnessThreadEvent, SessionManager } from "../sessions.js";
import { GitWatch } from "./git-watch.js";
import type { SignalRuntime } from "./runtime.js";
import type { SignalStore } from "./store.js";
import type { EngineEvent } from "./types.js";

function threadPayload(e: HarnessThreadEvent) {
  const s = e.session;
  return { sessionId: s.id, projectId: s.projectId, title: s.title, agentId: s.agentId, at: new Date().toISOString() };
}

function toEvent(e: HarnessThreadEvent): EngineEvent {
  const subject = { type: "thread", id: e.session.id };
  switch (e.kind) {
    case "turn_ended":
      return {
        name: "thread.turn_ended",
        subject,
        key: e.turnId,
        payload: {
          ...threadPayload(e),
          turnId: e.turnId,
          stopReason: e.error ? "error" : e.interrupted ? "cancelled" : "end_turn",
          error: e.error,
          tokens: e.tokens,
        },
      };
    case "created":
      return { name: "thread.created", subject, payload: threadPayload(e) };
    case "trashed":
      return { name: "thread.trashed", subject, payload: threadPayload(e) };
    case "pending":
      return { name: "pending.asked", subject, key: e.requestId, payload: { ...threadPayload(e), kind: e.request === "permission" ? "permission" : "question", requestId: e.requestId } };
  }
}

function boardEvent(change: BoardChange): EngineEvent {
  const t = change.task;
  const base = { taskId: t.id, boardId: t.boardId, title: t.title, statusId: t.statusId, priority: t.priority, at: new Date().toISOString() };
  return change.kind === "created"
    ? { name: "board.task_created", subject: { type: "task", id: t.id }, payload: base }
    : { name: "board.task_moved", subject: { type: "task", id: t.id }, payload: { ...base, from: change.fromStatusId } };
}

export class SignalHarnessEvents {
  private readonly runtime: SignalRuntime;
  private readonly store: SignalStore;
  private readonly sessions: SessionManager;
  private readonly onChange: () => void;
  private readonly git: GitWatch;
  private stopped = false;

  constructor(deps: { runtime: SignalRuntime; store: SignalStore; sessions: SessionManager; onChange: () => void }) {
    this.runtime = deps.runtime;
    this.store = deps.store;
    this.sessions = deps.sessions;
    this.onChange = deps.onChange;
    this.git = new GitWatch({ wanted: () => this.wantedProjects(), raise: (event) => this.raise(event, "git") });
  }

  start(): void {
    this.stopped = false;
    this.sessions.harnessEvent = (e) => this.raise(toEvent(e), e.kind === "turn_ended" ? "thread.turn_ended" : `thread.${e.kind}`);
    onBoardChange((change) => this.raise(boardEvent(change), "board"));
    void this.git.start();
  }

  stop(): void {
    this.stopped = true;
    this.sessions.harnessEvent = null;
    onBoardChange(null);
    this.git.stop();
  }

  private raise(event: EngineEvent, origin: string): void {
    if (this.stopped) return;
    void this.runtime
      .emit(event, { kind: "system", origin })
      .then((res) => {
        if (res.delivered.length || res.started.length) this.onChange();
      })
      .catch((err) => console.error(`[signals] ${event.name} could not be delivered`, err instanceof Error ? err.message : err));
  }

  /**
   * The projects to watch: every project a runnable signal's `git.head_moved`
   * trigger can match. A trigger whose `when` names one project
   * (`event.projectId == "<id>"`) watches that one; any other trigger watches
   * the projects of the signals that hold it.
   */
  private async wantedProjects(): Promise<Set<string>> {
    const wanted = new Set<string>();
    for (const signal of await this.store.listRunnableSignals()) {
      if (!signal.activeVersionId) continue;
      const version = await this.store.getVersion(signal.activeVersionId);
      const triggers = (version?.definition.triggers ?? []).filter((t) => t.type === "event" && t.event === "git.head_moved");
      if (triggers.length === 0) continue;
      for (const t of triggers) {
        const named = t.type === "event" && t.when ? /event\.projectId\s*==\s*"([^"]+)"/.exec(t.when)?.[1] : undefined;
        if (named) wanted.add(named);
        else {
          const owner = await this.signalProject(signal.id);
          if (owner) wanted.add(owner);
        }
      }
    }
    return wanted;
  }

  private async signalProject(signalId: string): Promise<string | null> {
    const [row] = await db.select({ projectId: signalsTable.projectId }).from(signalsTable).where(eq(signalsTable.id, signalId)).limit(1);
    return row?.projectId ?? null;
  }
}
