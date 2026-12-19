/* ── The plan server's tools ── `plan_get`, `plan_set`, `plan_step` and
   `plan_note`, the four tools of the harness's `plan` MCP server
   (`builtin:plan`): a thread's plan and todos, kept on a task of the board.

   `plan_set` needs nothing here — its input is a `todos` list, which the
   checklist reader already draws as one. The other three would read as "Plan ·
   Plan Step" over a JSON object, so this names what they did. Like every other
   reader here it answers a question (`extract*`) and never matches a vendor
   string in a component. */
import type { PlanItem as AcpPlan, ThreadItem, ToolItem } from "../store"
import { asRecord, str } from "./helpers"
import { extractMcpCall } from "./mcp"
import { toolOutputText } from "./output"
import type { TodoEntry } from "./todos"

export type PlanTool = "plan_get" | "plan_set" | "plan_step" | "plan_note"

export interface PlanBoardCall {
  tool: PlanTool
  args: Record<string, unknown>
}

const PLAN_TOOLS = new Set<string>(["plan_get", "plan_set", "plan_step", "plan_note"])

type PlanItem = Pick<ToolItem, "title" | "meta" | "rawInput"> & { rawOutput?: unknown }

/** A call into the `plan` server, or null. The server is checked too, so some
    other MCP server's `plan_step` is not mistaken for ours. */
export function extractPlanBoardCall(item: PlanItem): PlanBoardCall | null {
  const call = extractMcpCall(item)
  if (!call || call.server !== "plan" || !PLAN_TOOLS.has(call.tool)) return null
  return { tool: call.tool as PlanTool, args: asRecord(call.arguments) ?? {} }
}


/** The status word a step call's row title opens with. */
const STEP_WORD: Record<string, string> = { pending: "Reopen", in_progress: "Start", completed: "Finish" }

/** The row's title and caption for a plan call. */
export function planBoardHeading(call: PlanBoardCall): { title: string; detail?: string } {
  switch (call.tool) {
    case "plan_get":
      return { title: "Read the plan" }
    case "plan_set": {
      const todos = Array.isArray(call.args.todos) ? call.args.todos.length : 0
      return { title: "Write the plan", detail: todos ? `${todos} ${todos === 1 ? "todo" : "todos"}` : undefined }
    }
    case "plan_step":
      return planStepHeading(call, null)
    case "plan_note": {
      const body = str(call.args.body)
      return { title: "Comment on the plan", detail: body ? body.split("\n")[0].slice(0, 120) : undefined }
    }
  }
}

/**
 * The plan as the server last said it, read off a plan call's own answer — every
 * one of the four carries the whole plan (`{applied, plan: {todos}}`, or
 * `{todos}` for `plan_get`). That is the checklist to draw: a `plan_step` moves
 * one item and its input names a position or an id, never the list, so the
 * input alone cannot say how far the plan has got. Null while the call is
 * running, when it was refused (`applied: false` is still a plan, and is read),
 * or when the runtime's answer is not the JSON the server sent.
 */
export function planBoardTodos(item: ToolItem): TodoEntry[] | null {
  const output = toolOutputText(item).text
  if (!output) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return null
  }
  const answer = asRecord(parsed)
  const todos = asRecord(answer?.plan)?.todos ?? answer?.todos
  if (!Array.isArray(todos)) return null
  const entries: TodoEntry[] = []
  for (const todo of todos) {
    const record = asRecord(todo)
    const content = str(record?.text)
    const status = str(record?.status)
    if (!content || (status !== "pending" && status !== "in_progress" && status !== "completed")) continue
    entries.push({ content, key: str(record?.id) ?? content, status })
  }
  return entries.length > 0 ? entries : null
}

/** Whether the server refused a write as stale (`{applied: false, plan}`): the
    answer carries the plan it was refused against, and nothing was written. */
export function planWriteRefused(item: Pick<ToolItem, "rawOutput" | "content">): boolean {
  const output = toolOutputText(item as ToolItem).text
  if (!output) return false
  try {
    return asRecord(JSON.parse(output))?.applied === false
  } catch {
    return false
  }
}

/**
 * The one-line row for `plan_step`: which todo moved and how — "Finish fix it",
 * with the note as the caption. The todo's text is not in the call's input (it
 * names an id or a position), so it is resolved from the answer's plan when the
 * caller hands one over; without it the position or the id is the label.
 */
export function planStepHeading(
  call: PlanBoardCall,
  todos: TodoEntry[] | null,
): { title: string; detail?: string } {
  const word = STEP_WORD[str(call.args.status) ?? ""] ?? "Update"
  const id = str(call.args.id)
  const index = typeof call.args.index === "number" ? call.args.index : null
  const text = (id ? todos?.find((t) => t.key === id)?.content : index !== null ? todos?.[index - 1]?.content : undefined) ?? null
  const target = text ? (text.length > 60 ? `${text.slice(0, 60)}…` : text) : index !== null ? `todo ${index}` : "a todo"
  const note = str(call.args.note)
  return { title: `${word} ${target}`, detail: note ? note.split("\n")[0].slice(0, 120) : undefined }
}

/** The plan's `rev` as the newest plan-server answer in the transcript carried
    it, or null when the transcript has no answered plan call. A refused write
    (`applied: false`) carries the current plan and counts. */
export function latestPlanRev(items: readonly ThreadItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind !== "tool" || item.parentId || !extractPlanBoardCall(item)) continue
    const output = toolOutputText(item).text
    if (!output) continue
    try {
      const parsed = asRecord(JSON.parse(output))
      const plan = asRecord(parsed?.plan)
      const rev = str(plan?.rev)
      if (rev) return rev
    } catch {
      /* not the server's JSON — keep looking */
    }
  }
  return null
}

/** Whether the transcript's own rows already end on this plan: the newest plan
    answer carries its rev, or an ACP `plan` update holds the same list. Used by
    the transcript to decide whether a board plan step has anything new to say. */
export function planAlreadyShown(items: readonly ThreadItem[], plan: { rev: string; todos: { text: string; status: string }[] }): boolean {
  if (latestPlanRev(items) === plan.rev) return true
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind !== "plan" || item.parentId || item.entries.length === 0) continue
    const entries: AcpPlan["entries"] = item.entries
    return (
      entries.length === plan.todos.length &&
      entries.every((entry, n) => entry.content === plan.todos[n]!.text && entry.status === plan.todos[n]!.status)
    )
  }
  return false
}
