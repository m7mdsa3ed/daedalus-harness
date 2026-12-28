import { recordAgentCapabilities } from "./agent-capabilities.js";
import { and, eq, ne, sql } from "drizzle-orm";
import * as acp from "./acp.js";
import { createHash } from "node:crypto";
import { agentOptions as agentOptionsTable, db } from "./db/index.js";
import { AcpBridge, CLIENT_CAPABILITIES, type SessionNotification, agentStream, resolveAgentSpawn, spawnProcess } from "./acp-bridge.js";
import { AcpPool, SINK, pool } from "./acp-connection.js";
import { emptyLinks } from "./db/links.js";
import { evictOptions, optionsGeneration, supersedeOptions } from "./option-cache.js";
import { ensureProjectDir, materializeModelAllowlist, materializeWorkspace } from "./materialize.js";
import { getConfig } from "./config.js";
import { getAgent, modelAllowlistFor } from "./registry.js";
import { listProfiles, type Profile } from "./profiles.js";
import type { Project } from "./projects.js";

/** Long enough for a cold agent to boot and answer; short enough that a wedged
    one does not hold a request open. */
export const PROBE_TIMEOUT_MS = 25_000;

/** Ceiling on the per-model sweep below. Each step is a local state change in
    the agent, so this is cheap — but an agent offering hundreds of models
    should not turn one probe into a hundred round trips. */
const MAX_MODEL_SWEEP = 40;

/** What the sweep leaves of `PROBE_TIMEOUT_MS` for the answer itself: an agent
    that is slow to change models costs the rest of the sweep, not the probe. */
const SWEEP_MARGIN_MS = 4_000;

/** When an answer probed at `probedAt` stops standing — null for never
    (`agentOptionsTtlHours: 0`). The key catches every change the harness makes
    (profile, agent, cwd, allowlist); this catches the ones it cannot see — an
    upgraded binary, a gateway that changed its catalog behind the same URL. */
const expiresAt = (probedAt: number): number | null => {
  const hours = getConfig().agentOptionsTtlHours;
  return hours > 0 ? probedAt + hours * 60 * 60 * 1000 : null;
};

/** The answer plus when it expires, so the client's copy expires with ours
    rather than on a clock of its own. */
export type ProbedOptions = AgentOptions & { expiresAt: number | null };

export interface AgentOptions {
  modes: acp.SessionModeState | null;
  configOptions: acp.SessionConfigOption[];
  /**
   * Model value -> the option set the agent advertises while it is selected.
   *
   * Some options exist only for some models: opencode reveals `effort` for its
   * reasoning models and not for the rest. A draft has no process to ask, so
   * without this the menu could only ever show the options that happened to be
   * live when the snapshot was taken, and picking a reasoning model would
   * silently fail to reveal its effort selector.
   */
  byModel: Record<string, acp.SessionConfigOption[]>;
  /** The models the sweep did not get to — too many, or out of time. What they
      bring with them is unknown, which is not the same as nothing: a model the
      agent would not select is in neither place. */
  unswept?: string[];
  /**
   * What the runtime can carry in a prompt — the agent's half of the
   * attachment decision (delivery.ts).
   *
   * It comes free: `withAgentConnection` already hands this the `initialize`
   * response and this function used to ignore it. It is what lets a **draft**
   * composer — which has no process, by construction — say whether the
   * screenshot it is holding will reach the model as an image or as a path,
   * and it inherits the DB cache and the client-side store the rest of this
   * object already travels in.
   */
  promptCapabilities?: acp.PromptCapabilities;
  /**
   * The slash commands the fresh session advertised (`available_commands_update`)
   * — built-ins, user and project skills, plugins. A draft has no process to
   * advertise them, so without this its `/` menu could only list the library
   * commands picked for it. A snapshot: the live thread's list replaces it.
   */
  commands?: acp.AvailableCommand[];
}

/** How long to wait, after `session/new`, for the command list to arrive. The
    adapters send it as a notification just behind the response (claude-agent-acp
    after the setup), and a runtime that never does costs exactly this. */
const COMMANDS_WAIT_MS = 1500;

/** Catches the first `available_commands_update` of a probe session. */
function commandsWatcher() {
  let commands: acp.AvailableCommand[] | undefined;
  let wake: (() => void) | undefined;
  return {
    onUpdate(notification: { update?: { sessionUpdate?: string; availableCommands?: acp.AvailableCommand[] } }) {
      const update = notification.update;
      if (update?.sessionUpdate !== "available_commands_update") return;
      commands = update.availableCommands ?? [];
      wake?.();
    },
    /** What arrived, waiting up to `ms` for it. */
    async get(ms: number) {
      if (commands === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, ms).unref();
        });
      }
      return commands;
    },
  };
}

/** Select options may arrive grouped; the sweep wants one flat list. */
function flattenChoices(option: acp.SessionConfigOption): { value: string }[] {
  if (option.type !== "select") return [];
  return option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry]));
}

/** In-flight probes, keyed like the cache. Two tabs opening the same menu at
    once must not spawn two agents — the second waits on the first's answer,
    unless something evicted that answer meanwhile (`option-cache.ts`), or the
    second is a refresh and the first is not: it was pressed to get past exactly
    what the first one is reading. */
const inflight = new Map<string, { generation: string; refresh: boolean; answer: Promise<ProbedOptions> }>();

/* `PROBE_SHAPE` is hashed in too: it names the client capabilities the answer
   was given under. Answers cached before the probe declared AIR's
   `recommendedValue` still hold Claude Code's `default` model/effort rows,
   which a live thread is no longer offered. Bump it when the declared
   capabilities change what an agent advertises. */
const PROBE_SHAPE = "air-recommended-2-commands";

/**
 * cwd is in the key because it changes the answer: an agent reports different
 * options in different workspaces. So does the model allowlist, and for an
 * `"acp"`-live agent it changes the *model* list specifically — it is the
 * picker (see `materializeModelAllowlist`) — so it is hashed in beside the cwd
 * rather than left to `?refresh=1`. Which also means one profile gaining a
 * catalog invalidates the sibling profiles whose allowlist it widens, where
 * `updateProfile`'s own eviction only reaches the profile that was edited.
 *
 * And so does the profile as it was read: a request that read it just before a
 * save asks with the old endpoint after the eviction, and must not answer for
 * the new one.
 *
 * Hashed, not spelled out: a union of forty gateway ids is not a database key,
 * and the list itself is on the row's answer anyway. The prefix stays
 * `<profileId>:<agentId>:` because both evictions match on it.
 */
const keyPrefix = (profile: Profile, agentId: string, project: Project) => `${profile.id}:${agentId}:${project.cwd}:`;
const cacheKey = (profile: Profile, agentId: string, project: Project, allowlist: string[]) => {
  const { baseUrl, apiKey, models, defaultModel, smallModel, agents } = profile;
  return `${keyPrefix(profile, agentId, project)}${createHash("sha1")
    .update(JSON.stringify([PROBE_SHAPE, [...allowlist].sort(), baseUrl, apiKey, models, defaultModel, smallModel, agents[agentId]]))
    .digest("hex")
    .slice(0, 12)}`;
};

/** The `availableModels` a probe of this pair would spawn behind — empty for
    every agent that does not build its picker from one. */
async function allowlistFor(profile: Profile, agentId: string): Promise<string[]> {
  const agent = await getAgent(agentId);
  return agent?.liveConfig === "acp" ? modelAllowlistFor(agent, profile, await listProfiles()) : [];
}

/**
 * What this profile's agent can be configured with — from cache when we have
 * asked before, and otherwise by asking, once.
 *
 * Asking means spawning an agent and killing it, so the answer is worth
 * keeping. It is cached in the database rather than per page-load in the
 * browser, which is what it was before: the old arrangement re-spawned an agent
 * for every tab, and forgot everything on reload.
 *
 * `refresh` is the escape hatch for the cases the key cannot see — an upgraded
 * agent binary, or a changed gateway catalog behind the same base URL.
 */
export async function probeAgentOptions(
  profile: Profile,
  agentId: string,
  project: Project,
  /** `sweepMs`: how long the model sweep may take, for a test that cannot wait. */
  { refresh = false, sweepMs = PROBE_TIMEOUT_MS - SWEEP_MARGIN_MS } = {},
): Promise<ProbedOptions> {
  const allowlist = await allowlistFor(profile, agentId);
  const key = cacheKey(profile, agentId, project, allowlist);
  if (!refresh) {
    const hit = (await db
      .select()
      .from(agentOptionsTable)
      .where(eq(agentOptionsTable.key, key))
      .limit(1))[0];
    const expires = hit ? expiresAt(hit.probedAt) : undefined;
    if (hit && (expires === null || Date.now() < expires!)) {
      return { ...(hit.options as AgentOptions), expiresAt: expires ?? null };
    }
  }
  const present = () => optionsGeneration(profile.id, agentId, key);
  const running = inflight.get(key);
  if (running && running.generation === present() && (running.refresh || !refresh)) return running.answer;
  if (refresh) supersedeOptions(key);

  const generation = present();
  const answer = runProbe(profile, agentId, project, allowlist, Date.now() + sweepMs)
    .then(async (options) => {
      const probedAt = Date.now();
      // Overtaken: still the best answer there is for who asked, and already due for another.
      if (present() !== generation) return { ...options, expiresAt: probedAt };
      const row = { key, options, probedAt };
      await db.insert(agentOptionsTable)
        .values(row)
        .onConflictDoUpdate({ target: agentOptionsTable.key, set: row });
      /* The same pair in the same directory under an older hash is an answer
         nobody can ask for any more. */
      await db.delete(agentOptionsTable).where(
        and(sql`starts_with(${agentOptionsTable.key}, ${keyPrefix(profile, agentId, project)})`, ne(agentOptionsTable.key, key)),
      );
      return { ...options, expiresAt: expiresAt(probedAt) };
    })
    .finally(() => {
      if (inflight.get(key)?.answer === answer) inflight.delete(key);
    });
  inflight.set(key, { generation, refresh, answer });
  return answer;
}

/** Forget every probed answer — Settings › Agents' "Clear cached options". The
    next ask for each pair spawns again. */
export const clearProbeCache = (): Promise<void> => evictOptions("all");

/** What a thread on this profile would see before its own picks, written
    where the probe is about to open a session. */
async function prepareWorkspace(agentId: string, project: Project, allowlist: string[]): Promise<void> {
  const layout = (await getAgent(agentId))?.workspaceLayout;
  ensureProjectDir(project.cwd);
  if (layout) {
    // What a thread on this profile would see before its own picks. Additive
    // only — a live thread in the same cwd keeps whatever it already has, since
    // the sweep is by presence. Into the directory *this* runtime reads
    // (`AgentDef.workspaceLayout`); a runtime that reads none is written none.
    await materializeWorkspace(project.cwd, layout, emptyLinks());
    /* And the model allowlist a thread on this profile would spawn with — the
       probe's whole job is to answer what that thread's menu would contain, and
       for an `"acp"`-live agent the menu *is* this file (see
       `materializeModelAllowlist`). Without it the probe reported whatever the
       last spawn in this cwd happened to leave behind: a gateway's ids for the
       Default profile, or the agent's built-ins for a gateway profile that had
       not been spawned here yet. Unlike the links above this is a replacement
       rather than an addition, which is safe for the same reason the spawn's
       write is — the allowlist is read once, at `session/new`, so a live thread
       in this cwd already has its picker and the next spawn writes its own. */
    if ((await getAgent(agentId))?.liveConfig === "acp") {
      materializeModelAllowlist(project.cwd, layout, allowlist);
    }
  }
}

/**
 * Spawn an agent, run `initialize`, ask it one question, kill it.
 *
 * The scaffolding around that — the child's last words when it dies before
 * answering, the deadline a wedged agent cannot be talked out of, and the
 * SIGTERM→SIGKILL pair that stops a probe child outliving the request that
 * spawned it — is the same whatever the question is, so it lives here and both
 * callers (`runProbe` below, `listAgentSessions` in `session-list.ts`) use it.
 *
 * `materialize` is the one thing that is NOT shared and must not be: the probe
 * writes the profile's skills and model allowlist into the cwd because it is
 * about to open a session there and its whole job is to answer what that
 * session would offer. A caller that never opens one has no business writing
 * into anybody's workspace, so it leaves this off.
 */
export async function withAgentConnection<T>(
  profile: Profile,
  agentId: string,
  project: Project,
  opts: {
    name: string;
    materialize?: { allowlist: string[] };
    /** Every `session/update` the agent sends while connected. */
    onUpdate?: (notification: SessionNotification) => void;
    /** Extra env for *this* process only — never the profile's, so nothing set
        here can reach a thread's spawn (the login probe's `NO_BROWSER`). */
    env?: Record<string, string>;
    /** Replaces `PROBE_TIMEOUT_MS`: a login waits on a person, not a handshake. */
    timeoutMs?: number;
    /** Ends the connection (and the process) early — a login's stream closing. */
    signal?: AbortSignal;
    /** More handlers on the client before it connects: an extension
        notification, an elicitation. */
    handlers?: (app: ReturnType<typeof acp.client>) => void;
  },
  fn: (
    agent: acp.ClientContext,
    init: acp.InitializeResponse,
    /** Aborted when the probe gives up — the deadline, `opts.signal`, the
        process dying. Hand it to every request made inside (`cancellationSignal`
        with `stopWaitingOnCancel`), so the request rejects with the race rather
        than staying pending on a connection about to be closed. */
    signal: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  if (opts.materialize) await prepareWorkspace(agentId, project, opts.materialize.allowlist);
  const spec = await resolveAgentSpawn(profile, agentId, project);
  const proc = await spawnProcess({ ...spec, env: { ...spec.env, ...opts.env } });

  const stderr: string[] = [];
  proc.stderr.on("data", (chunk: Buffer) => {
    stderr.push(chunk.toString());
    if (stderr.length > 40) stderr.shift();
  });

  /* An agent that exits before answering rejects with its own last words. The
     SDK would otherwise report a closed connection, which never explains why. */
  const died = new Promise<never>(async (_, reject) => {
    proc.on("error", reject);
    proc.on("exit", (code) =>
      reject(
        new Error(
          `${agentId} exited before answering (${code ?? "signal"})${
            stderr.length ? `: ${stderr.join("").trim().slice(-400)}` : ""
          }`,
        ),
      ),
    );
  });
  died.catch(() => {});

  /* The race decides the wait; the controller releases the request on the
     losing side. A cooperative `cancellationSignal` alone would still wait for
     the peer's eventual response, which a wedged agent has none to give — so
     every request here goes out with `stopWaitingOnCancel`, which rejects at
     once and lets the SDK drop whatever the agent answers later. */
  const giveUp = new AbortController();
  const fail = (error: Error): Error => {
    giveUp.abort(error);
    return error;
  };
  died.catch((error: unknown) => giveUp.abort(error));
  let expire: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    expire = setTimeout(() => reject(fail(new Error("the agent did not answer in time"))), opts.timeoutMs ?? PROBE_TIMEOUT_MS);
    expire.unref();
  });
  deadline.catch(() => {});

  const aborted = new Promise<never>((_, reject) => {
    if (opts.signal?.aborted) reject(fail(new Error("cancelled")));
    opts.signal?.addEventListener("abort", () => reject(fail(new Error("cancelled"))), { once: true });
  });
  aborted.catch(() => {});
  const requestOptions: acp.SendRequestOptions = { cancellationSignal: giveUp.signal, stopWaitingOnCancel: true };

  const app = acp.client({ name: opts.name });
  if (opts.onUpdate)
    app.onNotification(acp.methods.client.session.update, (ctx) => opts.onUpdate!(ctx.params as SessionNotification));
  opts.handlers?.(app);

  try {
    return await Promise.race([
      app.connectWith(agentStream(proc), async (agent) => {
        const init = await agent.request(
          acp.methods.agent.initialize,
          {
            protocolVersion: acp.PROTOCOL_VERSION,
            /* The same claims a thread's process makes, so the probe is
               answered in the shape a live thread will be: an AIR client gets
               concrete model/effort rows and a `recommendedValue`, anything else
               Claude Code's `default` rows. Nothing here serves a prompt, so the
               claims about output and plans cost nothing. */
            clientCapabilities: CLIENT_CAPABILITIES,
          },
          requestOptions,
        );
        /* Measured here too: the draft's probe is usually the first handshake
           a runtime gives after boot, and the thread's spawn reads it
           (`personaGoesInEnv`). */
        recordAgentCapabilities(agentId, init.agentCapabilities);
        return fn(agent, init, giveUp.signal);
      }),
      died,
      deadline,
      aborted,
    ]);
  } finally {
    clearTimeout(expire!);
    // connectWith closes the connection; the process is ours to end. SIGTERM
    // first, then SIGKILL for an agent that ignores it — the same pair ide.ts
    // uses, because a wedged probe child otherwise outlives the request that
    // spawned it.
    proc.kill("SIGTERM");
    setTimeout(async () => {
      if (proc.running) proc.kill("SIGKILL");
    }, 5000).unref?.();
  }
}

/**
 * Ask an agent what it can be configured with, then throw it away.
 *
 * A thread that has not been sent yet has no agent process, so nothing can say
 * what its models, modes or switches are — the client would have to offer an
 * empty menu until the first message, which is after the point where
 * configuring it was useful. This spawns one, runs the handshake far enough to
 * get `session/new`'s answer, and kills it.
 *
 * The session it opens is real and stays in the agent's own store. That is the
 * price of asking: ACP has no way to enumerate configuration without one.
 */
async function runProbe(
  profile: Profile,
  agentId: string,
  project: Project,
  allowlist: string[],
  /** When the model sweep has to be over. */
  sweepUntil: number,
): Promise<AgentOptions> {
  if ((await getAgent(agentId))?.sharedProcess === "acp-meta") {
    return await probeShared(profile, agentId, project, allowlist, sweepUntil);
  }
  const watcher = commandsWatcher();
  return withAgentConnection(
    profile,
    agentId,
    project,
    { name: "daedalus-probe", materialize: { allowlist }, onUpdate: (n) => watcher.onUpdate(n) },
    async (agent, init, signal) => {
      const created = await agent.request(
        acp.methods.agent.session.new,
        {
          cwd: project.cwd,
          mcpServers: [],
        },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
      return await sweep(agent, agentId, init, created, watcher, sweepUntil, signal);
    },
  );
}

/**
 * The probe for a runtime whose threads share a process: asked on the pooled
 * process a thread in this cwd would get (`AcpPool`), with its session closed
 * afterwards rather than the process killed. So the draft that asked leaves a
 * process behind that has already paid its `initialize`, and its first message
 * starts at `session/new`. The profile's env rides the session, as a thread's
 * does. A timeout abandons the session, never the process — other threads may
 * be on it.
 */
async function probeShared(
  profile: Profile,
  agentId: string,
  project: Project,
  allowlist: string[],
  sweepUntil: number,
): Promise<AgentOptions> {
  await prepareWorkspace(agentId, project, allowlist);
  const spec = await resolveAgentSpawn(profile, agentId, project);
  const env = spec.env;
  spec.env = {};
  const conn = await pool.acquire(agentId, AcpPool.key(spec), () => spawnProcess(spec));
  let sessionId: string | null = null;
  const watcher = commandsWatcher();
  const sink = { ...SINK, ownsSession: (id: string) => id === sessionId, onUpdate: (n: SessionNotification) => watcher.onUpdate(n) };
  conn.attach(sink);
  /* The same pair as `withAgentConnection`: the race ends the wait, and the
     controller it aborts ends the request, so the pooled process is not left
     holding a `session/new` the SDK still has a slot for. The process itself
     is never killed here — other threads may be on it. */
  const giveUp = new AbortController();
  let expire: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    expire = setTimeout(() => {
      const error = new Error("the agent did not answer in time");
      giveUp.abort(error);
      reject(error);
    }, PROBE_TIMEOUT_MS);
    expire.unref();
  });
  try {
    return await Promise.race([
      (async () => {
        const init = await conn.initialized;
        const created = await conn.create(sink, () =>
          conn.rpc.agent.request(
            acp.methods.agent.session.new,
            {
              cwd: project.cwd,
              mcpServers: [],
              _meta: AcpBridge.sessionEnvMeta(env),
            },
            { cancellationSignal: giveUp.signal, stopWaitingOnCancel: true },
          ),
        );
        sessionId = created.sessionId;
        return await sweep(conn.rpc.agent, agentId, init, created, watcher, sweepUntil, giveUp.signal);
      })(),
      deadline,
    ]);
  } finally {
    clearTimeout(expire!);
    conn.detach(sink, sessionId);
  }
}

/** Read what a fresh session offers, and what each model brings with it. */
async function sweep(
  agent: Pick<acp.ClientContext, "request">,
  agentId: string,
  init: acp.InitializeResponse,
  created: acp.NewSessionResponse,
  watcher: ReturnType<typeof commandsWatcher>,
  until: number,
  /** The probe's give-up signal; every `session/set_config_option` carries it. */
  signal: AbortSignal,
): Promise<AgentOptions> {
  const configOptions = created.configOptions ?? [];

  /* Walk the model list, asking what each one brings with it. One extra
     call per model on a process that is already up and about to be
     discarded — far cheaper than spawning again later, and the only way a
     draft can know that picking a reasoning model should reveal an effort
     selector. */
  const byModel: Record<string, acp.SessionConfigOption[]> = {};
  let unswept: string[] = [];
  const model = configOptions.find((o) => o.category === "model" && o.type === "select");
  if (model) {
    const choices = flattenChoices(model);
    // One clock for the whole sweep, so one model that hangs cannot take the probe with it.
    const spent = AbortSignal.timeout(Math.max(0, until - Date.now()));
    for (const [at, choice] of choices.entries()) {
      if (at >= MAX_MODEL_SWEEP || spent.aborted) {
        unswept = choices.slice(at).map((c) => c.value);
        break;
      }
      try {
        const set = await agent.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId: created.sessionId,
            configId: model.id,
            value: choice.value,
          },
          { cancellationSignal: AbortSignal.any([signal, spent]), stopWaitingOnCancel: true },
        );
        if (set.configOptions) byModel[choice.value] = set.configOptions;
      } catch (error) {
        // A model the agent will not select is one the menu can fall back on.
        // The probe giving up is not that: stop sweeping and let the race's
        // own error be the answer.
        if (signal.aborted) throw error;
        if (spent.aborted) {
          unswept = choices.slice(at).map((c) => c.value);
          break;
        }
      }
    }
    if (unswept.length > 0) console.warn(`[probe] ${agentId}: swept ${choices.length - unswept.length} of ${choices.length} models`);
  }
  /* The model sweep above usually outlasts the notification, so this rarely
     waits at all. */
  const commands = await watcher.get(COMMANDS_WAIT_MS);
  return {
    modes: created.modes ?? null,
    configOptions,
    byModel,
    ...(unswept.length > 0 ? { unswept } : {}),
    ...(commands ? { commands } : {}),
    ...(init.agentCapabilities?.promptCapabilities
      ? { promptCapabilities: init.agentCapabilities.promptCapabilities }
      : {}),
  };
}
