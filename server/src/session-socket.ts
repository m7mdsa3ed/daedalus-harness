import { WebSocket } from "ws";
import type * as acp from "./acp.js";
import type { CancelReply, EarlierPage, GoalAction, PromptReply, StagedConfig, ThreadCommand, ThreadEvent, ThreadGoal, ThreadHold, ThreadRetry, TpsStats, WireError } from "./protocol.js";
import { toWireError } from "./acp-bridge.js";
import { queueItems } from "./session-queue.js";
import type { SessionJournal } from "./session-journal.js";
import type { Peer, Session } from "./sessions.js";
import { childRequest, REPLAY_WINDOW_BYTES, RESUME_FALLBACK_STEPS } from "./protocol.js";

/* The hold, in the one shape the `paused` event carries it (`AcpBridge.hold`),
   so an attaching peer and a live one can never disagree about why a turn is
   stopped. A thread with no process is not held; it is archived. */
function holdFields(session: Session): { hold?: ThreadHold } {
  const bridge = session.bridge;
  return bridge?.paused ? { hold: bridge.hold() } : {};
}

/* And the retry the turn is waiting out, in the one shape the `retry` event
   carries it. Of the four states handed over here this is the one most likely
   to be true at the moment a peer attaches and least likely to be findable
   anywhere else: a backoff is seconds of silence and is never journaled. */
function retryFields(session: Session): { retry?: ThreadRetry } {
  const retry = session.bridge?.retry;
  return retry ? { retry } : {};
}

/* And the config change waiting for this turn's boundary, in the one shape the
   `staged_config` event carries it — same bargain as the hold above: it is
   current state, not history, so an attaching peer is handed it rather than
   finding the menus move when the turn ends. */
function stagedFields(session: Session): { staged?: StagedConfig } {
  return session.stagedConfig ? { staged: session.stagedConfig } : {};
}

/* And how full the agent says its context window is — same bargain again, and
   one more reason: the journal *does* carry readings, so a client folding them
   drew the newest one inside its window rather than the newest one there is.
   Said last, after the replay, so it wins. */
function contextFields(session: Session): { context?: acp.UsageUpdate } {
  return session.context ? { context: session.context } : {};
}

function tpsFields(session: Session): { tps?: TpsStats } {
  return session.tps ? { tps: session.tps } : {};
}

/* And the goal, for the reason the context reading is handed over: the
   snapshots ride journaled `session_info_update`s, so a window may hold none
   and an older page an older one. The session's newest wins, said last. */
function goalFields(session: Session): { goal?: ThreadGoal; goalActions?: GoalAction[] } {
  /* What the live process offers, which is the last word over a replayed
     `session_config`: a windowed attach may hold none, and a retired thread's
     journal holds the offer of a process that is gone. No process, no field. */
  const actions = session.bridge?.goalActions ?? [];
  return {
    ...(session.goal ? { goal: session.goal } : {}),
    ...(actions.length > 0 ? { goalActions: [...actions] } : {}),
  };
}

/* And whether background work is still running — a workflow this thread's
   agent launched, which outlived the turn that launched it. The one of these
   hand-overs a replay cannot be trusted with: the run's own beats are journaled
   updates, so an archive folded from a killed run still ends on its last
   `running`. Read off the bridge, so a thread with no process says nothing. */
/** Whether the thread has work still going — its agent's own background task, or a
    run of the harness's engine. The second does not need the agent: a workflow's
    steps are their own threads and report onto this one with its process gone,
    so reading this off the bridge alone said "nothing going" for exactly the
    thread whose run was busiest. */
function backgroundFields(session: Session, host: SocketHost): { background?: true } {
  return session.bridge?.background || host.runsLive(session.id) ? { background: true } : {};
}

/**
 * What the socket router needs from the SessionManager — a port, so this
 * module owns the wire (the attached/replay/caught_up bracket, the command
 * dispatch, the reply plumbing) without reaching into the manager's process
 * lifecycle. The manager hands over an object literal bound to its own
 * methods; the sessions themselves are shared state (peers, bridge), which is
 * exactly the state the socket exists to serve.
 */
export interface SocketHost {
  getSession(id: string): Session | undefined;
  /** What this thread's live children are blocked on, repeated for its peers. */
  childPendingEvents(id: string): ThreadEvent[];
  /** Answer a child's question from this thread's socket; null if not one, or gone. */
  answerChild(parentId: string, requestId: string, response: unknown): { toolCallId?: string } | null;
  /** Resolves once a thread held for boot adoption is bound (bounded); instant otherwise. */
  whenAdopted(id: string): Promise<void>;
  /** Whether the engine still has a run of this thread going, process or not. */
  runsLive(id: string): boolean;
  journal: SessionJournal;
  prompt(
    id: string,
    text: string,
    peer?: Peer,
    opts?: { steer?: boolean; attachmentIds?: string[]; forceLink?: boolean },
  ): Promise<PromptReply>;
  queueAdd(id: string, text: string, attachmentIds?: string[]): Promise<PromptReply>;
  queueSendNow(id: string, itemIds?: string[]): Promise<{ turnId: string }>;
  queueSteer(id: string, itemId: string): Promise<{ turnId: string }>;
  queueUpdate(id: string, itemId: string, text: string, attachmentIds?: string[]): Promise<void>;
  queueRemove(id: string, itemId: string): Promise<void>;
  queueReorder(id: string, ids: string[]): Promise<void>;
  queueClear(id: string): Promise<void>;
  stopTurn(id: string, reclaim: boolean): Promise<CancelReply>;
  /** Continue a held turn, taking a staged change first when there is one. */
  resumeTurn(id: string): Promise<{ paused: boolean }>;
  /** Drive the goal: gated on the runtime's advertised actions, `set`/`resume`
      (and an idle `pause`/`clear`) through the prompt door, `pause`/`clear`
      into a running turn as `_session/goal`. */
  goal(id: string, action: GoalAction, objective?: string): Promise<PromptReply | Record<string, never>>;
  enrichError(session: Session, error: WireError): WireError;
}

export class SessionSocket {
  constructor(private host: SocketHost) {}

  /**
   * Write to a peer directly, past its replay buffer.
   *
   * Everything this module sends is either the attach bracket itself
   * (`attached`, `caught_up`) or an answer to something the peer asked for (a
   * `reply`, a handed-over question) — none of which is a live event with a
   * place in the journal's order, and the first of which has to be the very
   * first line on the socket. The buffer exists to keep *fan-out* behind the
   * replay (see `Peer.pending`); putting the bracket through it would hold the
   * `attached` that opens the replay until after the replay had ended.
   */
  private send(peer: Peer, event: ThreadEvent): void {
    peer.ws.send(JSON.stringify(event));
  }

  /**
   * Put one replay frame on the socket and wait for it to be written.
   *
   * This is the whole of the backpressure. `ws.send`'s callback fires when the
   * frame has been flushed to the underlying socket, so awaiting it paces the
   * replay at the speed the client can actually take it — where the loop that
   * did not await handed a slow peer (a phone on cellular, the case windowing
   * exists for) the entire window at once and held it in this process's memory
   * until it drained. It also yields the event loop between frames, which is
   * the half that costs everyone else: one attach to a heavy thread used to
   * run to completion before any other thread's turn got a tick.
   */
  private sendFrame(ws: WebSocket, frame: string): Promise<void> {
    return new Promise((resolve, reject) => {
      ws.send(frame, (error) => (error ? reject(error) : resolve()));
    });
  }

  /**
   * Attach a WebSocket. Replays journaled events from `cursor`, brackets them
   * with `attached`/`caught_up` so the client can tell history from news, then
   * hands over whatever question the agent is currently blocked on.
   *
   * Returns null on success, or why it refused — that string becomes the close
   * reason, and "unknown session" for all three cases was a lie in two.
   */
  async attach(
    id: string,
    ws: WebSocket,
    cursor = 0,
    batch = false,
    opts: { window?: number } = {},
  ): Promise<string | null> {
    const session = this.host.getSession(id);
    if (!session) return "no such thread on this server";
    if (session.deletedAt !== null) return "this thread is in the trash";
    /* A server that has just restarted may be holding this thread for adoption: its
       agent kept running, its bridge is a moment away. Reading it now would draw an
       archived thread with an unfinished turn, then flip it live under the reader. */
    await this.host.whenAdopted(id);
    /* A thread with no process is served read-only from its journal — but only
       if there IS one. An archive that was pruned, or a thread from before the
       archive existed, has nothing to show, and replaying nothing would render
       a blank transcript for a conversation that is still sitting in the
       agent's store. That is the case the old refusal was always about, so it
       is still the answer: the client reads it and revives. */
    if (session.exited && session.eventCount === 0) {
      return "this thread has no running agent — revive it first";
    }
    /* Buffered from the very first line: the replay below yields, so a live
       event can be journaled while it is still going out, and it must not
       overtake the history it belongs after (see `Peer.pending`). */
    const peer: Peer = { ws, pending: [] };
    session.peers.add(peer);
    session.detachedAt = null;

    /* Bound before the replay rather than after it, for the same reason. The
       replay is only ever [from, to), and everything from `to` onward reaches
       this peer as a live event — buffered until `caught_up`, then flushed. A
       replay that instead ran to the end of the log would race the buffer and
       send those events twice. */
    const to = session.eventCount;

    /* Both listeners are registered before the first frame, not after the last
       one. The synchronous replay could leave this until the end because
       nothing could arrive during it; an awaited one cannot — a command sent
       before `caught_up` (the client's own liveness ping, at worst a prompt)
       would land on a socket with no `message` listener and simply vanish. The
       handler is safe to run mid-replay: a command's reply is not part of the
       attach bracket, and anything it makes the agent emit is journaled and
       buffered like any other live event. */
    ws.on("message", (data) => this.onCommand(session, peer, data.toString()));
    ws.on("close", () => {
      session.peers.delete(peer);
      // Nothing is ever going to flush this now; a peer that died mid-replay
      // must not keep its share of the window alive in the heap.
      peer.pending = null;
      if (session.peers.size === 0) session.detachedAt = Date.now();
    });

    /* A cursor past the end of the journal means the log shrank under the
       client — a respawn or retirement clears it, and the id the client saved
       is no longer a position in it. Asking for a delta then would append
       nothing onto a transcript the client still believes is current, which is
       worse than the full rebuild it is being asked to avoid. So clamp to 0
       and let `attached.from` tell the truth: `from: 0` is the client's cue to
       reset and rebuild. */
    if (cursor > session.eventCount) cursor = 0;
    /* Held from here to the end of the replay, so the log the decisions below
       are made against is the log that is sent (`SessionJournal.holdRead`). */
    const release = await this.host.journal.holdRead(session.id);
    try {
      return await this.attachReplay(session, peer, ws, cursor, to, batch, opts);
    } finally {
      release();
    }
  }

  private async attachReplay(
    session: Session,
    peer: Peer,
    ws: WebSocket,
    cursor: number,
    to: number,
    batch: boolean,
    opts: { window?: number },
  ): Promise<string | null> {
    /* And a cursor inside a run that a closed turn's compaction has since
       rewritten as one row: the client holds the run's head and the row holds
       all of it, so a delta would draw the head twice. Answered as a fresh
       window, which is what `attached.from` tells the client to rebuild from. */
    let window = opts.window && opts.window > 0 ? opts.window : 0;
    if (cursor > 0 && (await this.host.journal.cutsCompactedRun(session.id, cursor))) {
      cursor = 0;
      /* The client asked for a delta, so it named no window; without one this
         rebuild would be the whole thread. */
      window ||= RESUME_FALLBACK_STEPS;
    }
    const resumed = cursor > 0;

    /* A client that named a window wants the tail, not the thread: an archive
       hundreds of turns long is opened to read the end of it, and paying for
       all of it to look at the last screen is the cost windowing removes. The
       rest stays on the server and is fetched backwards with `load_earlier`.
       The window is counted in **steps** (turns), and the replay starts at the
       `turn_started` of the first step it includes — a transcript that begins
       in the middle of a turn would re-fold into a half turn the reducer has
       never seen opened. `earlier` says how many whole steps were withheld.
       Never applied to a resume — the client is asking for a delta it already
       knows the size of, and windowing that would hide events it is missing.

       Steps are not the whole budget, because a step is not a size: `windowStart`
       cuts on `REPLAY_WINDOW_BYTES` too, whichever binds first. Everything else
       about the cut — that it lands on a turn boundary, that it is made only
       when a turn is genuinely withheld, and that the window reaching the oldest
       turn takes the log's headless start along with it — is that method's, and
       the reasoning is written there. */
    const journal = this.host.journal;
    const from = resumed ? cursor : await journal.windowStart(session.id, window, REPLAY_WINDOW_BYTES);

    this.send(peer, {
      ev: "attached",
      from,
      // Where the replay ends, which is now a real bound on it and not just a
      // reading of the log — so `to - from` is exactly the number of events the
      // client is about to be sent, and the progress bar it draws from that
      // cannot be outrun by a turn streaming while it connects.
      to,
      resumed,
      earlier: resumed ? 0 : await journal.countTurnsBefore(session.id, from),
      archived: session.exited || !session.bridge,
      acpSessionId: session.liveAcpSessionId ?? session.acpSessionId ?? null,
      ...(session.historyLost ? { historyLost: session.historyLost } : {}),
      /* The rail's whole table of contents, up front: turns whose messages are
         still behind `earlier` need ticks too, and nothing but the journal can
         name them. Omitted on a resume — the client already holds the thread
         and an absent list must not clear it. */
      ...(!resumed ? { turns: await journal.turnTicks(session.id) } : {}),
    });
    /* Same events, same order, still inside the bracket — `batch` only decides
       how many frames carry them. One per event is a wake-up, a parse and a
       render each on the client, which is what made a long thread visibly
       rebuild itself; a client that says it can unroll a chunk gets the whole
       replay in a handful of frames instead. Frames come out pre-serialized
       (see `replayFrames`), so they go straight onto the socket. */
    for await (const frame of journal.replayFrames(session.id, from, batch, to, true)) {
      /* The peer went away mid-replay. Without this the generator keeps paging
         SQLite and serializing frames for a socket nobody is on the other end
         of — the whole window, for nothing. */
      if (ws.readyState !== WebSocket.OPEN) return null;
      try {
        await this.sendFrame(ws, frame);
      } catch {
        return null; // socket died under us; `close` has already cleaned up
      }
    }
    if (ws.readyState !== WebSocket.OPEN) return null;
    /* `cursor` is the end of the replay, not the log as it stands now: a turn
       may have run while the archive was going out, and those events are in
       this peer's buffer, about to be sent as the live events they are. Each
       carries its own seq and the client advances its cursor over them, so the
       resume point stays exact either way. */
    this.send(peer, {
      ev: "caught_up",
      cursor: to,
      promptActive: session.bridge?.promptActive ?? false,
      queue: await queueItems(session),
      ...holdFields(session),
      ...retryFields(session),
      ...stagedFields(session),
      ...contextFields(session),
      ...tpsFields(session),
      ...goalFields(session),
      ...backgroundFields(session, this.host),
    });
    /* Caught up: everything held while the replay was on the wire goes out now,
       in the order it was journaled, and from here the peer is live. */
    const held = peer.pending ?? [];
    peer.pending = null;
    for (const line of held) ws.send(line);
    /* An unanswered question is sent whatever the cursor says. A client that
       reloaded reattaches from the END of the log, and the agent is still
       blocked — so without this it would show nothing to answer with. There is
       no filtering to do: an answered request is not in the map. */
    for (const event of session.bridge?.pendingEvents() ?? []) this.send(peer, event);
    for (const event of this.host.childPendingEvents(session.id)) this.send(peer, event);
    return null;
  }

  /**
   * The same attach bracket, as one HTTP document.
   *
   * The bracket, the window, the frames and the `caught_up` line are the
   * socket's — this reuses every one of them, so there is still exactly one
   * replay and one parser. What it does not have is a peer: nothing is
   * registered on the session, nothing is buffered, and a turn journaled while
   * the body streams is simply not in it. That is the point rather than a gap.
   * `caughtUp.cursor` is the `to` this document was bounded at, and the socket
   * the client opens next resumes from exactly there — so the events this read
   * missed arrive as the delta they are, on the connection that can also carry
   * what comes after them.
   *
   * Why a transcript is read over HTTP at all: opening a thread is a read, and
   * a read had to wait for a WebSocket handshake, an attach and a paced stream
   * of frames before the first line of it could be drawn. Over HTTP the browser
   * asks for it on a connection it already holds, the reply compresses in the
   * one place a stream of small frames could not, and the socket that follows
   * is a cheap resume instead of the thing the whole wait was made of. An
   * archived thread needs no socket at all — see `ThreadSocket.load`.
   *
   * The frames come out pre-serialized (`replayFrames`) and are spliced
   * straight into the body, so a replay is still never parsed and re-emitted
   * on this side; and the body is a generator so a long thread streams rather
   * than being held whole here, which is the same budget the socket pays with
   * `sendFrame`.
   */
  snapshot(
    id: string,
    cursor = 0,
    opts: { window?: number } = {},
  ): { refused: string } | { body: AsyncGenerator<string> } {
    const session = this.host.getSession(id);
    // The three refusals the socket makes, verbatim — the client reads them
    // the same way (a thread with no archive revives instead).
    if (!session) return { refused: "no such thread on this server" };
    if (session.deletedAt !== null) return { refused: "this thread is in the trash" };
    if (session.exited && session.eventCount === 0) {
      return { refused: "this thread has no running agent — revive it first" };
    }
    return { body: this.snapshotBody(session, cursor, opts) };
  }

  private async *snapshotBody(
    session: Session,
    cursor: number,
    opts: { window?: number },
  ): AsyncGenerator<string> {
    await this.host.whenAdopted(session.id);
    const to = session.eventCount;
    // Same clamp as `attach`: a cursor past the end of the log means the log
    // shrank under the client, and `from: 0` is its cue to rebuild.
    if (cursor > to) cursor = 0;
    const journal = this.host.journal;
    // Held across the decision and the replay, as `attach` does — see there.
    const release = await journal.holdRead(session.id);
    try {
      yield* this.snapshotReplay(session, cursor, to, opts);
    } finally {
      release();
    }
  }

  private async *snapshotReplay(
    session: Session,
    cursor: number,
    to: number,
    opts: { window?: number },
  ): AsyncGenerator<string> {
    const journal = this.host.journal;
    // And the same compacted-run check and fallback window as `attach` — see there.
    let window = opts.window && opts.window > 0 ? opts.window : 0;
    if (cursor > 0 && (await journal.cutsCompactedRun(session.id, cursor))) {
      cursor = 0;
      window ||= RESUME_FALLBACK_STEPS;
    }
    const resumed = cursor > 0;
    const from = resumed ? cursor : await journal.windowStart(session.id, window, REPLAY_WINDOW_BYTES);

    const attached: ThreadEvent = {
      ev: "attached",
      from,
      to,
      resumed,
      earlier: resumed ? 0 : await journal.countTurnsBefore(session.id, from),
      archived: session.exited || !session.bridge,
      acpSessionId: session.liveAcpSessionId ?? session.acpSessionId ?? null,
      ...(session.historyLost ? { historyLost: session.historyLost } : {}),
      // Same table of contents as the socket attach below — see there.
      ...(!resumed ? { turns: await journal.turnTicks(session.id) } : {}),
    };
    yield `{"attached":${JSON.stringify(attached)},"frames":[`;
    let first = true;
    for await (const frame of journal.replayFrames(session.id, from, true, to, true)) {
      yield first ? frame : `,${frame}`;
      first = false;
    }
    const caughtUp: ThreadEvent = {
      ev: "caught_up",
      cursor: to,
      promptActive: session.bridge?.promptActive ?? false,
      queue: await queueItems(session),
      ...holdFields(session),
      ...retryFields(session),
      ...stagedFields(session),
      ...contextFields(session),
      ...tpsFields(session),
      ...goalFields(session),
      ...backgroundFields(session, this.host),
    };
    yield `],"caughtUp":${JSON.stringify(caughtUp)}}`;
  }

  /** One page of history, answered without a socket — the HTTP half of
      `load_earlier`, so a thread being read from its archive can page back
      without opening (or reviving) anything. */
  async earlierPage(id: string, before: number, steps?: number): Promise<EarlierPage | null> {
    const session = this.host.getSession(id);
    if (!session || session.deletedAt !== null) return null;
    return await this.host.journal.earlierPage(session.id, before, steps);
  }

  private onCommand(session: Session, peer: Peer, line: string): void {
    let command: ThreadCommand;
    try {
      command = JSON.parse(line) as ThreadCommand;
    } catch {
      return; // not JSON — nothing to answer
    }
    /* Answered before the bridge check, and it is the only command that is:
       paging back through history is a read of the journal, and an archived
       thread — one with no process at all — is exactly where someone is doing
       it. Requiring an agent for it would mean spawning one to scroll. */
    /* Liveness, answered before everything for the same reason `load_earlier`
       is answered before the bridge check and then some: the question is about
       the socket, not the agent, so a thread whose process is gone must still
       say it is there — the client reads silence as a dead path and reconnects,
       which for an archived thread would mean spawning an agent to prove a
       WebSocket is open. */
    /* Answered by doing nothing else: it is a statement about the peer, not a
       request of the agent, so — like `ping` — a thread whose process is gone
       must still accept it. No reply, because nothing waits on one. */
    if (command.cmd === "background") {
      peer.background = command.background;
      return;
    }
    if (command.cmd === "ping") {
      this.send(peer, { ev: "reply", id: command.id, result: {} });
      return;
    }
    if (command.cmd === "load_earlier") {
      this.run(session, peer, command.id, () =>
        this.host.journal.earlierPage(session.id, command.before, command.steps),
      );
      return;
    }
    /* The queue edits, for the same reason: a queue parked on a thread whose
       process is gone is still the user's words, and taking one back should
       not cost a spawn.

       Awaited, all three: the reply is "this is done", and these write to the
       database now. Left floating, the edit was still in flight when its own
       reply went out — and a failed one had nobody to reject to, so a row that
       was never written answered as though it had been. */
    switch (command.cmd) {
      case "queue_update":
        this.run(session, peer, command.id, async () => {
          await this.host.queueUpdate(session.id, command.itemId, command.text, command.attachmentIds);
          return {};
        });
        return;
      case "queue_remove":
        this.run(session, peer, command.id, async () => {
          await this.host.queueRemove(session.id, command.itemId);
          return {};
        });
        return;
      case "queue_reorder":
        this.run(session, peer, command.id, async () => {
          await this.host.queueReorder(session.id, command.ids);
          return {};
        });
        return;
      case "queue_clear":
        this.run(session, peer, command.id, async () => {
          await this.host.queueClear(session.id);
          return {};
        });
        return;
    }
    /* A child's question repeated here (`<childId>:<requestId>`) is answered
       on the child's bridge — before the checks below, because the child is
       the one waiting: this thread may have no process of its own right now. */
    if ((command.cmd === "answer_permission" || command.cmd === "answer_elicitation") && childRequest(command.requestId)) {
      const answered = this.host.answerChild(session.id, command.requestId, command.response);
      if (!answered) this.send(peer, { ev: "request_answered", requestId: command.requestId });
      return;
    }
    /* A respawn in flight has nulled the bridge on purpose; the command is
       for the process coming up, so it waits for it rather than being told
       there is no agent. Re-dispatched once the chain settles — a failed
       respawn then answers below like any thread with no process. */
    if (!session.bridge && session.respawnChain) {
      void session.respawnChain.catch(() => {}).then(() => this.onCommand(session, peer, line));
      return;
    }
    const bridge = session.bridge;
    if (!bridge) {
      if ("id" in command) {
        this.send(peer, {
          ev: "reply",
          id: command.id,
          error: { code: -32603, message: "this thread has no running agent" },
        });
      }
      return;
    }

    switch (command.cmd) {
      case "answer_permission":
      case "answer_elicitation": {
        // First answer wins. A loser is told directly, so its card clears even
        // though it never saw the winner's broadcast.
        const answered = bridge.answer(command.requestId, command.response, peer);
        if (!answered) this.send(peer, { ev: "request_answered", requestId: command.requestId });
        return;
      }
      case "prompt":
        this.run(session, peer, command.id, () =>
          this.host.prompt(session.id, command.text, peer, {
            steer: command.steer,
            attachmentIds: command.attachmentIds,
            forceLink: command.forceLink,
          }),
        );
        return;
      case "queue_add":
        this.run(session, peer, command.id, async () =>
          this.host.queueAdd(session.id, command.text, command.attachmentIds),
        );
        return;
      case "queue_send_now":
        this.run(session, peer, command.id, () => this.host.queueSendNow(session.id, command.itemIds ?? (command.itemId ? [command.itemId] : undefined)));
        return;
      case "queue_steer":
        this.run(session, peer, command.id, () => this.host.queueSteer(session.id, command.itemId));
        return;
      case "cancel":
        /* Not `bridge.cancel()` directly: a `reclaim` cancel has to take the
           un-landed message back BEFORE the settle behind the cancel flushes
           it into the transcript, and those two steps belong together on this
           side of the wire — see `SessionQueue.stop`. */
        this.run(session, peer, command.id, () => this.host.stopTurn(session.id, command.reclaim === true));
        return;
      case "pause":
        this.run(session, peer, command.id, () => bridge.pause());
        return;
      case "resume":
        /* Not `bridge.resume()` directly: Continue is the other door a staged
           change may leave by (see `resumeTurn`), and the flush can replace the
           process this `bridge` names. */
        this.run(session, peer, command.id, () => this.host.resumeTurn(session.id));
        return;
      case "goal":
        /* Not a bridge call: `set` and `resume` are messages, and a message
           goes through the manager's prompt door like a composer send. */
        this.run(session, peer, command.id, () => this.host.goal(session.id, command.action, command.objective));
        return;
      case "compact":
        this.run(session, peer, command.id, () => bridge.compact());
        return;
      case "set_mode":
        this.run(session, peer, command.id, () => bridge.setMode(command.modeId, peer));
        return;
      case "set_config_option":
        this.run(session, peer, command.id, async () => ({
          configOptions: await bridge.setConfigOption(command.configId, command.value, peer),
        }));
        return;
    }
  }

  /** One command, one reply. Failures carry the agent's stderr, so the browser
      gets the explanation and not just the code. */
  private run(
    session: Session,
    peer: Peer,
    id: number,
    op: () => Promise<unknown>,
  ): void {
    void op().then(
      (result) => this.send(peer, { ev: "reply", id, result }),
      (error: unknown) =>
        this.send(peer, { ev: "reply", id, error: this.host.enrichError(session, toWireError(error)) }),
    );
  }
}
