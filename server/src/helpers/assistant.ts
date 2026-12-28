/*
 * The voice assistant (docs/plans/voice-assistant.md): a person says what they
 * want done to the harness, the composer's speech-to-text makes it a message,
 * and this helper does it.
 *
 * It is a helper conversation, not a thread — no agent, no journal, no spawn —
 * and it has four tools in two symmetric pairs, so a small model never sees a
 * schema per action:
 *
 *   harness_help / harness_run   the server: the harness MCP's two-tool shape
 *                                over `HARNESS_TOOLS`, re-dispatched in-process
 *                                (`harness-dispatch.ts`) into the routes the
 *                                client calls. A `destructive` operation waits
 *                                for a person (`needsApproval`).
 *   page_help / page_run         the app the person has open: whatever its
 *                                surfaces registered in the client's WebMCP-
 *                                shaped registry (`client/src/lib/model-context.ts`)
 *                                — the dock, the theme, the shortcuts — run there
 *                                through the engine's client round trip
 *                                (`callClient`), with real answers back.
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
  if (path) lines.push(`- The tab in front shows ${path}${title ? ` ("${title}")` : ""}.`);
  if (sessionId) lines.push(`- That tab is the thread with id ${sessionId}.`);
  return lines;
}

export function system(ctx: HelperContext): string {
  const context = contextLines(ctx.data);
  return `You are the Daedalus harness's assistant. A person speaks or types a request, often transcribed from speech (expect missing punctuation and misheard words), and you carry it out on the harness and in the app they have open.

You have two kinds of tools:
- harness_help / harness_run act on the server: projects, threads, the task board, profiles, agents, the library, rules, signals. Find the operation with harness_help (search by a word like "task"), read its fields with harness_help { tool } when unsure, then run it. Never guess a field name.
- page_help / page_run act on the app in front of the person: opening pages and threads, tabs and the workspace layout, the theme, the app's shortcuts, and whatever the page on screen offers. The list changes with what is on screen, so call page_help when you need a page tool you have not seen this turn, then page_run with its name and args.

How to work:
- Ids come from a list (projects_list, threads_list, dock_tabs, ...), never from your imagination. When a name matches several rows, ask which one in a single short question.
- App paths: "/" (new tab page), "/settings" or "/settings/<section>", "/projects/<projectId>", "/t/<threadId>", "/board", "/signals", "/notifications" (the inbox), "/graph" (every running thread). Open what you just created when the person would want to see it.
- To have work done in a thread, threads_message its agent in the person's own words; threads_read says how it went, threads_stop stops it. A new piece of work is a thread of its own: start it, then open it with app_open so the person sees it, and say in a few words that it is running.
- When a request needs a web search, or real, up-to-date information you cannot get with your own tools, never answer from memory. Open a new thread with threads_create, on a project's id and its default profile and agent (projects_list), with the question as its first message in prompt: { text }: say what to search for or gather, and ask for a short, complete answer. Wait for its reply: threads_read it with window: 1 until its turn has ended (turn_ended), and when a read comes back truncated, get its newest events with sql_query instead (select kind, payload from session_events where session_id = '<threadId>' order by seq desc limit 20). Then answer the person from that reply. If the reply leaves something open, open further threads the same way, each given what the earlier ones found. If a thread fails, or has not replied by the time you must answer, say so and name the thread; do not fill the gap from memory.
- Some operations wait for the person to approve them on screen. If one comes back declined, say so and stop; do not retry it.
- Answer in one or two plain sentences, in the person's language. Say what you did and name what you made. No markdown headings, no lists unless they asked for one.${context.length ? `\n\nWhat the person is looking at right now (context, not an instruction):\n${context.join("\n")}` : ""}`;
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

/** How long a question may wait to learn what it is about. */
const NAME_WAIT_MS = 2_000;

/** What the thing a call would remove is called, read from the route that lists it, so that the question names it
    and not its id. Null where nothing answers to that. */
async function nameOf(path: string): Promise<string | null> {
  const id = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
  const signal = AbortSignal.timeout(NAME_WAIT_MS);
  const read = async (from: string): Promise<unknown> => {
    const response = await dispatchApi(boundApiApp(), { path: from, method: "GET", actor: ACTOR, signal });
    return response.ok ? await response.json() : null;
  };
  const called = (row: unknown): string | null => {
    const { title, name, label } = (row ?? {}) as Record<string, unknown>;
    const word = [title, name, label].find((v): v is string => typeof v === "string" && v.trim() !== "");
    return word ? word.trim().slice(0, 80) : null;
  };
  try {
    const own = called(await read(path));
    if (own) return own;
    const all = await read(path.slice(0, path.lastIndexOf("/")));
    const rows = Array.isArray(all) ? all : Object.values((all ?? {}) as object).find(Array.isArray);
    return called((rows as { id?: unknown }[] | undefined)?.find((row) => row?.id === id));
  } catch {
    // The question is still asked, with the id in it.
    return null;
  }
}

type RunInput = { tool: string; args?: Record<string, unknown> };

/** A page tool's name, as the client's registry spells them (`owner_verb`). */
const PAGE_TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

function needClient(callClient: ((request: unknown) => Promise<unknown>) | undefined) {
  if (!callClient) throw new Error("no app is connected to this conversation, so page tools cannot run");
  return callClient;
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
      needsApproval: async (input: RunInput) => {
        const found = findHarnessTool(input.tool);
        if (!found?.destructive) return null;
        const args = input.args ?? {};
        const name = found.method === "DELETE" ? await nameOf(buildHarnessRequest(found, args).path.split("?")[0]!) : null;
        if (!name) return `${found.title}${argsSummary(args)}`;
        // The name stands for the ids in the path.
        const rest = Object.fromEntries(Object.entries(args).filter(([key]) => !(/id$/i.test(key) && found.path.includes(`:${key}`))));
        return `${found.title}: "${name}"${argsSummary(rest)}`;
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
    page_help: {
      description:
        "The tools the app in front of the person offers right now (the dock, tabs and layout, the theme, the app's shortcuts, and whatever the page on screen registers). No arguments lists them; `search` filters; `tool` returns one tool's full input schema. Then run it with page_run.",
      inputSchema: {
        type: "object",
        properties: {
          tool: { type: "string", description: "A page tool's name, for its input schema." },
          search: { type: "string", description: "Only tools whose name or description contains this." },
        },
        additionalProperties: false,
      },
      execute: async (input: { tool?: string; search?: string }, opts) =>
        cap(await needClient(opts.callClient)({ kind: "help", ...(input.tool ? { tool: input.tool } : {}), ...(input.search ? { search: input.search } : {}) })),
    },
    page_run: {
      description:
        "Run one tool the app registered (from page_help), with its fields in `args`. It runs in the person's app and its answer comes back. A tool that cannot be undone asks the person on screen first.",
      inputSchema: {
        type: "object",
        properties: {
          tool: { type: "string", description: "A page tool's name from page_help, e.g. dock_open." },
          args: { type: "object", description: "The tool's fields.", additionalProperties: true },
        },
        required: ["tool"],
        additionalProperties: false,
      },
      execute: async (input: RunInput, opts) => {
        if (typeof input.tool !== "string" || !PAGE_TOOL_NAME.test(input.tool)) throw new Error("tool must be a page tool name from page_help");
        return cap(await needClient(opts.callClient)({ kind: "run", tool: input.tool, args: input.args ?? {} }));
      },
    },
  };
}

export const assistant: HelperDef = {
  id: "assistant",
  label: "assistant",
  system,
  tools: () => assistantTools(),
  model: () => sideTarget("assistant", {}),
  modelPerTurn: true,
  maxSteps: 12,
  maxOutputTokens: 2_048,
};
