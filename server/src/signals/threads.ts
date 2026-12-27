/*
 * The `thread` capability: an `agent.run` step's turn in a real harness thread.
 *
 * A thread is made like any harness thread — the step's
 * own profile and agent (else the project's default pair), the signal's links
 * and autonomy, no parent — and is linked from `signal_threads`, which is what names it on the
 * run page and what `reconcile` reads after a restart. The turn's answer goes
 * back to the run as `turn.completed`, keyed by the turn id and addressed to
 * the run (`instanceId`), so a turn that ends before the step parked is mail
 * the park takes at once instead of an event nobody was waiting for.
 *
 * - **Open.** A thread made here is born open like any other. A thread a person
 *   closes stays closed: the signal's own turns pass `keepClosed` and do not
 *   reopen it. Somebody's own thread (`session`) is a message into it like any
 *   other, which reopens it.
 * - **Cap.** `resource` names the engine resource `agent.run` queues on
 *   (`signal:threads`, capacity `SIGNAL_LIMITS.liveThreads`): the queue is the
 *   engine's, visible on the Resources tab, ordered by priority and pausable.
 * - **Dry run.** Every write kind is denied and reads allowed, so the agent
 *   works for real and cannot touch anything; forcing `ask` would park every
 *   dry run on a person.
 * - **Schema.** One repair turn, the budget a workflow step gets.
 * - **Restart.** A turn this process did not start is settled from the
 *   journal when it ended, waited on when an adopted process still runs it,
 *   and failed ("server restarted") otherwise.
 */
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { signalPolicy, type AutonomyPolicy } from "../autonomy.js";
import { db, signalInstances, signalThreads, signals as signalsTable } from "../db/index.js";
import { readLinks, SIGNAL_LINKS } from "../db/links.js";
import { getProfile } from "../profiles.js";
import { getProject, type Project } from "../projects.js";
import type { ThreadEvent } from "../protocol.js";
import { firePrompt } from "./fire-payload.js";
import { SIGNAL_TAG, sourceTagForSubject } from "../thread-tags.js";
import type { Session, SessionManager } from "../sessions.js";
import { extractJsonOutput, validateOutput } from "../workflows/graph.js";
import { THREADS_RESOURCE, type AgentTurnCompleted, type CapabilityCaller, type StartAgentTurnInput, type StartAgentTurnResult, type ThreadCapability } from "./capabilities.js";
import type { SignalStore } from "./store.js";
import type { EngineEvent } from "./types.js";

export const SIGNAL_LIMITS = {
  /** Live signal threads at once, across every signal. */
  liveThreads: Math.max(1, Number(process.env.SIGNAL_LIVE_THREADS ?? 4)),
};


/** How much of a turn's prose is kept for the step's output. */
const TEXT_MAX = 64 * 1024;

/** A dry run's policy: reads allowed, every write kind denied, no question asked. */
export function dryRunPolicy(policy: AutonomyPolicy): AutonomyPolicy {
  return {
    ...policy,
    permissions: { default: "deny", read: "allow", search: "allow", think: "allow" },
    elicitations: "decline",
    askTimeoutSeconds: 0,
  };
}

/**
 * A `session` turn's policy: the signal's answer, but no deadline of its own.
 *
 * `SessionManager.setAutonomy` arms the run deadline from `maxRunSeconds`, and
 * a thread's deadline is armed once and never re-armed. A signal's deadline
 * set on somebody else's thread would keep running after the turn and cancel
 * whatever they started later — the policy is put back when the turn settles,
 * the timer would not be. So a turn that borrows a thread takes the answers
 * and leaves the clock alone.
 */
function sessionTurnPolicy(policy: AutonomyPolicy): AutonomyPolicy {
  return { ...policy, maxRunSeconds: 0 };
}

function schemaInstruction(schema: Record<string, unknown>): string {
  return "Reply with a single JSON value in one ```json fence, matching this JSON Schema, and nothing else after it:\n" + JSON.stringify(schema);
}

function eventsInstruction(events: NonNullable<StartAgentTurnInput["events"]>): string {
  if (events.length === 0) return "";
  const lines = events.map((e) => `- ${e.name}: ${e.description}${e.schema ? ` (payload schema: ${JSON.stringify(e.schema)})` : ""}`);
  return `While you work you may report these events with the signals tool \`emit_event\` (name and payload):\n${lines.join("\n")}`;
}

function renderContext(context: unknown): string | null {
  if (context === null || context === undefined || context === "") return null;
  return typeof context === "string" ? context : JSON.stringify(context, null, 2);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A turn this process is following to its end. */
type Live = { instanceId: string; nodeId: string; sessionId: string };

type Emit = (event: EngineEvent) => Promise<unknown>;

type SpawnPair = {
  profile: NonNullable<Awaited<ReturnType<typeof getProfile>>>;
  agentId: string;
  model: string | undefined;
  effort: string | undefined;
  configChoices: Record<string, string | boolean> | undefined;
};

export class SignalThreads implements ThreadCapability {
  /** Read by `agent.run` through the bound capability: the resource to queue on. */
  readonly resource = THREADS_RESOURCE;
  private emitFn: Emit | null = null;
  /** Operation turn id -> the turn being followed. */
  private readonly live = new Map<string, Live>();
  private readonly manager: SessionManager;

  constructor(manager: SessionManager) {
    this.manager = manager;
  }

  /** The runtime's emit, handed over once the runtime exists (it needs this capability to be built). */
  attach(emit: Emit): void {
    this.emitFn = emit;
  }

  async startTurn(input: StartAgentTurnInput, caller?: CapabilityCaller): Promise<StartAgentTurnResult> {
    const signalId = caller?.signalId;
    if (!signalId) throw new Error("an agent turn needs the calling signal");
    const [row] = await db.select().from(signalsTable).where(eq(signalsTable.id, signalId)).limit(1);
    if (!row) throw new Error("the signal no longer exists");
    const dryRun = input.dryRun === true;
    if (!row.dryRunCompleted && !dryRun && row.autonomy.permissions.default === "allow") {
      return { skipped: "this signal grants blanket `allow` and has not completed a dry run yet: run it as a dry run first" };
    }
    /* No reader: nothing here waits on a person. A signal is started by a
       schedule, a webhook or an event, so a parked permission parks the run —
       and the ask timer's fallback is `deny`, which is a turn that ran nothing
       and reported nothing. `signalPolicy` resolves the row's policy for that
       (`autonomy.ts`): an `ask` stance becomes `allow` and a per-kind `deny`
       the author set stays a deny, so an old row still holding
       `ASK_EVERYTHING` runs unattended without a migration. */
    const policy: AutonomyPolicy = dryRun ? dryRunPolicy(row.autonomy) : signalPolicy(row.autonomy);

    const adopted: { restore?: AutonomyPolicy | null } = {};
    const session = await this.threadFor(input, row, policy, adopted);
    if ("skipped" in session) return session;
    /* A `session` turn runs in somebody's thread: their own policy — or none,
       for a thread with a human in front of it — goes back when the turn
       settles, so a standing grant cannot outlive the turn that needed it.
       `Session.autonomy` is in memory only and dies with its process, which is
       why no other path had to do this. A thread the signal made keeps the
       policy: it is left retired with it, and retirement does not clear it.
       Any failure before `follow` owns the restore puts it back here. */
    const putBack = () => {
      if (adopted.restore !== undefined) this.manager.setAutonomy(session.id, adopted.restore);
    };
    let owned = false;
    try {
      /* Tags: `signal` and the run subject's source (github, bugsnag, …) on
         every thread a signal touches, plus the step's own. A `run`/`session`
         thread is continued, so the tags are applied now and remembered on
         the `signal_threads` row below; a `new` thread gets them at birth in
         `threadFor`. */
      const [instance] = await db
        .select({ subjectType: signalInstances.subjectType })
        .from(signalInstances)
        .where(eq(signalInstances.id, input.instanceId))
        .limit(1);
      const tags = [
        ...new Set([SIGNAL_TAG, sourceTagForSubject(instance?.subjectType ?? ""), ...(input.tags ?? [])].filter((t): t is string => !!t)),
      ];
      if (input.thread !== "new") {
        for (const tag of tags) await this.manager.addTag(session.id, tag).catch(() => {});
      }
      await session.bridge!.ready;

      const parts = [input.prompt.trim()];
      if (input.schema) parts.push(schemaInstruction(input.schema));
      const events = eventsInstruction(input.events ?? []);
      if (events) parts.push(events);
      const text = firePrompt(parts.join("\n\n"), renderContext(input.context));

      const acc = { text: "", tokens: 0 };
      const unlisten = this.watch(session, acc);
      let turnId: string;
      try {
        const reply = await this.manager.prompt(session.id, text, undefined, { keepClosed: input.thread !== "session" });
        if (!("turnId" in reply)) {
          unlisten();
          return { skipped: "the thread was busy and queued the message" };
        }
        turnId = reply.turnId;
      } catch (error) {
        unlisten();
        throw error;
      }
      this.live.set(turnId, { instanceId: input.instanceId, nodeId: input.nodeId, sessionId: session.id });
      await db
        .insert(signalThreads)
        .values({ instanceId: input.instanceId, nodeId: input.nodeId, sessionId: session.id, turnId, mode: input.thread, tagIds: tags, startedAt: Date.now() })
        .onConflictDoUpdate({
          target: [signalThreads.instanceId, signalThreads.nodeId, signalThreads.sessionId],
          set: { turnId, tagIds: tags, startedAt: Date.now(), settledAt: null },
        });
      owned = true;
      void this.follow(turnId, session, input, acc, unlisten, dryRun, signalId, putBack);
      return { turnId, sessionId: session.id };
    } finally {
      if (!owned) putBack();
    }
  }

  /**
   * The pair a `run` or `new` turn spawns on: the step's own profile and
   * agent, else the project's default pair. Model, effort and options fall back
   * to the project's only when the pair is the project's, since they name it.
   */
  private async pairFor(input: StartAgentTurnInput, project: Project): Promise<SpawnPair | { skipped: string }> {
    const spawn = input.spawn ?? null;
    const defaults = project.defaults;
    const profileId = spawn?.profileId || defaults?.profileId || "";
    const agentId = spawn?.agentId || defaults?.agentId || "";
    if (!profileId || !agentId) return { skipped: "the step names no profile and agent, and the project has no default pair" };
    const profile = await getProfile(profileId);
    if (!profile) return { skipped: `the step's profile "${profileId}" no longer exists` };
    const projectPair = !!defaults && defaults.profileId === profileId && defaults.agentId === agentId;
    return {
      profile,
      agentId,
      model: input.model || (projectPair ? defaults.model : "") || undefined,
      effort: input.effort || (projectPair ? defaults.effort : "") || undefined,
      configChoices: spawn?.configChoices ?? (projectPair && Object.keys(defaults.configChoices).length ? defaults.configChoices : undefined),
    };
  }

  /**
   * The thread a turn runs in. `run`: the run's own thread on this step's pair,
   * continued (revived under the signal's policy) when it still exists, else
   * made — one per pair, so steps on different agents keep separate
   * conversations. `new`: made. `session`: an existing thread, as it is —
   * never a dry run's, never one in the middle of somebody's turn.
   */
  private async threadFor(
    input: StartAgentTurnInput,
    row: typeof signalsTable.$inferSelect,
    policy: AutonomyPolicy,
    adopted: { restore?: AutonomyPolicy | null },
  ): Promise<Session | { skipped: string }> {
    if (input.thread === "session") {
      if (input.dryRun) return { skipped: "a dry run does not write into an existing thread" };
      const session = input.sessionId ? this.manager.get(input.sessionId) : undefined;
      if (!session || session.deletedAt !== null) return { skipped: "the thread no longer exists" };
      if (session.bridge && !session.exited) {
        if (session.bridge.promptActive) return { skipped: "the thread has a turn running" };
        adopted.restore = session.autonomy ?? null;
        this.manager.setAutonomy(session.id, sessionTurnPolicy(policy));
        return session;
      }
      const ownerProfile = await getProfile(session.profileId);
      const ownerProject = await getProject(session.projectId);
      if (!ownerProfile || !ownerProject) return { skipped: "the thread's profile or project no longer exists" };
      /* Set before the revive: the spawn reads it to decide the thread is
         unattended, and the turn is about to park on whatever answers. */
      adopted.restore = session.autonomy ?? null;
      this.manager.setAutonomy(session.id, sessionTurnPolicy(policy));
      return await this.manager.respawn(session.id, ownerProfile, session.agentId, ownerProject, session.model, session.effort, { revive: true });
    }

    const project = await getProject(row.projectId);
    if (!project) return { skipped: "the signal's project no longer exists" };
    const pair = await this.pairFor(input, project);
    if ("skipped" in pair) return pair;
    const spawn = input.spawn ?? null;

    if (input.thread === "run") {
      const priors = await db
        .select({ sessionId: signalThreads.sessionId })
        .from(signalThreads)
        .where(and(eq(signalThreads.instanceId, input.instanceId), eq(signalThreads.mode, "run")))
        .orderBy(desc(signalThreads.startedAt));
      const session = priors
        .map((p) => this.manager.get(p.sessionId))
        .find((s) => !!s && s.deletedAt === null && s.agentId === pair.agentId && s.profileId === pair.profile.id);
      if (session) {
        if (session.bridge && !session.exited) {
          if (session.bridge.promptActive) return { skipped: "the run's thread has a turn running" };
          this.manager.retire(session);
        }
        // Set before the revive: the spawn reads it to decide the thread is unattended.
        this.manager.setAutonomy(session.id, policy);
        return await this.manager.respawn(session.id, pair.profile, pair.agentId, project, pair.model, pair.effort, { revive: true });
      }
    }

    const links = (await readLinks(SIGNAL_LINKS, [row.id])).get(row.id);
    const title = input.title ? `${row.name} · ${input.title}` : row.name;
    /* Birth tags for a made thread: `signal`, this run's source tag, and
       the step's own — the same set `startTurn` applies to a continued
       thread, which is continued precisely because it was tagged at birth. */
    const [instance] = await db
      .select({ subjectType: signalInstances.subjectType })
      .from(signalInstances)
      .where(eq(signalInstances.id, input.instanceId))
      .limit(1);
    const tagIds = [
      ...new Set([SIGNAL_TAG, sourceTagForSubject(instance?.subjectType ?? ""), ...(input.tags ?? [])].filter((t): t is string => !!t)),
    ];
    return await this.manager.create(pair.profile, pair.agentId, project, pair.model, pair.effort, undefined, pair.configChoices, links, {
      title: title.slice(0, 200),
      autonomy: policy,
      tagIds,
      ...(spawn?.modeId ? { modeId: spawn.modeId } : {}),
      ...(spawn?.personaId ? { personaId: spawn.personaId } : {}),
      ...(spawn?.worktree ? { worktree: true } : {}),
    });
  }

  /** The thread's own prose and tokens; a child's updates and a load's replay are not the turn's. */
  private watch(session: Session, acc: { text: string; tokens: number }): () => void {
    return this.manager.subscribe(session.id, (event: ThreadEvent) => {
      if (event.ev === "turn_ended") {
        if (event.usage) acc.tokens += event.usage.totalTokens;
        return;
      }
      if (event.ev !== "update" || event.historyReplay || event.sessionId) return;
      const u = event.update;
      if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" && acc.text.length < TEXT_MAX) acc.text += u.content.text;
    });
  }

  /** Wait for the turn (and a repair turn), report it, put the thread down. */
  private async follow(
    turnId: string,
    session: Session,
    input: StartAgentTurnInput,
    acc: { text: string; tokens: number },
    unlisten: () => void,
    dryRun: boolean,
    signalId: string,
    putBack: () => void = () => {},
  ): Promise<void> {
    let done: AgentTurnCompleted;
    try {
      done = await this.settle(turnId, session, input.schema ?? null, acc);
    } catch (error) {
      done = { turnId, sessionId: session.id, status: "failed", text: acc.text, error: describe(error), tokens: acc.tokens };
    } finally {
      unlisten();
    }
    putBack();
    // A thread of the signal's own goes down with its turn; someone's thread is left as it was.
    if (input.thread !== "session") {
      const current = this.manager.get(session.id);
      if (current?.bridge) this.manager.retire(current);
    }
    // One step tried from a simulation is not the signal's dry run: only a real dry run lifts the blanket-allow gate.
    if (dryRun && done.status === "completed" && input.simulation !== true) {
      await db.update(signalsTable).set({ dryRunCompleted: true }).where(eq(signalsTable.id, signalId)).catch(() => {});
    }
    await this.report(input.instanceId, input.nodeId, session.id, done);
  }

  private async settle(turnId: string, session: Session, schema: Record<string, unknown> | null, acc: { text: string; tokens: number }): Promise<AgentTurnCompleted> {
    let current = turnId;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await this.manager.whenTurnSettled(session.id, current);
      const base = { turnId, sessionId: session.id, text: acc.text.trim(), tokens: acc.tokens };
      if (outcome.error) return { ...base, status: "failed", error: outcome.error.message };
      if (outcome.interrupted) {
        const why = this.manager.get(session.id)?.cancelReason === "deadline" ? "the thread hit its run deadline" : "the turn was cancelled";
        return { ...base, status: "cancelled", error: why };
      }
      if (!schema) return { ...base, status: "completed", error: null };
      let issue: string;
      try {
        const checked = validateOutput(schema, extractJsonOutput(acc.text));
        if (checked.ok) return { ...base, status: "completed", object: checked.value, error: null };
        issue = checked.issues;
      } catch (error) {
        issue = describe(error);
      }
      if (attempt >= 2) return { ...base, status: "failed", error: `the reply did not match the output schema: ${issue}` };
      acc.text = "";
      const reply = await this.manager.prompt(
        session.id,
        `Your previous reply did not validate against the required JSON schema: ${issue}\nReply with only a single JSON value in a \`\`\`json fence, nothing else.`,
        undefined,
        { keepClosed: true },
      );
      if (!("turnId" in reply)) return { ...base, status: "failed", error: "the repair turn was queued behind another message" };
      current = reply.turnId;
    }
  }

  private async report(instanceId: string, nodeId: string, sessionId: string, done: AgentTurnCompleted): Promise<void> {
    this.live.delete(done.turnId);
    await db
      .update(signalThreads)
      .set({ turnId: null, settledAt: Date.now() })
      .where(and(eq(signalThreads.instanceId, instanceId), eq(signalThreads.nodeId, nodeId), eq(signalThreads.sessionId, sessionId)))
      .catch(() => {});
    if (!this.emitFn) return;
    await this.emitFn({ name: "turn.completed", key: done.turnId, instanceId, payload: done }).catch((error) =>
      console.error(`[signals] turn.completed for ${done.turnId} could not be delivered`, describe(error)),
    );
  }

  /**
   * Operations a restart lost. A turn row still open that this process is not
   * following: settled from the journal when the turn ended, followed when an
   * adopted process is still running it, failed otherwise. Rows of runs no
   * longer waiting on the turn are just closed.
   */
  async reconcile(store: SignalStore): Promise<EngineEvent[]> {
    const open = await db.select().from(signalThreads).where(and(isNotNull(signalThreads.turnId), isNull(signalThreads.settledAt)));
    const events: EngineEvent[] = [];
    for (const row of open) {
      const turnId = row.turnId!;
      if (this.live.has(turnId)) continue;
      const inst = await store.getInstance(row.instanceId);
      const waiting = inst && (inst.status === "waiting" || inst.status === "running") && inst.wait?.kind === "event" && inst.wait.key === turnId;
      const close = () =>
        db
          .update(signalThreads)
          .set({ turnId: null, settledAt: Date.now() })
          .where(and(eq(signalThreads.instanceId, row.instanceId), eq(signalThreads.nodeId, row.nodeId), eq(signalThreads.sessionId, row.sessionId)));
      if (!waiting) {
        await close();
        continue;
      }
      const schema = await schemaOf(store, inst!.versionId, row.nodeId);
      const ended = await this.manager.turnEnd(row.sessionId, turnId, TEXT_MAX);
      if (ended) {
        const base = { turnId, sessionId: row.sessionId, text: ended.text, tokens: ended.tokens };
        let done: AgentTurnCompleted;
        if (ended.error) done = { ...base, status: "failed", error: ended.error };
        else if (!schema) done = { ...base, status: "completed", error: null };
        else {
          try {
            const checked = validateOutput(schema, extractJsonOutput(ended.text));
            done = checked.ok ? { ...base, status: "completed", object: checked.value, error: null } : { ...base, status: "failed", error: `the reply did not match the output schema: ${checked.issues}` };
          } catch (error) {
            done = { ...base, status: "failed", error: `the reply did not match the output schema: ${describe(error)}` };
          }
        }
        await close();
        events.push({ name: "turn.completed", key: turnId, instanceId: row.instanceId, payload: done });
        continue;
      }
      const session = this.manager.get(row.sessionId);
      if (session?.bridge && !session.exited && session.bridge.currentTurnId === turnId) {
        // An adopted process still running the turn: follow it to its end.
        const acc = { text: "", tokens: 0 };
        const unlisten = this.watch(session, acc);
        this.live.set(turnId, { instanceId: row.instanceId, nodeId: row.nodeId, sessionId: row.sessionId });
        /* A thread adopted after a restart has no policy — `Session.autonomy`
           is in memory only — so its hang of a permission would park with
           nothing to answer it. The signal's is put back before following, on
           the same terms `startTurn` uses: the signal's own policy, or the
           write-denying one when this turn was a dry run. */
        const [signalRow] = await db.select().from(signalsTable).where(eq(signalsTable.id, inst!.signalId)).limit(1);
        const restore = row.mode === "session" ? (session.autonomy ?? null) : undefined;
        if (signalRow) {
          const resolved = inst!.context.dryRun === true ? dryRunPolicy(signalRow.autonomy) : signalPolicy(signalRow.autonomy);
          this.manager.setAutonomy(session.id, row.mode === "session" ? sessionTurnPolicy(resolved) : resolved);
        }
        const putBack = () => {
          if (restore !== undefined) this.manager.setAutonomy(session.id, restore);
        };
        const input = { instanceId: row.instanceId, nodeId: row.nodeId, thread: row.mode, prompt: "", schema } satisfies StartAgentTurnInput;
        void this.follow(turnId, session, input, acc, unlisten, inst!.context.dryRun === true, inst!.signalId, putBack);
        continue;
      }
      await close();
      events.push({
        name: "turn.completed",
        key: turnId,
        instanceId: row.instanceId,
        payload: { turnId, sessionId: row.sessionId, status: "failed", text: "", error: "server restarted", tokens: 0 } satisfies AgentTurnCompleted,
      });
    }
    return events;
  }

  /** Threads a run spawned, newest first (the run page). */
  static async ofRun(instanceId: string) {
    return await db.select().from(signalThreads).where(eq(signalThreads.instanceId, instanceId)).orderBy(desc(signalThreads.startedAt));
  }
}

/** The step's declared output schema, read off the run's version (a reconciled turn has no input to carry it). */
async function schemaOf(store: SignalStore, versionId: string, nodeId: string): Promise<Record<string, unknown> | null> {
  const version = await store.getVersion(versionId);
  const schema = version?.definition.nodes.find((n) => n.id === nodeId)?.config?.schema;
  return schema && typeof schema === "object" && !Array.isArray(schema) ? (schema as Record<string, unknown>) : null;
}
