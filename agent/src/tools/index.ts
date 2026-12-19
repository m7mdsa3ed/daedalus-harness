import type { Tool, ToolSet } from "ai";
import type { ToolMeta, ToolRuntime } from "./context.js";
import { clampToolOutput, inputOf } from "./context.js";
import { checkPermission } from "../permissions.js";
import type { McpCallExtras } from "../mcp.js";
import { makeReadTool, makeWriteTool, makeEditTool, readMeta, writeMeta, editMeta } from "./fs-tools.js";
import { makeBackgroundJobTools, makeBashTool, bashKillMeta, bashMeta, bashOutputMeta } from "./bash.js";
import { makeGlobTool, makeGrepTool, globMeta, grepMeta } from "./search.js";
import { makeAskUserTool, askUserMeta } from "./ask-user.js";
import { HARNESS_PLAN_TOOL, makePlanTool, planMeta } from "./plan.js";
import { makeTaskTool, taskMeta } from "./task.js";
import { makeAgentMessageTools } from "./agent-messages.js";
import { SEARCH_TOOL, searchToolsMeta } from "./tool-search.js";
import { makeReplTool, NOT_IN_REPL, REPL_TOOL, replAvailable, replMeta } from "./repl.js";
import { getGoalMeta, makeGoalTools, updateGoalMeta } from "./goal.js";

export type { ToolMeta, ToolRuntime } from "./context.js";

export interface BuiltTools {
  tools: ToolSet;
  meta: Record<string, ToolMeta>;
}

const MCP_META: ToolMeta = {
  kind: "other",
  title: () => "MCP tool",
};

export function metaFor(meta: Record<string, ToolMeta>, toolName: string): ToolMeta {
  const found = meta[toolName];
  if (found) return found;
  if (toolName.startsWith("mcp__")) {
    const leaf = toolName.split("__").pop() ?? toolName;
    return {
      kind: /fetch|http|url/.test(leaf) ? "fetch" : /search/.test(leaf) ? "search" : "other",
      title: () => toolName,
    };
  }
  return MCP_META;
}

/** The harness's `agents` server's one hand-off tool, as the MCP client names it
    (`mcp.ts`). Under the harness (`subagents: "harness"`) it replaces `task`. */
export const HARNESS_AGENT_TOOL = "mcp__agents__agent";

/** The tool this turn delegates through, if any — what the system prompt must
    name, because the harness's one is deferred and so absent from the names the
    prompt is otherwise given. */
export function delegationTool(tools: Record<string, unknown>): string | null {
  if ("task" in tools) return "task";
  return HARNESS_AGENT_TOOL in tools ? HARNESS_AGENT_TOOL : null;
}

export interface BuildToolsOptions {
  /** Plan mode strips everything that writes; a subagent loop strips `task`. */
  subagent?: boolean;
}

export function buildTools(rt: ToolRuntime, opts: BuildToolsOptions = {}): BuiltTools {
  const meta: Record<string, ToolMeta> = {
    read_file: readMeta,
    write_file: writeMeta,
    edit_file: editMeta,
    bash: bashMeta,
    bash_output: bashOutputMeta,
    bash_kill: bashKillMeta,
    glob: globMeta,
    grep: grepMeta,
    ask_user: askUserMeta,
    write_todos: planMeta,
    task: taskMeta,
    [SEARCH_TOOL]: searchToolsMeta,
    list_agents: { kind: "other", title: () => "List subagents" },
    [REPL_TOOL]: replMeta,
    get_goal: getGoalMeta,
    update_goal: updateGoalMeta,
    send_message: {
      kind: "other",
      title: (input) => `Message subagent: ${String(inputOf(input).agent ?? "agent")}`,
    },
  };

  const planOnly = rt.session.mode === "plan";
  const tools: Record<string, Tool> = {
    read_file: makeReadTool(rt),
    glob: makeGlobTool(rt),
    grep: makeGrepTool(rt),
  };
  /* The plan is the harness's, on the task board, when its `plan` server is
     connected (and the mode may use MCP at all): `write_todos` stands down, or
     the thread keeps a second list nobody on the board can see. Plan mode keeps
     it — nothing there writes, and the board is a write. */
  const planOnBoard = !planOnly && HARNESS_PLAN_TOOL in (rt.session.mcp?.tools ?? {});
  if (!planOnBoard) tools.write_todos = makePlanTool(rt);
  if (!planOnly) {
    tools.write_file = makeWriteTool(rt);
    tools.edit_file = makeEditTool(rt);
    /* A command that outlives its wait moves to the background (`background.ts`)
       — except where the turn ending IS the answer: a subagent loop, and a
       workflow step or an ask's child (`subagents: "off"`), whose caller reads
       the turn's last words and would never see a notice that came after. */
    const background = rt.env.backgroundShell && !opts.subagent && rt.env.subagents !== "off";
    tools.bash = makeBashTool(rt, background);
    if (background) Object.assign(tools, makeBackgroundJobTools(rt));
    for (const [name, t] of Object.entries(rt.session.mcp?.tools ?? {})) {
      tools[name] = withMcpGate(rt, name, t);
    }
  }
  /* A client that never claimed elicitation.form cannot answer the question,
     so the tool is not offered at all — same bargain claude-agent-acp makes. */
  if (rt.clientCaps?.elicitation?.form && !opts.subagent) {
    tools.ask_user = makeAskUserTool(rt);
  }
  /* How this process delegates (`AgentEnv.subagents`, from the spawn):
     - `"harness"`: the `agents` MCP server does it, and these three lose to it —
       its children are real threads (openable, restart-durable, counted, visible
       to the inbox) where this loop's are not, and keeping both puts back the
       two-`list_agents` problem the one-tool design removes.
     - `"off"`: a step or an ask's child. One level, never a tree, so neither.
     - `"local"`: standalone — the in-process loop is all the agent has.
     A subagent loop is always `off`: its own children would be a tree too. */
  const delegate = !opts.subagent && !planOnly && rt.env.subagents === "local";
  if (delegate) {
    tools.task = makeTaskTool(rt);
    Object.assign(tools, makeAgentMessageTools(rt));
  }
  /* The goal is the session's, so a subagent loop never marks it. Offered in
     plan mode too: deciding a goal is blocked writes nothing. */
  if (!opts.subagent && rt.session.goal?.status === "active") {
    Object.assign(tools, makeGoalTools(rt));
  }
  /* Last, over everything — built-ins, MCP, the subagent's own set — because
     what reaches the model is the request's size and no single tool is the
     right place to defend it. */
  for (const name of Object.keys(tools)) {
    tools[name] = withOutputClamp(tools[name] as Tool);
  }
  /* After the clamp, so every call a script makes is clamped like a direct
     one, and over the finished set so it reaches MCP tools too. Not in plan
     mode (it would be a door to nothing the mode allows) and not for a
     subagent — one level of looping inside another is enough. */
  if (rt.session.codeMode && !planOnly && !opts.subagent && replAvailable()) {
    const callable = Object.fromEntries(Object.entries(tools).filter(([n]) => !NOT_IN_REPL.has(n)));
    tools[REPL_TOOL] = withOutputClamp(makeReplTool(rt, callable, (n) => metaFor(meta, n)));
  }
  return { tools, meta };
}

/* The clamp is on the *return*, not on the update the tool emits mid-execute:
   the transcript's own limit is turn.ts's and smaller, and a tool that streams
   its own content (bash's terminal deltas, edit's diff) has already said it. */
function withOutputClamp(t: Tool): Tool {
  if (!t.execute) return t;
  const inner = t.execute.bind(t);
  return {
    ...t,
    execute: async (input, options) => clampToolOutput(await inner(input, options)),
  } as Tool;
}

/* MCP tools are built at connect time, before any turn or context exists —
   the permission gate has to wrap here, where both are in hand. Same gate as
   the built-ins, under the "mcp" group, so sticky always-answers and the
   permission modes apply; plan mode is handled above by not offering them. */
function withMcpGate(rt: ToolRuntime, name: string, t: Tool): Tool {
  const m = metaFor({}, name);
  return {
    ...t,
    execute: async (input, options) => {
      await checkPermission(rt.ctx, rt.session, "mcp", {
        toolCallId: options.toolCallId,
        toolName: name,
        title: m.title(input),
        kind: m.kind,
        rawInput: inputOf(input),
      });
      /* Progress reports land on the call's own row, and the final result
         replaces them — the row says where a long call is while it runs. */
      const extras: McpCallExtras = {
        onProgress: (text) =>
          void rt.emit
            .update({
              sessionUpdate: "tool_call_update",
              toolCallId: options.toolCallId,
              content: [{ type: "content", content: { type: "text", text } }],
            })
            .catch(() => {}),
      };
      return t.execute!(input, { ...options, ...extras });
    },
  };
}
