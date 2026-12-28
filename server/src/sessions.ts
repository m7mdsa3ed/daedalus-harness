import { durable, type Handle } from "./sandbox/index.js";
import { killSessionTerminals } from "./terminals.js";
import { serverEvents } from "./server-events.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import type { WebSocket } from "ws";
import type * as acp from "./acp.js";
import { db, sessions as sessionsTable } from "./db/index.js";
import { SESSION_LINKS, emptyLinks, linksOf, readLinks, unionLinks, writeLinks, type LinkSet } from "./db/links.js";
import { ensureProjectDir, materializeModelAllowlist, materializeSkillsUnion, materializeWorkspace, materializeWorkspaceUnion, sweepSubagentRoles } from "./materialize.js";
import { BUILTIN_MCP, builtinKindOfId, commands as commandLibrary, mcpServers as mcpLibrary, personas as personaLibrary, skills as skillLibrary } from "./library.js";
import { isConnected as isMcpConnected } from "./mcp-oauth.js";
import { mcpProxyUrlFor } from "./mcp-shim.js";
import {
  DEFAULT_SUGGEST_KINDS,
  normalizeSuggestKinds,
  normalizeUiGroups,
  personaSwitchBlock,
  resolvePersonaSpawn,
  sameSuggestKinds,
  sameUiGroups,
  suggestKindsOf,
  UI_GROUP_IDS,
  uiGroupsOf,
  replacedTools,
} from "./personas.js";
import type { SuggestKind, SuggestableCommand } from "./personas.js";
import { diffConfig, type ConfigReading } from "./config-diff.js";
import { listHelpers } from "./project-helpers.js";
import { listScriptsUnder } from "./project-scripts.js";
import { getPlan } from "./plan-board.js";
import { noteThreadLinked, noteTurnStarted, taskBrief } from "./task-threads.js";
import { globalRules, projectRules } from "./rules.js";
import type { Profile } from "./profiles.js";
import type { Project } from "./projects.js";
import { defaultProfileFor, getProfile, listProfiles, profileBaseUrl, profileSupports } from "./profiles.js";
import { listModelRoles } from "./model-roles.js";
import { CLOSED_TAG, DELETED_TAG, HIDDEN_TAG, effectiveTagIds, getThreadTag, listThreadTags } from "./thread-tags.js";
import { codexDefaultEffort } from "./model-catalog.js";
import { agentModelId, bareModelId, getAgent, modelAllowlistFor, modelRoleDefs, type AgentDef } from "./registry.js";
import type { WorkspaceLayout } from "./db/schema.js";
import { gatewayUrlFor, setGatewayDraftResolver, setGatewaySessionResolver, type GatewaySession } from "./gateway-shim.js";
import { addTps } from "./tps.js";
import { pauseHookUrlFor } from "./pause-hooks.js";
import { claim as claimPrewarmed, draftPairOf, drainPrewarm, specKeyFor, sweepPrewarm } from "./prewarm.js";
import { HttpError } from "./http-error.js";
import * as git from "./git.js";
import { getProject } from "./projects.js";
import { databaseUrl, getConfig } from "./config.js";
import { WEB_SEARCH_SERVER_NAME, toMcpServerEnv } from "./websearch.js";
import { defaultSearchProvider } from "./search-providers.js";
import { pruneWebSearchUsage, recordWebSearchUsage } from "./websearch-usage.js";
import { readJournalRetentionDays, setJournalRetentionDays as storeJournalRetentionDays } from "./journal-retention.js";
import { KNOWLEDGE_SERVER_NAME, toKnowledgeServerEnv } from "./knowledge-db.js";
import type { LongCommand } from "./command-watch.js";
import { AcpBridge, isGoalCommand, planGoalAction, resolveAgentSpawn, sameGoal, spawnProcess, toWireError, type BridgeHost, type ConfigNoticeLabel, type SpawnSpec } from "./acp-bridge.js";
import { archiveAgentSessions } from "./session-archive.js";
import { AcpPool, detachAllConnections, flushAllProcessStates, pool, type AcpConnection } from "./acp-connection.js";
import type { SavedSession } from "./adopt-state.js";
import { makeBridgeHost, makeCallThread } from "./bridge-host.js";
import { chooseDoor, fileCall, pruneModelCalls, recordCall, usageFallback, type ChosenDoor } from "./model-calls/index.js";
import type { Waiting } from "./push-ask.js";
import { enrichError, pushStderr, resetStderr, spliceStderr } from "./stderr-ring.js";
import { checkInstalled } from "./agent-status.js";
import { STEER_GRACE_MAX_MS, SessionQueue, steerGraceMs } from "./session-queue.js";
import type { AutonomyPolicy } from "./autonomy.js";
import { AGENTS_SERVER_NAME, HARNESS_SERVER_NAME, INBOX_SERVER_NAME, PLAN_SERVER_NAME } from "./workflows/types.js";
import { locateChrome } from "./browser-status.js";
import { browserServer, getDevtoolsMcpStatus, type CdpUrlSource } from "./devtools-mcp-status.js";
import { deleteSearchIndex } from "./search.js";
import { getQuota, invalidateQuota, planReadable, setRuntimeLiveCheck } from "./quota.js";
import { profileUsage } from "./usage-api.js";
import { SessionJournal, type TurnEnd } from "./session-journal.js";
import { TurnChangesRecorder } from "./turn-changes.js";
import { SessionSocket } from "./session-socket.js";
import {
  childRequest,
  childRequestId,
  JOURNALED_EVENTS,
  type AttachmentRef,
  type HistoryLost,
  type CancelReply,
  type GoalAction,
  type PendingItem,
  type PromptReply,
  type StagedConfig,
  type ThreadEvent,
  type ThreadBrowser,
  type ThreadGoal,
  type ThreadStatus,
  type TpsStats,
  type WireError,
} from "./protocol.js";
import { countQueued, enqueue } from "./queue.js";
import {
  claimAttachments,
  claimedAttachmentIds,
  deleteSessionAttachments,
  sweepAttachments,
} from "./attachments.js";
import { sweepMaterialisedAttachments } from "./attachment-blocks.js";

/** What the first prompt's opening words are cut to when they become a title. */
const TITLE_SNIFF_MAX = 60;
/** What a hand-typed title is cut to — longer than the sniff's, because a name
    somebody chose is worth more room than one nobody did, and bounded at all
    only so the column cannot hold a whole prompt. */
const TITLE_MAX = 200;
/** What a turn's failure is cut to on the session row. It is a *reading* — one
    line in a list, a status word in a card — and the failure itself is on the
    journaled `turn_ended`, which is what the transcript draws in full. */
const LAST_ERROR_MAX = 300;

/** The commands a thread may recommend back to the user: its project's own —
    the saved helpers and the package.json scripts, the same union the `!`
    completer offers. Read at spawn so the trailer lists exactly the lines that
    exist today. Empty is an ordinary answer (a project that defines nothing),
    not a failure; a project directory that is gone fails the spawn elsewhere. */
async function recommendableCommands(projectId: string, cwd: string): Promise<SuggestableCommand[]> {
  const [helpers, scripts] = await Promise.all([
    listHelpers(projectId),
    listScriptsUnder(cwd),
  ]);
  return [
    ...helpers.map((helper) => ({ name: helper.name, command: helper.command })),
    ...scripts.map((script) => ({ name: script.name, command: script.command })),
  ];
}

/** What a suggestion kind has to read before its trailer can be written — the
    other half of an entry in `personas.ts`'s registry. A kind with no entry here
    needs nothing but its own fixed text. */
const SUGGEST_LOADERS: Partial<
  Record<SuggestKind, (from: { runner: WorkflowUrlSource | null; session: Session; project: Project }) => Promise<unknown>>
> = {
  commands: ({ project }) => recommendableCommands(project.id, project.cwd),
  /* The runner's own list, minus the thread's pair and any that cannot run. A
     child cannot ask, so it is offered none. */
  agents: async ({ runner, session }) =>
    runner && !session.parentSessionId
      ? (await runner.pairs(session)).filter((pair) => pair.installed && !pair.current)
      : [],
};

/** One attached client. Several may share a session; they are subscribers to
    one server-side ACP client, not ACP clients themselves — which is why a peer
    carries no request bookkeeping any more. */
export interface Peer {
  ws: WebSocket;
  /**
   * Live events held back while this peer's replay is still being written to
   * the socket, or null once it is caught up and everything goes straight out.
   *
   * The replay used to be one synchronous loop, which made this unnecessary:
   * nothing else could run between the first frame and `caught_up`, so no live
   * event could overtake the history it belongs after. Now that the frames
   * yield to the event loop (see `SessionSocket.attach` — a long replay must
   * not stall every other thread's turn, and a slow client must not be handed
   * megabytes at once), another thread's turn — or this one's — can journal an
   * event while the archive is still going out. Sending it immediately would
   * put it *before* the history it follows, and the replay's own trailing page
   * would then send it a second time.
   *
   * So a peer mid-replay is a peer whose live events are queued, in order, and
   * flushed the moment its `caught_up` has gone out. The buffer is bounded by
   * the replay, which is bounded by `to`.
   */
  pending: string[] | null;
  /** This device can host the project's browser, so the `/cdp` relay may ask it to. */
  browserHost?: true;
  /**
   * This peer's page is frozen, so it cannot raise a notification of its own.
   *
   * Set by the `background` command and cleared when the page resumes. It is
   * deliberately narrower than "hidden": see the command's own note in
   * protocol.ts. Nothing about the event stream changes — a frozen peer is
   * still sent everything, and the browser hands it over when the page comes
   * back — it changes only who is counted as *watching* (`watchers`), which is
   * what decides whether the server pushes.
   */
  background?: boolean;
}

/** Peers that could still tell the user something themselves. The push in
    `index.ts` is for a thread with none, and `peers.size` is not that number:
    a phone in a pocket holds its socket open with its page frozen. Every other
    reader of `peers.size` — the fan-out, the idle sweep, the quota refresh —
    wants the socket count and keeps it. */
export function watchers(session: Session): number {
  let count = 0;
  for (const peer of session.peers) if (!peer.background) count += 1;
  return count;
}

/** Fan one already-serialized event out to a peer, respecting its replay
    buffer. Everything that writes to a peer outside the attach bracket itself
    goes through here. */
export function sendToPeer(peer: Peer, line: string): void {
  if (peer.pending) {
    peer.pending.push(line);
    return;
  }
  peer.ws.send(line);
}

/** The profile a thread's `ask_agent` uses for each agent, by agent id. */
export type AskProfiles = Record<string, { profileId: string; model?: string }>;

export interface Session {
  id: string;
  profileId: string;
  projectId: string;
  agentId: string;
  /** Live spawn inputs. Persisted threads resolve them again on revive. */
  profile: Profile | null;
  project: Project | null;
  model: string;
  effort: string;
  /** The permission mode picked for this thread, or null for the agent's
      default. A spawn input like model and effort — and unlike them it is
      applied over `session/set_mode` right after the session exists, so a
      revive without a live process to copy from (idle-retired, pre-restart)
      puts it back from the row instead of coming back on default. Written on
      every accepted `set_mode`, not just the draft pick. */
  modeId: string | null;
  /** Every other agent selector this thread has been moved off its default on,
      `{configId: value}`. The same bargain `modeId` makes, for the settings
      that had no row to be restored from: `captureRestoreState` can only read
      them off a live process, so a revive with none (idle-retired,
      pre-restart) used to bring the thread back on the agent's defaults. */
  configChoices: Record<string, string | boolean>;
  /** The thread's role → model assignment (`docs/model-roles.md`): one entry per
      `model_roles` row, `role` a role id and `model` a profile model id (`""` =
      the session model). A spawn input like model and effort — it builds
      `DAEDALUS_AGENT_MODEL_ROLES` and the materialised subagent files at spawn,
      so changing it costs a respawn. The column's order is the assignment. */
  helperModels: { role: string; model: string }[];
  /** Which closing blocks the agent is asked for — follow-ups, commands,
      replies, files, agents (`SUGGEST_KINDS`, `personas.ts`); empty = none.
      Same spawn-input bargain: read only at session creation/load, so
      changing it costs a respawn. */
  suggestKinds: SuggestKind[];
  /** Which component groups the drawn-answers trailer teaches (`UI_GROUP_IDS`,
      `personas.ts`): the one setting for whether the agent may answer with a
      fenced `openui-lang` block, which the client draws as real UI
      (`client/src/lib/openui/`). Empty = off; non-empty always includes
      "layout". Same spawn-input bargain as the suggestions trailer: it is
      system-prompt text, so a change costs a respawn. */
  uiGroups: string[];
  /** The persona the thread runs under (`personas`), or null for none. Spawn
      text above the rules on a thread's first spawn; once the thread is
      running, a change rides the next prompt instead (`systemPersonaId`). */
  personaId: string | null;
  /** What the system prompt carries once the persona has moved on a started
      thread — "" for none, null while it follows `personaId`. Never moved
      again, so a respawn sends the prefix the provider has cached. */
  systemPersonaId: string | null;
  /** The persona moved and the agent has not been told: `startTurn` appends
      `personaSwitchBlock` to the next prompt, then clears it. */
  personaPending: boolean;
  title: string;
  /** The current title came from the first-prompt fallback, so an ACP
      `session_info_update` may replace it with the agent's better title. */
  titleFromPrompt: string | null;
  /** What this thread was started with, on top of its profile's links —
      picked on the draft, persisted with the row (db/links.ts), and what a
      revive spawns with again. The agent sees the union of both:
      `effectiveLinks`. */
  links: LinkSet;
  /** The thread's recorded conversation — what a revive calls `session/load`
      with, and the field that is written to the database. */
  acpSessionId?: string;
  /** Whether `acpSessionId` is still unproven: an id `session/new` returned
      that no turn has committed to. It is written down all the same — a thread
      whose process died mid-first-turn used to keep *nothing*, which left the
      agent's rollout orphaned on disk and the thread permanently blank — but it
      is the only id a later `session/new` may overwrite, and a load it refuses
      is reported as nothing at all rather than as a lost history. */
  acpSessionProvisional: boolean;
  /** The session the *running* process is on. Usually the same string; they
      differ for exactly as long as a proven id is being kept against an
      unproven one — a thread whose `session/load` was refused and fell back.
      Not persisted; goes with the process. */
  liveAcpSessionId: string | null;
  /** Why this process has no conversation in it, when that is the case. Set by
      the bridge's failed `session/load`, handed to every peer on attach, and
      cleared by the next spawn — the same lifetime as the process it describes. */
  historyLost: HistoryLost | null;
  /** The process was adopted at boot, not spawned by this server: it may hold a loopback key
      from an older build (`WorkflowEngine.resolveCaller`). */
  adoptedProcess?: boolean;
  createdAt: number;
  /** Epoch ms of the newest turn on this thread — the sidebar's order. A
      thread is recent because something was *said* in it, not because it was
      opened first, so this moves with every turn (once per turn: the journaled
      `turn_started`/`turn_ended`, never per streamed update) and starts at
      `createdAt`. Persisted; backfilled from the journal for rows written
      before it existed. */
  lastActivityAt: number;
  /** How the newest turn failed, or null when it did not — the message, capped
      at `LAST_ERROR_MAX`. Set and cleared by `emit` on the same journaled turn
      boundaries that move `lastActivityAt`, persisted with them, and reported
      by `list()`, so a thread that ended badly says so in a sidebar that has
      never opened it. A cancelled turn is a success on the wire and carries no
      error, so a Stop leaves this null. */
  lastTurnError: string | null;
  /** The newest `usage_update` this thread's own session reported — how full
      the agent says its context window is. Kept here rather than left to the
      client's fold of the journal, because it is current state and the journal
      is history: a resume's delta may not contain a reading at all. Handed to
      every attaching peer
      on `caught_up`, and written to the row at the turn boundary. Null for a
      runtime that reports no usage, which the ring draws as "—". */
  context: acp.UsageUpdate | null;
  /** Min/max measured turn rate and its weighted-average inputs. */
  tps: TpsStats | null;
  /** The goal the runtime last reported (AIR `_session/goal`), normalized —
      current state, so `caught_up` hands it over after the replay rather than
      leaving it to a window that may not hold the snapshot. In memory only:
      Codex re-publishes its persisted goal on load and resume, and Claude's
      lives and dies with its process, so a row would only ever be stale. Set
      by `emit` from the bridge's absolute `goal` event; null = none. */
  goal: ThreadGoal | null;
  /** Where the agent is in a browser, or a child's of this thread; null = in none.
      In memory only: the tabs it names do not outlive this server. */
  browser: ThreadBrowser | null;
  /** Events ever journaled for this session. `cursor` is an index into this,
      not into any array — the log itself is a table (see session-journal.ts),
      so nothing about a long thread is held in memory. */
  eventCount: number;
  /** null = no live process (loaded from disk / retired); revive via respawn. */
  proc: Handle | null;
  /** The ACP client driving that process. Goes with it. */
  bridge: AcpBridge | null;
  /** Every attached client. Agent events fan out to all of them. */
  peers: Set<Peer>;
  /** Rolling tail of the agent's stderr. When an agent answers a prompt with a
      bare "Internal error", this is where the reason actually is — so it is
      kept, capped, and handed to the client instead of only reaching the
      server's console. Reset with the process. */
  stderr: string[];
  /** Lines ever written to stderr; the retained tail is the last of them.
      Monotonic, so a mark taken now stays meaningful after the tail rolls. */
  stderrCount: number;
  /** stderrCount when the running turn's prompt was dispatched — everything
      after it is what this turn printed, and nothing older gets blamed on it. */
  stderrMark: number;
  detachedAt: number | null;
  /** Epoch ms this thread was deleted; null = live. Deleted threads keep their
      row (and their acpSessionId) so a delete stays undoable — purge is the
      only thing that forgets a thread. */
  deletedAt: number | null;
  /** Epoch ms this thread was pinned; null = not pinned. Server-side, so a pin
      made on one device is a pin on every device. */
  pinnedAt: number | null;
  /** Epoch ms this thread was hidden from the sidebar's default list; null =
      shown. Server-side, so it follows the thread to every device. */
  hiddenAt: number | null;
  /** Explicit notification choice; null = the default (`threadNotifies`). */
  notify: boolean | null;
  /** Epoch ms this thread was closed; null = open. Closing stops the process
      and takes the thread out of the default lists without trashing it —
      reopening brings it back. A signal's own thread is born open like any
      other. The `closed` tag is derived from this timestamp
      (`thread-tags.ts`). */
  closedAt: number | null;
  /** The thread's stored tags (`thread_tags.id`), in the order they were put
      on. The derived builtins (`deleted`/`hidden`/`closed`) are folded in at
      read time by `effectiveTagIds`, never stored here. */
  tagIds: string[];
  /** The profile `ask_agent` uses per agent id; an agent not in it is asked about. */
  askProfiles: AskProfiles;
  exited: boolean;
  /** Tail of this session's in-flight respawn chain, null when idle. A second
      respawn — a double-click, two tabs, model then effort changed in quick
      succession — queues behind the first instead of closing its not-yet-ready
      bridge, which is what used to reject the first call's `await bridge.ready`
      with the close reason and answer a fine respawn with 500 "respawning". */
  respawnChain: Promise<Session> | null;
  /** True while a respawn that is *keeping* this thread's journal is running its
      `session/load`. The load narrates the whole conversation back as ordinary
      updates, which is the duplicate the clear used to answer — so the flag is
      read by `emit` and those updates are dropped at the one chokepoint they
      both journal and fan out through. Set for the length of one spawn; see
      `respawnNow`. */
  quietLoad: boolean;
  /** Set while a respawn that *clears* the journal is running its handshake:
      the journaled events it emits are held here instead of appended, and
      the clear happens only once `bridge.ready` resolves — then they are
      replayed into the emptied log. A spawn that fails leaves the old journal
      exactly as it was. See `respawnNow`. */
  loadBuffer?: Array<[ThreadEvent, Peer | undefined, boolean]> | null;
  /** Original prompt text and attachment refs from old turn boundaries, aligned
      with user chunks while a `session/load` refills a cleared journal. */
  loadAttachmentTurns?: { text: string; attachments: AttachmentRef[] }[];
  /** The journal is this thread's conversation, whole: written live by a
      handshake that succeeded in *this* server run, not pruned since, and not
      forked from by a load that fell back to a fresh session. What lets a
      revive `session/resume` (no replay) and keep the log instead of clearing
      it for a `session/load` to refill. False at boot — an unclean stop may
      have lost the tail — so the first revive after one still loads. */
  journalClean: boolean;
  /** Takes this session's listeners off the process it is on (`wire`). */
  unwire: (() => void) | null;
  /** A config change waiting for the running turn to end — see `StagedConfig`.
      In memory, never a column: its whole lifetime is the turn it is held
      behind, and a server that restarted has killed that turn — except over a
      sandbox whose processes outlive the server, where it is saved with the
      process (`SavedSession.staged`) and put back at adoption. Cleared by the
      flush, by a cancel, and by any respawn (which has just applied something
      newer than it). */
  stagedConfig: StagedConfig | null;
  /** The staged change's auto-steer, armed while a turn runs and the patch
      holds something that turn can take (`autoSteerStaged`): when it fires,
      and the timer that fires it. In memory like the patch; null = the reader's
      own Steer now is the only way in. */
  stagedSteer: { at: number; timer: NodeJS.Timeout } | null;
  /** Tail of this thread's in-flight "send now" chain — cancel the turn, wait
      for it to settle, send. While it is set the auto-drain stands down, so
      the items it is about to send cannot also be drained by the turn it just
      cancelled. Null when idle. */
  queueChain: Promise<unknown> | null;
  /** How many rows this thread has in the queue table, as of the newest
      `emitQueue` (seeded by `reload`): the status reading is synchronous and
      cannot ask the database. */
  queued: number;
  /** The thread this one is a workflow step of (workflows.ts), else null. A
      child never pushes, is never idle-retired, is hidden from the sidebar and
      is never handed the workflow server itself. Persisted. */
  parentSessionId: string | null;
  /** What kind of child this is (`"ask"` or `"workflow"`), else null. Persisted. */
  childKind: string | null;
  /** The workflow run a step belongs to and its name, else null. Persisted. */
  childRunId: string | null;
  childRunName: string | null;
  /** Where this thread was forked from (`SessionManager.fork`), else null both.
      Provenance only — drawn as a chip, never followed by a query. A branch is
      its own thread in every other respect: sidebar-visible, push-enabled,
      retired and revived on its own clock. Persisted. */
  forkedFromSessionId: string | null;
  forkedFromTurnId: string | null;
  /** The passage an aside was started on, else null. Persisted. */
  asideQuote: string | null;
  /** The board task this thread was started on (`task-threads.ts`), else null.
      A pointer, not a foreign key: the spawn reads it fresh every time, so a
      deleted task is simply no task. Persisted. */
  taskId: string | null;
  /** The git worktree this thread runs in, project-relative, or null for the
      project's own cwd (`git.createWorktree`). Chosen on the draft, never
      moved: the agent names its conversation by the cwd it ran in. */
  worktree: string | null;
  /** How this thread answers the agent's own questions, or null for the
      ordinary thread with a human in front of it (`autonomy.ts`).

      In memory only — deliberately NOT a column. It is set when something
      starts an unattended run and it dies with the process, because a run a
      person later revives by hand is a thread with a human in front of it and
      must not inherit a standing grant from whatever started it. Persisting it
      would make "open last night's run and continue it" silently autonomous,
      which is exactly the surprise this feature cannot afford. It does survive
      a *respawn* — a profile change, a revive inside the run — because the
      field is on the session and the bridge reads it back through its host
      rather than being handed it at spawn. */
  autonomy: AutonomyPolicy | null;
  /** The run deadline's timer. Armed once, on the SESSION, when a policy naming
      `maxRunSeconds` is set — never per prompt: a queue drain starts a second
      turn on the same run, and a deadline that reset with each turn would not
      be a deadline. Cleared by `retire`. */
  deadline: ReturnType<typeof setTimeout> | null;
  /** How many of this thread's questions fell through to `askFallback` because
      nobody came. What lets a caller call such a run *blocked* — a state a
      person can act on — rather than merely finished, and distinct from a run
      that was refused something by policy and carried on to say so. Goes with
      the process; nothing durable reads it yet. */
  autonomyBlocked: number;
  /** Why the harness cancelled this thread's turn, when it was the harness and
      not a person. A Stop and a run deadline are the same `stopReason:
      "cancelled"` on the wire, and the caller waiting on the turn has no other
      way to tell "the user pressed Stop" from "this run ran out of time".
      Cleared with the process. */
  cancelReason: "deadline" | null;
  /** The profile this process was actually spawned on. Equal to `profileId`
      until the thread is moved to another provider without restarting, and the
      gap is what says the child's env — its credentials, and for Claude Code
      the model ids pinned into its side-job and alias vars — is out of date and
      has to be repaired on the wire (`gatewayStateOf`). Goes with the process. */
  spawnProfileId: string;
  /** Whether this process talks to its provider through the harness's shim. A
      thread whose profile has no base URL (the virtual Default) does not, and
      nothing about its provider can be changed under it. */
  viaGateway: boolean;
  /** True only while this process has the profile-provided web-search MCP. */
  websearchViaMcp: boolean;
  /** toolCallIds of in-flight web-search/fetch calls, so a streamed update for
      any *other* tool never touches the usage ledger. Owned by the process —
      reset with it. */
  websearchCalls: Set<string>;
  /** Which door this process's model calls come through (`model-calls/index.ts`
      `chooseDoor`), or null with no process. Chosen at spawn, for the life of
      the process — the double-count guard: a `usage_update` rows only here when
      `kind` is `"usage"`. */
  calls: ChosenDoor | null;
}

/** How long to wait after 'exit' for the agent's stdio to close before telling
    the peers anyway — a grandchild holding a pipe must not strand them. */
const EXIT_DRAIN_MS = 250;

const JOURNALED = new Set<string>(JOURNALED_EVENTS);

/** A WebSocket close reason is capped at 123 bytes by the protocol, and `ws`
    throws rather than truncating — which, in an exit handler, would take the
    server down instead of closing the socket. Trim by whole characters so a
    multi-byte one can't be cut in half. */
function truncateReason(reason: string): string {
  let text = reason.replace(/\s+/g, " ").trim();
  if (Buffer.byteLength(text, "utf8") <= 120) return text;
  text = text.slice(0, 116);
  while (Buffer.byteLength(text, "utf8") > 116) text = text.slice(0, -1);
  return `${text}…`;
}

/**
 * The project's MCP servers, in the shape `session/new` takes.
 *
 * The browser used to send these — it no longer speaks to the agent, and the
 * server already holds the links (join tables, so nothing dangling can be in
 * them). ACP's stdio variant carries no `type` discriminator, so ours is
 * stripped on the way out.
 */
/**
 * The linked library rows as what `session/new` takes. A `builtin` row is a
 * handle, not a definition: it resolves here, at spawn, to the harness's own
 * server with live config and the thread's project in its env — and to
 * nothing when that server cannot run (search unconfigured), because a linked
 * tool that cannot answer is worse than an absent one.
 */
export async function mcpServersFor(
  links: Pick<LinkSet, "mcpServerIds">,
  project: Pick<Project, "id">,
  /** The `agents` server — every way of handing work to another worker, the
      workflow shapes included. Null for a thread that is itself a child (one
      level, never a tree) and for a caller with no thread behind it. */
  agents: StdioMcpServer | null = null,
  /** The `harness` server — the agent managing this harness. Top-level threads
      only, like `agents`. */
  harness: StdioMcpServer | null = null,
  /** The `browser` server — the project's browser. Children get it too: it is
      a capability, not delegation. Null with no thread or no Chrome. */
  browser: StdioMcpServer | null = null,
  /** The `plan` server — the thread's plan on the task board. Top-level
      threads only: a subagent's report goes to its caller, which keeps the plan. */
  plan: StdioMcpServer | null = null,
  /** The `inbox` server — the thread's own feed. Top-level threads only, like `plan`. */
  inbox: StdioMcpServer | null = null,
): Promise<{ servers: acp.McpServer[]; skipped: string[] }> {
  const linked = new Set(links.mcpServerIds);
  const servers: acp.McpServer[] = [];
  /** Linked rows that resolved to nothing and *could* have resolved to
      something — an OAuth server nobody has connected. Not an error and not
      journaled: nothing failed, the thread simply spawned without a tool it
      was never able to use. */
  const skipped: string[] = [];
  for (const s of (await mcpLibrary.list())) {
    if (!linked.has(s.id)) continue;
    if (s.type === "builtin") {
      const built =
        s.builtin === "web-search"
          ? await websearchServer()
          : s.builtin === "knowledge"
            ? knowledgeServer(project)
            : s.builtin === "agents"
              ? agents
              : s.builtin === "browser"
                ? browser
                : s.builtin === "plan"
                  ? plan
                  : s.builtin === "inbox"
                    ? inbox
                    : harness;
      if (built) servers.push(built);
    } else if (s.type === "http") {
      /* An OAuth row is handed to the agent as the shim's loopback URL, never
         its own: the token is short-lived and the child must never hold it
         (mcp-shim.ts). Unconnected, it is not advertised at all — the rule the
         built-in web-search row already sets, that a tool which cannot answer
         is worse than an absent one. The user's static headers still travel,
         since a row may carry both. */
      if (s.auth !== "oauth") servers.push({ type: "http", name: s.name, url: s.url, headers: s.headers });
      else {
        const proxied = (await isMcpConnected(s.id)) ? mcpProxyUrlFor(s.id) : "";
        if (proxied) servers.push({ type: "http", name: s.name, url: proxied, headers: s.headers });
        else skipped.push(s.id);
      }
    } else {
      servers.push({ name: s.name, command: s.command, args: s.args, env: s.env });
    }
  }
  return { servers, skipped };
}

/**
 * The harness's own `web-search` MCP server, synthesized at spawn from
 * `data/config.json` — never a stored library row, so the credentials come
 * live and a config edit is picked up on the next session/new or respawn.
 * Null when search is not configured (a thread must not advertise tools that
 * cannot answer). The environment is mapped onto the stdio `McpServerStdio.env`
 * shape the agent spawns the server with.
 */
/** A stdio `McpServerStdio`-shaped def, but with `type` omitted — ACP's stdio
    variant carries no discriminator, and that is the shape `session/new` takes
    (see the `mcpServersFor` mapping). Narrowed here so `command`/`args`/`env`
    are typed rather than buried in the `McpServer` union. */
export type StdioMcpServer = {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
};

/**
 * The harness's own `web-search` MCP server, synthesized from the default
 * `search_providers` row — the library row that links it stores nothing, so the
 * backend and its key come live and an edit is picked up on the next
 * session/new or respawn. Null when no backend is configured: a thread must
 * not advertise tools that cannot answer, however it was linked.
 *
 * Async because the backend is a row now rather than a block in a file that was
 * already loaded into memory; `mcpServersFor` was already awaiting this
 * function's result, so the spawn path did not change shape.
 */
export async function websearchServer(): Promise<StdioMcpServer | null> {
  const provider = await defaultSearchProvider();
  if (!provider) return null;
  return harnessMcpServer(WEB_SEARCH_SERVER_NAME, "websearch-mcp", toMcpServerEnv(provider));
}

/**
 * A harness-owned stdio MCP server as the agent will spawn it. The script sits
 * beside this module — `dist/` when built, `src/` under tsx (`pnpm dev`,
 * `pnpm start`, the tests) — and under tsx it is a `.ts` file with no `.js`
 * next to it, so node must be handed tsx's CLI to run it, exactly as pnpm runs
 * the server itself. `script` is a path relative to this module's directory, so a
 * file in a subfolder (`workflows/manual`) resolves the same way in both modes:
 * `tsconfig.build.json` emits `src/**` to `dist/**` with `rootDir: src`, so no
 * build list needs the entry. Blindly appending `.js` pointed every dev server at a
 * file that did not exist, and the agent reported it as the MCP server
 * closing the connection before `initialize` answered.
 */
export function harnessMcpServer(name: string, script: string, env: StdioMcpServer["env"]): StdioMcpServer {
  const here = fileURLToPath(import.meta.url);
  const dir = dirname(here);
  const args = here.endsWith(".ts")
    ? [fileURLToPath(import.meta.resolve("tsx/cli")), join(dir, `${script}.ts`)]
    : [join(dir, `${script}.js`)];
  return { name, command: process.execPath, args, env };
}

/** The harness's own `knowledge` MCP server. The project's id is injected
    into the server's env so every query is scoped to the workspace this
    session runs in — which is why it cannot be a stored command. The
    connection string goes with it: the subprocess opens its own connection to
    the same database, and must not import `config.ts` to find it. */
export function knowledgeServer(project: Pick<Project, "id">): StdioMcpServer {
  return harnessMcpServer(
    KNOWLEDGE_SERVER_NAME,
    "knowledge-mcp",
    toKnowledgeServerEnv(project.id, databaseUrl()),
  );
}

/**
 * The harness's own `agents` MCP server: the one `agent` tool, and the workflow
 * library beside it.
 *
 * The only thing it is handed is the loopback URL that names the calling thread
 * (`/wf/<key>/<sessionId>`): the server process cannot reach the SessionManager,
 * so it drives the run over HTTP, and the key in that path is what lets the
 * route act for exactly this thread and no other.
 *
 * The workflow shapes of `agent` are always on: a runtime with an engine of
 * its own has it switched off when this server is linked (`workflowViaMcp`),
 * so linking the server IS choosing ours. It used to be a second stdio server
 * — `workflow` — which meant a model with two tool families doing one thing.
 *
 * `roles` is the thread's helper-model vocabulary, resolved to model ids: a
 * role means nothing to another pair, so the tool resolves one on the server
 * for the thread's own pair only.
 */
export function agentsServer(
  session: Pick<Session, "id">,
  runner: WorkflowUrlSource,
  opts: { roles: { id: string; label: string; description: string; model: string }[] },
): StdioMcpServer {
  return harnessMcpServer(AGENTS_SERVER_NAME, "agents-mcp", [
    { name: "AGENTS_URL", value: runner.urlFor(session) },
    { name: "AGENTS_WORKFLOWS", value: "1" },
    ...(opts.roles.length ? [{ name: "AGENTS_ROLES", value: JSON.stringify(opts.roles) }] : []),
  ]);
}

/** The harness's own `harness` MCP server: the agent managing this harness —
    tasks and boards, profiles, projects. Its loopback is the workflow runner's
    key under `/hm`, so the tool call acts for exactly this thread. */
export function harnessServer(session: Pick<Session, "id">, source: HarnessUrlSource): StdioMcpServer {
  return harnessMcpServer(HARNESS_SERVER_NAME, "harness-mcp", [{ name: "HARNESS_URL", value: source.harnessUrlFor(session) }]);
}

/** The harness's own `plan` MCP server: the thread's plan and todos, kept on a
    task (`plan-mcp.ts`). It rides the same `/hm` loopback as `harness` — one
    credential — and is handed the thread's id, which names the plan it reads and
    writes. */
export function planServer(session: Pick<Session, "id">, source: HarnessUrlSource): StdioMcpServer {
  return harnessMcpServer(PLAN_SERVER_NAME, "plan-mcp", [
    { name: "HARNESS_URL", value: source.harnessUrlFor(session) },
    { name: "PLAN_SESSION", value: session.id },
  ]);
}

/** The harness's own `inbox` MCP server: what the agent posts for a person while
    it works (`inbox-mcp.ts`), over the same `/hm` loopback as `plan`. */
export function inboxServer(session: Pick<Session, "id">, source: HarnessUrlSource): StdioMcpServer {
  return harnessMcpServer(INBOX_SERVER_NAME, "inbox-mcp", [
    { name: "HARNESS_URL", value: source.harnessUrlFor(session) },
    { name: "INBOX_SESSION", value: session.id },
  ]);
}



export interface SessionEvents {
  /** Fired only while no client is attached — used for push notifications. */
  onPermissionRequest?: (session: Session, ask: Waiting) => void;
  /** The agent asked the user something (elicitation/create) with nobody
      attached to answer. Same push case as a permission, different sentence. */
  onElicitationRequest?: (session: Session, ask: Waiting) => void;
  /** `error` is the error the prompt failed with, when it failed. `promptText`
      is the message that opened the turn, so a notification can say what was
      asked and not merely that something finished. `reply` is the prose the
      turn closed on (`AcpBridge.closingProse`), so it can be read for a
      question to the reader (`classify/turn-end.ts`). */
  onTurnEnd?: (session: Session, error?: unknown, promptText?: string, reply?: string) => void;
  /** Whether a command that has held its turn for a minute can go to the
      background (`classify/long-command.ts`). */
  canGoToBackground?: (session: Session, command: LongCommand) => Promise<boolean>;
  /** It can, and nobody is attached to be offered it. */
  onBackgroundSuggested?: (session: Session, label: string) => Promise<void>;
  /** The process is gone — retired, collapsed, or the thread deleted. Fired
      for every session, live or not; the workflow runner cancels whatever this
      thread was orchestrating. */
  onProcessGone?: (session: Session) => void;
  /** A turn ended, whoever is watching (unlike `onTurnEnd`): the thread is no
      longer mid-turn. The browser claim gate rechecks on it. */
  onTurnSettled?: (session: Session) => void;
}

/**
 * What a top-level thread did, said to whoever listens (the signal engine's
 * `thread.*` and `pending.asked` events). Facts the bridge already has — ids,
 * a stop reason, usage — never transcript content: the server does not
 * interpret a `session/update`. Fired whether or not anyone is watching,
 * unlike the push hooks above.
 */
export type HarnessThreadEvent =
  | { kind: "turn_ended"; session: Session; turnId: string; error: string | null; interrupted: boolean; tokens: number | null }
  | { kind: "created"; session: Session }
  | { kind: "trashed"; session: Session }
  | { kind: "pending"; session: Session; request: "permission" | "elicitation"; requestId: string };

/** What the manager needs from the workflow runner (workflows.ts) to hand a
    thread the `workflow` MCP server: the loopback URL that names the caller.
    An interface rather than the class so the two modules do not import each
    other — the runner is injected at boot (`setWorkflowRunner`). */
export interface WorkflowUrlSource {
  urlFor(session: Pick<Session, "id">): string;
  /** Whether the thread still has an ask or workflow run going. Consulted whenever a bridge is
      created, because `setRunsActive` lives on the bridge and a new one starts with it false. */
  hasLive?(sessionId: string): boolean;
  /** The (profile, agent) pairs an ask can reach — the agents suggestion's list. */
  pairs(parent: Session): Promise<{ profileId: string; profile: string; agentId: string; agent: string; installed: boolean; models: string[]; current: boolean }[]>;
}

/** What the manager needs from the workflow runner to hand a thread the
    `harness` MCP server: the same per-boot key and port under its own path
    (`/hm`), so managing the harness rides the runner's one loopback credential
    rather than minting a second. */
export interface HarnessUrlSource {
  harnessUrlFor(session: Pick<Session, "id">): string;
}



/** A turn's outcome as `whenTurnSettled` reports it. */
export interface TurnOutcome {
  error?: WireError;
  interrupted: boolean;
}

/** How long a hold — a turn held on a failure, or a pause the user asked for,
    turn or no turn — keeps its process alive with nobody attached. Long,
    because a hold exists to be come back to — but finite, because rate limits
    are common and a leaked process per one is not. */
const HELD_TURN_MAX_MS = 6 * 60 * 60_000;

/** A retired thread held for boot adoption (`SessionManager.claimForAdopt`). */
export interface AdoptClaim {
  sessionId: string;
  acpSessionId: string;
  /** What the previous server saved of the session. Present = the bridge is
      rebuilt from it and the agent is asked nothing; absent (a row from before
      sessions were saved) = the session is re-opened, as it always was. */
  saved?: SavedSession;
  release(): void;
}

/** How long a reader waits for a thread held for boot adoption to be bound. An attach
    asks the agent nothing and binds in milliseconds; this bounds the fallback, a
    `session/resume` or `session/load` per thread for a row that saved no session. Past
    it the reader gets the archived view and the ordinary reattach picks the live one up. */
const ADOPT_WAIT_MS = 20_000;

export class SessionManager {
  private sessions = new Map<string, Session>();
  private workspaceMaterializations = new Map<string, Promise<void>>();
  /** Server-side subscribers to a session's events (the workflow runner
      mirroring a step into its parent). Tapped after the journal, whether or
      not a peer is attached. */
  private subscribers = new Map<string, Set<(event: ThreadEvent) => void>>();
  /** One-shot waiters for a turn to settle, by session — see `whenTurnSettled`. */
  private turnWaiters = new Map<string, { turnId: string; settle: (outcome: TurnOutcome) => void; fail: (error: Error) => void }[]>();
  /** Injected at boot; null means no thread is handed the workflow server. */
  private workflowRunner: (WorkflowUrlSource & HarnessUrlSource & CdpUrlSource) | null = null;
  /** The event-journal concern — the buffered writes, the reads that flush
      first, the turn-boundary math and the replay framing — extracted to
      session-journal.ts. The manager decides when; the journal knows the table. */
  private log = new SessionJournal(db);
  /** How long a thread nobody has open keeps its process (`sweepIdle`). */
  private idleMinutes: number;

  /** The idle sweep, once: retire every thread nobody has had open for
      `idleMinutes`, except those still working. Its own method so a test can
      run it at a chosen `now`. */
  sweepIdle(now = Date.now()): void {
    for (const s of this.sessions.values()) {
      /* Not a thread mid-turn: a parent blocked inside a workflow call with
         no browser open was being retired under it. And never a workflow
         step, which has no peers by design — its lifetime is its run's. */
      /* A held turn is still `promptActive`, so it would keep its process
         alive forever with nobody reading it — whether the runtime held it
         on a failure or the user paused it. And a pause with no turn open is
         the other way round: nothing is active, so the ordinary sweep would
         retire it and the revive would come back unpaused, silently. So any
         hold is kept off the sweep, and given up on after the same long
         while — a cancel, which lifts the hold and ends the turn cleanly,
         parks the queue and leaves no error card — and the ordinary sweep
         retires it next time round. Generous, because the whole point of a
         hold is that somebody may come back to it. */
      const bridge = s.bridge;
      if (bridge?.paused && bridge.heldSince !== null && s.peers.size === 0) {
        if (now - bridge.heldSince > HELD_TURN_MAX_MS) {
          console.warn(`[${s.id.slice(0, 8)}] hold (${bridge.pausedReason}) gave up after ${Math.round(HELD_TURN_MAX_MS / 3_600_000)}h with no reader`);
          void bridge.cancel().catch(() => {});
        }
        continue;
      }
      /* Nor a thread whose children are still working (`background`: a live
         ask or workflow run, or a runtime's own background task) — retiring
         it cancels them all (`onProcessGone`), and the answer they owe it
         would have nobody to wake. */
      if (s.parentSessionId || bridge?.promptActive || bridge?.background || this.workflowRunner?.hasLive?.(s.id)) continue;
      if (!s.exited && s.peers.size === 0 && s.detachedAt && now - s.detachedAt > this.idleMinutes * 60_000) {
        this.retire(
          s,
          `Nobody had this thread open for ${this.idleMinutes} minutes, so its agent process was stopped to free it. The conversation is kept — sending a message starts the agent again.`,
        );
      }
    }
  }

  /** The one listener for `HarnessThreadEvent`s; set by the signal engine. */
  harnessEvent: ((event: HarnessThreadEvent) => void) | null = null;

  /** Servers a thread gets because of what spawned it, not what it links: the
      signal engine hands an Agent turn's thread its `signals` server here. Read
      at every spawn, so a respawn keeps it. */
  extraMcp: ((session: Session) => Promise<StdioMcpServer | null>) | null = null;

  /** Said, never thrown: a listener's failure is not the thread's. */
  sayHarness(event: HarnessThreadEvent): void {
    if (!this.harnessEvent || event.session.parentSessionId) return;
    try {
      this.harnessEvent(event);
    } catch (err) {
      console.error("[sessions] harness event listener failed", err);
    }
  }

  constructor(
    private events: SessionEvents = {},
    idleMinutes = 30,
    private journalRetentionDays = 30,
  ) {
    /* A quota probe is a second copy of the runtime's CLI on the same login, so
       it must not be spawned while one of ours is holding it — see the header in
       quota.ts. The manager owns the children, so it is what answers. */
    setRuntimeLiveCheck((agentId) => {
      for (const s of this.sessions.values()) if (s.proc && s.agentId === agentId) return true;
      return false;
    });
    /* Sessions from before the last server restart: the processes are gone, but
       the thread identity remains and the client can revive it (respawn +
       session/load), which is the agent's account and the canonical one.

       Their event logs used to be deleted right here, which enforced that rule
       by making the journal impossible to mistake for the conversation. It also
       meant a thread could not be *read* without spawning an agent to re-narrate
       it — several seconds and a live child process to scroll back through
       yesterday's work. Keeping the rows separates the two concerns instead:
       reading is served from the log, resuming still goes through the agent, and
       `respawnNow` clears the log before the load refills it so the two can
       never be stitched together. */
    /* The constructor cannot await, and both of these read the database. They
       are held on `ready` instead, and every entry point that touches
       `this.sessions` waits for it — `reload` ends by *purging* every session
       whose row it did not see, so a `create` that raced it had its thread
       deleted out from under the caller. */
    this.ready = (async () => {
      // Timed because this is the one boot phase that scales with the data (journal
      // retention, then every thread row); see boot-timing.ts for the rest.
      const pruneStart = Date.now();
      await this.pruneJournals();
      const reloadStart = Date.now();
      await this.reload();
      console.log(
        `[boot] sessions: prune ${reloadStart - pruneStart}ms, reload ${Date.now() - reloadStart}ms (${this.sessions.size} threads)`,
      );
    })().catch((error) => console.error("[sessions] boot read failed", error));

    /* What answers a `/gw/<key>/s/<id>/…` request. The shim asks per request
       rather than being told at spawn, which is the whole of "the endpoint,
       credentials and model behind a running child are still ours to change"
       — see `applyConfig`. */
    setGatewaySessionResolver(async (id) => await this.gatewayStateOf(id));
    /* And what answers the same question for a *draft*, which has no row yet —
       a prewarmed process is spawned against its id before `create` is called,
       so its first calls arrive for a thread the manager has never heard of.
       The shim only asks this after `gatewayStateOf` said no, and the registry
       forgets the pair on the same claim that gives the process away, so a real
       thread is never answered from here. */
    setGatewayDraftResolver((id) => {
      const pair = draftPairOf(id);
      if (!pair) return undefined;
      /* A draft's answer carries no model: nothing has picked one for a thread
         that does not exist, and rewriting the child's id would be a guess at a
         billing decision. It is the pair and nothing else. */
      return { ...pair, model: "", effort: "", rewriteModel: false };
    });
    this.idleMinutes = idleMinutes;
    setInterval(() => this.sweepIdle(), 60_000).unref();
    /* A warm process nobody claimed, on the same clock as the idle sweep: one
       timer for the whole registry rather than one per entry, and the TTL —
       not a client's cancel, which may never arrive — is what ends it. */
    setInterval(() => sweepPrewarm(), 60_000).unref();
    // Retention is checked at boot and then hourly, so a server that runs for
    // months does not accumulate every thread it ever ran.
    setInterval(async () => this.pruneJournals(), 3_600_000).unref();
    /* Uploads nobody ever sent, on the same clock. An attachment is claimed by
       the prompt that references it (see attachments.ts); one that never was
       is a draft the user abandoned, and keeping it is a disk leak with no
       reader. */
    void sweepAttachments().catch((error) => console.error("[attachments] sweep failed", error));
    setInterval(() => {
      void sweepAttachments().catch((error) => console.error("[attachments] sweep failed", error));
    }, 3_600_000).unref();
  }

  /**
   * (Re)build the in-memory map from the sessions table.
   *
   * At boot every row is process-less. Called again after a backup import,
   * where some threads may be live: one with a running process is left exactly
   * as it is (the import retired every thread it touched first, so a live one
   * is by definition one the bundle did not name), a process-less one is
   * rebuilt from its row — its peers, if any are reading the archive, are
   * closed so they reconnect to the new log — and one whose row is gone
   * (`replace` mode) is dropped.
   */
  /** The boot read (`pruneJournals` + `reload`), which the constructor starts
      and every public entry point awaits before it touches `this.sessions`. */
  readonly ready: Promise<void>;

  async reload(): Promise<void> {
    const counts = await this.log.nextSeqBySession();
    /* Rows written before `last_activity_at` existed carry 0, and a thread
       that has never been ordered by activity would sort to the bottom of a
       list it may well belong at the top of. The journal already knows when it
       was last written to, so the backfill is one grouped scan here rather
       than a migration — and it is written back, so it happens once. */
    const activity = await this.log.lastActivityBySession();
    const queued = await countQueued();
    const rows = await db.select().from(sessionsTable);
    const links = await readLinks(SESSION_LINKS, rows.map((r) => r.id));
    const seen = new Set<string>();
    const backfilled: Session[] = [];
    for (const row of rows) {
      seen.add(row.id);
      const current = this.sessions.get(row.id);
      if (current && !current.exited) continue;
      if (current)
        this.closePeers(current, 4000, "The server reloaded this thread's record, so its connection was replaced.");
      const lastActivityAt =
        row.lastActivityAt || activity.get(row.id) || row.createdAt;
      const session: Session = {
        ...row,
        lastActivityAt,
        links: links.get(row.id) ?? emptyLinks(),
        acpSessionId: row.acpSessionId ?? undefined,
        // Rows written before the mode column existed never picked one —
        // null is the agent's default, which is exactly what they had.
        modeId: row.modeId ?? null,
        // Same for the rest of the agent's selectors: a row written before the
        // column existed never recorded one, and "none recorded" is the empty
        // set, not a reason to restore anything.
        configChoices: row.configChoices ?? {},
        // A thread that names no helper reads as the empty map — the same thing
        // a row written before the column existed was.
        helperModels: row.helperModels ?? [],
        // Null on a row from before the set existed: the old boolean decides,
        // and a row older than that never asked either way, which is on.
        suggestKinds: suggestKindsOf(row.suggestKinds, row.suggestFollowups),
        // Null on a row from before the set existed: the legacy switch decides.
        uiGroups: uiGroupsOf(row.uiGroups, row.uiBlocks),
        personaId: row.personaId ?? null,
        // A row from before tags existed never carried any; the derived
        // builtins still read off its timestamps in `meta`.
        tagIds: row.tagIds ?? [],
        systemPersonaId: row.systemPersonaId ?? null,
        personaPending: row.personaPending ?? false,
        askProfiles: row.askProfiles ?? {},
        titleFromPrompt: null,
        profile: null,
        project: null,
        liveAcpSessionId: null,
        historyLost: null,
        goal: null,
        browser: null,
        /* Picked up where the last process left it, because the rows it wrote
           are still there — see SessionJournal.nextSeqBySession for why a
           count that restarted at 0 would collide. */
        eventCount: counts.get(row.id) ?? 0,
        stderr: [],
        stderrCount: 0,
        stderrMark: 0,
        proc: null,
        bridge: null,
        peers: new Set(),
        detachedAt: Date.now(),
        exited: true,
        respawnChain: null,
        quietLoad: false,
        journalClean: false,
        unwire: null,
        stagedConfig: null,
        stagedSteer: null,
        queueChain: null,
        queued: queued.get(row.id) ?? 0,
        /* Autonomy is not a column and never revives with a thread: a run a
           person opens by hand tomorrow is a thread with a human in front of
           it, and it must not come back holding last night's standing grant.
           See `Session.autonomy`. */
        autonomy: null,
        deadline: null,
        autonomyBlocked: 0,
        cancelReason: null,
        // All three belong to a process, and there is none until this thread is
        // revived — the spawn that revives it sets them from the row it reads.
        spawnProfileId: row.profileId,
        viaGateway: false,
        websearchViaMcp: false,
        websearchCalls: new Set(),
        calls: null,
      };
      this.sessions.set(row.id, session);
      if (row.lastActivityAt !== lastActivityAt) backfilled.push(session);
    }
    for (const session of backfilled) this.persist(session);
    for (const [id, session] of this.sessions) {
      if (seen.has(id)) continue;
      this.closePeers(session, 4000, "This thread is no longer on the server.");
      this.retire(session, "This thread is no longer on the server, so its agent process was stopped.");
      this.sessions.delete(id);
    }
  }

  /**
   * Stop every running process (or only the named threads') and detach their
   * peers, ahead of a backup import that is about to rewrite their rows. The
   * threads stay — a retired thread revives on the next send, as usual.
   */
  retireAll(ids?: Iterable<string>): void {
    const targets = ids ? [...ids].map((id) => this.sessions.get(id)).filter((s): s is Session => Boolean(s)) : [...this.sessions.values()];
    for (const session of targets) {
      this.closePeers(session, 4000, "A backup was imported, which restarts every thread it touched.");
      if (!session.exited)
        this.retire(
          session,
          "A backup was imported over this thread, so its agent process was stopped. The conversation is kept — sending a message starts the agent again.",
        );
    }
  }

  /**
   * The process is exiting. Retire every live session — which kills the agent
   * children instead of orphaning them and journals each turn's last event —
   * and land whatever `appendEvent` buffered for the next tick, which a bare
   * `process.exit()` would silently drop. Idempotent; the signal handler in
   * index.ts awaits a bounded drain after calling this so the SIGTERM→SIGKILL
   * escalation timers elsewhere get a chance to fire.
   */
  shutdown(): Promise<void> {
    /* Warm processes nobody claimed end in both modes: a draft's agent is not
       a thread's, so it is never one a restart keeps (`prewarm.ts`). */
    drainPrewarm();
    if (durable) return this.shutdownDurable();
    for (const session of this.sessions.values()) {
      /* 1001 ("going away"), not 4000: a deploy says nothing about the thread,
         so the client's ladder reattaches on its own once the server is back,
         instead of drawing a dead thread with a Revive button. */
      this.closePeers(session, 1001, "The server shut down, which stops every agent process with it.");
      if (!session.exited)
        this.retire(
          session,
          "The server shut down, which stops every agent process with it. The conversation is kept — sending a message starts the agent again.",
        );
    }
    pool.drain(); // the warm ones nobody is on
    this.log.flush();
    return Promise.resolve();
  }

  /**
   * Shutdown over a durable sandbox (`DAEDALUS_SANDBOX=hosted`): the agents
   * keep running for the next server to adopt (`adopt-boot.ts`). So nothing is
   * closed — closing a bridge rejects its in-flight prompt, and a turn that is
   * still running must stay open in the journal for `adoptTurn` to end. The
   * handles are let go (sockets closed, hosts buffering), then every row is
   * written once the wire has stopped moving, and the rows stay.
   */
  private async shutdownDurable(): Promise<void> {
    for (const session of this.sessions.values()) {
      this.closePeers(session, 1001, "The server is restarting. Its agents keep running; this thread reattaches on its own.");
    }
    detachAllConnections();
    await new Promise((resolve) => setTimeout(resolve, 50)); // frames already read finish their hop
    await flushAllProcessStates();
    await this.log.flush();
  }

  /** Bridge construction for an adopted connection (`claimForAdopt` → `bindAdopted`). */
  private readonly adopting = new Map<string, { conn: AcpConnection; made: () => void }>();
  /** Threads claimed for boot adoption and not yet bound, by session id. A reader
      that arrives in that window waits on it (`whenAdopted`) rather than being
      shown an archived thread with a turn that is about to finish. */
  private readonly adoptHolds = new Map<string, Promise<unknown>>();

  /**
   * Resolves once a thread claimed for boot adoption has its bridge (or the
   * adoption gave up), at most `ADOPT_WAIT_MS` — so a client that reconnects
   * the moment the server listens gets the live thread, and the turn that ended
   * while the server was down arrives before its first frame, not after a reload.
   * Instant for every thread that is not being adopted.
   */
  async whenAdopted(id: string): Promise<void> {
    const hold = this.adoptHolds.get(id);
    if (!hold) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      hold.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ADOPT_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  /**
   * Boot adoption, step one: take the retired thread that owns this agent
   * session, before the server listens, so a send that races the adoption
   * queues behind it (the same chain `respawn` serialises on) instead of
   * spawning a second process. Null = no such thread to bind.
   *
   * `saved` names the thread outright. Without it the thread is found by the
   * agent session id on its row, which two threads can share (an import is a
   * pointer) and which a thread running on a fallback session does not carry.
   */
  claimForAdopt(acpSessionId: string, saved?: SavedSession): AdoptClaim | null {
    const claimable = (s: Session): boolean => s.exited && !s.bridge && s.deletedAt === null;
    let found: Session | undefined;
    if (saved) {
      const named = this.sessions.get(saved.threadId);
      if (named && claimable(named)) found = named;
    } else {
      for (const s of this.sessions.values()) if (s.acpSessionId === acpSessionId && claimable(s)) found = s;
    }
    if (!found) return null;
    const session = found;
    session.adoptedProcess = true; // its tools may call back before the bind
    let open!: () => void;
    const hold = new Promise<Session>((resolve) => (open = () => resolve(session)));
    session.respawnChain = hold;
    this.adoptHolds.set(session.id, hold);
    return {
      sessionId: session.id,
      acpSessionId,
      ...(saved ? { saved } : {}),
      release: () => {
        if (session.respawnChain === hold) session.respawnChain = null;
        if (this.adoptHolds.get(session.id) === hold) this.adoptHolds.delete(session.id);
        open();
      },
    };
  }

  /**
   * Step two: open the claimed thread's bridge on the adopted connection. It is
   * the ordinary revive (`respawnNow`) with the journal kept — the process is
   * live and the log is the conversation — minus the spawn, and minus the
   * session request: the bridge is rebuilt from `claim.saved` (`attachSession`),
   * because the session is still live and re-opening it can end its turn. Only
   * a claim with nothing saved falls back to `session/resume` where the journal
   * is whole and the agent offers it, `session/load` (replay dropped as
   * `quietLoad`) otherwise. Never throws; null = the thread stays retired and
   * revives on its next send, as before.
   */
  async bindAdopted(claim: AdoptClaim, conn: AcpConnection, made: () => void): Promise<AcpBridge | null> {
    const session = this.sessions.get(claim.sessionId);
    try {
      if (!session || !session.exited || session.bridge) return null;
      const [profile, project] = await Promise.all([getProfile(session.profileId), getProject(session.projectId)]);
      if (!profile || !project) return null;
      this.adopting.set(session.id, { conn, made });
      await this.respawnNow(session, profile, session.agentId, project, session.model, session.effort, {
        keepJournal: true,
        revive: true,
        ...(claim.saved ? { attach: claim.saved } : {}),
      });
      // After the bind: a patch staged before it would be folded into a spawn that is not one.
      if (claim.saved?.staged && !session.stagedConfig) this.setStaged(session, claim.saved.staged);
      return session.bridge;
    } catch (error) {
      console.warn(`[adopt] ${claim.sessionId.slice(0, 8)} could not be bound: ${describe(error)}`);
      return null;
    } finally {
      this.adopting.delete(claim.sessionId);
      made();
    }
  }

  /**
   * Write one session's durable fields. This used to rewrite the whole list on
   * every title sniff and every model change; now it touches one row, so it
   * stays cheap however many threads exist.
   *
   * **An UPDATE, never an upsert — this cannot create a row.** Two reasons, and
   * both were bugs:
   *
   *  - `INSERT … ON CONFLICT DO UPDATE` takes `FOR UPDATE` on the row, which
   *    conflicts with the `FOR KEY SHARE` every insert into `session_events`
   *    takes on its parent while the journal's flush transaction is open. A
   *    streaming turn flushes constantly, so the title sniff behind the first
   *    prompt — which is what makes that prompt's reply — waited seconds for a
   *    batch of its own events to commit. A plain UPDATE that leaves the key
   *    alone takes `FOR NO KEY UPDATE`, which does not conflict.
   *  - Several of these writes are started and not awaited (the agent's session
   *    id, a title the agent sent, the title sniff), so one can land after the
   *    `purge` that was meant to be the end of the thread. An upsert *put the
   *    row back* — with no links and nobody expecting it — and the journal rows
   *    buffered behind it then had a parent to attach to again.
   *
   * The row's existence belongs to `createRow` and `purge`. Nothing else.
   *
   * What is NOT here is deliberate: the conversation lives in the agent's own
   * session store and comes back through ACP session/load on revive.
   */
  /** Each session's row writes, in the order they were asked for. Callers do
      not await `persist`, and two UPDATEs in flight on the pool are not
      ordered — an older snapshot could land last and stay. */
  private readonly writes = new Map<string, Promise<void>>();

  private async persist(session?: Session): Promise<void> {
    const rows = session ? [session] : [...this.sessions.values()];
    for (const s of rows) {
      // A thread this manager no longer holds is one it has purged; the row is
      // gone and the update would match nothing anyway. Skipped rather than
      // sent, so a purge does not answer for every stale write behind it.
      if (this.sessions.get(s.id) !== s) continue;
      const write = (this.writes.get(s.id) ?? Promise.resolve())
        .catch(() => {})
        // Read when it runs, so a queued write carries the newest values.
        .then(() => (this.sessions.get(s.id) === s ? db.update(sessionsTable).set(rowValues(s)).where(eq(sessionsTable.id, s.id)) : undefined))
        .then(() => {});
      this.writes.set(s.id, write);
      void write.finally(() => {
        if (this.writes.get(s.id) === write) this.writes.delete(s.id);
      }).catch(() => {});
      await write;
    }
  }

  /** The row for a thread that does not have one yet — `create`, an import and
      a fork, which are the three places a session begins. Everything after is
      `persist`, which only ever updates. */
  private async createRow(session: Session): Promise<void> {
    await db.insert(sessionsTable).values(rowValues(session)).onConflictDoUpdate({
      target: sessionsTable.id,
      set: rowValues(session),
    });
  }

  /** Persist the link selection without changing what the running process uses. */
  private async writeLinkSelection(session: Session, links: LinkSet): Promise<LinkSet> {
    await db.transaction(async (tx) => await writeLinks(tx, SESSION_LINKS, session.id, links));
    return await linksOf(SESSION_LINKS, session.id);
  }

  /** The thread's active links are read from the stored, validated selection. */
  private async persistLinks(session: Session): Promise<void> {
    session.links = await this.writeLinkSelection(session, session.links);
  }

  /** Stage a full thread-link selection without mutating the running session. */
  stageLinks(id: string, key: keyof LinkSet, ids: string[]): StagedConfig {
    const session = this.sessions.get(id);
    if (!session) throw new HttpError("not found", 404);
    if (session.deletedAt !== null) throw new HttpError("session deleted", 409);
    if (session.respawnChain) throw new HttpError("the agent is restarting; try changing tools again when it is ready", 409);
    const staged = session.stagedConfig ?? {};
    const next: StagedConfig = { ...staged, [key]: [...new Set(ids)] };
    this.setStaged(session, next);
    return next;
  }

  /** Undo what a spawn that failed had moved. */
  private async putBackSettings(session: Session, prev: SpawnSettings): Promise<void> {
    const { links, ...row } = prev;
    Object.assign(session, row);
    if (session.links !== links) session.links = await this.writeLinkSelection(session, links);
    await this.persist(session);
  }

  private async applyStagedLinks(session: Session, staged: StagedConfig): Promise<void> {
    if (
      staged.mcpServerIds === undefined &&
      staged.skillIds === undefined &&
      staged.commandIds === undefined
    ) return;
    session.links = await this.writeLinkSelection(session, {
      mcpServerIds: staged.mcpServerIds ?? session.links.mcpServerIds,
      skillIds: staged.skillIds ?? session.links.skillIds,
      commandIds: staged.commandIds ?? session.links.commandIds,
    });
  }

  cancelStaged(session: Session): void {
    this.clearStaged(session);
  }

  /**
   * Everything a thread's agent is given: the thread's own picks.
   * Profiles carry no links — a profile is provider credentials.
   */
  effectiveLinks(session: Session, _profile = session.profile): LinkSet {
    return session.links;
  }

  /**
   * Write skills and commands into the project's cwd for the thread about to
   * spawn — and for every other thread live in the same cwd, because they
   * share it. The materializer sweeps what it does not write, so the set it is
   * handed is the union over all of them; a thread being spawned counts as
   * live already, and a retired one has no process to lose anything.
   */
  private async serializeWorkspaceMaterialization(cwd: string, write: () => Promise<void>): Promise<void> {
    const previous = this.workspaceMaterializations.get(cwd) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(write);
    this.workspaceMaterializations.set(cwd, next);
    try {
      await next;
    } finally {
      if (this.workspaceMaterializations.get(cwd) === next) this.workspaceMaterializations.delete(cwd);
    }
  }

  /** Recompute the live cwd/layout union after taking that cwd's materialization lock. */
  private async materializeWorkspaceForCwd(cwd: string, include?: Session): Promise<void> {
    const entries: { layout: WorkspaceLayout; links: LinkSet }[] = [];
    const agents = new Map<string, AgentDef | undefined>();
    for (const session of this.sessions.values()) {
      if (session.deletedAt !== null || (session !== include && session.exited) || !session.project || threadCwd(session, session.project) !== cwd) continue;
      if (!agents.has(session.agentId)) agents.set(session.agentId, await getAgent(session.agentId));
      const layout = agents.get(session.agentId)?.workspaceLayout;
      if (layout?.skills) entries.push({ layout, links: this.effectiveLinks(session) });
    }
    await materializeSkillsUnion(cwd, entries);
  }

  /** Refresh managed skill projections for every active workspace, preserving each cwd/layout union. */
  async refreshSkillWorkspaces(): Promise<void> {
    await this.ready;
    const cwds = new Set<string>();
    for (const session of this.sessions.values()) {
      if (!session.exited && session.deletedAt === null && session.proc && session.project) cwds.add(threadCwd(session, session.project));
    }
    await Promise.all([...cwds].filter(existsSync).map((cwd) =>
      this.serializeWorkspaceMaterialization(cwd, () => this.materializeWorkspaceForCwd(cwd)),
    ));
  }

  private async materializeFor(session: Session, profile: Profile, project: Project): Promise<void> {
    /* One sweep per *layout*, not one per cwd: where a skill or a command has
       to land is the runtime's fact (`AgentDef.workspaceLayout`), two runtimes
       may share a directory (claude-code and the harness's own agent both read
       `.claude`) and a runtime that reads neither — codex, which resolves both
       only under `$CODEX_HOME` — is written nothing at all. So the keep-set is
       the union across the live threads that share the layout being swept,
       which is the same rule as before with the right thing on both sides of
       it: unioning across the cwd would have one runtime's links deleted by a
       sweep of another's directory the moment the layouts differ. */
    ensureProjectDir(project.cwd);
    /* A worktree thread shares its directory with no one but the threads in
       the same worktree, so the union is per *thread* cwd. */
    const cwd = threadCwd(session, project);
    await this.serializeWorkspaceMaterialization(cwd, () => this.materializeWorkspaceForCwd(cwd, session));
    /* The attachments materialised into `<cwd>/.daedalus/attachments/` follow
       the same rule and for the same reason: the directory is shared by every
       thread of the project, so the keep-set is the union across every live
       thread in this cwd — sweeping one thread's alone would delete the file
       the thread beside it just linked. `.daedalus/` is not covered by the
       project's own gitignore (we write one into it), so this sweep is the only
       thing keeping it from growing. */
    const cwds = [session, ...this.sessions.values()].filter(
      (s) => s.deletedAt === null && (s === session || (!s.exited && !!s.project && threadCwd(s, s.project) === cwd)),
    );
    sweepMaterialisedAttachments(cwd, await claimedAttachmentIds(cwds.map((s) => s.id)));
  }

  // ---- the event log (see session-journal.ts for the table itself) ----

  /**
   * The retention window the sweep will use: the window picked in Settings
   * when one has been saved (`journal-retention.ts`), else the deployment's
   * `sessionJournalRetentionDays` from `data/config.json`. Read per sweep so a
   * new value takes effect on the next hourly run, with no restart.
   */
  async journalRetention(): Promise<number> {
    return await readJournalRetentionDays(this.journalRetentionDays);
  }

  /** Save the window in days: 0 drops archives at the next sweep, a positive
      number keeps them that long, and `-1` turns the sweep off. */
  async setJournalRetention(days: number): Promise<number> {
    return await storeJournalRetentionDays(days);
  }

  /**
   * Drop the archives of retired threads nobody has touched in a while.
   *
   * Only threads with **no live process**, and only whole logs. A running
   * thread's log is what its peers are attached to and what a resume indexes
   * into; trimming the head of one would hand the next full attach a transcript
   * that silently begins in the middle, which is worse than the rebuild it saves.
   * Dropping a whole archive is safe because it is only ever a cache: the thread
   * falls back to reviving through `session/load`, exactly as it did before any
   * of this existed. The window is read through `journalRetention()` on each
   * run — never cached — so the Settings value applies on the next sweep.
   */
  private async pruneJournals(): Promise<void> {
    const days = await this.journalRetention();
    if (days < 0) return;
    const cutoff = days === 0 ? Date.now() : Date.now() - days * 86_400_000;
    const live = [...this.sessions.values()].filter((s) => !s.exited).map((s) => s.id);
    for (const id of (await this.log.prune(cutoff, live))) {
      const session = this.sessions.get(id);
      if (session) {
        session.eventCount = 0;
        session.journalClean = false;
      }
    }
    /* The web-search usage ledger ages out on the same clock: it is metadata
       about transcripts whose archives were just judged by this cutoff. */
    const usageDropped = await pruneWebSearchUsage(cutoff);
    if (usageDropped > 0) console.log(`[journal] dropped ${usageDropped} web-search usage row(s)`);
    /* The two ledgers derived from a transcript go on the same cutoff, or they
       would outlive the events they annotate and read as calls and file changes
       for a turn whose transcript is gone. The Spend tab and a thread's Trace
       panel then answer for the window that remains; a review's file summary and
       a file rewind only reach back as far as the rows do (`turn-changes.ts`
       `prune` never drops a running turn). */
    const callsDropped = await pruneModelCalls(cutoff);
    if (callsDropped > 0) console.log(`[journal] dropped ${callsDropped} model-call row(s)`);
    const changesDropped = await this.turnChanges.prune(cutoff);
    if (changesDropped > 0) console.log(`[journal] dropped ${changesDropped} turn-change row(s)`);
    /* And so does the trash. A soft delete keeps the row so a delete stays
       undoable, but "undoable" was never meant to mean "immortal" — a thread
       trashed longer than the retention window is purged for good. Only with a
       positive window: `0` means "no archive", not "empty the trash at boot". */
    if (days > 0) {
      for (const session of [...this.sessions.values()]) {
        if (session.deletedAt !== null && session.deletedAt < cutoff) this.purge(session.id);
      }
    }
  }

  /** Everything this session has journaled, and the cursor that follows it. */
  async journal(id: string): Promise<{ cursor: number; events: ThreadEvent[] } | undefined> {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    return { cursor: session.eventCount, events: await this.log.eventsFrom(session.id, 0) };
  }

  // ---- fan-out ----

  private send(peer: Peer, event: ThreadEvent): void {
    sendToPeer(peer, JSON.stringify(event));
  }

  /**
   * Journal (when the event is one of the four that are) and fan out.
   *
   * `except` is the peer whose own action produced the event — it has already
   * shown the result and being told again would double it.
   */
  private emit(session: Session, event: ThreadEvent, except?: Peer, mirrored = false): void {
    /* Closing a bridge rejects whatever it had in flight, and those rejections
       land a microtask later — after a purge has already deleted the row the
       event rows point at. Nothing is listening for them either way. */
    if (!this.sessions.has(session.id)) return;
    /* A child thread's questions are its parent's to answer too: an ask or a
       workflow step has nobody reading it, and a question parked there was a
       turn stuck where no one would look. Repeated live on the parent — never
       journaled, like the originals — under a namespaced id the parent's
       socket routes back; the handover on attach is `childPendingEvents`. */
    if (session.parentSessionId && (event.ev === "permission" || event.ev === "elicitation" || event.ev === "request_answered")) {
      const parent = this.sessions.get(session.parentSessionId);
      if (parent) this.emit(parent, forwardedRequest(session, event));
    }
    /* A respawn that kept the journal is being handed the conversation back by
       `session/load`, and every word of it is already a row in that journal.
       Dropped here rather than by clearing the log first, because the clear is
       what made a config change cost every peer a reattach and a rebuild — and
       what took the turn boundaries with it, which `rewindPoint`, the turn
       table of contents and every window are read from. See `respawnNow`. */
    if (session.quietLoad && event.ev === "update" && event.historyReplay) return;
    if (
      session.loadAttachmentTurns &&
      event.ev === "update" &&
      event.historyReplay &&
      event.update.sessionUpdate === "user_message_chunk" &&
      event.update.content.type === "text"
    ) {
      const text = event.update.content.text;
      const match = session.loadAttachmentTurns.findIndex((turn) =>
        turn.attachments.length > 0 &&
        turn.attachments.every((ref) => text.includes(`[attached: ${ref.name}`)),
      );
      if (match >= 0) {
        const turn = session.loadAttachmentTurns.splice(match, 1)[0];
        event = {
          ...event,
          historyText: turn.text,
          historyAttachments: turn.attachments,
        };
      }
    }
    /* The goal is absolute, so the session keeps the newest and a repeat says
       nothing — a respawn's handshake restates it, and a runtime may publish
       the same snapshot twice. Live-only: never buffered, never journaled. */
    if (event.ev === "goal") {
      if (sameGoal(session.goal, event.goal)) return;
      session.goal = event.goal;
    }
    if (session.loadBuffer && JOURNALED.has(event.ev)) {
      session.loadBuffer.push([event, except, mirrored]);
      return;
    }
    // A mirrored event is a step's, already recorded under the step's own
    // thread — counting it again here would bill every search twice.
    if (!mirrored && session.websearchViaMcp && event.ev === "update" && !event.historyReplay) {
      void recordWebSearchUsage({
        sessionId: session.id,
        threadTitle: session.title,
        profileId: session.profileId,
        profileName: session.profile?.name ?? session.profileId,
        projectId: session.projectId,
        projectName: session.project?.name ?? session.projectId,
      }, event.update, session.websearchCalls).catch((error) =>
        console.error("[websearch] usage write failed", error),
      );
    }
    /* Model calls (model-calls/index.ts). A record on the wire — the runtime's
       own, or one `recordCall` just emitted — is filed here whoever built it,
       before the journal writes it so the replay carries the step the ledger
       does; a `usage_update` is a record only on a thread whose door is
       `usage`. Not on a mirrored event, for the reason the web-search ledger
       skips one. */
    if (!mirrored && session.calls && event.ev === "update" && !event.historyReplay) {
      if (event.update.sessionUpdate === "_daedalus/model_call") {
        fileCall(this.callThreadOf(session), event.update.call).catch((error) =>
          console.error("[model-calls] ledger write failed", error),
        );
      } else if (!event.sessionId) {
        const draft = usageFallback(session.calls, session.model, event.update);
        if (draft) void recordCall(this.callThreadOf(session), draft);
      }
    }
    /* How full the agent says its context window is. Kept on the session
       because it is current state rather than history — see `Session.context`:
       the replay a client folds may carry no reading (a resume's delta), and
       that used to be what the ring drew. A child's reading is the child's step's, never the thread's, which
       is the same line the reducer draws. Not persisted here: the turn
       boundary below already writes this row, and until it does the live
       session answers `caught_up` from memory. */
    if (
      event.ev === "update" &&
      !event.sessionId &&
      event.update.sessionUpdate === "usage_update"
    ) {
      session.context = event.update;
    }
    /* A turn is the unit of activity. Both ends of it are journaled exactly
       once, so bumping here costs one row write per turn rather than one per
       streamed token — and a thread merely opened to read yesterday's work
       does not claim to be today's, because attaching journals nothing. */
    if (event.ev === "turn_started" || event.ev === "turn_ended") {
      session.lastActivityAt = Date.now();
      /* And what the turn did to the worktree, measured by git rather than
         read off the transcript (turn-changes.ts). Off the prompt path: both
         calls return at once and do their git work on the next tick. */
      if (event.ev === "turn_started") {
        // A new turn: the one adoption took back is history (a steer restates the same id).
        if (this.adoptedTurns.get(session.id)?.turnId !== event.turnId) this.adoptedTurns.delete(session.id);
        this.turnChanges.begin(session.id, event.turnId);
        void noteTurnStarted(session).catch((err) => console.warn(`[${session.id.slice(0, 8)}] task move failed: ${String(err)}`));
      }
      else this.turnChanges.end(session.id, event.turnId);
      /* And how that turn went, in the same write. A turn beginning clears the
         last one's failure — the thread is being worked on again, and a row
         that still said "failed" would be describing a turn two ago — and a
         turn ending states its own verdict, which for a clean or cancelled one
         is null. Only a top-level turn: a workflow step's `turn_ended` is
         never mirrored onto its parent, so a failed step marks the step. */
      const failedAs = event.ev === "turn_ended"
        ? event.error?.message ?? (event.failure?.severity === "error" ? event.failure.title : undefined)
        : undefined;
      session.lastTurnError = failedAs ? failedAs.slice(0, LAST_ERROR_MAX) : null;
      if (event.ev === "turn_ended" && event.usage) {
        session.tps = addTps(session.tps, {
          outputTokens: event.usage.outputTokens,
          durationMs: event.durationMs,
          toolDurationMs: event.toolDurationMs,
          generation: event.generation,
        });
      }
      this.persist(session);
      /* An auto-steer has no turn left to steer into: the patch waits for the
         next send, and every peer stops counting down. */
      if (event.ev === "turn_ended" && session.stagedSteer) {
        this.disarmStagedSteer(session);
        if (session.stagedConfig) this.setStaged(session, session.stagedConfig);
      }
      /* A staged change used to be flushed here, at `turn_ended`. It is not any
         more: the change is taken by the next *spawn* (`respawnNow` folds it)
         and by the next *turn* (`prompt` flushes it), never by the end of the
         last one. Restarting the agent the moment a turn ended spent a spawn on
         a user who was still reading the answer. */
    }
    const out = JOURNALED.has(event.ev) ? this.log.append(session, event) : event;
    /* A closed turn's streamed runs are rewritten as the events they draw
       (`SessionJournal.compactTurn`), off this path. Only the thread's own
       turn: a mirrored one is a step's, compacted under the step's thread. */
    if (out.ev === "turn_ended" && !mirrored) this.log.scheduleCompaction(session.id, out.turnId, out.seq);
    const subs = this.subscribers.get(session.id);
    if (subs) for (const fn of subs) fn(out);
    if (out.ev === "turn_ended" && !mirrored) this.events.onTurnSettled?.(session);
    this.publishStatus(session, event);
    if (session.peers.size === 0) return;
    const line = JSON.stringify(out);
    for (const peer of session.peers) if (peer !== except) sendToPeer(peer, line);
  }

  /**
   * The events socket's half of `emit` (`server-events.ts`). Only the kinds
   * that can move a thread's status mark it dirty — never `update`, which is
   * the token stream — and the reading is taken off the bridge at the end of
   * the tick, not off the event. After the quiet-load and load-buffer returns
   * above, which carry history and move nothing.
   */
  private publishStatus(session: Session, event: ThreadEvent): void {
    switch (event.ev) {
      case "turn_ended":
        serverEvents.invalidate({ key: "gitSummary" });
        serverEvents.markDirty(session.id);
        return;
      case "turn_started":
      case "background":
      case "paused":
      case "restart":
      case "queue":
        serverEvents.markDirty(session.id);
        return;
      case "permission":
      case "elicitation":
      case "request_answered":
        /* Including a child's question repeated on its parent: the parent's
           inbox row is the one a person answers. */
        serverEvents.invalidate({ key: "pending" });
        serverEvents.markDirty(session.id);
        return;
      case "session_title":
        serverEvents.invalidate({ key: "sessions" });
        return;
      default:
        return;
    }
  }

  /**
   * Re-read this thread's subscription quota and tell its peers, after a turn.
   *
   * Four things it refuses to do, each for its own reason. It skips a pair with
   * **no plan to read** (`planReadable`): a stored profile with no usage
   * provider is a gateway or an API key, billed per token, and the reading an
   * agent probe would give back belongs to the machine's login rather than to
   * that profile — the composer draws no card for it, so no CLI is spawned
   * after every turn. A thread on the agent's **Default** profile is the other
   * way round: it runs on the machine's login, so the probe's reading is
   * exactly the plan this turn spent, and it is refreshed here. It does nothing for a **child
   * session**: a workflow's five steps are five settled turns on one account,
   * and probing per step would spawn five CLIs to learn the same number — the
   * parent's own turn covers the run. It does nothing with **no peer attached**:
   * the reading is for a screen, and a thread draining a queue overnight should
   * not be spawning a process per turn for nobody. And it **swallows its own
   * failure**: a missing `claude` binary must not surface as an error on a turn
   * that succeeded — `getQuota` already records that verdict for the settings
   * page to show, where it is the answer to a question someone actually asked.
   *
   * Deliberately not awaited. The turn is settled; nothing downstream of it may
   * wait on a child process.
   */
  private async refreshQuota(session: Session): Promise<void> {
    if (session.parentSessionId || session.peers.size === 0) return;
    const agent = await getAgent(session.agentId);
    const profile = session.profile ?? (await getProfile(session.profileId));
    const project = session.project ?? (await getProject(session.projectId));
    /* Only a plan the turn actually spent is the turn's to report: the
       profile's own provider, or — on a Default profile, which carries no
       credentials — the machine's `claude`/`codex login` the agent probe
       reads. A stored profile with neither is billed per token and has
       nothing here to say. */
    if (!agent || !profile || !project || !planReadable(profile, agent)) return;
    /* The provider reading is one HTTP call, so it is taken again for the turn
       that just moved it. The agent probe is a *process* — ~2.3s of `claude -p
       /usage` — and a turn is not worth spawning one for, so that side rides
       the 5-minute TTL instead: fresh enough for a glance, and one spawn
       however many turns land inside the window. */
    if (profileUsage(profile)) await invalidateQuota(profile, agent.id);
    void getQuota(agent, profile, project)
      .then((quota) => this.emit(session, { ev: "quota", quota }))
      .catch(() => {});
  }

  /** Hear every event of a session as it is journaled/fanned out — attached
      peers or not. Returns the unsubscribe. */
  subscribe(id: string, fn: (event: ThreadEvent) => void): () => void {
    let set = this.subscribers.get(id);
    if (!set) this.subscribers.set(id, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0 && this.subscribers.get(id) === set) this.subscribers.delete(id);
    };
  }

  /** The workflow runner saying whether a thread still has live asks or runs:
      background work, so the thread does not read done between turns. */
  setRunsActive(id: string, active: boolean): void {
    this.sessions.get(id)?.bridge?.setRunsActive(active);
    /* Marked whatever the bridge did: `backgroundActive` also reads the
       runner's own `hasLive`, which can move with no bridge to say so. */
    serverEvents.markDirty(id);
  }

  /** A server-side subsystem putting an `update` on a thread's log — the
      workflow runner mirroring a step into its parent. Journaled like any
      update (which is what makes it replay), and flagged so the usage ledger
      leaves it alone. */
  emitOn(id: string, event: Extract<ThreadEvent, { ev: "update" }>): void {
    const session = this.sessions.get(id);
    if (session) this.emit(session, event, undefined, true);
  }

  /** How a turn ended, read from the journal (`SessionJournal.turnEnd`): for a
      caller that was not listening while it ran. Null = no end journaled. */
  turnEnd(id: string, turnId: string, maxChars: number): Promise<TurnEnd | null> {
    return this.log.turnEnd(id, turnId, maxChars);
  }

  /** Turns an adopted process was still running at boot, by thread: held until
      a workflow step takes its own, the thread starts another turn, or the
      process goes. The outcome is registered before the turn can settle, so a
      turn that finished while the server was down is not missed. */
  private readonly adoptedTurns = new Map<string, { turnId: string; outcome: Promise<TurnOutcome> }>();

  /** Boot adoption took a turn back (`adopt-boot.ts`). Call before
      `bridge.adoptTurn`. Boot closed its file-change row before it knew the
      turn had survived, so that is opened again too. */
  adoptedTurn(id: string, turnId: string): void {
    this.turnChanges.reopen(id, turnId);
    const outcome = this.whenTurnSettled(id, turnId);
    outcome.catch(() => {}); // whoever takes it handles it; an untaken one is nobody's failure
    this.adoptedTurns.set(id, { turnId, outcome });
  }

  /** The turn this thread's agent kept running across the restart, once: a
      recovered workflow step waits on it rather than prompting again. */
  takeAdoptedTurn(id: string): { turnId: string; outcome: Promise<TurnOutcome> } | null {
    const turn = this.adoptedTurns.get(id) ?? null;
    this.adoptedTurns.delete(id);
    return turn;
  }

  /** Resolves when the named turn settles — cleanly, cancelled, or failed —
      and rejects if the process goes away before it does. */
  whenTurnSettled(id: string, turnId: string): Promise<TurnOutcome> {
    return new Promise((settle, fail) => {
      let list = this.turnWaiters.get(id);
      if (!list) this.turnWaiters.set(id, (list = []));
      list.push({ turnId, settle, fail });
    });
  }

  private settleWaiters(session: Session, turnId: string, outcome: TurnOutcome): void {
    const list = this.turnWaiters.get(session.id);
    if (!list) return;
    const rest = list.filter((w) => w.turnId !== turnId);
    for (const w of list) if (w.turnId === turnId) w.settle(outcome);
    if (rest.length) this.turnWaiters.set(session.id, rest);
    else this.turnWaiters.delete(session.id);
  }

  /** The process is gone. Whatever it was still going to settle, it will not —
      after the bridge's own rejections have had their microtask, so a turn the
      close itself ended is reported as that turn's error, not as this. */
  private processGone(session: Session, reason: string): void {
    // Every way a process goes ends here: a collapse, a retire, a failed spawn.
    serverEvents.markDirty(session.id);
    this.events.onProcessGone?.(session);
    session.calls?.attached?.stop();
    session.calls = null;
    this.adoptedTurns.delete(session.id);
    setImmediate(() => this.turnChanges.processGone(session.id));
    setImmediate(() => {
      const list = this.turnWaiters.get(session.id);
      if (!list) return;
      this.turnWaiters.delete(session.id);
      for (const w of list) w.fail(new Error(reason));
    });
  }

    /** The spawn-time facts for each suggestion kind the thread has on: one loader
      per kind that needs any (`SUGGEST_LOADERS`), so a new kind that must name
      something real is a loader here and nothing in the spawn path. */
  private async loadSuggestData(session: Session, project: Project): Promise<Partial<Record<SuggestKind, unknown>>> {
    const data: Partial<Record<SuggestKind, unknown>> = {};
    await Promise.all(
      session.suggestKinds.map(async (kind) => {
        const load = SUGGEST_LOADERS[kind];
        if (load) data[kind] = await load({ runner: this.workflowRunner, session, project });
      }),
    );
    return data;
  }

/** The live children of a thread — its workflow steps. */
  /** The questions a thread's live children are blocked on, as the events its
      own peers get for them — the attach handover's half of the forwarding in
      `emit`. */
  childPendingEvents(id: string): ThreadEvent[] {
    return this.childrenOf(id).flatMap((child) =>
      (child.bridge?.pendingEvents() ?? []).map((event) => forwardedRequest(child, event as ThreadEvent & { requestId: string })),
    );
  }

  /** Answer a child's question from its parent's socket. Null when the id is
      not a child's, or the request is gone (a slower answerer). */
  answerChild(parentId: string, id: string, response: unknown): { toolCallId?: string } | null {
    const at = childRequest(id);
    const child = at ? this.sessions.get(at.childId) : undefined;
    if (!at || !child || child.parentSessionId !== parentId) return null;
    return child.bridge?.answer(at.requestId, response) ?? null;
  }

  childrenOf(id: string): Session[] {
    return [...this.sessions.values()].filter((s) => s.parentSessionId === id);
  }

  setWorkflowRunner(runner: WorkflowUrlSource & HarnessUrlSource & CdpUrlSource): void {
    this.workflowRunner = runner;
  }

  /** The `/cdp` relay saying this thread's agent is driving its project's
      browser. Live-only (not in `JOURNALED_EVENTS`), to every peer. */
  browserActivity(id: string, projectId: string, tabId: string | null): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.emit(session, { ev: "browser_activity", projectId, tabId });
    // A child has nobody reading it: its parent's panel is the one there is.
    const parent = session.parentSessionId ? this.sessions.get(session.parentSessionId) : undefined;
    if (parent) this.emit(parent, { ev: "browser_activity", projectId, tabId });
  }

  /** The relay saying where this thread's agent is in a browser now, or that it
      is in none. On the parent as well, unless somebody else is in one there. */
  setBrowser(id: string, browser: ThreadBrowser | null): void {
    const session = this.sessions.get(id);
    if (!session) return;
    const parent = session.parentSessionId ? this.sessions.get(session.parentSessionId) : undefined;
    for (const thread of parent ? [session, parent] : [session]) {
      if (!browser && thread.browser?.sessionId !== id) continue;
      thread.browser = browser;
      this.emit(thread, { ev: "browser_tab", browser });
    }
  }

  /** Whether a device that can host a browser has this thread open, or the
      thread that handed it its work. */
  hasBrowserHost(id: string): boolean {
    const session = this.sessions.get(id);
    const parent = session?.parentSessionId ? this.sessions.get(session.parentSessionId) : undefined;
    return [session, parent].some((s) => s && [...s.peers].some((peer) => peer.browserHost));
  }

  /** A server-side subsystem (the task tailer) telling a thread's live peers
      something. Not journaled: the source is durable on its own and re-read at
      watch time, so replaying these would double-count every event. */
  taskEvent(id: string, transcriptDir: string, event: unknown): void {
    const session = this.sessions.get(id);
    if (session) {
      this.emit(session, {
        ev: "task_event",
        transcriptDir,
        event: event as Record<string, unknown>,
      });
    }
  }

  // ---- stderr ----

  /* The ring itself — push, mark, enrich, reset — lives in stderr-ring.ts,
     operating on the session's own `stderr`/`stderrCount`/`stderrMark`. */

  /** The agent's recent stderr, for a client that wants to see why a thread is
      misbehaving. Read-only; the server's console gets it either way. */
  stderrTail(id: string): string[] {
    return this.sessions.get(id)?.stderr ?? [];
  }

  // ---- process lifecycle ----

  /** The bridge-callback adapter lives in bridge-host.ts, beside the bridge it
      serves, behind a port of exactly the manager methods it needs. */
  /** The reading port a model-call source sees (`CallThread`), over this
      manager's own `emit` so a server-built record is journaled and filed like
      the runtime's own. */
  private callThreadOf(session: Session) {
    return makeCallThread(session, (event) => this.emit(session, event));
  }

  private hostFor(session: Session): BridgeHost {
    return makeBridgeHost(session, {
      emit: (s, event, except) => this.emit(s, event, except),
      settleWaiters: (s, turnId, outcome) => this.settleWaiters(s, turnId, outcome),
      refreshQuota: (s) => this.refreshQuota(s),
      drainQueue: (s) => this.queue.drain(s),
      emitQueue: (s) => this.queue.emitQueue(s),
      persist: (s) => this.persist(s),
      events: this.events,
      sayHarness: (event) => this.sayHarness(event),
      /* The workflow engine's notice rule: `prompt` queues it behind a turn
         already running, and a lost one is logged, not thrown into the bridge. */
      promptNotice: (s, text) => {
        void this.prompt(s.id, text, undefined, { keepClosed: true }).catch((error: unknown) => {
          console.error(`[${s.id.slice(0, 8)}] could not deliver a background job's notice`, error);
        });
      },
    });
  }

  /**
   * Watch a process on the session's behalf. Everything here is guarded on
   * `session.bridge`, the generation token: a respawned session's dying
   * predecessor must not close the new one's sockets.
   *
   * Note what is NOT here any more: stdout. The bridge's ndJsonStream owns it,
   * and a second reader would silently steal its bytes.
   */
  private wire(session: Session, proc: Handle, bridge: AcpBridge, profileName: string, shared: boolean): void {
    const onStderr = (chunk: Buffer) => {
      const text = chunk.toString().trimEnd();
      // A shared process is logged once, by the pool, not once per thread on it.
      if (!shared) console.error(`[${session.id.slice(0, 8)}:${profileName}]`, text);
      if (session.bridge !== bridge) return;
      pushStderr(session, text);
    };
    proc.stderr.on("data", onStderr);
    // spawn() reports a missing binary, a bad cwd or a permissions problem
    // asynchronously — and an unhandled 'error' on a ChildProcess takes the
    // whole server down with it. Treat it as an immediate exit and tell the
    // client what the OS said, which is the only useful thing anyone has.
    const onError = (error: NodeJS.ErrnoException) => {
      if (session.bridge !== bridge) return;
      const reason = `agent failed to start: ${error.code ?? error.name} — ${error.message}`;
      console.error(`[${session.id.slice(0, 8)}:${profileName}]`, reason);
      pushStderr(session, reason);
      this.collapse(session, bridge, reason);
    };
    proc.on("error", onError);
    // 'exit' fires the moment the process is gone, but stderr written just
    // before it dies is often still in flight — and that last line is usually
    // the whole explanation. 'close' is the event that waits for the pipes, so
    // the peers are told there, with a timer in case a grandchild holds a pipe
    // open and 'close' never comes.
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled || session.bridge !== bridge) return;
      settled = true;
      const how = code !== null ? `exit code ${code}` : `signal ${signal}`;
      this.collapse(session, bridge, `The agent process ended (${how}).`);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (session.bridge !== bridge) return;
      session.exited = true;
      serverEvents.markDirty(session.id);
      setTimeout(() => finish(code, signal), EXIT_DRAIN_MS).unref();
    };
    proc.on("exit", onExit);
    proc.on("close", finish);
    /* Taken off again when the session leaves the process: a shared one
       outlives many threads, and each would otherwise leave four listeners
       behind on it. */
    session.unwire = () => {
      proc.stderr.off("data", onStderr);
      proc.off("error", onError);
      proc.off("exit", onExit);
      proc.off("close", finish);
      if (session.unwire) session.unwire = null;
    };
  }

  /**
   * The process is gone. Reject whatever the agent was going to answer, settle
   * whatever it was asking, and only then close the sockets.
   *
   * The order is the point: closing the bridge rejects the in-flight prompt,
   * which becomes a `turn_ended` carrying the stderr that explains the failure.
   * Close the peers first and that explanation never reaches anyone — which is
   * how a prompt to a dying agent used to just stop mid-turn.
   */
  private collapse(session: Session, bridge: AcpBridge, reason: string): void {
    /* Once per bridge: a failed handshake and the process's own error/close
       handlers can each report the same death. */
    if (this.collapsed.has(bridge)) return;
    this.collapsed.add(bridge);
    session.exited = true;
    /* Nothing is going to reach that turn's boundary now — the process holding
       it is gone. A change left staged would be applied by whatever revived the
       thread hours later, which is a setting moving on its own. */
    this.clearStaged(session);
    bridge.close(new Error(reason));
    this.processGone(session, reason);
    setTimeout(() => {
      if (session.bridge !== bridge) return;
      this.closePeers(session, 4001, reason);
    }, 0).unref();
  }

  private collapsed = new WeakSet<AcpBridge>();

  /**
   * Take this thread's prewarmed process, if it has one, for `start` to build
   * its bridge on. Null = spawn cold, as always.
   *
   * Claimed on the spec `start` has already resolved, and never on one resolved
   * again here: `specKeyFor` is only honest over the final spec, and the final
   * spec does not exist until the model allowlist is written, the persona and
   * its rules are read, the model-calls door is chosen and that door's env is
   * merged in. Asking `create` to resolve its own copy would duplicate all of
   * it and then disagree with the copy that matters.
   *
   * The draft it was warmed under is single use (`prewarm.ts`): the claim takes
   * the entry whether or not the key matched, so a second spawn in the same
   * draft — a respawn, a fork — never finds it twice, and a mismatch kills the
   * process instead of handing a thread somebody else's profile.
   *
   * A claimed process is a process the pool has never seen: it was built by the
   * registry, unshared and unkeyed, so it is the thread's alone from here. That
   * is the same bargain a cold spawn for a runtime that cannot share gets.
   */
  private takePrewarmed(session: Session, spec: SpawnSpec): AcpConnection | null {
    const conn = claimPrewarmed(session.id, specKeyFor(spec));
    if (!conn) return null;
    /* Died between the sweep and this call: the registry held a connection
       whose process is already gone, and `session/new` on it is a failed create
       with nobody to blame. The cold spawn is the answer, and nothing is lost
       by it — the entry is out of the registry either way. */
    if (!conn.alive) {
      conn.kill();
      return null;
    }
    /* Handed straight back, and deliberately NOT registered in `adopting`:
       `start` read that map before it got here, so an entry made now is read by
       nobody this spawn — and by the thread's *next* spawn, which would then
       "adopt" this connection after the respawn had closed and killed it, and
       fail on its `initialize` with the respawn's own close reason. The process
       answered `initialize` and no more, so `session/new` is the first thing it
       is asked and `bridge.ready` is where create waits for it, exactly as for a
       process this call would have spawned. */
    return conn;
  }

  /** `id` lets the client name the thread it has already routed to; the caller
      is responsible for having checked that it is a free UUID. Without one the
      server names it, which is still the path the API takes when asked. */
  async create(
    profile: Profile,
    agentId: string,
    project: Project,
    model?: string,
    effort?: string,
    id?: string,
    configChoices?: Record<string, string | boolean>,
    links: LinkSet = emptyLinks(),
    opts: {
      /** Make this a workflow step of that thread. */
      parentSessionId?: string;
      /** Whether that child is an ask or a workflow step, for its sidebar icon. */
      childKind?: "ask" | "workflow" | "subagent";
      /** The run a workflow step belongs to, which the sidebar folds steps by. */
      childRun?: { id: string; name: string };
      /** A title set before the first prompt, which the title sniff then leaves alone. */
      title?: string;
      /** Settings to put in place once the session exists — a step inheriting
          its parent's permission mode, the same way a respawn keeps its own. */
      restore?: import("./protocol.js").RestoreState;
      /** Whether the agent should close answers with follow-up suggestions —
          picked on the draft, and free there: nothing is
          running yet, so there is no respawn to pay for. */
      suggestKinds?: string[];
      /** Whether answers may carry a drawn view — the same draft-picked,
          spawn-input bargain as the suggestions toggle. */
      /** Which component groups the drawn-answers lane teaches; absent = all. */
      uiGroups?: string[];
      /** The persona picked on the draft; absent or null = none. */
      personaId?: string | null;
      /** Profile per agent id for `ask_agent`, picked on the draft; absent = ask. */
      askProfiles?: AskProfiles;
      /** The thread's role → model assignment, picked on the draft
          (`docs/model-roles.md`) — a spawn input like model and effort: written
          on the row and read at spawn, so a later change costs a respawn.
          Absent reads as no helpers. */
      helperModels?: { role: string; model: string }[];
      /** The permission mode picked on the draft, out of the agent's probed
          `modes`. Applied over `session/set_mode` right after session/new —
          the same door a live mode change uses, so a later respawn puts it
          back through `captureRestoreState` like any mode the user picked
          mid-conversation. Best-effort: an agent without modes ignores it. */
      modeId?: string;
      /** Answer the agent's own questions for the user instead of parking them
          (`autonomy.ts`). Given here rather than set afterwards because the
          first question can arrive before the caller's next statement runs: the
          handshake and the first prompt are already in flight by the time
          `create` returns, and a policy applied a tick late is a policy that
          missed the request it existed for. */
      autonomy?: AutonomyPolicy;
      /** Run in a git worktree: `true` makes one for this thread
          (`git.createWorktree`), a string is an existing one (project-relative)
          — a workflow step working in its parent's. */
      worktree?: boolean | string;
      /** An aside of that thread, started on this passage. */
      aside?: { of: string; quote: string };
      /** The board task this thread works on — its trailer, its card's
          history and the card moving when a turn starts all follow it. */
      taskId?: string;
      /** The tags to put on at birth, stored ids only — the derived builtins
          follow the timestamps. A signal's thread is born `signal`. */
      tagIds?: string[];
      /** Told once the thread has its row, before its agent has started: a
          handshake takes seconds, and whoever draws the thread need not wait. */
      onRow?: (session: Session) => void;
      /** Born closed: out of the open lists from the start, though its process
          runs like any other, until a person reopens it. */
      closed?: boolean;
    } = {},
  ): Promise<Session> {
    await this.ready;
    /* Made before anything else exists, so a refusal (not a repository, not
       its root, an unborn branch) is a failed create with git's own words and
       no half-made thread behind it. The id is needed to name it, so it is
       minted here when the caller did not. */
    const threadId = id ?? randomUUID();
    const madeWorktree = opts.worktree === true;
    const worktree = madeWorktree
      ? await git.createWorktree(project.cwd, threadId)
      : typeof opts.worktree === "string"
        ? opts.worktree
        : null;
    /* A failed create leaves nothing behind: no map entry (a retry would be a
       409), no row (a ghost "New thread"), no worktree this call made. */
    const undoWorktree = () => {
      if (madeWorktree && worktree) void git.removeWorktree(project.cwd, worktree, true).catch(() => {});
    };
    let session: Session;
    try {
      session = this.blankSession(profile, agentId, project, links, {
        worktree,
        id: threadId,
        model,
        effort,
        modeId: opts.modeId,
        suggestKinds: opts.suggestKinds,
        uiGroups: opts.uiGroups,
        personaId: opts.personaId,
        askProfiles: opts.askProfiles,
        helperModels: opts.helperModels,
        title: opts.title,
        parentSessionId: opts.parentSessionId,
        childKind: opts.childKind,
        childRun: opts.childRun,
        autonomy: opts.autonomy,
        taskId: opts.taskId,
        tagIds: opts.tagIds,
        closed: opts.closed,
        ...(opts.aside ? { forkedFrom: { sessionId: opts.aside.of, turnId: null }, asideQuote: opts.aside.quote } : {}),
      });
    } catch (error) {
      undoWorktree();
      throw error;
    }
    /* Re-checked after the awaits above, and synchronously with the set: a
       caller's "is it free" was asked before them, and two creates for one id
       both passing it used to overwrite the map — leaking the first thread's
       process where nothing could reach it again. Refused before anything is
       ours to undo: the id's owner keeps its row, links and worktree. */
    if (this.sessions.has(session.id)) throw new HttpError("session already exists", 409);
    this.sessions.set(session.id, session);
    serverEvents.invalidate({ key: "sessions" });
    try {
      // Before the bridge: the event rows reference this one, so the session has
      // to exist by the time the agent's first update arrives.
      await this.createRow(session);
      await this.persistLinks(session);
      opts.onRow?.(session);
      const bridge = await this.start(session, profile, project, model, effort, {
        configChoices,
        restore: opts.restore,
        modeId: opts.modeId,
      });
      /* The handshake is part of creating: a thread whose agent never answered
         is not one. */
      await bridge.ready;
      bridge.sayRefused();
    } catch (error) {
      const message = spliceStderr(session, describe(error));
      this.sessions.delete(session.id);
      if (!session.exited) this.retire(session, message);
      await db.delete(sessionsTable).where(eq(sessionsTable.id, session.id)).catch(() => {});
      undoWorktree();
      if (error instanceof HttpError) throw new HttpError(message, error.status);
      throw new Error(message);
    }
    /* Again, now that the handshake has answered. What it answered with — the
       agent's session id above all — is written by a callback whose own write
       is not awaited by anything (`onAcpSessionId`), so it is only as durable
       as whatever the connection pool is doing. `create` returning is the
       moment a caller is entitled to assume the row matches the thread, and an
       id that never reached the row is a conversation the next boot cannot
       find. */
    await this.persist(session);
    // A marker on the card's history; the thread exists either way if it fails.
    void noteThreadLinked(session).catch((err) => console.warn(`[${session.id.slice(0, 8)}] task link note failed: ${String(err)}`));
    this.armDeadline(session);
    this.sayHarness({ kind: "created", session });
    return session;
  }

  /**
   * Change (or drop) a live thread's autonomy policy.
   *
   * Exists because a policy has to be lowerable under a running process — the
   * dry-run switch, and "stop answering for me" on a run somebody is now
   * watching — without killing the agent mid-tool-call. That is also why the
   * bridge reads the policy through its host on every request instead of being
   * handed one at spawn: this method would otherwise only take effect at the
   * next respawn, which for a run in flight is never.
   *
   * The deadline is armed but never re-armed: a policy raised mid-run must not
   * be able to buy the run more wall-clock than it started with, or the ceiling
   * is advisory.
   */
  setAutonomy(id: string, policy: AutonomyPolicy | null): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.autonomy = policy;
    this.armDeadline(session);
  }

  /**
   * Arm the run deadline, once, on the session.
   *
   * Not on a prompt: a queue drain starts a second turn on the same run, and a
   * deadline that reset with it would not be a deadline — an unattended thread
   * that keeps finding something else to say would never reach one. It fires
   * through the ordinary `cancel()`, which notifies the agent and answers every
   * question it is still blocked on, so a deadline looks to the rest of the
   * system exactly like a Stop. `cancelReason` is what tells the two apart.
   */
  private armDeadline(session: Session): void {
    const seconds = session.autonomy?.maxRunSeconds ?? 0;
    if (seconds <= 0 || session.deadline) return;
    const timer = setTimeout(() => {
      session.deadline = null;
      const bridge = session.bridge;
      if (session.exited || !bridge) return;
      session.cancelReason = "deadline";
      /* Swallowed: the deadline fires from a timer with nobody to reject to,
         and a cancel that fails on a process already going away is not news. */
      void bridge.cancel().catch(() => {});
    }, seconds * 1000);
    timer.unref();
    session.deadline = timer;
  }

  /** A thread with no process behind it yet — everything `create` and `import`
      agree on, which is every field but the ones a spawn fills in. */
  private blankSession(
    profile: Profile,
    agentId: string,
    project: Project,
    links: LinkSet,
    opts: {
      id?: string;
      model?: string;
      effort?: string;
      modeId?: string | null;
      suggestKinds?: string[];
      uiGroups?: string[];
      personaId?: string | null;
      /** Profile per agent id for `ask_agent`, picked on the draft; absent = ask. */
      askProfiles?: AskProfiles;
      helperModels?: { role: string; model: string }[];
      title?: string;
      parentSessionId?: string;
      childKind?: "ask" | "workflow" | "subagent";
      childRun?: { id: string; name: string };
      autonomy?: AutonomyPolicy;
      /** Where a forked thread was branched from — the parent's id and the
          turn the branch carries through. Provenance only; see `Session`. */
      forkedFrom?: { sessionId: string; turnId: string | null };
      /** An aside: a thread started from a passage selected in another. */
      asideQuote?: string;
      /** The board task this thread works on. */
      taskId?: string;
      /** The tags to put on at birth — a signal's thread is born `signal` (and
          its source's tag) the same way it is born with its title. */
      tagIds?: string[];
      /** Born closed; see `create`. */
      closed?: boolean;
      /** Project-relative worktree this thread runs in. */
      worktree?: string | null;
      /** An imported thread already had a life before this row existed; its
          own last-activity time is where it belongs in the list. */
      createdAt?: number;
    },
  ): Session {
    const now = Date.now();
    return {
      id: opts.id ?? randomUUID(),
      profileId: profile.id,
      projectId: project.id,
      links,
      /* A thread is a (profile, agent) pair: the profile is the provider, and
         it may serve several agents, so which one answers here is its own
         choice, made at draft time and kept for the thread's life. */
      agentId,
      profile,
      project,
      model: opts.model || profile.defaultModel || "",
      effort: opts.effort ?? "",
      modeId: opts.modeId ?? null,
      /* A draft's picks are passed to `start` as `configChoices` and land here
         the moment the agent confirms them (`onSpawnStateChange`), so a fresh
         row starts empty rather than claiming settings no process has taken. */
      configChoices: {},
      /* A draft's role → model assignment is a spawn input like model and
         effort (not a selector the agent confirms), so it is written here
         rather than left for `onSpawnStateChange`. */
      helperModels: opts.helperModels ?? [],
      suggestKinds: opts.suggestKinds ? normalizeSuggestKinds(opts.suggestKinds) : [...DEFAULT_SUGGEST_KINDS],
      uiGroups: opts.uiGroups ? normalizeUiGroups(opts.uiGroups) : [...UI_GROUP_IDS],
      personaId: opts.personaId || null,
      systemPersonaId: null,
      personaPending: false,
      title: opts.title ?? "New thread",
      titleFromPrompt: null,
      acpSessionProvisional: false,
      liveAcpSessionId: null,
      historyLost: null,
      createdAt: opts.createdAt ?? now,
      lastActivityAt: opts.createdAt ?? now,
      lastTurnError: null,
      context: null,
      tps: null,
      goal: null,
      browser: null,
      eventCount: 0,
      stderr: [],
      stderrCount: 0,
      stderrMark: 0,
      proc: null,
      bridge: null,
      peers: new Set(),
      detachedAt: now,
      deletedAt: null,
      pinnedAt: null,
      hiddenAt: null,
      notify: null,
      closedAt: opts.closed ? now : null,
      tagIds: opts.tagIds ?? [],
      askProfiles: opts.askProfiles ?? {},
      exited: false,
      respawnChain: null,
      quietLoad: false,
      journalClean: false,
      unwire: null,
      stagedConfig: null,
      stagedSteer: null,
      queueChain: null,
      queued: 0,
      parentSessionId: opts.parentSessionId ?? null,
      childKind: opts.childKind ?? null,
      childRunId: opts.childRun?.id ?? null,
      childRunName: opts.childRun?.name ?? null,
      forkedFromSessionId: opts.forkedFrom?.sessionId ?? null,
      forkedFromTurnId: opts.forkedFrom?.turnId ?? null,
      asideQuote: opts.asideQuote ?? null,
      taskId: opts.taskId ?? null,
      worktree: opts.worktree ?? null,
      autonomy: opts.autonomy ?? null,
      deadline: null,
      autonomyBlocked: 0,
      cancelReason: null,
      spawnProfileId: profile.id,
      viaGateway: false,
      websearchViaMcp: false,
      websearchCalls: new Set(),
      calls: null,
    };
  }

  /**
   * Adopt a conversation that already exists in the agent's own store.
   *
   * The whole of a thread's identity is `acpSessionId` — the conversation lives
   * in the agent, and a revive is `session/load` (see `respawnNow`). So an
   * import writes a *pointer* and nothing else: no process is spawned, no
   * transcript is copied, and the row it leaves is exactly the shape an
   * idle-retired thread has after a restart. Opening it takes the revive path
   * every retired thread takes, which is what loads the history, journals it and
   * indexes it for search.
   *
   * The id is not provisional: the agent listed this session itself, so it is as
   * proven as an id gets before a turn settles on it — and if the load is
   * refused anyway, keeping it is what lets the next attempt try again instead
   * of stranding a transcript that is still on disk.
   */
  importSession(
    profile: Profile,
    agentId: string,
    project: Project,
    info: { acpSessionId: string; title?: string | null; updatedAt?: string | null },
    links: LinkSet = emptyLinks(),
  ): Session {
    const updatedAt = info.updatedAt ? Date.parse(info.updatedAt) : NaN;
    const session = this.blankSession(profile, agentId, project, links, {
      title: info.title?.trim() || "Imported thread",
      createdAt: Number.isNaN(updatedAt) ? undefined : updatedAt,
    });
    session.acpSessionId = info.acpSessionId;
    session.titleFromPrompt = null;
    // No process, and none until someone opens it. `exited` is what every path
    // that asks "is this thread live" reads, including the client's own
    // openThread — which is the one that revives it.
    session.exited = true;
    this.sessions.set(session.id, session);
    serverEvents.invalidate({ key: "sessions" });
    void this.createRow(session);
    this.persistLinks(session);
    return session;
  }

  /** Spawn a process for this session and put an ACP client in front of it. */
  private async start(
    session: Session,
    profile: Profile,
    project: Project,
    model: string | undefined,
    effort: string | undefined,
    opts: {
      load?: { acpSessionId: string; resume?: boolean };
      /** Boot adoption: the session is live on the adopted connection. */
      attach?: SavedSession;
      restore?: import("./protocol.js").RestoreState;
      configChoices?: Record<string, string | boolean>;
      modeId?: string;
    },
  ): Promise<AcpBridge> {
    session.profile = profile;
    session.project = project;
    /* Model and effort go back the way they came. A profile with a catalog
       overrode the agent, so those ids only reach it as env and this is the
       spawn that places them. A profile with no `models[]` deferred to the
       agent (see CLAUDE.md), so the recorded value is an id out of the agent's
       own selector — meaningless as env, and actively harmful for claude-code,
       where it also pins the model alias vars — and it is put back over ACP
       once the session exists instead. */
    const ownsCatalog = (profile.models?.length ?? 0) > 0;
    /* Independent reads, taken together: each is a query, and in series they
       were the part of a spawn that happens before the process even exists.
       The materialisation is among them and awaited: a failure to write the
       workspace (or a project directory that is gone) fails the spawn. */
    const [agent, rules, servers] = await Promise.all([
      getAgent(session.agentId),
      Promise.all([globalRules(), projectRules(project.id)]).then(([global, local]) => [...global, ...local]),
      this.serversFor(session, profile, project),
      this.materializeFor(session, profile, project),
    ]);
    /* Measured, not assumed: a missing binary fails here naming the agent and
       its own install line, not later as an ENOENT naming the command. */
    if (agent) assertInstalled(agent, session, project);
    /* The allowlist an `"acp"`-live agent builds its model picker from. Written
       before the spawn because it is read once, at `session/new`, and it is the
       union across every profile that serves this agent rather than this one's
       — a thread outlives its profile, and a list scoped to the spawning
       profile would make the next one's models unreachable without exactly the
       restart this is here to avoid. Empty for a profile with no catalog, which
       hands the picker back to the agent's own models. Which file it goes in
       is the layout's (`workspaceLayout.modelAllowlist`), so an `"acp"`-live
       runtime that reads its picker somewhere else — or nowhere — is written
       nothing rather than a Claude Code settings file it will never open. */
    const allowlist = agent?.workspaceLayout;
    if (agent?.liveConfig === "acp" && allowlist) {
      materializeModelAllowlist(threadCwd(session, project), allowlist, modelAllowlistFor(agent, profile, await listProfiles()));
    }
    /* Helper models used to reach Claude Code as per-role agent files; they
       are our runtime's alone now, so the files that wrote are taken back. */
    if (allowlist) sweepSubagentRoles(threadCwd(session, project), allowlist);
    session.spawnProfileId = profile.id;
    session.viaGateway = !!gatewayUrlFor(profile.id, session.agentId, profileBaseUrl(profile, session.agentId), session.id);
    /* Resolved once and handed to both halves, because which half uses it is
       the agent's business and not this one's: `spawnAgent` places it in the
       env for an `"env"` agent, `AcpBridge` puts it in the handshake `_meta`
       for an `"acp-meta"` one, and each ignores it for the other kind. Called
       unconditionally — a thread that has just had its persona removed needs
       the stale prompt file cleared as much as one that gained a persona needs
       it written. */
    /* Nobody in front of a workflow step or a scheduled run: `autonomy` is null
       exactly for the thread with a human at it (see `Session.autonomy`). */
    const unattended = !!session.parentSessionId || session.autonomy !== null;
    const placedPersona = systemPersona(session);
    const planOn = !session.parentSessionId && servers.mcpServers.some((s) => s.name === PLAN_SERVER_NAME);
    /* The task trailer names harness tools, so it is only said where they are:
       an agent-made anchor on a thread that links `plan` and not `harness` is
       its plan's card and nothing else to act on. */
    const harnessOn = servers.mcpServers.some((s) => s.name === HARNESS_SERVER_NAME);
    const persona = await resolvePersonaSpawn(
      session.id,
      agent,
      {
        suggestKinds: session.suggestKinds,
        /* A drawn view is read by a person; an unattended run's output goes to
           a log and wants prose it can grep. */
        uiGroups: unattended ? [] : session.uiGroups,
        /* What each enabled suggestion kind needs to know to be asked well,
           read now so a respawn sees today's commands and agents. Only the kinds
           the thread asked for are loaded — one that is off pays no query. */
        suggestData: await this.loadSuggestData(session, project),
        /* Read now, not remembered: a respawn tells the agent where the card is
           and what it is called today. A workflow step has no harness MCP to
           act on it with, so it is told nothing. */
        task: session.parentSessionId || (planOn && !harnessOn) ? null : await taskBrief(session.taskId),
        /* The plan as it stands, for a thread that can call the plan tools — a
           respawn, a revive and a rewind all start from what is on the card. */
        plan: planOn ? await getPlan(session) : null,
        replaced: replacedTools(agent?.builtinTools, { ...servers, planViaMcp: planOn }),
      },
      rules,
      /* Read now, like the rules: an edit to the persona reaches the next spawn,
         and a deleted one reads as none. The *system prompt's* persona, which
         stops following the pick once it moves on a started thread. */
      placedPersona ? await personaLibrary.get(placedPersona) : null,
    );
    const adoptedBy = this.adopting.get(session.id);
    this.adopting.delete(session.id);
    session.adoptedProcess = !!adoptedBy;
    const spec = await resolveAgentSpawn(
        profile,
        session.agentId,
        /* The agent runs where the thread does — its worktree, when it has one. */
        { ...project, cwd: threadCwd(session, project) },
        ownsCatalog ? model : undefined,
        ownsCatalog ? effort : undefined,
        session.id,
        persona,
        /* Nobody is going to change the model for a workflow step or a scheduled
           run, and `whenTurnSettled` is what both wait on — so a held turn there
           is a run that never reports. */
        unattended,
        /* The thread's role → model map, read off the session: a spawn input
           like model and effort, so `start` places it and a revive from the row
           alone carries it. */
        session.helperModels,
        /* Whether this thread delegates through the harness's `agents` server
           (`harness`), may not delegate at all (`off`, one level), or has
           nothing but its own in-process loop (absent: standalone). Read off
           the server list resolved above rather than inferred by the runtime —
           a step child has no servers either, and would otherwise get its
           in-process `task` back and make a tree of the one-level rule. */
        servers.mcpServers.some((s) => s.name === AGENTS_SERVER_NAME)
          ? "harness"
          : session.parentSessionId
            ? "off"
            : undefined,
      );
    /* A runtime that takes env per session (`AgentDef.sharedProcess`) is
       spawned with none of the thread's: all of it — gateway URL, key, model
       vars — rides this session's `_meta` instead, so every thread in this cwd
       keys the same process and a warm one is simply handed over. */
    /* Which door this process's model calls come through (model-calls/index.ts).
       Chosen here, before the env is final, because the `otlp` door's switches
       ARE env — merged over the resolved template like `{gatewayUrl}` is placed
       in it. The old process's door goes with the old process. */
    session.calls?.attached?.stop();
    session.calls = await chooseDoor(this.callThreadOf(session), agent?.callsVia ?? []);
    if (session.calls.attached?.spawnEnv) Object.assign(spec.env, session.calls.attached.spawnEnv);
    const shared = agent?.sharedProcess === "acp-meta";
    /* A process booted ahead of the first message, if this draft has one and it
       is still the process this spawn would have been — `specKeyFor` over the
       resolved spec is the whole comparison, and a mismatch drops it rather than
       handing a thread somebody else's provider. Claimed HERE, after the spec
       and not in `create`, because only here is the spec's every input settled:
       the model allowlist has been written, the persona and its rules resolved,
       the model-calls door chosen and its env merged. Resolving any of that a
       second time in `create` to ask the same question is the duplicate this
       deliberately does not have. Nothing else about the claim is special: the
       connection goes in the same map boot adoption uses, so `session/new` and
       the handshake below run exactly as they always do. */
    const claimed = adoptedBy ? null : this.takePrewarmed(session, spec);
    const sessionEnv = shared ? spec.env : undefined;
    /* After the claim, never before: a shared runtime's spec env is what a
       warmed process was spawned with, and emptying it first would make the key
       a draft can never match. */
    if (shared) spec.env = {};
    const conn = adoptedBy?.conn ?? claimed ?? await pool.acquire(session.agentId, shared ? AcpPool.key(spec) : null, () => spawnProcess(spec));
    const proc = conn.proc;
    const { mcpServers, websearchViaMcp, workflowViaMcp, planViaMcp, inboxViaMcp } = servers;
    session.websearchViaMcp = websearchViaMcp;
    session.websearchCalls = new Set(); // in-flight calls went with the old process
    // Both belong to the process about to be replaced, and the handshake below
    // is what fills them in again — a stale "history lost" would outlive the
    // load that failed and mark a thread that has just been restored fine.
    session.liveAcpSessionId = null;
    session.historyLost = null;
    const bridge = new AcpBridge(this.hostFor(session), conn, {
      cwd: threadCwd(session, project),
      mcpServers,
      sessionEnv,
      ...opts,
      agentOwned: ownsCatalog ? undefined : { model, effort },
      remembered: session.configChoices,
      websearchViaMcp,
      workflowViaMcp,
      planViaMcp,
      inboxViaMcp,
      /* Which of the runtime's own tools the two servers above stand in for,
         and how to switch them off. The bridge used to hold the answer for one
         runtime as two literal name lists; it is the row's, so an agent with
         no entry keeps its built-ins and one that grows a switch can say so. */
      builtinTools: agent?.builtinTools ?? null,
      modeTakes: agent?.modeTakes ?? null,
      /* Every door but `"env"` is the bridge's to open (`personaRequestFields`);
         an `"env"` row's persona went into the spawn above and is not repeated.
         `personaInEnv` is the `"acp-system-prompt"` row whose fallback did the
         same on this spawn — the bridge then says nothing, or it is said twice. */
      persona: agent?.personaVia && agent.personaVia !== "env" ? persona : undefined,
      personaVia: agent?.personaVia && agent.personaVia !== "env" ? agent.personaVia : "acp-meta",
      personaInEnv: spec.personaInEnv,
      /* A runtime with no pause of its own is held by the harness's hooks when
         its row names the door; the URL names the thread, not the process, so
         a shared process's sessions are held one at a time. */
      pauseHookUrl: agent?.pauseVia === "acp-meta" ? pauseHookUrlFor(session.id) || undefined : undefined,
      callsVia: session.calls.kind,
      /* The profile may opt out of Codex's fallback-metadata notice; the
         bridge is where it is dropped, so this is where the flag lands (see
         acp-bridge.ts). */
      suppressModelMetadataWarning: profile.suppressModelMetadataWarning === true,
    });
    session.proc = proc;
    session.bridge = bridge; // flips the generation guard
    session.exited = false;
    /* The idle clock is this process's, so it starts with it. A revive kept the time
       the last reader left, already past the limit, and a sweep landing before the
       client's socket stopped the agent the send had just asked for. */
    if (session.peers.size === 0) session.detachedAt = Date.now();
    serverEvents.markDirty(session.id);
    /* `runsActive` is the bridge's, and this bridge starts with it false: a respawn, a revive
       or a boot adoption would otherwise read idle with an ask or run still going, and the
       idle sweep would retire the thread that is owed their answer. */
    if (!session.parentSessionId && this.workflowRunner?.hasLive?.(session.id)) bridge.setRunsActive(true);
    adoptedBy?.made();
    /* A failed handshake is collapsed HERE, for every caller — create, respawn,
       fork. Only respawn and fork used to, so a `session/new` that errored or
       timed out on a new thread left it `exited:false` on a dead bridge: every
       send failed on it and its child lived until the idle sweep. The real
       awaiter still sees the rejection; this handler also keeps it from
       surfacing as an unhandled one. */
    bridge.ready.then(
      () => {
        if (session.bridge === bridge && !session.historyLost) session.journalClean = true;
      },
      (error: unknown) => {
        if (session.bridge === bridge && !session.exited) this.collapse(session, bridge, spliceStderr(session, describe(error)));
      },
    );
    this.wire(session, proc, bridge, profile.name, conn.shared);
    return bridge;
  }

  /** The thread's helper-model vocabulary, resolved to model ids — what the
      `agents` server's `role` field offers and what it resolves against. Read
      at spawn, like the runtime's own `DAEDALUS_AGENT_MODEL_ROLES`: a role's
      model is fixed for the process, so a change costs a respawn either way. */
  private async roleDefsFor(session: Session): Promise<{ id: string; label: string; description: string; model: string }[]> {
    const [agent, profile] = await Promise.all([getAgent(session.agentId), session.profile ?? getProfile(session.profileId)]);
    if (!agent || !profile) return [];
    return modelRoleDefs(agent, profile, await listModelRoles(), session.helperModels, session.model);
  }

  /** Everything the thread's agent is handed at `session/new`, and whether the
      harness's web-search server is among them — the bridge turns the runtime's
      own web tools off when it is (`AgentDef.builtinTools`), and usage is
      recorded. */
  private async serversFor(session: Session, profile: Profile, project: Project): Promise<{
    mcpServers: acp.McpServer[];
    websearchViaMcp: boolean;
    workflowViaMcp: boolean;
    planViaMcp: boolean;
    inboxViaMcp: boolean;
  }> {
    // getConfig, not loadConfig: this runs on every spawn, and re-reading and
    // re-parsing config.json each time bought nothing — saveWebSearch is the
    // only runtime writer and it invalidates the cache.
    /* A workflow step is never handed the workflow server, whatever its
       profile links: a step that could start a workflow makes the lifetime
       accounting — caps, cancel propagation, restart recovery — a tree, and a
       definition that spawns itself the obvious failure. One level.

       On a runtime that brings a workflow engine of its own (Claude Code's
       `Workflow`), the link is the choice between the two: linking `agents`
       hands it ours, workflow shapes included, and switches its own off —
       its subagent launcher too, since `agent` is every hand-off
       (`workflowViaMcp` → `builtinTools.workflow`/`.subagent` in the bridge's
       `disallowedTools`); not linking it leaves the native ones alone. The
       harness's script engine speaks Claude Code's API name for name, so
       neither side is a trade down, and two engines offered side by side is
       a model picking between two tools that do one thing. */
    const agent = await getAgent(session.agentId);
    const agents =
      this.workflowRunner && !session.parentSessionId
        ? agentsServer(session, this.workflowRunner, {
            roles: await this.roleDefsFor(session),
          })
        : null;
    /* Managing the harness is one level too: a workflow step or a subagent is
       not the actor a person handed the harness to. */
    const harness = this.workflowRunner && !session.parentSessionId ? harnessServer(session, this.workflowRunner) : null;
    const plan = this.workflowRunner && !session.parentSessionId ? planServer(session, this.workflowRunner) : null;
    const inbox = this.workflowRunner && !session.parentSessionId ? inboxServer(session, this.workflowRunner) : null;
    /* The rows this runtime cannot be without (`AgentDef.requiredMcp`), folded
       into the thread's links HERE rather than left to whoever edits them: the
       Daedalus agent's only way to delegate is the `agents` server, so a link
       set that left it out would silently retire the capability, and unlinking
       it would change nothing. One level still wins — a child gets neither the
       row nor the server, whatever its runtime requires. */
    const links = this.effectiveLinks(session, profile);
    /* The browser is a capability, not delegation, so a subagent or a workflow
       step gets it too — on its parent's project browser (it is a thread of
       that project). No Chrome, or no chrome-devtools-mcp new enough, no
       server: a tool that cannot answer is not advertised. */
    let browser: StdioMcpServer | null = null;
    if (this.workflowRunner && links.mcpServerIds.includes(BUILTIN_MCP.browser.id) && "path" in (await locateChrome())) {
      const devtools = await getDevtoolsMcpStatus();
      if (devtools.available) browser = browserServer(session, this.workflowRunner, devtools.path);
      else console.warn(`[mcp] ${session.id}: builtin:browser left out — ${devtools.reason} (${devtools.install})`);
    }
    const required = session.parentSessionId ? [] : (agent?.requiredMcp ?? []).filter((id) => !links.mcpServerIds.includes(id));
    /* A required row is the runtime's to need, not the person's to have injected:
       put in the library if it never was (idempotent by id), or the link below
       would name a row that is not there. */
    for (const id of required) {
      const kind = builtinKindOfId(id);
      if (kind) await mcpLibrary.ensureBuiltin(kind);
    }
    const withRequired: LinkSet = required.length
      ? { ...links, mcpServerIds: [...links.mcpServerIds, ...required] }
      : links;
    const { servers: linkedServers, skipped } = await mcpServersFor(
      withRequired,
      project,
      agents,
      harness,
      browser,
      plan,
      inbox,
    );
    const extra = this.extraMcp ? await this.extraMcp(session).catch((err) => {
      console.warn(`[mcp] ${session.id}: extra server left out — ${describe(err)}`);
      return null;
    }) : null;
    const mcpServers = extra ? [...linkedServers, extra] : linkedServers;
    if (skipped.length) {
      console.log(
        `[mcp] ${session.id}: skipped ${skipped.length} unauthorized MCP server(s) — connect them in Settings › MCP servers`,
      );
    }
    return {
      mcpServers,
      websearchViaMcp: mcpServers.some((s) => s.name === WEB_SEARCH_SERVER_NAME),
      /* Whether the harness's workflows are on offer, which on a runtime with
         an engine of its own is what switches that one off. Read off the
         spawned server, so what the bridge is told and what the tool
         advertises cannot disagree. */
      workflowViaMcp: mcpServers.some((s) => s.name === AGENTS_SERVER_NAME),
      /* Whether the plan is on offer, which is what switches the runtime's own
         todo list off where it can be (`builtinTools.plan`). */
      planViaMcp: mcpServers.some((s) => s.name === PLAN_SERVER_NAME),
      inboxViaMcp: mcpServers.some((s) => s.name === INBOX_SERVER_NAME),
    };
  }

  /* ── Changing a thread's provider, model or effort ──────────────────────
   *
   * All three used to mean the same thing: kill the process and spawn another,
   * because all three are placed by the env template. They still are *at
   * spawn* — but a running agent can be moved without being restarted, and the
   * two halves of how are `AgentDef.liveConfig`:
   *
   *  - the endpoint and the credential are the shim's, not the child's. The
   *    child talks to `/gw/<key>/s/<id>/…` and the shim resolves the thread's
   *    profile per request (`gatewayStateOf`), so a profile change retargets
   *    the very next call — including its `x-api-key`.
   *  - the model is the agent's own selector where it will take one
   *    (`"acp"`), and the shim's rewrite of the request body where it will not
   *    (`"gateway"`).
   *
   * What is left over is still a respawn, and `applyConfig` is where the line
   * is drawn — every case it cannot do live falls through to `respawn` rather
   * than being refused, so the menu never has to know which is which.
   */

  /** What the shim needs to know about a thread, resolved per request. */
  private async gatewayStateOf(id: string): Promise<GatewaySession | undefined> {
    const session = this.sessions.get(id);
    if (!session || !session.profile) return undefined;
    const agent = await getAgent(session.agentId);
    const ownsCatalog = (session.profile.models?.length ?? 0) > 0;
    /* Two ways the id the child names can be the wrong one. Codex is told its
       model at spawn and will not be told another, so every request it makes
       carries the stale id once the thread's model changes. And *any* agent
       that has been moved to another profile is carrying that profile's ids in
       its env — for Claude Code that is the side-job and alias vars, which name
       models the new gateway very likely does not serve; the main model has
       already been switched over ACP by then, but those have not. Everything
       else forwards untouched, which is the case that costs nothing. */
    const rewriteModel =
      ownsCatalog &&
      !!session.model &&
      (agent?.liveConfig === "gateway" || session.profileId !== session.spawnProfileId);
    return {
      profileId: session.profileId,
      agentId: session.agentId,
      model: rewriteModel ? session.model : "",
      effort: rewriteModel ? session.effort : "",
      rewriteModel,
    };
  }

  /**
   * Move a thread to another profile, model or effort — without restarting it
   * where that is possible, and by restarting it where it is not.
   *
   * The live path is the point, and it is deliberately conservative: anything
   * it is not sure of falls back to the respawn that was always here. It
   * refuses to be clever about four things in particular —
   *
   *  - a different **agent** is a different runtime, and nothing about a
   *    running process survives that;
   *  - a thread that is not behind the shim (the virtual Default profile has
   *    no base URL to front) has no way to be retargeted, and neither has one
   *    moving *to* such a profile;
   *  - an `"acp"` agent that will not take the model — a profile whose models
   *    reached the workspace allowlist after this process read it — because
   *    the alternative to asking is finding out by being refused, with the
   *    thread's record already changed;
   *  - a thread with no live process at all, which is a revive;
   *  - the **suggestions / drawn-UI** toggles, which are read only as a
   *    session is created or loaded (their trailers are folded into the spawn
   *    text, `personas.ts`), so there is no live path. The respawn is cheap in
   *    the way that matters — it ends in `session/load`, so the conversation
   *    comes back with it.
   *
   * Answers `{ live }` so the caller can tell a client whether its socket
   * survived: a respawn clears the event log and every peer has to reattach,
   * and a live change is invisible to all of them but the menu that asked.
   *
   * Two things it does NOT do any more, both of which were paid for by the
   * person holding the menu:
   *
   *  - **It does not restart anything when the setting is picked.** A change
   *    that costs the process is *staged* — held in `session.stagedConfig` —
   *    and the next **spawn** takes it: `respawnNow` folds the patch into
   *    whatever spawn happens next, and `prompt` makes one happen when a turn
   *    finds a patch outstanding. Two mechanisms, no third, no timer.
   *
   *    This used to be the mid-turn case only, and it was the smaller half. The
   *    other half respawned on the spot — which on a *retired* thread woke a
   *    process for nobody, and then paid for a second spawn when the next
   *    message revived it, and on a live one restarted the agent for a user who
   *    was still reading. `defer: false` is the explicit "now, and never mind
   *    what it costs"; a **held** turn is never staged (it is stopped *waiting*
   *    for this change — see the `paused` event); and an **agent** change is
   *    never staged either, because it is a different runtime rather than a
   *    setting on this one.
   *  - **It does not hold its answer open across the restart.** The respawn is
   *    spawn → `session/load` → restore, which is seconds; the decision above
   *    it is immediate. So the decision is answered and the sequence runs on,
   *    reporting itself to *every* peer through the `restart` event — which is
   *    also the first time a device that was not holding the menu has been told
   *    that its transcript is being replaced under it.
   */
  async applyConfig(
    id: string,
    next: {
      profile: Profile;
      agentId: string;
      project: Project;
      model?: string;
      effort?: string;
      suggestKinds?: string[];
      uiGroups?: string[];
      personaId?: string | null;
      helperModels?: { role: string; model: string }[];
    },
    opts: { defer?: boolean; follow?: boolean } = {},
  ): Promise<{ live: boolean; staged?: StagedConfig; restarting?: boolean }> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(
      "This thread is not on this server. It may have been deleted, or the server may have restarted without it.",
    );
    if (session.deletedAt !== null)
      throw new Error(
        "This thread is in Trash. Restore it from the thread list before changing or starting it.",
      );
    /* A model belongs to the profile that lists it, and this is the one door
       every change comes through — so it is where the pair is made true. What
       gets here otherwise is a model id of the profile being *left*: no client
       is trusted to have cleared it, the staged path used to lose the clearing,
       and every later revive re-passes whatever the row ended up holding. */
    next = { ...next, model: modelFor(session, next.profile, next.model) };
    const bridge = session.bridge;
    const movesAgent = next.agentId !== session.agentId;
    /* **A persona change on a started thread is a message, not a spawn.** The
       persona heads the system prompt, so respawning on a new one sends a new
       prefix and the whole history misses the provider's cache once. Instead
       the system prompt stays on the persona it already carries
       (`systemPersonaId`) and the next prompt says the change. Nothing reaches
       the agent before that prompt, so it is taken at once rather than staged.
       An agent move is a different runtime with its own store: there the
       persona goes back to being spawn text. */
    if (movesAgent) {
      session.systemPersonaId = null;
      session.personaPending = false;
    } else if (next.personaId !== undefined) {
      const want = next.personaId || null;
      next = { ...next, personaId: undefined };
      if (want !== session.personaId) {
        const was = await this.configLabels(session);
        session.systemPersonaId ??= session.personaId ?? "";
        session.personaId = want;
        session.personaPending = true;
        this.dropStagedPersona(session);
        await this.persist(session);
        this.emitSpawnConfig(session);
        this.noteConfig(session, was, await this.configLabels(session));
      }
      if (this.changesNothing(session, next)) return { live: true };
    }
    /* Before anything moves — including `applyConfigLive`'s own writes — so the rows can be the difference
       between two readings rather than a guess from the request. */
    const before = await this.configLabels(session);
    /* **A pick is held, not taken — live-capable or not.** What the running
       process could take without a restart (model, effort, a gateway move) used
       to be applied on the spot, mid-turn included, which is a steer nobody
       approved: the answer under way changed model beneath the reader. Now the
       pick is staged like every other, and what takes it is a turn starting, a
       spawn, or the reader's own approval (`approveStaged`). `defer: false` is
       that approval, a **held** turn is waiting for exactly this change, and an
       **agent** change is a different runtime — none of them can wait. */
    if (opts.defer !== false && !bridge?.paused && !movesAgent) {
      return { live: false, staged: this.stageConfig(session, next) };
    }
    if (await this.applyConfigLive(session, next)) {
      /* Whatever was waiting for the boundary has just been overtaken for the
         fields this call names — leaving them staged would move the setting
         back the moment the turn ended. */
      this.dropStaged(session, next);
      this.noteConfig(session, before, await this.configLabels(session));
      return { live: true };
    }
    /* Nothing live could be done, so this costs the process — taken now,
       because staging was refused above (see the three exclusions there). */
    /* The row moves before the respawn rather than being passed to it, because
       the toggles are not spawn arguments the way model and effort are:
       `start` reads them off the session (it has to, since a revive with no
       caller spawns from the row alone). Written here so the process that
       comes back is the one the user asked for. */
    const prev = spawnSettings(session);
    if (next.suggestKinds !== undefined) session.suggestKinds = normalizeSuggestKinds(next.suggestKinds);
    if (next.uiGroups !== undefined) session.uiGroups = normalizeUiGroups(next.uiGroups);
    if (next.personaId !== undefined) session.personaId = next.personaId || null;
    /* The role → model map is spawn-time like the toggles above: written here so
       the process that comes back reads it off the session at spawn. */
    if (next.helperModels !== undefined) session.helperModels = next.helperModels;
    /* Everything staged is about to be superseded by a process spawned on these
       settings — and it is dropped before the restart is announced, so a peer
       that reattaches at `ready` cannot be handed a stale one on `caught_up`. */
    this.clearStaged(session);
    const restart = this.restartWith(session, next, next.effort, before, prev);
    /* Answered before the restart — but only for a caller that said it is
       attached and will follow the `restart` events. One that is not (a device
       reading a retired thread, a script) has no way to learn how this ended,
       and would be left to race the respawn by re-reading a journal that is
       being cleared. It gets the old bargain: the answer waits. */
    if (opts.follow) return { live: false, restarting: true };
    /* …and a failure it waited for is its answer, thrown the way this route has
       always thrown one. The following caller reads the same failure off the
       `restart` event instead. */
    const failed = await restart;
    if (failed) throw failed;
    return { live: false };
  }

  /**
   * The restart half of `applyConfig`, run *past* the HTTP answer.
   *
   * Three events, in the order a client needs them: `started` (a process is
   * being replaced under this thread), `spawn_config` + `ready` (the row as it
   * ended up, then whatever `kept` asks of the reader), or `failed` (the thread
   * needs reviving, and this is the only place the reason exists).
   *
   * **`kept` is what makes a setting change cost the reader nothing.** The
   * respawn keeps the journal wherever the log is actually holding this
   * conversation — a live process, a log with something in it, no second
   * respawn queued behind this one — so nothing is cleared, no seq moves, and
   * the sockets that were open across it carry on where they were. The old
   * bargain (clear, refill from `session/load`, every peer reattaches from 0)
   * is still what a thread with no such log gets, and it is still what a load
   * that came back without the conversation gets: `historyLost` moving across
   * the respawn is the one thing that can take `kept` back, and the rebuild it
   * forces is how that news reaches a peer at all (it is stated on `attached`).
   *
   * Stated on `started` as well as on `ready` because the client's gate goes up
   * there: a peer told to stop folding drops the `spawn_config` and
   * `session_config` of the process coming up, and on the kept path there is no
   * reattach to state them again.
   *
   * Nothing here throws — the caller is usually a route that has already
   * answered. The failure is *returned* as well as announced, for the one
   * caller that is still waiting on it (see `applyConfig`'s `follow`).
   */
  private async restartWith(
    session: Session,
    next: { profile: Profile; agentId: string; project: Project; model?: string },
    effort: string | undefined,
    /** The readings taken before any of this moved — see `noteConfig`. */
    before: Record<ConfigNoticeLabel, ConfigReading>,
    /** What the thread was on, for a restart that does not come up. */
    prev: SpawnSettings,
  ): Promise<unknown> {
    /* Three conditions, and every one of them is "the log in front of this
       thread is the conversation the load is about to restate":
        - a live process, so the log has not been pruned (`pruneJournals` only
          touches threads with none) and there are peers with cursors into it;
        - something in the log — a thread whose only record is the load's own
          narration needs that narration;
        - nothing queued behind this respawn, because a respawn that *does*
          clear would then refill the log under peers that are no longer
          dropping what they are told. */
    const keep = !!session.bridge && !session.exited && session.eventCount > 0 && !session.respawnChain;
    const lostBefore = session.historyLost;
    this.emit(session, { ev: "restart", state: "started", kept: keep });
    try {
      await this.respawn(session.id, next.profile, next.agentId, next.project, next.model, effort, {
        keepJournal: keep,
      });
    } catch (error) {
      /* The agent's own words for why it would not come up — the same splice
         the respawn route and a ready rejection make. */
      await this.putBackSettings(session, prev).catch((failure: unknown) =>
        console.error(`[${session.id.slice(0, 8)}] could not put its settings back after a failed restart`, failure),
      );
      const wire = toWireError(error);
      this.emit(session, { ev: "restart", state: "failed", error: { ...wire, message: spliceStderr(session, wire.message) } });
      return error;
    }
    /* Every setting this restart moved, one row each, journaled so they replay
       and reach every peer on reattach. Said after the respawn, once the
       restored conversation is journaled again — before it, the clear would
       take them straight back out.

       This used to be the profile alone, which is the setting a restart is
       *least* likely to be about. */
    this.noteConfig(session, before, await this.configLabels(session));
    /* What the thread ended up on, absolute — the same event the live path
       sends, for the same reason: a cleared model resolved to the profile's
       default in here, and the answer rather than the request is what every
       menu should draw. Before `ready`, so a peer has the row before it is
       told to reattach. */
    this.emitSpawnConfig(session);
    /* The load came back without the conversation, so the journal is no longer
       a record of what this process holds — and the peer that has not been
       reattaching has no other way to be told. `attached` carries `historyLost`;
       this is what sends it there. */
    this.emit(session, {
      ev: "restart",
      state: "ready",
      kept: keep && session.historyLost === lostBefore,
    });
    return null;
  }

  // ---- staged config ----

  /* A change is staged as a patch, not as a whole configuration: two picks made
     before it lands are one staged change (the second merges into the first),
     and a field nobody touched stays whatever the row says at flush time. Every
     one of these emits, because `staged_config` is absolute and every peer draws
     from it — which is the whole reason they all go through `setStaged`. */

  private setStaged(session: Session, staged: StagedConfig | null): void {
    session.stagedConfig = staged;
    session.bridge?.savedStateChanged();
    // Nothing left to steer is nothing left to count down to.
    if (!staged) this.disarmStagedSteer(session);
    this.emit(session, {
      ev: "staged_config",
      config: staged,
      ...(staged && session.stagedSteer ? { steerAt: session.stagedSteer.at } : {}),
    });
  }

  /**
   * Steer the staged change into the running turn by itself, once the reader's
   * grace window (`steerDelayMs` on the config route) has passed — the same
   * bargain a composer steer makes: Cancel or Steer now inside the window, and
   * the timer finds nothing to do. Armed only while a turn is running and not
   * held, and only when the patch carries something a running turn can take
   * (`canSteerStaged`); a patch that is all spawn text keeps waiting for the
   * next send. Each pick re-arms the full window, so it counts from the last one.
   * Absent `delayMs` (an older client, or the reader turned it off) leaves the
   * timer as it is.
   */
  async autoSteerStaged(id: string, delayMs: unknown): Promise<void> {
    if (typeof delayMs !== "number" || !Number.isFinite(delayMs)) return;
    const session = this.requireSession(id);
    const staged = session.stagedConfig;
    const bridge = session.bridge && !session.exited ? session.bridge : null;
    if (!staged || !bridge?.promptActive || bridge.paused) return;
    if (!(await this.canSteerStaged(session, staged))) return;
    if (session.stagedConfig !== staged) return; // moved while we asked
    const grace = Math.min(STEER_GRACE_MAX_MS, Math.max(0, Math.round(delayMs)));
    this.disarmStagedSteer(session);
    const timer = setTimeout(() => void this.fireStagedSteer(session), grace);
    timer.unref();
    session.stagedSteer = { at: Date.now() + grace, timer };
    this.setStaged(session, staged);
  }

  /** The window closed: steer what is still staged, if the turn is still there
      to take it. A turn that ended or is held leaves the patch staged for the
      next send or the resume, as before. Never throws (`steerStaged` doesn't). */
  private async fireStagedSteer(session: Session): Promise<void> {
    session.stagedSteer = null;
    await session.respawnChain?.catch(() => {});
    const bridge = session.bridge && !session.exited ? session.bridge : null;
    if (session.stagedConfig && bridge?.promptActive && !bridge.paused) await this.steerStaged(session);
    // Said once more either way: the countdown is over on every peer.
    if (session.stagedConfig) this.setStaged(session, session.stagedConfig);
  }

  /** Stop a pending auto-steer without saying so — callers emit. */
  private disarmStagedSteer(session: Session): void {
    if (!session.stagedSteer) return;
    clearTimeout(session.stagedSteer.timer);
    session.stagedSteer = null;
  }

  /** Whether a running turn could take any of this patch — the server's half of
      the client's `steerable`: the agent's own selectors always, a profile,
      model or effort that actually moves only where the runtime takes them live. */
  private async canSteerStaged(session: Session, staged: StagedConfig): Promise<boolean> {
    if (staged.modeId !== undefined || staged.options) return true;
    const moves =
      (staged.profileId !== undefined && staged.profileId !== session.profileId) ||
      (staged.model !== undefined && staged.model !== session.model) ||
      (staged.effort !== undefined && staged.effort !== session.effort);
    return moves && !!(await getAgent(session.agentId))?.liveConfig;
  }

  private stageConfig(
    session: Session,
    next: {
      profile: Profile;
      model?: string;
      effort?: string;
      suggestKinds?: string[];
      uiGroups?: string[];
      personaId?: string | null;
      helperModels?: { role: string; model: string }[];
    },
  ): StagedConfig {
    const staged: StagedConfig = {
      ...(session.stagedConfig ?? {}),
      profileId: next.profile.id,
      ...(next.model !== undefined ? { model: next.model } : {}),
      ...(next.effort !== undefined ? { effort: next.effort } : {}),
      ...(next.suggestKinds !== undefined ? { suggestKinds: next.suggestKinds } : {}),
      ...(next.uiGroups !== undefined ? { uiGroups: normalizeUiGroups(next.uiGroups) } : {}),
      ...(next.personaId !== undefined ? { personaId: next.personaId || null } : {}),
      ...(next.helperModels !== undefined ? { helperModels: next.helperModels } : {}),
    };
    this.setStaged(session, staged);
    return staged;
  }

  /** Put back a patch that was taken by a spawn that failed. A pick made
      meanwhile is the newer one. */
  private restage(session: Session, staged: StagedConfig): void {
    const since = session.stagedConfig;
    if (since === staged) return;
    const options = { ...staged.options, ...since?.options };
    this.setStaged(session, { ...staged, ...since, ...(Object.keys(options).length > 0 ? { options } : {}) });
  }

  /** Forget a staged change without applying it — the menu's Cancel, and every
      path that has just made one meaningless. */
  clearStaged(session: Session): void {
    if (!session.stagedConfig) return;
    this.setStaged(session, null);
  }

  /** Drop only the fields a live change has just placed, so what is left still
      reaches the boundary. Clears the patch when nothing is left of it. */
  private dropStaged(
    session: Session,
    applied: { profile: Profile; model?: string; effort?: string },
  ): void {
    const staged = session.stagedConfig;
    if (!staged) return;
    /* A live change taken on the profile the thread is *leaving* says nothing
       about a change staged for the one it is joining — and the model is where
       that mattered. A staged profile move carries `model: ""` on purpose (it
       names a model the new profile does not serve, so the new profile's own
       default is what should resolve); deleting that key because a live model
       pick "overtook" it left `{profileId}` alone, and the flush below then
       read `staged.model ?? current.model` and carried the old profile's model
       across the move. The agent refused it, the row kept claiming it, and the
       thread ran on a model nobody picked. */
    if (staged.profileId && staged.profileId !== applied.profile.id) return;
    const rest: StagedConfig = { ...staged };
    if (staged.profileId === applied.profile.id) delete rest.profileId;
    if (applied.model !== undefined) delete rest.model;
    if (applied.effort !== undefined) delete rest.effort;
    if (Object.keys(rest).length === 0) return this.clearStaged(session);
    this.setStaged(session, rest);
  }

  /** What the thread is on, absolute, to every peer: a respawn's answer, a
      live move's, and a persona change's. */
  private emitSpawnConfig(session: Session): void {
    this.emit(session, {
      ev: "spawn_config",
      profileId: session.profileId,
      model: session.model,
      effort: session.effort,
      suggestKinds: session.suggestKinds,
      uiGroups: session.uiGroups,
      personaId: session.personaId,
      helperModels: session.helperModels,
    });
  }

  /** A persona staged before this one landed is overtaken by it. */
  private dropStagedPersona(session: Session): void {
    const staged = session.stagedConfig;
    if (!staged || staged.personaId === undefined) return;
    const { personaId: _taken, ...rest } = staged;
    if (Object.keys(rest).length === 0) return this.clearStaged(session);
    this.setStaged(session, rest);
  }

  /** Whether a config request names nothing that differs from the row — what
      is left of a persona pick, since a menu sends profile, model and effort
      on every call. Staging that would flush into a respawn for nothing. */
  private changesNothing(
    session: Session,
    next: { profile: Profile; model?: string; effort?: string; suggestKinds?: string[]; uiGroups?: string[]; helperModels?: unknown },
  ): boolean {
    return (
      next.profile.id === session.profileId &&
      (next.model === undefined || next.model === session.model) &&
      (next.effort === undefined || next.effort === session.effort) &&
      (next.suggestKinds === undefined || sameSuggestKinds(next.suggestKinds, session.suggestKinds)) &&
      (next.uiGroups === undefined || sameUiGroups(next.uiGroups, session.uiGroups)) &&
      next.helperModels === undefined
    );
  }

  /** What a client asks for when it presses "Apply now" on a staged change, and
      what the turn boundary flushes: the patch as a config request. */
  stagedRequest(id: string): StagedConfig | null {
    return this.sessions.get(id)?.stagedConfig ?? null;
  }

  /** When the staged change steers itself in (`autoSteerStaged`), or null. */
  stagedSteerAt(id: string): number | null {
    return this.sessions.get(id)?.stagedSteer?.at ?? null;
  }

  /**
   * Take the staged change now, and answer only once the process is on it.
   *
   * This is the send path's half of "the next turn takes it" — the other half
   * is `respawnNow`, which folds the patch into any spawn that happens for some
   * other reason (a revive, a rewind, the restart route). Between the two there
   * is no third mechanism and no timer: a staged change is taken when a spawn
   * happens, and a turn that finds one staged makes that spawn happen.
   *
   * It used to be a turn *boundary* that took it, fired off the `turn_ended`
   * event and deliberately not awaited. That flush is gone. It restarted the
   * agent the instant a turn ended, for a user who might then read the answer
   * for ten minutes and never reply — and, being unawaited, it could not tell
   * anybody that it had failed.
   */
  private async flushStagedNow(session: Session): Promise<void> {
    const staged = session.stagedConfig;
    if (!staged) return;
    const profile = await getProfile(staged.profileId ?? session.profileId);
    const project = await getProject(session.projectId);
    /* Validated here and not only where it was picked: a profile can be edited,
       deleted, or have this agent taken off it between the pick and the send.
       Dropped with a row saying so rather than thrown — this runs inside a
       prompt, and a setting nobody is watching must not fail a message that is
       fine. */
    if (!profile || !project || !profileSupports(profile, session.agentId)) {
      this.clearStaged(session);
      session.bridge?.noteConfigChange(
        "Profile",
        undefined,
        "staged change dropped — that profile can no longer run this agent",
      );
      return;
    }
    /* What the row is on stands in for anything the patch does not name —
       except across a profile move, where the row's model and effort name a
       model of the profile being left. There "unnamed" means "let the new
       profile's default resolve", which is what `applyConfig` does with "". */
    const moving = profile.id !== session.profileId;
    const model = staged.model ?? (moving ? "" : session.model);
    const effort = staged.effort ?? (moving ? "" : session.effort);
    /* On a live process, a patch that is only the agent's own selectors needs
       no spawn: apply it directly. With no process, continue through the
       respawn path so those picks can be applied to the revived bridge. */
    if (
      !hasSpawnFields(staged) &&
      !hasLinks(staged) &&
      session.bridge &&
      !session.exited
    ) {
      return this.takePicks(session, staged);
    }
    try {
      /* Thread links are fixed when the runtime session is created. Even an
         agent whose model can move live must respawn to receive staged MCP,
         skill, or command picks. Keep the patch intact for respawnNow to fold
         (including the link rows) rather than routing through applyConfig,
         which can accept the unchanged/live model and clear it without a spawn. */
      if (hasLinks(staged)) {
        await this.respawn(session.id, profile, session.agentId, project, model, effort);
        return;
      }
      await this.applyConfig(
        session.id,
        {
          profile,
          agentId: session.agentId,
          project,
          model,
          effort,
          ...(staged.suggestKinds !== undefined ? { suggestKinds: staged.suggestKinds } : {}),
          ...(staged.uiGroups !== undefined ? { uiGroups: staged.uiGroups } : {}),
          ...(staged.personaId !== undefined ? { personaId: staged.personaId } : {}),
          ...(staged.helperModels !== undefined ? { helperModels: staged.helperModels } : {}),
        },
        { defer: false },
      );
    } catch (error) {
      /* The spawn or the load failed, so the thread is not on the settings this
         message was meant for. `applyConfig` drops the patch *before* it
         restarts — so that a peer reattaching at `ready` cannot be handed a
         stale one — which makes putting it back this path's job. It has to go
         back: the pick would otherwise be lost by the one failure the user is
         actually watching, and the send is about to fail with it. */
      this.restage(session, staged);
      throw error;
    }
    /* After the spawn, on the process that is there now — `applyConfig` dropped
       the whole patch (picks included) before it restarted, so `staged` is the
       copy that still names them. */
    await this.takePicks(session, staged);
  }

  /** Take the agent-selector half of a staged patch on the running process and
      forget it. Taken *out* of the patch first, so a peer is never told a
      change is waiting that is already on its way. */
  private async takePicks(session: Session, staged: StagedConfig): Promise<void> {
    const { modeId, options } = staged;
    if (modeId === undefined && !options) return;
    const rest: StagedConfig = { ...(session.stagedConfig ?? {}) };
    delete rest.modeId;
    delete rest.options;
    if (session.stagedConfig) {
      if (Object.keys(rest).length === 0) this.clearStaged(session);
      else this.setStaged(session, rest);
    }
    if (session.bridge && !session.exited) await session.bridge.applyPicks({ modeId, options });
  }

  /** Stage a pick of the agent's own — the mode, or any option it advertises. */
  stagePick(id: string, pick: { modeId?: string; options?: Record<string, string | boolean> }): StagedConfig {
    const session = this.sessions.get(id);
    if (!session) throw new HttpError("not found", 404);
    if (session.deletedAt !== null) throw new HttpError("session deleted", 409);
    const staged = session.stagedConfig ?? {};
    const next: StagedConfig = {
      ...staged,
      ...(pick.modeId !== undefined ? { modeId: pick.modeId } : {}),
      ...(pick.options ? { options: { ...staged.options, ...pick.options } } : {}),
    };
    this.setStaged(session, next);
    return next;
  }

  /**
   * The reader's approval of what is staged, now.
   *
   * **A running turn is steered, never restarted**: only what the process can
   * take as it is — the agent's selectors, and a model/effort/gateway move its
   * live path accepts — and whatever needs a spawn stays staged for the next
   * turn. A thread nobody is running is not mid-anything, so there the whole
   * patch is taken, spawn included (the same flush a send makes).
   */
  async approveStaged(id: string): Promise<StagedConfig | null> {
    const session = this.requireSession(id);
    if (!session.stagedConfig) return null;
    // The reader got there first: the window is spent.
    this.disarmStagedSteer(session);
    await session.respawnChain?.catch(() => {});
    const bridge = session.bridge && !session.exited ? await this.whenSpawnable(session) : null;
    if (!bridge || !bridge.promptActive || bridge.paused) await this.flushStagedNow(session);
    else await this.steerStaged(session);
    return session.stagedConfig;
  }

  /** The live-only half of `flushStagedNow`. Never throws and never respawns —
      it is called at a drained message's start and by a steer-approval, neither
      of which can pay for a restart or fail over a setting. */
  private async steerStaged(session: Session): Promise<void> {
    const staged = session.stagedConfig;
    if (!staged) return;
    try {
      await this.takePicks(session, staged);
      if (staged.profileId === undefined && staged.model === undefined && staged.effort === undefined) return;
      const profile = await getProfile(staged.profileId ?? session.profileId);
      const project = await getProject(session.projectId);
      if (!profile || !project || !profileSupports(profile, session.agentId)) return;
      const moving = profile.id !== session.profileId;
      const next = {
        profile,
        agentId: session.agentId,
        project,
        model: modelFor(session, profile, staged.model ?? (moving ? "" : session.model)),
        effort: staged.effort ?? (moving ? "" : session.effort),
      };
      const before = await this.configLabels(session);
      if (await this.applyConfigLive(session, next)) {
        this.dropStaged(session, next);
        this.noteConfig(session, before, await this.configLabels(session));
      }
    } catch (error) {
      console.warn("couldn't steer the staged change", error);
    }
  }

  /* ── Saying what changed ───────────────────────────────────────────────────
   *
   * One reading per setting, in the words the menu uses, taken before the
   * change and again after it. The rows are the difference, and taking them
   * this way rather than from the request is what makes them honest: a menu
   * sends model and effort on *every* call (they fall back to the row for what
   * the user did not pick), a profile move deliberately clears both, and a model the agent
   * refuses is put back. Diffing the readings says what the thread ended up
   * on; reading the request would have announced what was asked for.
   *
   * There used to be one row for one of these — a profile move — and it was
   * written in two places with two different rules for when it appeared. The
   * other five changed how the agent answers and said nothing at all.
   */
  private readonly configLabelOrder: ConfigNoticeLabel[] = [
    "Profile",
    "Agent",
    "Model",
    "Effort",
    "Persona",
    "Follow-ups",
    "Drawn UI",
    "MCP",
    "Skills",
    "Commands",
  ];

  private async configLabels(session: Session): Promise<Record<ConfigNoticeLabel, ConfigReading>> {
    const agent = await getAgent(session.agentId);
    /* The catalog's label where the profile owns one, the raw id where it does
       not — the same fallback `selectValueName` makes, for the same reason: an
       id nobody can name is still better than saying nothing changed. */
    const model = session.profile?.models?.find((m) => m.id === session.model);
    return {
      Profile: { text: session.profile?.name ?? session.profileId },
      Agent: { text: agent?.name ?? session.agentId },
      Model: { text: model?.label || session.model || "Default" },
      Effort: { text: session.effort || "Default" },
      Persona: {
        text: session.personaId ? ((await personaLibrary.get(session.personaId))?.name ?? session.personaId) : "None",
      },
      "Follow-ups": { text: session.suggestKinds.length ? session.suggestKinds.join(", ") : "Off" },
      "Drawn UI": {
        text: !session.uiGroups.length
          ? "Off"
          : session.uiGroups.length < UI_GROUP_IDS.length
            ? `${session.uiGroups.length} of ${UI_GROUP_IDS.length} groups`
            : "All",
      },
      // Never diffed here: the mode travels its own door and writes its own row
      // (`AcpBridge.setMode`). Present so the record is total.
      Mode: { text: session.modeId ?? "" },
      ...(await this.linkLabels(session)),
    };
  }

  /** A thread's tool links as a reading per kind — the ids resolved against the
      library so `MCP: none → Workflow` names a server rather than a uuid, and
      kept as `names` so the diff is by membership and not by string. Read off
      `session.links`, which is the active selection: `applyStagedLinks` writes
      it before the notices are taken, so the diff is between two readings and
      never a guess from the patch. An emptied set reads `none`, matching the
      menus' own word for it. */
  private async linkLabels(
    session: Session,
  ): Promise<Record<"MCP" | "Skills" | "Commands", ConfigReading>> {
    const [mcp, skills, commands] = await Promise.all([
      mcpLibrary.list(),
      skillLibrary.list(),
      commandLibrary.list(),
    ]);
    const read = (list: { id: string; name: string }[], ids: string[]): ConfigReading => {
      const names = ids.map((id) => list.find((item) => item.id === id)?.name ?? id);
      return { text: names.length === 0 ? "none" : names.join(", "), names };
    };
    return {
      MCP: read(mcp, session.links.mcpServerIds),
      Skills: read(skills, session.links.skillIds),
      Commands: read(commands, session.links.commandIds),
    };
  }

  private noteConfig(
    session: Session,
    before: Record<ConfigNoticeLabel, ConfigReading>,
    after: Record<ConfigNoticeLabel, ConfigReading>,
  ): void {
    const bridge = session.bridge;
    if (!bridge) return;
    for (const label of this.configLabelOrder) {
      /* Diffed by membership where the setting is a set, so a reorder — which
         changes the reading's text without changing what the thread carries —
         is not a change at all. See `config-diff.ts`. */
      const delta = diffConfig(before[label], after[label]);
      if (!delta) continue;
      bridge.noteConfigChange(
        label,
        delta.from,
        delta.to,
        delta.added ? { added: delta.added, removed: delta.removed ?? [] } : undefined,
      );
    }
  }

  /** The live half of `applyConfig`; false means "this one needs a respawn",
      and it is answered before anything about the thread has been changed. */
  private async applyConfigLive(
    session: Session,
    next: {
      profile: Profile;
      agentId: string;
      project: Project;
      model?: string;
      effort?: string;
      suggestKinds?: string[];
      uiGroups?: string[];
      personaId?: string | null;
      helperModels?: { role: string; model: string }[];
    },
  ): Promise<boolean> {
    const agent = await getAgent(session.agentId);
    if (!agent?.liveConfig) return false;
    if (next.agentId !== session.agentId) return false;
    /* The role → model map is spawn text (`DAEDALUS_AGENT_MODEL_ROLES`) and a
       materialised set of files, both read once at spawn — so a thread that
       moves it needs the new process, exactly like a profile move. */
    if (next.helperModels !== undefined) return false;
    /* Nothing to be clever about: `_meta` is read at `session/new`/`session/load`
       and codex's config is read at spawn. The suggestions trailer is spawn text, so a
       thread that flips it needs the new process rather than a live patch. */
    if (next.suggestKinds !== undefined && !sameSuggestKinds(next.suggestKinds, session.suggestKinds)) return false;
    /* As are the drawn-UI lane's instructions, for the same reason. */
    if (next.uiGroups !== undefined && !sameUiGroups(next.uiGroups, session.uiGroups)) return false;
    /* And the persona, which is the head of that same text. */
    if (next.personaId !== undefined && (next.personaId || null) !== session.personaId) return false;
    // Mid-respawn, mid-revive, or no process: whatever is about to exist is
    // going to be spawned with these settings anyway.
    if (session.respawnChain || !session.bridge || session.exited) return false;
    const bridge = session.bridge;
    const moving = next.profile.id !== session.profileId;
    if (moving) {
      // Nothing to retarget through, on one side or the other.
      if (!session.viaGateway) return false;
      if (!profileSupports(next.profile, session.agentId)) return false;
      if (!gatewayUrlFor(next.profile.id, session.agentId, profileBaseUrl(next.profile, session.agentId), session.id)) {
        return false;
      }
    }
    const model = next.model || next.profile.defaultModel || "";
    const effort = next.effort ?? "";
    const ownsCatalog = (next.profile.models?.length ?? 0) > 0;
    /* A profile with no catalog hands model and effort back to the agent (see
       CLAUDE.md), and "back to the agent" is a different session state, not a
       value we can set: the ids it would then own come out of its own selector
       and the env that named them is still in the child. Respawn. */
    if (moving && !ownsCatalog) return false;
    if (!model) return false;

    /* Asked before anything moves, because being refused after the record has
       changed is the one failure this cannot recover from cheaply. */
    const wire = agent.liveConfig === "acp" ? agentModelId(agent, next.profile, model) : "";
    if (wire && !bridge.offersModel(wire)) return false;

    /* The row moves first, and the order is load-bearing for a profile change:
       the shim resolves the thread's provider per request, so between these two
       statements a request either goes to the new gateway naming the new model
       (row first — what the shim would rewrite it to anyway) or to the *old*
       gateway naming the new model, which is a 404 the user did not ask for.
       Nothing is lost if the change below then fails: `applyConfig` falls
       through to a respawn that starts on exactly these settings. */
    const previous = { profileId: session.profileId, profile: session.profile, model: session.model, effort: session.effort };
    session.profileId = next.profile.id;
    session.profile = next.profile;
    session.model = model;
    session.effort = effort;

    if (wire) {
      const placed = await bridge.setByCategory({ model: wire, effort }, "on the running agent");
      /* Effort is the softer half, and only for this agent: Claude Code's env
         has no effort var at all, so a restart would not have placed one either
         — a selector the model does not offer costs the same nothing it always
         did, and the row still records the pick for the next spawn. The model
         is not soft, so a refusal puts the thread back as it was and lets the
         respawn place it the old way. */
      if (!placed.model) {
        Object.assign(session, previous);
        return false;
      }
      /* `setConfigOption` recorded the id it was given, which for Claude Code
         carries the 1M suffix and was resolved against the profile the thread
         was still on when the call went out. */
      session.model = model;
    }
    /* `"gateway"` needs nothing said to the agent: the row is what the shim
       reads on the next request, and the child never learns it moved. */

    this.persist(session);
    /* Every peer, the asking one included: nothing here went through the
       journal, so a device that is not the one holding the menu has no other
       way to learn the thread moved. */
    this.emit(session, {
      ev: "spawn_config",
      profileId: session.profileId,
      model,
      effort,
      suggestKinds: session.suggestKinds,
      uiGroups: session.uiGroups,
      personaId: session.personaId,
      helperModels: session.helperModels,
    });
    /* What moved is said by `applyConfig`, which owns both outcomes and can
       therefore say the same thing whether the change was live or cost the
       process. It used to be said here, which is why a live profile move drew
       a row and a live *model* move on the same agent drew nothing. */
    return true;
  }

  /**
   * Swap the session's agent process for one spawned with a different
   * profile/model/effort (same project) — also the revive path for sessions
   * whose process is gone (idle-retired or pre-restart).
   *
   * Atomic now, and that is the change: the whole spawn → session/load →
   * restore-the-settings sequence happens here, while it used to be three
   * round trips the browser drove. A tab closing halfway through can no longer
   * leave a thread half-restored.
   *
   * `keepJournal` is the caller saying "the conversation this comes back with
   * is the one already in the log" — see `respawnNow`. Only `restartWith`
   * passes it, and only after checking that the log is actually holding that
   * conversation; a rewind must NOT, because clearing and refilling the journal
   * is how it truncates.
   *
   * Every caller also, and silently, **takes whatever change is staged**: a
   * spawn is what reads these settings, so a spawn is what applies the patch
   * waiting for one. Callers pass the row's own values and get the user's
   * newest ones — which is why a send on a retired thread costs one spawn now
   * and not two. See the fold at the top of `respawnNow`.
   */
  async respawn(
    id: string,
    profile: Profile,
    agentId: string,
    project: Project,
    model?: string,
    effort?: string,
    opts: { keepJournal?: boolean; revive?: boolean } = {},
  ): Promise<Session> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(
      "This thread is not on this server. It may have been deleted, or the server may have restarted without it.",
    );
    if (session.deletedAt !== null)
      throw new Error(
        "This thread is in Trash. Restore it from the thread list before changing or starting it.",
      );
    // One respawn at a time, per thread. The whole spawn → session/load →
    // restore sequence runs against a bridge that `session.bridge` already
    // points at, so a second call before the first settles would close that
    // half-started bridge — and its in-flight `session/load` is exactly what
    // `close(reason)` rejects, handing the first route the close reason as a
    // 500 while the second one's thread came up fine. Queuing keeps every
    // respawn atomic and lets the last request win.
    const ahead = session.respawnChain;
    const run = (async (): Promise<Session> => {
      await ahead?.catch(() => {}); // queue behind it, whichever way it settled
      return this.respawnNow(session, profile, agentId, project, model, effort, opts);
    })();
    session.respawnChain = run;
    void run.finally(() => {
      if (session.respawnChain === run) session.respawnChain = null;
    }).catch(() => {});
    return run;
  }

  private async respawnNow(
    session: Session,
    profile: Profile,
    agentId: string,
    project: Project,
    model?: string,
    effort?: string,
    /** `attach` is boot adoption's (`bindAdopted`): no session request, no settings applied. */
    opts: { keepJournal?: boolean; revive?: boolean; attach?: SavedSession } = {},
  ): Promise<Session> {
    // Re-checked once the queue lets us through: the thread may have been
    // deleted (or purged) while a first respawn was still in flight.
    if (this.sessions.get(session.id) !== session) throw new Error(
      "This thread is not on this server. It may have been deleted, or the server may have restarted without it.",
    );
    if (session.deletedAt !== null)
      throw new Error(
        "This thread is in Trash. Restore it from the thread list before changing or starting it.",
      );
    /* A revive of a thread that is already live is answered with the live
       thread. Two devices opening the same retired thread each ask for one;
       the second, queued behind the first, used to kill the process the first
       had just brought up. Only a revive (`opts.revive`) — a restart asked for
       by name may be about a setting that is not an argument here
       — and only with nothing to change. */
    if (
      opts.revive &&
      !session.stagedConfig &&
      session.bridge &&
      !session.exited &&
      profile.id === session.profileId &&
      agentId === session.agentId &&
      (!model || model === session.model) &&
      (!effort || effort === session.effort)
    ) {
      await session.bridge.ready;
      return session;
    }
    /* What `start` would refuse, refused before anything is torn down: an
       unknown agent, a profile not configured for it, a binary that is not
       there. Failing after the close below left a thread with no process and
       a row naming settings nothing ever ran on. */
    const agentDef = await getAgent(agentId);
    if (!agentDef) throw new Error(`unknown agent: ${agentId}`);
    if (!profileSupports(profile, agentId)) {
      throw new Error(`profile "${profile.name}" is not configured for ${agentId}`);
    }
    assertInstalled(agentDef, session, project);
    /* A change that costs the process was staged when it was picked, and this
       is a spawn — so the settings it comes up on are the staged ones. Folded
       as a *value substitution*, never by re-entering `applyConfig`: that path
       comes back through `restartWith` → `respawn` and spends two spawns on one
       revive (the inner call terminates, because the patch is gone by then, but
       the process has already been replaced twice).

       Every caller gets it without knowing: the revive behind a send on a
       retired thread, the scheduler's, a rewind's cut, the restart route. That
       is the difference between one spawn on the next send and today's two —
       an idle pick used to respawn on the spot, and the send then revived the
       thread it had just woken up.

       `restartWith` never sees a patch here: `applyConfig` drops it before it
       announces the restart, so the fold below is a no-op on that path and the
       notices it would duplicate are `restartWith`'s own. */
    const staged = session.stagedConfig;
    /* Put back if the spawn fails: the row must name what is actually running
       — or, with nothing running, what last did. */
    const prev = spawnSettings(session);
    const stagedBefore = staged ? await this.configLabels(session) : null;
    let spawnProfile = profile;
    let spawnModel = model;
    let spawnEffort = effort;
    if (staged) {
      /* Re-validated at fold time rather than trusted from the pick: the
         profile may have been edited, deleted or had this agent taken off it
         since. A patch that no longer names a usable profile falls back to the
         one the caller asked for — a revive must not fail because a setting
         nobody is watching went stale. */
      const picked = staged.profileId ? await getProfile(staged.profileId) : profile;
      const usable = picked && profileSupports(picked, agentId) ? picked : profile;
      /* Across a profile move the row's model names a model of the profile
         being *left*, so "unnamed" means "let the new profile's default
         resolve" — `""`, exactly as `applyConfig` reads it. */
      const moving = usable.id !== session.profileId;
      spawnProfile = usable;
      spawnModel = modelFor(session, usable, staged.model ?? (moving ? "" : model));
      spawnEffort = staged.effort ?? (moving ? "" : effort);
      /* The row moves before the spawn rather than being passed to it: the
         toggles are not spawn arguments the way model and effort are, `start`
         reads them off the session. Same bargain as `applyConfig`'s. */
      if (staged.suggestKinds !== undefined) session.suggestKinds = normalizeSuggestKinds(staged.suggestKinds);
      if (staged.uiGroups !== undefined) session.uiGroups = normalizeUiGroups(staged.uiGroups);
      if (staged.personaId !== undefined) session.personaId = staged.personaId || null;
      if (staged.helperModels !== undefined) session.helperModels = staged.helperModels;
      await this.applyStagedLinks(session, staged);
    }
    this.clearStaged(session);
    /* Captured while the old process is still up — it is the only thing that
       knows how the agent was configured. A thread with no live process
       (idle-retired, pre-restart) has nothing to capture from, so the row
       stands in: the mode it recorded, and — this is the half that used to be
       lost — every other selector it recorded, replayed below through
       `configChoices` rather than here, because `applyRestore` compares whole
       options and the row holds only values. Either way the settings the user
       did not touch survive the one they did.

       A bridge whose handshake never finished knows nothing: it is what a
       failed revive leaves behind, and what it holds is the agent's defaults or
       less. Reading it put a thread in plan mode back on the default one. */
    const live = session.bridge?.settled ? session.bridge.captureRestoreState() : undefined;
    const restore = live ?? { modeId: session.modeId ?? undefined, configOptions: [] };
    /* Beside a live capture too: the row also holds the options the current
       model does not offer. What already agrees costs no request. */
    const choices = session.configChoices;
    const oldBridge = session.bridge;
    session.bridge = null; // stale generation from here on
    this.adoptedTurns.delete(session.id); // its process is about to be replaced
    serverEvents.markDirty(session.id);
    session.unwire?.();
    /* Closing the bridge is what ends the process — or, on a shared one, this
       session on it (`AcpConnection.detach`). */
    oldBridge?.close(new Error("respawning"));
    session.profileId = spawnProfile.id;
    session.agentId = agentId;
    session.model = spawnModel || spawnProfile.defaultModel || "";
    session.effort = spawnEffort ?? "";
    /* The load replays the entire conversation as fresh updates, so everything
       already journaled is about to be said again. There are two ways to answer
       that duplicate, and which one is taken is the difference between a
       setting change that costs the reader nothing and one that costs them
       their transcript.

       The default is the clear: the log is emptied and the load refills it.
       Awaited, because the clear is what zeroes the seq counter the reload then
       stamps from, and fire-and-forget it was a rejection nobody saw and a
       counter nobody reset. A rewind is not one of its callers any more: it
       truncates the log at its cut (`truncateFrom`) and then keeps it, because
       the load restates only the agent's store and the clear took every row
       the harness wrote itself — turn boundaries and workflow cards — with it.

       The other is to keep the log and drop the narration instead
       (`Session.quietLoad`, read in `emit`) — for a caller that knows the
       conversation coming back is the one already written down. Nothing is
       appended, no seq moves, and every peer's cursor stays valid: the socket
       that was open across the respawn simply carries on. The clear was the
       whole reason a persona change made every device rebuild its transcript
       from zero — and it took the journaled `turn_started`/`turn_ended` rows
       with it, which are what `rewindPoint`, the turn table of contents and
       every window are read from and which the load never restates. */
    /* A journal known to be the whole conversation is kept on a revive too,
       not only on a live restart, and the agent is asked to `session/resume`
       it — no narration at all. */
    const keep = opts.keepJournal || (session.journalClean && session.eventCount > 0);
    session.journalClean = false; // until this spawn's handshake says otherwise
    /* The clear is not taken until the new process has proven itself: the
       load's narration is held (`loadBuffer`) and written into the emptied log
       once `ready` resolves. A spawn that fails — a crash, a refused handshake
       — used to have already destroyed the only readable copy of the thread. */
    if (keep) session.quietLoad = true;
    else {
      session.loadAttachmentTurns = await this.log.turnAttachments(session.id);
      /* The old bridge's close lands a microtask or two later, and the turn it
         interrupted ends in the log being *kept* until this spawn proves
         itself — the same tick `processGone` waits for. */
      await new Promise((resolve) => setImmediate(resolve));
      session.loadBuffer = [];
    }
    resetStderr(session);
    try {
      const bridge = await this.start(
        session,
        spawnProfile,
        project,
        spawnModel,
        spawnEffort,
        opts.attach
          ? { attach: opts.attach }
          : {
              load: session.acpSessionId ? { acpSessionId: session.acpSessionId, resume: keep } : undefined,
              restore,
              ...(Object.keys(choices).length > 0 ? { configChoices: choices } : {}),
            },
      );
      this.persist(session);
      // A handshake that never finished leaves a thread that needs reviving —
      // `start` has collapsed it, and the caller turns this into an {error}.
      await bridge.ready;
      if (session.loadBuffer) {
        await this.log.clear(session);
        const held = session.loadBuffer;
        session.loadBuffer = null;
        for (const [event, except, mirrored] of held) this.emit(session, event, except, mirrored);
      }
    } catch (error) {
      /* Never leave `bridge: null, exited: false` behind — every path that
         asks "is this thread live" reads `exited`, and a send then failed
         inside a bridge that did not exist instead of reviving. */
      const failed = session.bridge;
      if (failed && !session.exited) this.collapse(session, failed, spliceStderr(session, describe(error)));
      else if (!failed) {
        session.exited = true;
        session.proc = null;
        this.processGone(session, describe(error));
      }
      await this.putBackSettings(session, prev).catch((failure: unknown) =>
        console.error(`[${session.id.slice(0, 8)}] could not put its settings back after a failed spawn`, failure),
      );
      /* The patch goes back too, whoever asked for this spawn: a send reviving
         the thread took it on the way, and a pick must not be lost to a failure
         that had nothing to do with it. */
      if (staged) this.restage(session, staged);
      throw error;
    } finally {
      /* The load is over either way it went, and a flag left standing would
         silence the next turn's updates or apply stale attachment refs. */
      session.quietLoad = false;
      session.loadBuffer = null;
      session.loadAttachmentTurns = undefined;
    }
    /* Re-read off the map: `session.bridge` was assigned null above, and
       control flow has not heard that `start` put another there. */
    const bridge = this.sessions.get(session.id)?.bridge;
    bridge?.sayRefused();
    /* A fold moved settings nobody has announced yet — `restartWith` says what
       it moved because it knows, and this spawn happened for some other reason
       entirely (a send reviving the thread, a rewind, the restart route). Said
       here, after the load, for `restartWith`'s own reason: before it, a clear
       would take the rows straight back out again. */
    if (staged && (staged.modeId !== undefined || staged.options)) {
      await bridge?.applyPicks({ modeId: staged.modeId, options: staged.options });
    }
    if (stagedBefore) {
      this.noteConfig(session, stagedBefore, await this.configLabels(session));
      /* …and what the thread ended up on, absolute, for every peer — including
         the model a cleared one resolved to out of the new profile's defaults.
         `restartWith` sends the same event for the same reason; the two are
         mutually exclusive, since a patch it folded is one that path had
         already dropped. */
      this.emitSpawnConfig(session);
    }
    return session;
  }

  /**
   * Roll the thread back to before `turnId`, in place — same session row,
   * same thread id, same links. Two independent halves, taken by `scope`:
   *
   *  - the **conversation**: the agent's own context, which only the runtime
   *    holds (the journal is a cache for reading, never a source for
   *    resuming). The live process is forked at the turn before the one being
   *    discarded — `bridge.forkAt` on the messageId that turn's `turn_ended`
   *    recorded — and the row's `acpSessionId` moves to the fork. Everything
   *    after that point is dropped from the journal too (`truncateFrom`), and
   *    the respawn below keeps the rest of it.
   *  - the **files**: the worktree as it was when `turnId` began — the git
   *    tree `TurnChangesRecorder` photographed at its `turn_started`,
   *    restored by `git.restoreToTree` as a new commit, never a reset.
   *
   * A `before === null` rewind point — `turnId` is the thread's very first
   * turn, with no loaded conversation in front of it (a branch, an import) — has
   * nothing to fork *from*, so the conversation half starts the
   * agent over: `acpSessionId` is cleared and the respawn runs a plain
   * `session/new`. That is a deliberate, user-asked discard, not the
   * accidental-overwrite case "only another proven id may replace a proven
   * one" exists for — the rule guards a fallback that *guesses* the old
   * conversation is gone; here the user has said so.
   *
   * The turn-changes rows of the discarded turns are pruned once the
   * conversation has actually been cut (a files-only rewind discards no
   * turns — it moves the worktree under a transcript that stays whole, the
   * way the History drawer's restore does).
   *
   * Refusals are `HttpError`s with the status they deserve: a running turn is
   * a 409 (a rewind is never queued and never steered — there is no honest
   * answer to "rewind to before the turn that is streaming"), a workflow step
   * cannot be rewound at all (its history is the run's, not the reader's), an
   * agent with no rewind door or a boundary with no fork point is a 400, and
   * an unknown turn or a turn with no file snapshot is a 404.
   */
  async rewind(
    id: string,
    turnId: string,
    scope: "conversation" | "files" | "both",
    /** `announced`: every attached peer was told to rebuild (`restart`), so the
        caller need not drive its own reattach if it had a socket. */
  ): Promise<{ ok: true; acpSessionId: string | null | undefined; announced?: true; restored?: boolean; historyLost?: HistoryLost }> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(
      "This thread is not on this server. It may have been deleted, or the server may have restarted without it.",
    );
    if (session.deletedAt !== null)
      throw new Error(
        "This thread is in Trash. Restore it from the thread list before changing or starting it.",
      );
    if (session.parentSessionId) throw new HttpError("a workflow step cannot be rewound — rewind the thread that started the run", 409);
    if (session.bridge?.promptActive) throw new HttpError("a turn is running — cancel it before rewinding", 409);

    const profile = session.profile ?? (await getProfile(session.profileId));
    if (!profile) throw new HttpError("unknown profile", 404);
    const project = session.project ?? (await getProject(session.projectId));
    if (!project) throw new HttpError("unknown project", 404);

    const point = await this.log.rewindPoint(session.id, turnId);
    if (!point) throw new HttpError("unknown turn", 404);

    const conversational = scope === "conversation" || scope === "both";
    const physical = scope === "files" || scope === "both";
    let cut = false;
    /* Where the conversation moves to, held here until the file half is through:
       a "both" whose files refused used to leave the row naming the fork — or,
       at the first turn, no conversation at all — under a transcript nothing
       had been cut from. */
    let forkId: string | undefined;

    if (conversational) {
      if ((await getAgent(session.agentId))?.rewindVia !== "acp-fork-point") {
        throw new HttpError("this agent cannot rewind its conversation — files can still be restored", 400);
      }
      if (point.before === null) {
        cut = true;
      } else if (point.before.messageId === null) {
        throw new HttpError("the turn before this one has no recorded fork point, so the conversation cannot be cut there", 400);
      } else {
        const bridge = await this.whenSpawnable(session);
        if (bridge.promptActive) throw new HttpError("a turn is running — cancel it before rewinding", 409);
        forkId = (await bridge.forkAt(point.before.messageId)).sessionId;
        cut = true;
      }
    }

    let restored: boolean | undefined;
    if (physical) {
      const tree = await this.turnChanges.startTreeOf(session.id, turnId);
      if (!tree) throw new HttpError("no file snapshot for this turn", 404);
      /* A worktree thread's snapshots are of its own checkout. */
      restored = (await git.restoreToTree(session.projectId, tree, { repo: session.worktree || undefined })).restored;
    }

    if (cut) {
      /* The journal is cut where the conversation was, and the rest of it is
         kept: the fork holds exactly the turns before `turnId`, and so do the
         rows before its `turn_started`. A clear-and-reload restated only the
         agent's store, which lost every row the harness wrote itself — the
         turn boundaries every later rewind and fork reads, and the workflow
         cards the engine journals on this thread. The respawn then keeps the
         log and drops the load's narration, as a kept restart does. */
      /* Said to every peer, and never as `kept`: the rows before the cut stand,
         but the ones after it are still on every other device's screen, and a
         cursor past the cut would read the next turns as already folded. */
      this.emit(session, { ev: "restart", state: "started", kept: false });
      // Adopted provisionally — no turn has settled on a fork — and the
      // respawn's load answers it, which is what proves an id. That proof
      // doubles as the check that the fork is loadable at all: a runtime that
      // refused it lands in history-lost, loudly, like any other load that
      // never came back.
      session.acpSessionId = forkId;
      session.acpSessionProvisional = forkId !== undefined;
      try {
        await this.log.truncateFrom(session, point.turnSeq);
        // Configuration unchanged on every axis — only the conversation moved —
        // so the respawn gets the row's own values back, exactly as a revive of
        // an untouched thread would.
        await this.respawn(session.id, profile, session.agentId, project, session.model || undefined, session.effort || undefined, {
          keepJournal: true,
        });
      } catch (error) {
        const wire = toWireError(error);
        this.emit(session, { ev: "restart", state: "failed", error: { ...wire, message: spliceStderr(session, wire.message) } });
        throw error;
      }
      this.emit(session, { ev: "restart", state: "ready", kept: false });
      this.turnChanges.pruneFrom(session.id, turnId);
      /* The cut may have taken the message that carried a persona change with
         it: say the current one again. Harmless when it did not. */
      if (session.systemPersonaId !== null) session.personaPending = true;
    }

    return {
      ok: true,
      acpSessionId: session.liveAcpSessionId ?? session.acpSessionId,
      ...(cut ? { announced: true as const } : {}),
      ...(physical ? { restored } : {}),
      ...(session.historyLost ? { historyLost: session.historyLost } : {}),
    };
  }

  /**
   * Branch the thread at `turnId` — the same cut a rewind would make, taken as
   * a *new* thread instead of in place. The branch carries turns 1..N
   * inclusive, so its fork point is that turn's own `turn_ended.lastMessageId`
   * (`forkPoint`, the mirror of `rewindPoint`), and the runtime hands back a
   * fresh session id: the parent's conversation is never shared, never moved
   * and never reloaded — its journal, its peers and its process all stay
   * exactly as they are.
   *
   * The child is born the way `importSession`'s rows are — a pointer to a
   * conversation that already exists in the agent's own store — except that
   * here the process is spawned immediately, straight onto `session/load` of
   * the fork id (`start`'s `load` opt, the revive half of every respawn), so
   * the 201 the route answers means what `create`'s does: the thread exists,
   * the fork has been loaded, its prefix is journaled. Nothing is ever copied
   * out of the parent's journal — the load is the one writer, which is what
   * keeps the journal a cache rather than a second transcript to keep true.
   *
   * What the child inherits is everything a workflow step inherits: profile,
   * agent, model, effort, persona, mode, links, the project's cwd. What it
   * does not is everything that belongs to the parent's *life* rather than its
   * configuration — its queue, its turn changes, its autonomy — and the files
   * are untouched on purpose: parent and branch share one worktree, and
   * "restore the branch to turn N's tree" would rewrite the parent's working
   * state out from under it.
   *
   * The fork id is adopted provisionally, exactly as a rewind adopts its fork:
   * the load that follows is what proves it, and a runtime that refuses it
   * lands in history-lost — loudly, on the branch, with the parent untouched.
   *
   * Refusals mirror `rewind`'s: a running turn is a 409 (its last message is
   * not final, so the fork point is not either), an agent with no fork-point
   * door or a turn with no recorded message id is a 400, an unknown turn a 404.
   * A retired parent is not refused — it is revived first, the way the
   * scheduler revives a thread it has something to say to, because the fork
   * request needs a live process to ask.
   */
  async fork(
    id: string,
    turnId: string,
    opts: { id?: string; title?: string } = {},
  ): Promise<Session> {
    const session = this.sessions.get(id);
    if (!session) throw new HttpError("unknown session", 404);
    if (session.deletedAt !== null) throw new HttpError("session deleted", 409);
    /* A workflow step is not refused the way `rewind` refuses one: a rewind
       would rewrite history the run owns, while a fork only reads it. The
       branch is a plain thread — no parent of its own, visible, mortal. */
    if (session.bridge?.promptActive) throw new HttpError("a turn is running — cancel it before forking", 409);

    const profile = session.profile ?? (await getProfile(session.profileId));
    if (!profile) throw new HttpError("unknown profile", 404);
    const project = session.project ?? (await getProject(session.projectId));
    if (!project) throw new HttpError("unknown project", 404);

    const point = await this.log.forkPoint(session.id, turnId);
    if (!point) throw new HttpError("unknown turn", 404);
    if (point.messageId === null) {
      throw new HttpError("this turn has no recorded fork point, so the conversation cannot be branched there", 400);
    }
    if ((await getAgent(session.agentId))?.rewindVia !== "acp-fork-point") {
      throw new HttpError("this agent cannot fork its conversation at a turn", 400);
    }

    // A retired parent is revived, not refused — the fork request needs the
    // runtime holding the conversation, and this is the same revive a send
    // would perform (spawn + session/load of the parent's own id).
    if (!session.bridge || session.exited) {
      await this.respawn(id, profile, session.agentId, project, session.model || undefined, session.effort || undefined);
    }
    const bridge = await this.whenSpawnable(session);
    if (bridge.promptActive) throw new HttpError("a turn is running — cancel it before forking", 409);

    const { sessionId: forkId } = await bridge.forkAt(point.messageId);

    const child = this.blankSession(profile, session.agentId, project, session.links, {
      id: opts.id,
      model: session.model || undefined,
      effort: session.effort || undefined,
      modeId: session.modeId,
      suggestKinds: session.suggestKinds,
      uiGroups: session.uiGroups,
      personaId: session.personaId,
      helperModels: session.helperModels,
      /* A name the user did not type is still a name the sniff must not
         replace — which is why it is set here rather than left to the
         "New thread" default. */
      title: opts.title ?? `${session.title.slice(0, TITLE_MAX - 9)} (branch)`.slice(0, TITLE_MAX),
      forkedFrom: { sessionId: session.id, turnId },
    });
    /* Adopted provisionally — the load below is what proves the id, and what
       proves the fork loadable at all (see `rewind`). */
    child.acpSessionId = forkId;
    child.acpSessionProvisional = true;
    /* The branch loads the parent's conversation, so it keeps the parent's
       system prompt — and is told the persona again, since the fork point may
       sit before the message that carried it. */
    child.systemPersonaId = session.systemPersonaId;
    child.personaPending = session.systemPersonaId !== null;
    /* A branch of a worktree thread is in the same worktree: its conversation
       names that cwd, and so do the files the fork point describes. */
    child.worktree = session.worktree;
    // The agent's selectors are a process's, and the branch gets one of its own.
    child.configChoices = { ...session.configChoices };
    this.sessions.set(child.id, child);
    serverEvents.invalidate({ key: "sessions" });
    // Before the bridge, for the same reason `create` does it this way: the
    // event rows reference this row, and the load replay starts arriving the
    // moment the process answers its handshake.
    await this.createRow(child);
    await this.persistLinks(child);

    const childBridge = await this.start(child, profile, project, child.model || undefined, child.effort || undefined, {
      load: { acpSessionId: forkId },
      modeId: child.modeId ?? undefined,
      ...(Object.keys(child.configChoices).length > 0 ? { configChoices: child.configChoices } : {}),
    });
    this.armDeadline(child);
    await childBridge.ready; // collapsed by `start` if it fails
    childBridge.sayRefused();
    /* Drawn, not followed: the only thing the transcript needs to say about a
       branch is where it came from, said once, above the prefix it carries. */
    this.emit(child, {
      ev: "config_notice",
      seq: 0,
      text: `Forked from “${session.title.slice(0, 80)}”`,
    });
    return child;
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  /** Every question any live agent is blocked on, oldest first — the
      cross-thread inbox. Built from each bridge's `pending` map and nothing
      else: a permission is never journaled, so there is no second source. */
  pendingAll(): PendingItem[] {
    const items: PendingItem[] = [];
    for (const s of this.sessions.values()) {
      if (!s.bridge || s.deletedAt !== null) continue;
      for (const entry of s.bridge.pending.values()) {
        const base = {
          sessionId: s.id,
          parentSessionId: s.parentSessionId ?? null,
          projectId: s.projectId,
          agentId: s.agentId,
          threadTitle: s.title,
          requestId: entry.requestId,
          askedAt: entry.askedAt,
        };
        items.push(
          entry.kind === "permission"
            ? { ...base, kind: "permission", request: entry.payload as acp.RequestPermissionRequest }
            : { ...base, kind: "elicitation", request: entry.payload as acp.CreateElicitationRequest },
        );
      }
    }
    return items.sort((a, b) => a.askedAt - b.askedAt);
  }

  /** Answer a permission with one of the options the agent offered, from a
      surface with no socket (the inbox). It is `bridge.answer` with no origin
      peer — the door the socket's `answer_permission` takes — so first answer
      wins exactly as there, and `request_answered` fans out to every peer,
      since none of them caused it. `"gone"` is a slower answerer losing the
      race (or a request that never existed); `"bad"` an option the agent did
      not offer, or an elicitation, whose fields are drawn in its thread. */
  answerPending(id: string, requestId: string, optionId: string): "ok" | "gone" | "bad" {
    const bridge = this.sessions.get(id)?.bridge;
    const entry = bridge?.pending.get(requestId);
    if (!bridge || !entry) return "gone";
    if (entry.kind !== "permission") return "bad";
    const offered = (entry.payload as acp.RequestPermissionRequest).options.some((o) => o.optionId === optionId);
    if (!offered) return "bad";
    return bridge.answer(requestId, { outcome: { outcome: "selected", optionId } }) ? "ok" : "gone";
  }

  /**
   * The bridge a prompt may be put on, once it exists and is ready.
   *
   * `start()` sets `session.bridge` before the handshake resolves, so a
   * command arriving between a (re)spawn and its `session/new` answer used to
   * hit a bridge that could not take a prompt yet — the scheduler already
   * awaited `bridge.ready` for exactly this; now every prompt path does. An
   * in-flight respawn is waited out first (whichever way it settles) so the
   * bridge read afterwards is the one that survived it.
   */
  private async whenSpawnable(session: Session): Promise<AcpBridge> {
    await session.respawnChain?.catch(() => {});
    const bridge = session.bridge;
    // A collapsed process keeps its bridge; it is no more live than none.
    if (!bridge || session.exited) throw new Error("this thread has no running agent");
    await bridge.ready;
    if (session.bridge !== bridge || session.exited) throw new Error("the agent process is gone");
    return bridge;
  }

  /**
   * Dispatch a logical prompt from any source (socket or scheduler).
   *
   * While a turn is running the words are QUEUED, not sent — unless `steer`
   * is set, which joins the running turn (after `STEER_UNDO_MS`, or the
   * sender's `steerDelayMs`, as an editable row; at once into a held turn). The server decides, not the browser: its `turnActive` is a hint, and
   * only `bridge.promptActive` knows whether the turn is still open. A
   * workflow's end-of-run notice asks to steer (`WorkflowEngine.deliver`): it is
   * news the caller is waiting on, so it joins the running turn at its next step
   * boundary rather than sitting behind the whole turn. A held turn still queues
   * it — there the turn is waiting for a person, not for work.
   */
  async prompt(
    id: string,
    text: string,
    peer?: Peer,
    opts: { steer?: boolean; steerDelayMs?: number; attachmentIds?: string[]; forceLink?: boolean; keepClosed?: boolean } = {},
  ): Promise<PromptReply> {
    const session = this.sessions.get(id);
    if (!session) throw new Error("this thread has no running agent");
    /* Sending into a closed thread reopens it — the same consent a send into
       a retired thread gives (it spawns again). Doing it here, before the
       spawn, so the revive's own checks and the row agree; a queue drain
       never reaches `prompt`, so a message queued before closing does not
       reopen by itself. `keepClosed` is the harness speaking (a signal's own
       turn, a run's or a job's notice): nobody asked for the thread back. */
    if (session.closedAt !== null && !opts.keepClosed) this.setClosed(id, false);
    let bridge = await this.whenSpawnable(session);
    /* Claimed before the turn starts, so a row exists to sweep against — and
       before the queue branch too, since a queued message's attachments are
       just as much this thread's as a sent one's. Unknown or foreign ids are
       dropped rather than refused (attachments.ts). */
    const attachments = await claimAttachments(opts.attachmentIds ?? [], session.id);
    if (bridge.promptActive && !opts.steer) {
      /* The queue's own door, not a second copy of it: `add` writes the row on
         this thread's queue chain — so two messages typed in one breath keep
         the order they were sent in — and emits the list before answering, so
         no peer is told "queued" while holding a list without it in. It drains
         on an idle thread, which cannot happen here (`promptActive`) and is
         harmless if the turn ends in between. */
      return await this.queue.add(session, text, attachments);
    }
    /* A steer into a RUNNING turn waits a few seconds as a queue row first —
       the undo window, where it can still be edited or taken back — and then
       goes out through `queue.steer`. A held turn is not reading anything, so
       a steer there is parked at once, as before, and keeps the staged flush
       below. So is a steer whose sender asked for no window at all
       (`steerDelayMs: 0`): it joins the running turn straight away. */
    if (bridge.promptActive && !bridge.paused && steerGraceMs(opts.steerDelayMs) > 0) {
      return await this.queue.steerSoon(session, text, attachments, opts.steerDelayMs);
    }
    /* A change picked since the last message is taken here, before the turn it
       was picked for. This is the one door every turn comes through — the
       socket's send, workflow notices, signals, autonomy — so nothing runs on
       settings the user has already moved off.

       `!promptActive` is what keeps a **steer** out of it: past the queue
       branch, a live turn means this prompt is joining one, and that is not a
       new turn to flush at. The queue's own drain never reaches here at all —
       it calls `startTurn` directly — which preserves the old `continued` rule:
       no restart between two messages the user sent together.

       **`|| bridge.paused` is the one exception, and it is the held turn's.**
       `applyConfig` refuses to *stage* onto a hold, on the grounds that a change
       parked behind a boundary the turn will never reach is a change that never
       happens — but that guard reads the hold at *pick* time, and a pick made
       while the turn was still retrying lands before the hold exists. Left
       alone, that patch is stranded exactly as the rule warns: a held turn's
       send is a **steer**, and a steer never flushes, so the user's next message
       runs on the settings they had already moved off and the pick looks like it
       did nothing. A held turn is stopped, not running — this prompt is not
       "joining" one, it is being parked at a boundary — so it is not the
       `continued` case either.

       Awaited, and the bridge re-read afterwards: the flush replaced the
       process, so `session.bridge` is a different object by now and prompting
       the one above would be talking to a killed child. */
    if (session.stagedConfig && (!bridge.promptActive || bridge.paused)) {
      await this.flushStagedNow(session);
      bridge = await this.whenSpawnable(session);
    }
    return await this.startTurn(session, bridge, text, peer, { attachments, forceLink: opts.forceLink });
  }

  /** Put a prompt on the wire. `peer` is the origin (told nothing — it already
      showed its own message); a drained prompt has none, so every peer draws
      the bubble from `turn_started`. */
  private async startTurn(
    session: Session,
    bridge: AcpBridge,
    text: string,
    peer: Peer | undefined,
    opts: { attachments?: AttachmentRef[]; forceLink?: boolean } = {},
  ): Promise<{ turnId: string; deferred?: boolean }> {
    /* One id per logical turn: steering (a second prompt while one is in
       flight) joins the turn already running rather than starting another. */
    const turnId = bridge.promptActive && bridge.currentTurnId ? bridge.currentTurnId : randomUUID();
    /* `deferred` = the words went out but their bubble is held for the step
       boundary, so the sender must not draw one of its own. */
    /* A persona change waiting to be said rides this prompt, whichever door
       it came through — a send, a drained queue row, a steer. */
    /* Never onto a `/goal` command: the runtime reads the message's whole text
       as the objective, so the note would become part of the goal. It waits
       for the next message instead. */
    const suffix = session.personaPending && !isGoalCommand(text)
      ? personaSwitchBlock(session.personaId ? await personaLibrary.get(session.personaId) : null)
      : undefined;
    const { deferred } = await bridge.prompt(text, peer, turnId, { ...opts, suffix });
    if (suffix) {
      // ponytail: cleared on send, not on the agent's answer — a prompt the agent rejects outright loses the note.
      session.personaPending = false;
      void this.persist(session).catch((error: unknown) =>
        console.error(`[sessions] could not clear ${session.id.slice(0, 8)}'s persona note`, error),
      );
    }
    if (text && session.title === "New thread") {
      session.title = text.slice(0, TITLE_SNIFF_MAX);
      session.titleFromPrompt = session.title;
      serverEvents.invalidate({ key: "sessions" });
      /* The name is taken in memory — which is what every reader of the thread
         reads — and written down without holding the answer to the command that
         caused it. The reply here means "the turn started", and by this line it
         has: the prompt is on the wire. The row is the one thing that can wait,
         and on a streaming thread it does wait: the write goes in behind the
         journal's own, which is flushing this turn's updates as they arrive.
         Awaited, that was seconds of a send button still saying it was sending.
         The failure is logged rather than thrown, for the same reason it is not
         awaited — there is nobody left to tell, and the next `persist` (every
         turn ends with one) writes the title again. */
      void this.persist(session).catch((error: unknown) =>
        console.error(`[sessions] could not write ${session.id.slice(0, 8)}'s title`, error),
      );
    }
    return deferred ? { turnId, deferred } : { turnId };
  }

  // ---- the queue ----

  /** The queue block — the drain, the edits, steer and "send now" — lives in
      session-queue.ts, behind a port of exactly the two prompt-path steps it
      drives. The public methods below keep the manager's surface identical. */
  /** Per-turn worktree snapshots and their diffs — see turn-changes.ts. */
  readonly turnChanges = new TurnChangesRecorder({
    cwdOf: (id) => {
      const s = this.sessions.get(id);
      return s?.project ? threadCwd(s, s.project) : null;
    },
    emit: (id, turn) => {
      const session = this.sessions.get(id);
      if (!session) return;
      this.emit(session, { ev: "turn_changes", turn });
      /* A child thread's turn is part of its parent's work, and the parent's
         Changes list includes it (`TurnChangesRecorder.list`). */
      const parent = session.parentSessionId ? this.sessions.get(session.parentSessionId) : undefined;
      if (parent) this.emit(parent, { ev: "turn_changes", turn: { ...turn, sessionId: id } });
    },
    projectOf: (id) => {
      const s = this.sessions.get(id);
      return s?.project ? { id: s.project.id, cwd: s.project.cwd } : null;
    },
    ownerOf: (id) => this.sessions.get(id)?.parentSessionId ?? id,
  });

  private queue = new SessionQueue({
    emit: (session, event) => this.emit(session, event),
    whenSpawnable: (session) => this.whenSpawnable(session),
    /* A drained message is the next turn: what is staged and needs no restart
       is taken here, and what does waits for a message of the reader's own. */
    startTurn: async (session, bridge, text, peer, opts) => {
      await this.steerStaged(session);
      return this.startTurn(session, bridge, text, peer, opts);
    },
  });

  async queueAdd(id: string, text: string, attachmentIds?: string[]): Promise<PromptReply> {
    const session = this.requireSession(id);
    return await this.queue.add(session, text, await claimAttachments(attachmentIds ?? [], session.id));
  }

  async queueUpdate(id: string, itemId: string, text: string, attachmentIds?: string[]): Promise<void> {
    const session = this.requireSession(id);
    /* Re-claimed rather than trusted: an edit may name an attachment added on
       another device, and the ids on the row are already this thread's. */
    if (attachmentIds) await claimAttachments(attachmentIds, session.id);
    await this.queue.update(session, itemId, text, attachmentIds);
  }

  async queueRemove(id: string, itemId: string): Promise<void> {
    await this.queue.remove(this.requireSession(id), itemId);
  }

  async queueReorder(id: string, ids: string[]): Promise<void> {
    await this.queue.reorder(this.requireSession(id), ids);
  }

  async queueClear(id: string): Promise<void> {
    await this.queue.clear(this.requireSession(id));
  }

  /** Stop the running turn. `reclaim` also hands back the newest message that
      has not landed — see `SessionQueue.stop` for why the two are one call. */
  stopTurn(id: string, reclaim: boolean): Promise<CancelReply> {
    return this.queue.stop(this.requireSession(id), reclaim);
  }

  /**
   * Let a held turn go on — taking the staged change first when there is one.
   *
   * The hold is the harness's promise that a failed turn waits for a model
   * change and a Continue (`lib/thread/hold.ts`), so Continue is the one other
   * door a patch may leave by. Without this it had only `prompt`, and a user who
   * changed the model and then pressed Continue rather than typing would watch
   * the change sit there: the hold goes, the turn runs on the settings they had
   * already moved off, and the patch is still staged.
   *
   * The bridge is re-read after the flush. A change the running process can
   * take leaves it in place and the resume releases the hold; one that costs the
   * process replaces it, and the hold went with the old process — `close()`
   * already ended the turn and wrote the row saying the restart did it, so there
   * is nothing left to resume.
   */
  async resumeTurn(id: string): Promise<{ paused: boolean }> {
    const session = this.requireSession(id);
    /* Behind any respawn in flight, and never against a dead process: a
       hook-held bridge answers `resume` from its own state, so a collapsed one
       would report success for a turn nothing is running. */
    const bridge = await this.whenSpawnable(session);
    if (session.stagedConfig) {
      await this.flushStagedNow(session);
      if (session.bridge !== bridge) return { paused: false };
    }
    const result = await bridge.resume();
    if (session.bridge !== bridge || session.exited) throw new Error("the agent process is gone");
    return result;
  }

  /**
   * Drive the thread's goal (AIR `_session/goal`). Gated on what this
   * runtime advertised (`planGoalAction`), then one of two doors. A `/goal …`
   * message through `prompt` — the composer's own door, queued behind a
   * running turn, so the turn it opens is the harness's to count, journal and
   * settle — for `set` and `resume`, and for `pause` and `clear` on an idle
   * thread, where a runtime may answer the control request with a turn of its
   * own. Into a running turn — ours, or the runtime's own goal continuation
   * (`AcpBridge.goalWorking`) — `pause` and `clear` are the control request
   * itself (`AcpBridge.requestGoal`, bounded). No origin peer: nobody drew the
   * bubble, so every peer is told by `turn_started`. Either way the outcome is
   * the runtime's next snapshot, the `goal` event.
   */
  async goal(id: string, action: GoalAction, objective?: string): Promise<PromptReply | Record<string, never>> {
    const session = this.requireSession(id);
    const bridge = await this.whenSpawnable(session);
    /* A goal continuing on the runtime's own turns is a running turn too: a
       `/goal pause` prompt would wait for Codex's turn slot behind the very
       work it means to stop, where the request does not. */
    const plan = planGoalAction(bridge.goalActions, action, objective, bridge.promptActive || bridge.goalWorking);
    if (plan.via === "prompt") return await this.prompt(id, plan.text);
    const reply = await bridge.requestGoal(plan.action);
    if (session.bridge !== bridge || session.exited) throw new Error("the agent process is gone");
    return reply;
  }

  queueSteer(id: string, itemId: string): Promise<{ turnId: string }> {
    return this.queue.steer(this.requireSession(id), itemId);
  }

  queueSendNow(id: string, itemIds?: string[]): Promise<{ turnId: string }> {
    return this.queue.sendNow(this.requireSession(id), itemIds);
  }

  private requireSession(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new Error(
      "This thread is not on this server. It may have been deleted, or the server may have restarted without it.",
    );
    return session;
  }

  /**
   * Stop the process but keep the thread — the opposite of purge(). The thread
   * stays readable afterwards: the log is kept and `attach` serves it.
   *
   * `reason` is what anything still waiting on this process is told, and it is
   * the caller's to give because only the caller knows which of these this is:
   * an idle sweep, a server shutting down, a backup import, a delete. It used
   * to be the literal string "thread retired" for all six callers — a phrase
   * that names the mechanism and answers none of the three questions a person
   * reading it in a transcript actually has (what stopped, why, and whether the
   * conversation survived). It reaches two places, both of which a user reads:
   * the error card `AcpBridge.close` settles an interrupted turn with, and
   * every `whenTurnSettled` waiter, via `processGone`. So it is written as a
   * sentence, and the default is the one that is true of all of them.
   */
  retire(
    session: Session,
    reason = "The agent process for this thread was stopped. The conversation is kept — sending a message starts it again.",
  ): void {
    const bridge = session.bridge;
    session.proc = null;
    session.bridge = null; // flips the generation guard
    session.exited = true;
    // The live session goes with the process. What the thread reverts to is the
    // recorded id — which, if this process never committed a turn, is still the
    // one with a transcript behind it.
    session.liveAcpSessionId = null;
    session.historyLost = null;
    /* The deadline belongs to the process it was going to cancel. Left armed it
       would sit unref'd for its full span holding a closure over a dead
       session — harmless, and still a timer nobody can explain in a heap dump. */
    if (session.deadline) clearTimeout(session.deadline);
    session.deadline = null;
    /* The log is NOT cleared here any more, and that is what makes a retired
       thread readable. Closing the bridge ends whatever turn was in flight, and
       that last event is the end of this archive — so it is journaled like the
       rest rather than thrown away with the process. What still clears the log
       is the revive (`respawnNow`), which is the only moment the agent is about
       to re-narrate the conversation and the two accounts could otherwise be
       stitched together. */
    session.unwire?.();
    bridge?.close(new Error(reason)); // ends the process too, unless it is shared
    this.log.flush();
    resetStderr(session);
    this.processGone(session, reason);
  }

  /**
   * Remove a thread's worktree — the thread menu's door. Archiving leaves it
   * (the work is in it); this is the deliberate second step. A running turn
   * refuses, and so does uncommitted work unless `force` (`git.removeWorktree`
   * names what would go). The branch stays, and so does the column: the
   * thread is still the record of that work, and a revive into a directory
   * that is gone fails on it rather than quietly moving the agent elsewhere.
   */
  async removeWorktree(id: string, force: boolean): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (!session.worktree) throw new HttpError("this thread has no worktree", 400);
    if (session.bridge?.promptActive) throw new HttpError("a turn is running — stop it before removing its worktree", 409);
    const project = session.project ?? (await getProject(session.projectId));
    if (!project) throw new HttpError("this thread's project no longer exists", 409);
    session.project = project;
    await git.removeWorktree(project.cwd, session.worktree, force);
    if (!session.exited)
      this.retire(session, "This thread's worktree was removed, so its agent process was stopped.");
    return true;
  }

  /** Undo one ended turn's files in the working tree (`TurnChangesRecorder.revert`).
      Refused while a turn runs: the agent would be writing the same paths. */
  async revertTurn(id: string, turnId: string, force: boolean, partial?: Record<string, git.OwnEdit[]>) {
    const session = this.sessions.get(id);
    if (!session) throw new HttpError("not found", 404);
    if (session.bridge?.promptActive) throw new HttpError("a turn is running — stop it before reverting one", 409);
    return this.turnChanges.revert(id, turnId, force, partial);
  }

  /**
   * A thread's running state, read off the bridge and never stored — the one
   * reading both the session row (`list`) and the events socket
   * (`server-events.ts`) take, so the two cannot drift.
   */
  private readThreadStatus(s: Session): ThreadStatus {
    return {
      promptActive: s.bridge?.promptActive ?? false,
      /* Work this thread started that is still going with no turn open — a
         Claude Code workflow, which answers its prompt at "launched" and runs
         on, or a harness run. A list with no socket to the thread has nothing
         else to go on, and without it the thread reads done while its
         workflow works. */
      backgroundActive: (s.bridge?.background ?? false) || (this.workflowRunner?.hasLive?.(s.id) ?? false),
      /* Live state for a list that has never opened the thread (the agents
         dashboard): a permission or a question the agent is blocked on, and a
         turn held at a failure. */
      waiting: (s.bridge?.pending.size ?? 0) > 0,
      held: !!s.bridge?.paused && s.bridge.pausedReason === "error",
      /* A held setting change is drawn as a queue row, but it is not a message. */
      queued: s.queued + (s.bridge?.heldSteers().filter((row) => !row.setting).length ?? 0),
      /* A collapsed process keeps its bridge object (the generation token),
         so `exited` alone is the answer — but a thread mid-respawn has no
         bridge at all, and neither can take a prompt. */
      exited: s.exited || !s.bridge,
      lastActivityAt: s.lastActivityAt || s.createdAt,
    };
  }

  /** One listed thread's status for the events socket; null once it is
      trashed or gone, which is what turns into `thread_gone`. */
  threadStatus(id: string): ThreadStatus | null {
    const s = this.sessions.get(id);
    return s && s.deletedAt === null ? this.readThreadStatus(s) : null;
  }

  /** Every listed thread's status — the events socket's `hello`. */
  threadStatuses(): Record<string, ThreadStatus> {
    const out: Record<string, ThreadStatus> = {};
    for (const s of this.sessions.values()) if (s.deletedAt === null) out[s.id] = this.readThreadStatus(s);
    return out;
  }

  list() {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      profileId: s.profileId,
      projectId: s.projectId,
      agentId: s.agentId,
      model: s.model,
      effort: s.effort,
      modeId: s.modeId,
      /* The thread's own agent selectors as the agent last confirmed them —
         the same `configChoices` the revive replays, so a menu can show what
         THIS thread is on without a live process to ask (a reload, an archived
         thread, a thread on another device or another server). */
      configChoices: s.configChoices,
      helperModels: s.helperModels,
      suggestKinds: s.suggestKinds,
      uiGroups: s.uiGroups,
      personaId: s.personaId,
      title: s.title,
      ...s.links,
      /* The session anything asking today would mean: a task transcript's
         directory is named after the process's session, not after the one the
         thread will settle on. The recorded id is the fallback for a thread
         with no process. */
      acpSessionId: s.liveAcpSessionId ?? s.acpSessionId,
      createdAt: s.createdAt,
      lastTurnError: s.lastTurnError,
      deletedAt: s.deletedAt,
      pinnedAt: s.pinnedAt,
      hiddenAt: s.hiddenAt,
      notify: s.notify,
      closedAt: s.closedAt,
      /* Stored tags plus the derived builtins its timestamps say — the one
         reading every list filters by. `tagIds` on the row keeps the stored
         set, so a restore takes `deleted` away with its timestamp. */
      tagIds: effectiveTagIds(s.tagIds, s),
      askProfiles: s.askProfiles,
      attached: s.peers.size > 0,
      peerCount: s.peers.size,
      /* The running state, through the one reader the events socket uses
         too, so the row and `thread_status` cannot disagree. */
      ...this.readThreadStatus(s),
      context: s.context ? { used: s.context.used, size: s.context.size } : null,
      cursor: s.eventCount,
      parentSessionId: s.parentSessionId,
      childKind: s.childKind,
      childRunId: s.childRunId,
      childRunName: s.childRunName,
      forkedFromSessionId: s.forkedFromSessionId,
      forkedFromTurnId: s.forkedFromTurnId,
      asideQuote: s.asideQuote,
      taskId: s.taskId,
      /* The thread's own checkout, when it was isolated: where it is, the
         branch it was made on, and whether it is still there (a removed one
         keeps the column — a revive then fails on the missing cwd, loudly).
         ponytail: `exists` is only known for a thread whose project has been
         resolved (it has spawned since boot); unknown is left out and read as
         there — removing is idempotent, so the worst case is a menu row that
         prunes nothing. */
      worktree: s.worktree
        ? {
            path: s.worktree,
            branch: git.worktreeBranch(s.worktree),
            ...(s.project ? { exists: existsSync(threadCwd(s, s.project)) } : {}),
          }
        : null,
    }));
  }


  /**
   * Name a thread by hand.
   *
   * The title is the user's the moment they set one, which is what makes this
   * more than a column write: the first-prompt sniff in `startTurn` only ever
   * fires on the literal "New thread", so a renamed thread — including one
   * renamed before it was ever sent to — keeps the name through its first turn.
   * Capped rather than refused, since the sniff's own titles are a slice too;
   * an empty name is refused, because a row with no label is unreachable.
   */
  rename(id: string, title: string): string | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    const next = title.trim().slice(0, TITLE_MAX);
    if (!next) return null;
    session.title = next;
    session.titleFromPrompt = null;
    this.persist(session);
    serverEvents.invalidate({ key: "sessions" });
    return next;
  }

  /**
   * Pin a thread, or take the pin back. The timestamp is the order the pinned
   * group is drawn in, which is why re-pinning moves a thread to the end of it.
   */
  setPinned(id: string, pinned: boolean): number | null | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    session.pinnedAt = pinned ? Date.now() : null;
    this.persist(session);
    serverEvents.invalidate({ key: "sessions" });
    return session.pinnedAt;
  }

  /**
   * Point a thread at its anchor task — the card its plan lives on
   * (`plan-board.ts`), made the first time it wrote one. A pointer like any
   * other `taskId`: the next spawn reads the card fresh.
   */
  setTaskId(id: string, taskId: string | null): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.taskId = taskId;
    this.persist(session);
    serverEvents.invalidate({ key: "sessions" });
  }

  /** Hide a thread from the sidebar's default list, or show it again. */
  setHidden(id: string, hidden: boolean): number | null | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    session.hiddenAt = hidden ? Date.now() : null;
    this.persist(session);
    serverEvents.invalidate({ key: "sessions" });
    return session.hiddenAt;
  }

  /** Mute or unmute a thread's notifications; null returns it to the default. */
  setNotify(id: string, notify: boolean | null): boolean | null | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    session.notify = notify;
    this.persist(session);
    serverEvents.invalidate({ key: "sessions" });
    return session.notify;
  }

  /**
   * Replace a thread's stored tags. An id no tag row answers for is refused
   * (400): storing it would leave a flag no surface can name, and a typo'd id
   * from a tool call is exactly how that happens. The derived builtins
   * (`deleted`/`hidden`/`closed`) are refused too — they follow their
   * timestamps, and storing one would strand it after a restore. `done` is a
   * stored builtin and is allowed like any custom tag. Returns the effective
   * set (stored, plus whatever the timestamps say), so the caller answers the
   * same reading every list draws.
   */
  async setTags(id: string, tagIds: string[]): Promise<string[] | undefined> {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    const wanted = [...new Set(tagIds)];
    const vocabulary = new Map((await listThreadTags()).map((t) => [t.id, t]));
    for (const tagId of wanted) {
      if (!vocabulary.has(tagId)) throw new HttpError(`unknown tag "${tagId}"`, 400);
    }
    session.tagIds = wanted.filter((tagId) => tagId !== CLOSED_TAG && tagId !== DELETED_TAG && tagId !== HIDDEN_TAG);
    this.persist(session);
    serverEvents.invalidate({ key: "sessions" });
    return effectiveTagIds(session.tagIds, session);
  }

  /** Add one tag to a thread if it does not carry it — the automatic door
      (a board task completing tags its thread `done`). A tag with no row is
      skipped rather than stored dangling: an automation must never fail
      because the vocabulary moved. Returns whether the set changed. */
  async addTag(id: string, tagId: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session || session.tagIds.includes(tagId)) return false;
    if (!(await getThreadTag(tagId))) return false;
    session.tagIds = [...session.tagIds, tagId];
    this.persist(session);
    serverEvents.invalidate({ key: "sessions" });
    return true;
  }

  /**
   * Close a thread, or reopen it. Closing is sitting between shown and
   * trashed: the process is stopped (a closed thread is not working — that
   * is what distinguishes it from hidden, which keeps running), the thread
   * leaves the default lists and the page-join question is its own group,
   * but nothing is archived in the runtime and reopening spawns it again
   * exactly like any retired thread. The cascade is the trash's: children
   * close with their parent, because a step left open under a closed parent
   * would read as live work in a finished thread. A running turn refuses —
   * closing stops the process, and stopping a turn by surprise is delete's
   * bargain, not this one's.
   */
  setClosed(id: string, closed: boolean): number | null | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    if (session.deletedAt !== null) throw new HttpError("session deleted", 409);
    if (closed && session.bridge?.promptActive) throw new HttpError("a turn is running — stop it before closing the thread", 409);
    this.setClosedTree(session, closed);
    serverEvents.invalidate({ key: "sessions" });
    return session.closedAt;
  }

  private setClosedTree(session: Session, closed: boolean): void {
    if (closed && session.closedAt === null) {
      session.closedAt = Date.now();
      this.closePeers(session, 4003, "This thread was closed. Reopening it brings the conversation back.");
      if (!session.exited)
        this.retire(
          session,
          "This thread was closed, so its agent process was stopped. Reopening the thread brings the conversation back.",
        );
    } else if (!closed && session.closedAt !== null) {
      session.closedAt = null;
    } else {
      return;
    }
    this.persist(session);
    for (const child of this.childrenOf(session.id)) {
      if (child.deletedAt !== null) continue;
      this.setClosedTree(child, closed);
    }
  }

  /**
   * Replace which profile `ask_agent` uses for each agent on this thread. Only
   * a pair `ask` could reach is accepted — the list the asker sees — so a
   * stale id can never be stored.
   */
  async setAskProfiles(id: string, askProfiles: AskProfiles): Promise<AskProfiles | undefined> {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    const known = (await this.workflowRunner?.pairs(session)) ?? [];
    for (const [agentId, { profileId, model }] of Object.entries(askProfiles)) {
      const hit = known.find((p) => p.profileId === profileId && p.agentId === agentId);
      if (!hit) throw new HttpError(`profile "${profileId}" cannot run agent "${agentId}"`, 400);
      if (model && !hit.models.includes(model)) throw new HttpError(`${hit.profile} has no model "${model}"`, 400);
    }
    session.askProfiles = { ...askProfiles };
    this.persist(session);
    return session.askProfiles;
  }

  /**
   * Delete a thread the reversible way: the process goes, the row stays.
   * Reviving a restored thread respawns and replays it through session/load
   * exactly like an idle-retired one — the acpSessionId is what makes that
   * possible, so deleting must not drop it.
   */
  softDelete(id: string): boolean {
    const trashed: Session[] = [];
    if (!this.trashTree(id, trashed)) return false;
    /* The runtime's own store is told too (`session/archive`, best effort,
       after the retire so it never races the close on the thread's wire), so
       the conversation stops being offered for import as if it were new. The
       whole tree goes in one call: one process per runtime, not one per
       thread (`archiveAgentSessions`). */
    void archiveAgentSessions(trashed, true);
    return true;
  }

  /** The trash itself, for a thread and every child under it; `trashed`
      collects what went, for the one archive call that follows. */
  private trashTree(id: string, trashed: Session[]): boolean {
    const session = this.sessions.get(id);
    if (!session || session.deletedAt !== null) return false;
    this.closePeers(session, 4000, "This thread was moved to Trash. Restoring it brings the conversation back.");
    session.deletedAt = Date.now();
    killSessionTerminals(id);
    // Retiring fires onProcessGone, which is where the runner cancels the run
    // this thread was orchestrating; the steps then go to the trash with it.
    this.retire(
      session,
      "This thread was moved to Trash, so its agent process was stopped. Restoring the thread brings the conversation back.",
    );
    this.persist(session);
    serverEvents.markGone(session.id);
    serverEvents.invalidate({ key: "sessions" });
    this.sayHarness({ kind: "trashed", session });
    trashed.push(session);
    for (const child of this.childrenOf(id)) this.trashTree(child.id, trashed);
    return true;
  }

  restore(id: string): boolean {
    const restored: Session[] = [];
    if (!this.restoreTree(id, restored)) return false;
    /* The mirror of the trash's `session/archive`: the runtime's listing shows
       it again. Archiving kept the id and the history, so the revive's
       `session/load` would have worked either way. One call for the tree, as
       the trash made. */
    void archiveAgentSessions(restored, false);
    return true;
  }

  private restoreTree(id: string, restored: Session[]): boolean {
    const session = this.sessions.get(id);
    if (!session || session.deletedAt === null) return false;
    session.deletedAt = null;
    // Still process-less: the client revives it the same way it revives any
    // retired thread.
    this.persist(session);
    serverEvents.markDirty(session.id);
    serverEvents.invalidate({ key: "sessions" });
    restored.push(session);
    for (const child of this.childrenOf(id)) this.restoreTree(child.id, restored);
    return true;
  }

  /**
   * Move every thread off a profile that is being deleted, onto a replacement
   * profile the user chose — or, with none chosen, onto each thread's agent's
   * virtual Default. Model and effort go back to the replacement's own (empty
   * here, so it resolves to its `defaultModel`).
   *
   * The confirmed half of profile deletion (`DELETE …?force=1`): the plain
   * delete names the threads, the user confirms, and this is what the
   * confirmation runs. Transcripts stay — the journal is untouched and
   * `acpSessionId` still names the agent's own record — so the next send
   * revives the thread on its new profile exactly like any retired thread. A
   * staged change dies with the profile it was staged for, and helper models
   * (profile catalog ids) are cleared with the model they belonged to; the
   * agent's own selectors (`modeId`, `configChoices`) survive, because they
   * are the agent's and were never the profile's. The caller has already
   * checked that `replacement` serves every target's agent.
   *
   * All or nothing across running turns: a thread mid-turn cannot be moved
   * without killing the turn under it, so one busy thread refuses the whole
   * move and names who is busy. Trashed threads are already on their way out
   * and are left alone.
   */
  async moveThreadsOffProfile(
    profileId: string,
    replacement: Profile | null,
  ): Promise<{ moved: string[]; busy: { id: string; title: string }[] }> {
    const targets = [...this.sessions.values()].filter((s) => s.profileId === profileId && s.deletedAt === null);
    const busy = targets
      .filter((s) => s.bridge?.promptActive)
      .map((s) => ({ id: s.id, title: s.title }));
    if (busy.length > 0) return { moved: [], busy };
    const former = await getProfile(profileId);
    const moved: string[] = [];
    for (const session of targets) {
      /* A pick waiting for the next spawn names the profile being left — it
         dies with it rather than landing on the replacement. */
      this.clearStaged(session);
      const profile = replacement ?? defaultProfileFor(session.agentId);
      if (!session.exited) {
        this.retire(
          session,
          `The “${former?.name ?? "profile"}” profile was deleted, so its agent process was stopped. The conversation is kept — sending a message starts the agent again on the “${profile.name}” profile.`,
        );
      }
      session.profileId = profile.id;
      session.profile = profile;
      session.model = "";
      session.effort = "";
      session.helperModels = [];
      await this.persist(session);
      /* Absolute, to every peer including a device only reading: the menus a
         device holds still name the deleted profile until this lands. */
      this.emit(session, {
        ev: "spawn_config",
        profileId: session.profileId,
        model: "",
        effort: "",
        suggestKinds: session.suggestKinds,
        uiGroups: session.uiGroups,
        personaId: session.personaId,
        helperModels: [],
      });
      moved.push(session.id);
    }
    return { moved, busy: [] };
  }

  /** Forget the thread for good. Only the agent's own store still has it. */
  async purge(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;
    /* Children first: `parent_session_id` is not a foreign key on purpose (see
       schema.ts), so each step goes through this same path — its process, its
       peers, its FTS rows, its slot in the map. */
    for (const child of this.childrenOf(id)) this.purge(child.id);
    this.closePeers(session, 4000, "This thread was deleted for good and cannot be restored.");
    killSessionTerminals(id);
    this.retire(session, "This thread was deleted for good, so its agent process was stopped.");
    this.sessions.delete(id);
    serverEvents.markGone(id);
    serverEvents.invalidate({ key: "sessions" });
    // ON DELETE CASCADE takes the event rows with it; the FTS rows have no
    // foreign key (virtual table), so they go by hand — and so do the
    // attachments, whose rows are deliberately not cascaded either (a cascade
    // would take a row out from under the bytes this process still owns on
    // disk). Children first, which the loop above already did.
    await db.delete(sessionsTable).where(eq(sessionsTable.id, id));
    await deleteSearchIndex([id]);
    await deleteSessionAttachments(id);
    return true;
  }

  /**
   * `reason` reaches the user: it is the `detail` under the failure card the
   * client draws from the close code (`failureFor`), so every caller writes a
   * sentence rather than the log-line phrases these used to be ("session
   * purged", "session reloaded").
   *
   * Truncated here rather than by each caller. A WebSocket close reason is
   * capped at 123 bytes by the protocol and `ws` throws over it, so a sentence
   * that grew past the limit would turn a thread being tidied up into an
   * exception on the way out. One caller already knew that (the 4001 path,
   * whose reason is agent stderr and unbounded by nature); making it the rule
   * means the next sentence written here cannot get it wrong.
   */
  private closePeers(session: Session, code: number, reason: string): void {
    const said = truncateReason(reason);
    for (const peer of session.peers) peer.ws.close(code, said);
  }

  // ---- the socket ----

  /** The wire — attach bracket, replay windowing, command dispatch — lives in
      session-socket.ts, behind a port of exactly the methods it needs. */
  private socket = new SessionSocket({
    getSession: (id) => this.sessions.get(id),
    childPendingEvents: (id) => this.childPendingEvents(id),
    answerChild: (parentId, requestId, response) => this.answerChild(parentId, requestId, response),
    whenAdopted: (id) => this.whenAdopted(id),
    runsLive: (id) => this.workflowRunner?.hasLive?.(id) ?? false,
    journal: this.log,
    prompt: async (id, text, peer, opts) => await this.prompt(id, text, peer, opts),
    queueAdd: async (id, text, attachmentIds) => await this.queueAdd(id, text, attachmentIds),
    queueSendNow: async (id, itemIds) => await this.queueSendNow(id, itemIds),
    queueSteer: (id, itemId) => this.queueSteer(id, itemId),
    queueUpdate: (id, itemId, text, attachmentIds) => this.queueUpdate(id, itemId, text, attachmentIds),
    queueRemove: (id, itemId) => this.queueRemove(id, itemId),
    queueReorder: (id, ids) => this.queueReorder(id, ids),
    queueClear: (id) => this.queueClear(id),
    stopTurn: (id, reclaim) => this.stopTurn(id, reclaim),
    resumeTurn: (id) => this.resumeTurn(id),
    goal: (id, action, objective) => this.goal(id, action, objective),
    enrichError: (session, error) => enrichError(session, error),
  });

  /**
   * Attach a WebSocket. Replays journaled events from `cursor`, brackets them
   * with `attached`/`caught_up` so the client can tell history from news, then
   * hands over whatever question the agent is currently blocked on.
   *
   * Returns null on success, or why it refused — that string becomes the close
   * reason. The mechanics live in SessionSocket.attach.
   *
   * Asynchronous because the replay is: the frames are paced against the
   * socket rather than pushed at it in one run (see there). A refusal is still
   * decided before the first await, so the caller's close-with-a-reason path
   * is unchanged in everything but its shape.
   */
  async attach(
    id: string,
    ws: WebSocket,
    cursor = 0,
    batch = false,
    window = false,
    browserHost = false,
  ): Promise<string | null> {
    await this.ready;
    return await this.socket.attach(id, ws, cursor, batch, window, browserHost);
  }

  /** The attach bracket as an HTTP document — what a thread is opened with
      now, before (and sometimes instead of) a socket. See `SessionSocket.snapshot`. */
  snapshot(id: string, cursor = 0, window = false) {
    return this.socket.snapshot(id, cursor, window);
  }

  /** The page of the log before the part a client holds. See `SessionSocket.earlier`. */
  earlier(id: string, before: number, through?: number) {
    return this.socket.earlier(id, before, through);
  }
}

/** Measured, not assumed: a missing binary fails naming the agent and its own
    install line, not later as an ENOENT naming the command. */
function assertInstalled(agent: AgentDef, session: Session, project: Project): void {
  const found = checkInstalled(agent, { ...project, cwd: threadCwd(session, project) });
  if (!found.installed) {
    throw new HttpError(
      `${agent.name} is not installed (missing ${found.missing})${agent.install ? ` — install it with: ${agent.install}` : ""}`,
      424,
    );
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The model a thread may actually be moved onto — which is never a model of
 * the profile it is leaving.
 *
 * `""` is a real answer everywhere it lands: `applyConfigLive`, `respawnNow`
 * and `start` all read it as "the profile's own default", which is the honest
 * value for a thread that has just been handed credentials with a different
 * catalog behind them. Two ways a request earns it —
 *
 *  - the target profile **owns a catalog** and the id is not in it. Its ids are
 *    the only ones its gateway serves, so anything else is a 404 the user did
 *    not ask for.
 *  - the target profile **owns none** (the virtual Default is the one everybody
 *    meets) and the thread is *moving*. There the value is an id out of the
 *    agent's own selector, and the only thing that understands such an id is
 *    the selector it came from — the agent behind the profile being left. Kept
 *    when the profile is not moving: that is the same agent, and the id is its
 *    own (see `applyAgentOwned`).
 */
/** Whether a patch names a setting only a spawn (or a live move) can place —
    as opposed to the agent's own selectors, which `takePicks` hands over. */
function hasSpawnFields(staged: StagedConfig): boolean {
  return (
    staged.profileId !== undefined ||
    staged.model !== undefined ||
    staged.effort !== undefined ||
    staged.suggestKinds !== undefined ||
    staged.uiGroups !== undefined ||
    staged.personaId !== undefined ||
    staged.helperModels !== undefined
  );
}

function hasLinks(staged: StagedConfig): boolean {
  return staged.mcpServerIds !== undefined || staged.skillIds !== undefined || staged.commandIds !== undefined;
}

/** Everything a respawn may move on the row, as it stands. */
function spawnSettings(session: Session) {
  const { profileId, agentId, model, effort, modeId, configChoices, helperModels, suggestKinds, uiGroups, personaId, links } = session;
  return { profileId, agentId, model, effort, modeId, configChoices, helperModels, suggestKinds, uiGroups, personaId, links };
}
type SpawnSettings = ReturnType<typeof spawnSettings>;

function modelFor(session: Session, profile: Profile, model: string | undefined): string | undefined {
  if (!model) return model;
  const catalog = profile.models ?? [];
  /* Through `bareModelId` first, for the same reason the row is written through
     it: Claude Code answers with the long-context suffix its env template
     appends, and the catalog's own id is what a menu matches on. */
  const bare = bareModelId(profile, model);
  if (catalog.length > 0) return catalog.some((entry) => entry.id === bare) ? bare : "";
  return profile.id === session.profileId ? model : "";
}

/** A child's request event as its parent's peers get it. */
function forwardedRequest(child: Session, event: ThreadEvent & { requestId: string }): ThreadEvent {
  const requestId = childRequestId(child.id, event.requestId);
  return event.ev === "request_answered"
    ? { ...event, requestId }
    : ({ ...event, requestId, from: { sessionId: child.id, title: child.title } } as ThreadEvent);
}

/** Whether a thread raises notifications: a person's explicit choice, else on
    for a shown thread and off for a hidden one. */
export function threadNotifies(session: Pick<Session, "notify" | "hiddenAt">): boolean {
  return session.notify ?? !session.hiddenAt;
}

/** The durable half of a session, as the row shape. */
/** Where a thread's agent runs: its worktree, or the project's own cwd. */
export function threadCwd(session: Pick<Session, "worktree">, project: Pick<Project, "cwd">): string {
  return session.worktree ? join(project.cwd, session.worktree) : project.cwd;
}

/** The persona the system prompt carries: frozen once it moved on a started
    thread, else the thread's own pick. */
function systemPersona(session: Session): string | null {
  return session.systemPersonaId === null ? session.personaId : session.systemPersonaId || null;
}

function rowValues(s: Session) {
  return {
    id: s.id,
    profileId: s.profileId,
    projectId: s.projectId,
    agentId: s.agentId,
    model: s.model,
    effort: s.effort,
    modeId: s.modeId,
    configChoices: s.configChoices,
    helperModels: s.helperModels,
    suggestKinds: s.suggestKinds,
    uiGroups: normalizeUiGroups(s.uiGroups),
    personaId: s.personaId,
    systemPersonaId: s.systemPersonaId,
    personaPending: s.personaPending,
    title: s.title,
    worktree: s.worktree,
    acpSessionId: s.acpSessionId ?? null,
    acpSessionProvisional: s.acpSessionProvisional,
    createdAt: s.createdAt,
    lastActivityAt: s.lastActivityAt,
    lastTurnError: s.lastTurnError,
    context: s.context,
    tps: s.tps,
    deletedAt: s.deletedAt,
    pinnedAt: s.pinnedAt,
    hiddenAt: s.hiddenAt,
    notify: s.notify,
    closedAt: s.closedAt,
    tagIds: s.tagIds,
    askProfiles: s.askProfiles,
    parentSessionId: s.parentSessionId,
    childKind: s.childKind,
    childRunId: s.childRunId,
    childRunName: s.childRunName,
    forkedFromSessionId: s.forkedFromSessionId,
    forkedFromTurnId: s.forkedFromTurnId,
    asideQuote: s.asideQuote,
    taskId: s.taskId,
  };
}
