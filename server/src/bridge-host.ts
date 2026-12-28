import type { BridgeHost } from "./acp-bridge.js";
import { commandLabel } from "./classify/long-command.js";
import type { CallThread } from "./model-calls/index.js";
import type { ThreadEvent } from "./protocol.js";
import { listQueue } from "./queue.js";
import { getProfile } from "./profiles.js";
import { bareModelId } from "./registry.js";
import { enrichError, markTurnStderr } from "./stderr-ring.js";
import { threadCwd, watchers, type HarnessThreadEvent, type Peer, type Session, type SessionEvents, type TurnOutcome } from "./sessions.js";
import { serverEvents } from "./server-events.js";
import { readLongCommandAfterMs } from "./side-models.js";

/**
 * What the bridge-callback adapter needs from the SessionManager — a port,
 * like the socket's (session-socket.ts): the manager hands over an object
 * literal bound to its own methods, and everything else here is either the
 * session's own state or a module the adapter can reach itself (the stderr
 * ring, the queue storage).
 */
export interface BridgeHostOwner {
  emit(session: Session, event: ThreadEvent, except?: Peer): void;
  settleWaiters(session: Session, turnId: string, outcome: TurnOutcome): void;
  refreshQuota(session: Session): void;
  drainQueue(session: Session): unknown;
  emitQueue(session: Session): void;
  persist(session: Session): Promise<void>;
  events: SessionEvents;
  sayHarness(event: HarnessThreadEvent): void;
  /** Prompt the thread with words nobody typed (a background job's notice). */
  promptNotice(session: Session, text: string): void;
}

/** What the bridge calls back into. One per session, reused across respawns —
    the `session` closure is stable, the bridge inside it is not. */
/** Two readings of the thread's agent selectors, key for key. */
function sameChoices(
  a: Record<string, string | boolean>,
  b: Record<string, string | boolean>,
): boolean {
  const left = Object.entries(a);
  return left.length === Object.keys(b).length && left.every(([key, value]) => b[key] === value);
}

export function makeBridgeHost(session: Session, owner: BridgeHostOwner): BridgeHost {
  return {
    threadId: session.id,
    emit: (event, except) => owner.emit(session, event, except),
    watcherCount: () => watchers(session),
    markTurnStderr: () => markTurnStderr(session),
    enrichError: (error) => enrichError(session, error),
    /* A workflow step never pushes: its question and its turn end belong to
       the run, and a phone told "turn finished" per step would be told it
       five times for one workflow. */
    onPermissionRequest: (ask) => {
      if (!session.parentSessionId) owner.events.onPermissionRequest?.(session, ask);
    },
    onElicitationRequest: (ask) => {
      if (!session.parentSessionId) owner.events.onElicitationRequest?.(session, ask);
    },
    onSessionTitle: (title) => {
      const next = title.trim().slice(0, 200);
      if (!next || (session.title !== "New thread" && session.titleFromPrompt !== session.title)) return;
      session.title = next;
      session.titleFromPrompt = null;
      owner.persist(session);
      owner.emit(session, { ev: "session_title", title: next });
    },
    /* The model's half of the attachment decision (delivery.ts). Read per
       prompt rather than captured at spawn, and that is the point: the model
       and the profile both change on a running agent now, so a queued message
       drained after a live model change must be resolved against the model it
       is actually being sent to. `hasCatalog` is the carve-out — a profile with
       no `models[]` defers to the agent by construction, which is exactly where
       `promptCapabilities` is authoritative. */
    deliveryContext: async () => {
      const profile = await getProfile(session.profileId);
      const models = profile?.models ?? [];
      if (models.length === 0) return { modalities: undefined, hasCatalog: false };
      const wanted = bareModelId(profile!, session.model);
      const entry = models.find((model) => model.id === wanted || model.id === session.model);
      return { modalities: entry?.modalities, hasCatalog: true };
    },
    stagedConfig: () => session.stagedConfig,
    autonomy: () => session.autonomy,
    onAutonomyBlocked: () => {
      session.autonomyBlocked += 1;
    },
    /* The table, and nothing else. It used to answer "no" while any queue work
       was in flight, which was how a drain's own rows were kept from counting —
       but a claimed row is a *deleted* row now (`SessionQueue.send`), so a row
       still here is a row still waiting, whoever is busy. Standing the turn's
       report down on `queueChain` meant a "send now" that outran its own
       bookkeeping reported `continued: false` over a queue that still had
       messages in it, and nothing came back for them. */
    hasQueued: async () => (await listQueue(session.id)).length > 0,
    onBackgroundNotice: (text) => owner.promptNotice(session, text),
    /* Asked first, then told to whoever is there at that moment, and to nobody
       when the command ended while the model was thinking. */
    onLongCommand: (command, running) => {
      const { canGoToBackground, onBackgroundSuggested } = owner.events;
      if (session.parentSessionId || !canGoToBackground) return;
      void canGoToBackground(session, command)
        .then(async (can) => {
          if (!can || !running()) return;
          const label = commandLabel(command);
          if (watchers(session) > 0) owner.emit(session, { ev: "background_suggestion", toolCallId: command.toolCallId, label });
          else await onBackgroundSuggested?.(session, label);
        })
        .catch((error) => console.error(`[${session.id.slice(0, 8)}] long command:`, error));
    },
    longCommandAfter: readLongCommandAfterMs,
    onHeldSteersChanged: () => owner.emitQueue(session),
    /* The drain runs here, synchronously after `turn_ended` was journaled,
       so the log reads turn_ended(continued) → turn_started(combined). The
       push says "turn finished" only for a turn nothing follows. */
    onParked: (kind, requestId) => owner.sayHarness({ kind: "pending", session, request: kind, requestId }),
    onTurnSettled: ({ error, interrupted, continued, turnId, promptText, reply, tokens }) => {
      owner.settleWaiters(session, turnId, { error, interrupted });
      owner.sayHarness({ kind: "turn_ended", session, turnId, error: error?.message ?? null, interrupted, tokens: tokens ?? null });
      /* A turn is what spends the plan, so it is also what dates the reading.
         Before the `continued` return: a queue draining into the next turn is
         still a turn that just ended, and skipping it would leave a long drain
         showing the number from before any of it. */
      owner.refreshQuota(session);
      if (continued) {
        owner.drainQueue(session);
        return;
      }
      if (watchers(session) === 0 && !session.parentSessionId) owner.events.onTurnEnd?.(session, error, promptText, reply);
    },
    /* Two callbacks where there was one, and the gap between them is the
       point — but the gap is about *precedence*, not about whether to write
       anything down. A session the agent has just created exists in its
       memory and nowhere else, so its id is unproven until a turn commits to
       it; withholding it entirely, though, is how a thread killed inside that
       window (a restart, a crash, `tsx watch`) ended up pointing at nothing
       while the agent's rollout sat on disk with the whole conversation in
       it, reachable by no one. So an unproven id IS persisted — flagged
       provisional, which makes it the one id the next `session/new` is
       allowed to replace. A proven id (a load that answered, or a turn that
       committed) is never replaced on the strength of a `session/new`. */
    onAcpSessionId: async (acpSessionId, proven) => {
      session.liveAcpSessionId = acpSessionId;
      if (proven) {
        // The agent found this session and read it back: nothing outranks it.
        if (session.acpSessionId === acpSessionId && !session.acpSessionProvisional) return;
        session.acpSessionId = acpSessionId;
        session.acpSessionProvisional = false;
      } else {
        // Fresh session. Take the slot only when what is in it is unproven.
        if (session.acpSessionId && !session.acpSessionProvisional) return;
        session.acpSessionId = acpSessionId;
        session.acpSessionProvisional = true;
      }
      await owner.persist(session);
    },
    onSessionDurable: () => {
      const live = session.liveAcpSessionId;
      if (!live) return;
      if (live === session.acpSessionId && !session.acpSessionProvisional) {
        // Only a report about this very id is answered by it; one about the id
        // a fresh session replaced stays (see below).
        if (session.historyLost?.acpSessionId === live) {
          session.historyLost = null;
          owner.persist(session);
        }
        return;
      }
      /* The fresh session after a refused load is the thread now — but the id
         it replaces is the only pointer to the conversation the agent could
         not load. Said in the log so it can be found and imported by hand, and
         `historyLost` is kept for the life of this process so every reattach
         still names it (`start` clears it with the process). No column holds
         it beyond that. */
      if (session.historyLost && session.acpSessionId && !session.acpSessionProvisional) {
        console.warn(
          `[${session.id.slice(0, 8)}] history of ${session.acpSessionId} could not be loaded; the thread continues as ${live}`,
        );
      }
      session.acpSessionId = live;
      session.acpSessionProvisional = false;
      owner.persist(session);
    },
    /* Recorded, not broadcast. A load only ever runs inside a spawn, and a
       spawn is either a revive (no peers yet) or a respawn (whose
       `clearEvents` forces every peer to reconnect anyway) — so the peers
       that need to hear it are the ones about to attach, and `attached` is
       where they hear it. Re-sending `attached` to a live peer would reset a
       transcript and then never close the replay it opened. */
    onHistoryLost: (lost) => {
      /* A provisional id never had a turn behind it, so a refusal to load it
         is the agent saying "I never wrote that down" — which is the truth
         about an empty thread, not the loss of a conversation. Reporting it
         would put an error row at the top of every thread that was killed
         before its first turn ever finished. */
      if (session.acpSessionProvisional) return;
      session.historyLost = {
        ...lost,
        error: {
          ...lost.error,
          message:
            lost.reason === "not_found"
              ? `The agent no longer holds this thread's session (${lost.acpSessionId}: not found in its store), so it continues in a fresh session without the history. ${lost.error.message}`
              : `The agent could not load this thread's history (session ${lost.acpSessionId}), so it continues in a fresh session without it. ${lost.error.message}`,
        },
      };
    },
    onSpawnStateChange: (next) => {
      /* The agent reports the id it was given, which for Claude Code carries
         the 1M suffix the env template appends. What the row holds is the
         catalog's own id — the one every menu matches against and the one a
         revive resolves the suffix from again. */
      if (next.model !== undefined) {
        session.model = session.profile ? bareModelId(session.profile, next.model) : next.model;
      }
      if (next.effort !== undefined) session.effort = next.effort;
      /* The permission mode a `session/set_mode` just confirmed, or what the
         handshake answered: the row is what a revive with no live process
         restores from, so it always names the last confirmed mode. */
      if (next.modeId !== undefined) session.modeId = next.modeId;
      /* Absolute, so it replaces rather than merges: an option the user put
         back on its default has to be able to leave this map, and a merge
         could only ever add to it. */
      const choicesMoved =
        next.configChoices !== undefined && !sameChoices(session.configChoices, next.configChoices);
      if (next.configChoices !== undefined) session.configChoices = next.configChoices;
      owner.persist(session);
      /* The row is what a menu reads when it has no live process to ask — a
         thread on another device, another server, or one nobody has opened. A
         pick that moved them is therefore a list change, said as the hint that
         socket already carries rather than as a second event. */
      if (choicesMoved) serverEvents.invalidate({ key: "sessions" });
    },
  };
}

/**
 * The port a model-call source sees (`model-calls/index.ts` `CallThread`):
 * the row's facts, the bridge's open turn and step counter as *readings*, and
 * the manager's own `emit` — never the bridge, the journal or the database.
 * Built per use, like the host above is bound once: every field is read off the
 * session when asked, because the bridge, the project and the proven session
 * id all move under a long-lived thread.
 */
export function makeCallThread(session: Session, emit: (event: Extract<ThreadEvent, { ev: "update" }>) => void): CallThread {
  return {
    id: session.id,
    agentId: session.agentId,
    profileId: session.profileId,
    projectId: session.projectId,
    cwd: session.project ? threadCwd(session, session.project) : "",
    viaGateway: session.viaGateway,
    acpSessionId: () => (session.acpSessionId && !session.acpSessionProvisional ? session.acpSessionId : null),
    turn: (at) => ({
      turnId:
        session.bridge?.currentTurnId ??
        (session.bridge?.lastTurn && at <= session.bridge.lastTurn.endedAt ? session.bridge.lastTurn.id : null),
      nextStep: () => session.bridge?.nextCallStep() ?? 0,
    }),
    names: () => ({
      threadTitle: session.title,
      profileName: session.profile?.name ?? session.profileId,
      projectName: session.project?.name ?? session.projectId,
    }),
    emit: (update) => emit({ ev: "update", seq: 0, historyReplay: false, update }),
  };
}
