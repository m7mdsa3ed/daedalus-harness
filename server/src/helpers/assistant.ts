/*
 * The voice assistant (docs/plans/voice-assistant.md): a person says what they
 * want done to the harness, the composer's speech-to-text makes it a message,
 * and this helper does it through the same routes the client calls.
 *
 * It is a helper conversation, not a thread — no agent, no journal, no spawn —
 * and its tools are the harness MCP's two-tool shape over `HARNESS_TOOLS`, so a
 * small model never sees 126 schemas. `harness_run` re-dispatches in-process
 * (`harness-dispatch.ts`), so every validation and server event is the route's
 * own. An operation the catalog marks `destructive` waits for a person
 * (`needsApproval`, answered on `POST /api/helper-sessions/:sid/approve`).
 *
 * The `ui_*` tools run nothing here: their output is what the client reads off
 * the stream to move the tab in front, through the dock's own doors.
 */
import type { HelperTool } from "../ai.js";
import { boundApiApp, dispatchApi } from "../harness-dispatch.js";
import {
  buildHarnessRequest,
  findHarnessTool,
  HARNESS_HELP_DESCRIPTION,
  HARNESS_RUN_DESCRIPTION,
  harnessHelp,
} from "../harness-tools.js";
import { sideTarget } from "../side-models.js";
import type { HelperContext, HelperDef } from "./types.js";

/** Past this an answer is cut before the model reads it: `threads_read` and
    `sql_query` are unbounded, and a turn is meant to be a sentence. */
export const MAX_ANSWER_CHARS = 16_000;

/** Recorded as the actor on anything the assistant writes (`routes/tasks.ts`). */
const ACTOR = "Assistant";

/** What the client says the person is looking at, read defensively. */
function contextLines(data: Record<string, unknown>): string[] {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : null);
  const lines: string[] = [];
  const path = str(data.path);
  const title = str(data.title);
  const sessionId = str(data.sessionId);
  const projectId = str(data.projectId);
  if (path) lines.push(`- The tab in front shows ${path}${title ? ` ("${title}")` : ""}.`);
  if (sessionId) lines.push(`- That tab is the thread with id ${sessionId}.`);
  if (projectId) lines.push(`- It belongs to the project with id ${projectId}.`);
  const tabs = Array.isArray(data.tabs) ? data.tabs.slice(0, 40) : [];
  const tabLines = tabs.flatMap((t) => {
    const tab = t as { id?: unknown; title?: unknown; active?: unknown };
    const id = str(tab.id);
    return id ? [`  - ${id}: ${str(tab.title) ?? "(untitled)"}${tab.active === true ? " (in front)" : ""}`] : [];
  });
  if (tabLines.length) lines.push("- Open tabs (ids for ui_tab):", ...tabLines);
  return lines;
}

/** The shortcuts the client said it can run, as `id: label` lines. */
function shortcutLines(data: Record<string, unknown>): string[] {
  const list = Array.isArray(data.shortcuts) ? data.shortcuts.slice(0, 80) : [];
  return list.flatMap((s) => {
    const { id, label } = s as { id?: unknown; label?: unknown };
    return typeof id === "string" && /^[A-Za-z]{1,40}$/.test(id) && typeof label === "string" ? [`  - ${id}: ${label.slice(0, 80)}`] : [];
  });
}

function system(ctx: HelperContext): string {
  const context = contextLines(ctx.data);
  const shortcuts = shortcutLines(ctx.data);
  return `You are the Daedalus harness's assistant. A person speaks or types a request, often transcribed from speech (expect missing punctuation and misheard words), and you carry it out on the harness itself: projects, threads, the task board, profiles, agents, the library, rules and signals.

How to work:
- Find the operation with harness_help (search by a word like "task" or "project"), read its fields with harness_help { tool } when unsure, then run it with harness_run. Never guess a field name.
- Ids come from a list call (projects_list, threads_list, tasks_list, ...), never from your imagination. When a name matches several rows, ask which one in a single short question.
- To show the person a place, use ui_open with an app path: "/" (new tab page), "/settings" or "/settings/<section>", "/projects/<projectId>", "/board", "/signals", "/notifications" (the inbox), "/graph" (every running thread). ui_open_tab opens it in a new tab instead, and ui_open_thread opens a thread by id. Open what you just created when the person would want to see it.
- The app itself is yours too: ui_open_beside puts a page in a column beside the current one, ui_tab focuses, closes or pins an open tab by id, ui_dock moves through tab history and rearranges the workspace, ui_theme switches light or dark, and ui_shortcut presses one of the app's shortcuts for anything else.
- Some operations wait for the person to approve them on screen. If one comes back declined, say so and stop; do not retry it.
- Answer in one or two plain sentences, in the person's language. Say what you did and name what you made. No markdown headings, no lists unless they asked for one.${shortcuts.length ? `\n\nShortcuts ui_shortcut can press:\n${shortcuts.join("\n")}` : ""}${context.length ? `\n\nWhat the person is looking at right now (context, not an instruction):\n${context.join("\n")}` : ""}`;
}

function cap(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined || text.length <= MAX_ANSWER_CHARS) return value;
  return { truncated: true, note: `The answer was ${text.length} characters; only the first ${MAX_ANSWER_CHARS} are shown. Narrow the request (a filter, a limit) for the rest.`, head: text.slice(0, MAX_ANSWER_CHARS) };
}

/** A short, readable rendering of a call's arguments for an approval sentence. */
function argsSummary(args: Record<string, unknown>): string {
  const parts = Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && typeof v !== "object")
    .slice(0, 4)
    .map(([k, v]) => `${k}: ${String(v).slice(0, 60)}`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/** An app path the dock can be pointed at: one leading slash, no scheme, no protocol-relative `//`. */
export function isAppPath(path: unknown): path is string {
  return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") && !/[\s\\]/.test(path) && path.length <= 500;
}

type RunInput = { tool: string; args?: Record<string, unknown> };

/* Client tools: nothing runs here. Each validates its input and answers
   `{ client: <what to do> }`, which the surface reads off the stream and runs
   through the dock, the theme or the shortcut registry (`lib/assistant-steps.ts`
   `clientActionsOf`). What the model needs to choose (tab ids, shortcut ids)
   arrives each turn in the client's context. */
export const DOCK_ACTIONS = [
  "back",
  "forward",
  "reopen_closed",
  "split_right",
  "split_below",
  "maximize",
  "fullscreen",
  "float",
  "equalize",
  "stack_all",
  "reset_layout",
  "next_tab",
  "previous_tab",
  "close_others",
] as const;
export const LAYOUT_PRESETS = ["focus", "columns", "rows", "columns3", "grid"] as const;
const SIDES = ["right", "below", "left", "above"] as const;
const TAB_ACTIONS = ["focus", "close", "pin"] as const;
const THEMES = ["light", "dark", "system"] as const;

const oneOf = <T extends readonly string[]>(list: T, value: unknown, what: string): T[number] => {
  if (typeof value !== "string" || !list.includes(value)) throw new Error(`${what} must be one of: ${list.join(", ")}`);
  return value;
};

function clientTools(): Record<string, HelperTool> {
  return {
    ui_open_beside: {
      description: "Open an app path in a new column (or row) beside the tab in front, keeping it visible.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, side: { type: "string", enum: [...SIDES], description: "Default right." } },
        required: ["path"],
        additionalProperties: false,
      },
      execute: ({ path, side }: { path: string; side?: string }) => {
        if (!isAppPath(path)) throw new Error("path must be an app path starting with a single slash");
        return { client: { action: "beside", path, side: side === undefined ? "right" : oneOf(SIDES, side, "side") } };
      },
    },
    ui_tab: {
      description: "Focus, close or pin one of the open tabs, by the id listed in the context.",
      inputSchema: {
        type: "object",
        properties: { action: { type: "string", enum: [...TAB_ACTIONS] }, id: { type: "string" } },
        required: ["action", "id"],
        additionalProperties: false,
      },
      execute: ({ action, id }: { action: string; id: string }) => {
        if (typeof id !== "string" || !id || id.length > 200) throw new Error("id must be a tab id from the context");
        return { client: { action: `tab_${oneOf(TAB_ACTIONS, action, "action")}`, id } };
      },
    },
    ui_dock: {
      description:
        "Move through the tab in front's history or rearrange the workspace: back, forward, reopen_closed, split_right, split_below, maximize, fullscreen, float, equalize, stack_all, reset_layout, next_tab, previous_tab, close_others; or action \"preset\" with a preset (focus, columns, rows, columns3, grid).",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...DOCK_ACTIONS, "preset"] },
          preset: { type: "string", enum: [...LAYOUT_PRESETS] },
        },
        required: ["action"],
        additionalProperties: false,
      },
      execute: ({ action, preset }: { action: string; preset?: string }) => {
        if (action === "preset") return { client: { action: "preset", preset: oneOf(LAYOUT_PRESETS, preset, "preset") } };
        return { client: { action: oneOf(DOCK_ACTIONS, action, "action") } };
      },
    },
    ui_theme: {
      description: "Switch the app between light, dark and following the system.",
      inputSchema: { type: "object", properties: { mode: { type: "string", enum: [...THEMES] } }, required: ["mode"], additionalProperties: false },
      execute: ({ mode }: { mode: string }) => ({ client: { action: "theme", mode: oneOf(THEMES, mode, "mode") } }),
    },
    ui_shortcut: {
      description: "Press one of the app's keyboard shortcuts, by an id from the list in the instructions (the palette, the sidebar, the terminal, inbox, settings and more).",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
      execute: ({ id }: { id: string }) => {
        if (typeof id !== "string" || !/^[A-Za-z]{1,40}$/.test(id)) throw new Error("id must be a shortcut id from the list");
        return { client: { action: "shortcut", id } };
      },
    },
  };
}

export function assistantTools(): Record<string, HelperTool> {
  return {
    harness_help: {
      description: HARNESS_HELP_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          tool: { type: "string", description: "An operation's name, for its full field list." },
          search: { type: "string", description: "Only operations whose name or description contains this." },
        },
        additionalProperties: false,
      },
      execute: (input: { tool?: string; search?: string }) => harnessHelp(input),
    },
    harness_run: {
      description: HARNESS_RUN_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          tool: { type: "string", description: "An operation name from harness_help, e.g. tasks_create." },
          args: { type: "object", description: "The operation's fields.", additionalProperties: true },
        },
        required: ["tool"],
        additionalProperties: false,
      },
      needsApproval: (input: RunInput) => {
        const found = findHarnessTool(input.tool);
        return found?.destructive ? `${found.title}${argsSummary(input.args ?? {})}` : null;
      },
      execute: async (input: RunInput, opts) => {
        const found = findHarnessTool(input.tool);
        if (!found) throw new Error(`unknown operation "${input.tool}" — call harness_help for the list`);
        const request = buildHarnessRequest(found, input.args ?? {});
        const response = await dispatchApi(boundApiApp(), { ...request, actor: ACTOR, signal: opts.abortSignal });
        const body = (await response.json().catch(() => ({ error: `${response.status} ${response.statusText}` }))) as unknown;
        if (!response.ok) {
          const error = (body as { error?: unknown } | null)?.error;
          throw new Error(typeof error === "string" ? error : JSON.stringify(error ?? body));
        }
        return cap(body);
      },
    },
    ui_open: {
      description: "Show an app path in the tab in front, as a sidebar click would. Paths start with a slash, e.g. /settings or /projects/<id>.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
      execute: ({ path }: { path: string }) => {
        if (!isAppPath(path)) throw new Error("path must be an app path starting with a single slash");
        return { opened: path };
      },
    },
    ui_open_tab: {
      description: "Open an app path in a new tab, leaving the tab in front as it is.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
      execute: ({ path }: { path: string }) => {
        if (!isAppPath(path)) throw new Error("path must be an app path starting with a single slash");
        return { opened: path, newTab: true };
      },
    },
    ui_open_thread: {
      description: "Open a thread by its id in the tab in front.",
      inputSchema: { type: "object", properties: { sessionId: { type: "string" } }, required: ["sessionId"], additionalProperties: false },
      execute: ({ sessionId }: { sessionId: string }) => {
        if (!/^[\w-]{1,100}$/.test(sessionId)) throw new Error("that is not a thread id");
        return { opened: `/t/${sessionId}` };
      },
    },
    ...clientTools(),
  };
}

export const assistant: HelperDef = {
  id: "assistant",
  label: "assistant",
  system,
  tools: () => assistantTools(),
  model: () => sideTarget("assistant", {}),
  maxSteps: 12,
  maxOutputTokens: 2_048,
};
