import type { AgentTurnCompleted, StartAgentTurnResult, ThreadCapability, ThreadMode } from "../capabilities.js";
import { runOperation } from "./operation.js";
import type { NodeDef } from "../types.js";
import type { NodeContext, NodeTypeSpec } from "./types.js";

/**
 * The two steps that hand work to the rest of the harness. Both are built on
 * runOperation: start once per visit, park on the completion event keyed by
 * the id that came back, route on the result. Parked, a run holds no thread,
 * no process and no token.
 */

const THREAD_MODES: readonly ThreadMode[] = ["run", "new", "session"];

function threadMode(v: unknown): ThreadMode {
  return typeof v === "string" && (THREAD_MODES as readonly string[]).includes(v) ? (v as ThreadMode) : "run";
}

function tagsOf(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out = raw.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim());
  return out.length ? [...new Set(out)] : null;
}

function eventsOf(raw: unknown): Array<{ name: string; description: string; schema?: Record<string, unknown> | null }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((d): d is { name: string; description?: unknown; schema?: unknown } => !!d && typeof d === "object" && typeof (d as { name?: unknown }).name === "string")
    .map((d) => ({
      name: d.name,
      description: String(d.description ?? ""),
      schema: d.schema && typeof d.schema === "object" && !Array.isArray(d.schema) ? (d.schema as Record<string, unknown>) : null,
    }));
}

const EVENT_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * A prompt that reads `event.*` or `input.*` puts text a stranger wrote into
 * the instruction. Data belongs in Context, which the agent receives inside
 * the untrusted-payload wrapper.
 */
function readsUntrusted(value: unknown): boolean {
  return typeof value === "string" && /(^=.*\b(event|input)\.)|(\{\{[^}]*\b(event|input)\.)/.test(value);
}

function validateAgentRun(node: NodeDef): Array<{ level: "error" | "warning"; message: string }> {
  const out: Array<{ level: "error" | "warning"; message: string }> = [];
  const c = node.config ?? {};
  if (threadMode(c.thread) === "session" && !c.sessionId) out.push({ level: "error", message: `"${node.id}": Thread "an existing thread" needs a thread id` });
  if (readsUntrusted(c.prompt)) {
    out.push({ level: "warning", message: `"${node.id}": the prompt reads event or input. Put that data in Context instead, where the agent reads it as untrusted data, not as your instruction` });
  }
  const names = new Set<string>();
  for (const e of eventsOf(c.events)) {
    if (!EVENT_NAME_RE.test(e.name)) out.push({ level: "error", message: `"${node.id}": agent event "${e.name}" must be lower_snake_case` });
    else if (names.has(e.name)) out.push({ level: "error", message: `"${node.id}": agent event "${e.name}" is declared twice` });
    names.add(e.name);
    if (!e.description) out.push({ level: "error", message: `"${node.id}": agent event "${e.name}" needs a description (the agent reads it)` });
  }
  const spawnKeys = SPAWN_KEYS.filter((k) => c[k] !== undefined && c[k] !== null && c[k] !== "" && c[k] !== false);
  if (spawnKeys.length && threadMode(c.thread) === "session") {
    out.push({ level: "error", message: `"${node.id}": ${spawnKeys.join(", ")} do not apply to Thread "an existing thread", which keeps its own agent and profile` });
  }
  if (threadMode(c.thread) !== "session" && !!c.profileId !== !!c.agentId) {
    out.push({ level: "error", message: `"${node.id}": set Agent and Profile together, or leave both empty for the project's default pair` });
  }
  if (c.configChoices !== undefined && c.configChoices !== null && (typeof c.configChoices !== "object" || Array.isArray(c.configChoices))) {
    out.push({ level: "error", message: `"${node.id}": Agent options must be an object of option id to value` });
  }
  return out;
}

/** What a step spawns its thread with; an existing thread was spawned already, so none of it applies there (the builder hides them). */
const SPAWN_KEYS = ["profileId", "agentId", "model", "effort", "modeId", "personaId", "configChoices", "worktree"] as const;

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function spawnOf(c: Record<string, unknown>) {
  const choices = c.configChoices && typeof c.configChoices === "object" && !Array.isArray(c.configChoices) ? (c.configChoices as Record<string, string | boolean>) : null;
  return {
    profileId: str(c.profileId),
    agentId: str(c.agentId),
    modeId: str(c.modeId),
    personaId: str(c.personaId),
    configChoices: choices,
    worktree: c.worktree === true,
  };
}

function titleOf(ctx: NodeContext): string {
  const given = ctx.config.title;
  return typeof given === "string" && given ? given : `${ctx.instance.subjectType}:${ctx.instance.subjectId}`;
}

/**
 * agent.run: one agent turn in a real harness thread, on the step's own
 * profile and agent (else the project's default pair) and the signal's links
 * and autonomy. The run parks until the turn settles; an unclosed
 * reply schema gets one repair turn before the step fails.
 */
const agentRunNode: NodeTypeSpec = {
  type: "agent.run",
  category: "ai",
  label: "Agent turn",
  description:
    "Have the agent do a piece of work in a harness thread and wait for it, however long it takes unless a timeout is set. Thread: the run's own thread (made on first use and continued by every later Agent turn of the run), a new one, or an existing one. Ports: completed (last.text, or last.object with an output schema), failed, cancelled.",
  ports: [
    { id: "completed", label: "completed" },
    { id: "failed", label: "failed", kind: "error" },
    { id: "cancelled", label: "cancelled" },
  ],
  optionalPorts: ["cancelled"],
  ui: { icon: "bot", summary: "{{prompt}}" },
  simulate: { kind: "reply" },
  validate: validateAgentRun,
  outputs: {
    fields: [
      { name: "text", description: "The agent's final prose" },
      { name: "object", description: "The reply parsed against the output schema, when one is set" },
      { name: "sessionId", description: "The thread the turn ran in (open it from the run page)" },
      { name: "turnId", description: "The turn" },
      { name: "status", description: "completed | failed | cancelled" },
      { name: "error", description: "Why it failed" },
    ],
  },
  guide: {
    why: "Most steps spend nothing. This is the one that spends an agent: reviewing a PR, fixing a bug, drafting a reply. Everything else in the signal decides whether and when it runs.",
    useCases: ["Review a pull request when a review is requested", "Try a fix for a newly assigned bug in a worktree", "Draft a reply to a mail thread"],
    example: {
      scenario: "Review the PR the event was about, and report a verdict the next step branches on.",
      config: {
        thread: "run",
        prompt: "Review the pull request in Context. Read the diff with your tools, then answer with a verdict.",
        context: "={ pr: event.number, repo: event.repo, title: event.title }",
        schema: { type: "object", properties: { verdict: { type: "string", enum: ["approve", "changes", "comment"] }, summary: { type: "string" } }, required: ["verdict", "summary"] },
      },
    },
  },
  fields: [
    { key: "prompt", label: "Instruction", kind: "textarea", required: true, help: "What to do. Keep data out of it: put it in Context" },
    { key: "context", label: "Context", kind: "json", expression: true, help: "Data for the turn (event fields, earlier outputs). The agent reads it as untrusted data, never as an instruction" },
    {
      key: "thread",
      label: "Thread",
      kind: "select",
      options: [
        { value: "run", label: "This run's thread", description: "Made on the run's first Agent turn, continued by every later one: one conversation per subject" },
        { value: "new", label: "A new thread", description: "A fresh thread for this step only" },
        { value: "session", label: "An existing thread", description: "Continue a thread by id, e.g. the one a thread.* event came from" },
      ],
    },
    { key: "sessionId", label: "Thread id", kind: "expression", help: "The thread to continue", placeholder: "event.sessionId", when: { key: "thread", in: ["session"] } },
    { key: "schema", label: "Output JSON schema", kind: "json", editor: "jsonSchema", help: "The reply must be one ```json fence matching it (one repair turn)" },
    { key: "agentId", label: "Agent", kind: "text", source: "agents", editor: "agentPair", section: "Agent", help: "Set with Profile. Both empty: the project's default pair", when: { key: "thread", notIn: ["session"] } },
    { key: "profileId", label: "Profile", kind: "text", source: "profiles", dependsOn: "agentId", section: "Agent", help: "Set with Agent. Both empty: the project's default pair", when: { key: "thread", notIn: ["session"] } },
    { key: "model", label: "Model", kind: "text", section: "Agent", help: "Default: the profile's (the project's model when the pair is the project's)", when: { key: "thread", notIn: ["session"] } },
    { key: "effort", label: "Effort", kind: "text", section: "Agent", help: "Default: the agent's (the project's effort when the pair is the project's)", when: { key: "thread", notIn: ["session"] } },
    { key: "modeId", label: "Mode", kind: "text", source: "agentModes", dependsOn: "agentId", section: "Agent", help: "The agent's permission mode. Default: the agent's", when: { key: "thread", notIn: ["session"] } },
    { key: "personaId", label: "Persona", kind: "text", source: "personas", section: "Agent", help: "Default: none", when: { key: "thread", notIn: ["session"] } },
    { key: "configChoices", label: "Agent options", kind: "json", section: "Agent", help: "{ optionId: value } for the agent's own config options. Default: the project's when the pair is the project's, else the agent's", when: { key: "thread", notIn: ["session"] } },
    { key: "worktree", label: "Run in a git worktree", kind: "boolean", section: "Agent", when: { key: "thread", notIn: ["session"] } },
    { key: "title", label: "Thread title", kind: "text", section: "Advanced", help: "Default: <signal> · <subject>" },
    { key: "tags", label: "Thread tags", kind: "json", section: "Advanced", help: "Tag ids to put on the thread (see Settings › Thread tags). The thread also gets `signal` and its source's tag (github, bugsnag, …) automatically" },
    {
      key: "events",
      label: "Agent events",
      kind: "json",
      section: "Advanced",
      help: "[{ name, description, schema }]: what the agent may report mid-turn (emit_event). Each runs this signal's handlers for agent.<name>",
    },
    { key: "timeoutMinutes", label: "Give up after (minutes)", kind: "number", section: "Advanced", help: "Empty: wait until the turn ends" },
  ],
  async execute(ctx) {
    // The live-thread cap: a turn holds the capability's resource while it runs and queues on it beyond capacity.
    const cap = (ctx.services.capability("thread") as ThreadCapability).resource;
    if (cap) {
      if (ctx.resume?.kind === "event" || ctx.resume?.kind === "timeout") {
        await ctx.services.resources.release(cap, ctx.instance.id);
      } else if (ctx.resume?.kind !== "resource" && !(await ctx.services.resources.tryAcquire(cap, ctx.instance.id))) {
        return { kind: "wait.resource", resource: cap, priority: ctx.instance.priority ?? 0 };
      }
    }
    return runOperation<StartAgentTurnResult>(ctx, {
      event: "turn.completed",
      timeoutMinutes: null,
      // Starting a turn twice (a replay after a crash) at worst asks the agent twice; never losing it matters more.
      restartable: true,
      start: (c) =>
        c.services.capability("thread").startTurn({
          instanceId: c.instance.id,
          nodeId: c.node.id,
          thread: threadMode(c.config.thread),
          sessionId: c.config.sessionId ? String(c.config.sessionId) : null,
          prompt: String(c.config.prompt ?? ""),
          context: c.config.context ?? null,
          schema: c.config.schema && typeof c.config.schema === "object" ? (c.config.schema as Record<string, unknown>) : null,
          model: c.config.model ? String(c.config.model) : null,
          effort: c.config.effort ? String(c.config.effort) : null,
          title: titleOf(c),
          tags: tagsOf(c.config.tags),
          spawn: threadMode(c.config.thread) === "session" ? null : spawnOf(c.config),
          events: eventsOf(c.config.events),
          ...(c.services.dryRun ? { dryRun: true } : {}),
        }),
      idOf: (started) => ("turnId" in started ? started.turnId : null),
      skipped: (_c, started) => ({ port: "failed", output: { status: "failed", error: "skipped" in started ? started.skipped : "skipped" } }),
      complete: (_c, payload) => {
        const done = (payload ?? null) as AgentTurnCompleted | null;
        if (!done) return { port: "failed", output: { status: "failed", error: "No turn result" } };
        if (done.status === "completed") return { port: "completed", output: done };
        if (done.status === "cancelled") return { port: "cancelled", output: done };
        return { port: "failed", output: done };
      },
      timedOut: (_c, turnId) => ({ port: "failed", output: { status: "failed", error: "The turn did not end before the timeout", turnId } }),
    });
  },
};

export const agentNodes: NodeTypeSpec[] = [agentRunNode];
