/* ── Reading an assistant turn ──
   The voice assistant answers as an AI SDK `UIMessage` (a helper turn), and
   its surface draws three things off it: the steps it took, in plain words;
   the places it asked to open (`ui_*` tools, run by the dock); and the
   answer. Pure, so `assistant-steps.check.mjs` reads it without a browser. */
import { getToolName, isToolUIPart, type UIMessage } from "ai"

export type StepState = "running" | "done" | "failed" | "declined"

export interface AssistantStep {
  id: string
  label: string
  state: StepState
  /** Something the step made or opened, as a chip that links to it. */
  ref?: { label: string; path: string }
}

export interface AssistantNavigation {
  id: string
  path: string
  newTab: boolean
}

/* The catalog's operations are `group_verb` (`tasks_create`). Said as a
   person would, in the progressive while it runs. */
const VERBS: Record<string, string> = {
  list: "Listing",
  get: "Reading",
  read: "Reading",
  create: "Creating",
  update: "Updating",
  delete: "Deleting",
  remove: "Removing",
  add: "Adding",
  start: "Starting",
  complete: "Completing",
  reorder: "Reordering",
  comment: "Commenting on",
  link: "Linking",
  publish: "Publishing",
  cancel: "Cancelling",
  search: "Searching",
  status: "Checking",
  config: "Configuring",
  duplicate: "Duplicating",
  install: "Installing",
  query: "Querying",
  schema: "Reading",
  answer: "Answering",
}

export function operationLabel(operation: string): string {
  const words = operation.split("_").filter(Boolean)
  if (words.length === 0) return "Running an operation"
  const last = words[words.length - 1]!
  const verb = VERBS[last]
  const subject = (verb ? words.slice(0, -1) : words).join(" ").replace(/\bmcp\b/, "MCP")
  return verb ? `${verb} ${subject || "the harness"}` : `Running ${words.join(" ")}`
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null

export function stepLabel(toolName: string, input: unknown): string {
  const args = record(input) ?? {}
  switch (toolName) {
    case "harness_help":
      return typeof args.search === "string" && args.search ? `Looking up "${args.search}"` : "Looking up operations"
    case "harness_run":
      return typeof args.tool === "string" ? operationLabel(args.tool) : "Running an operation"
    case "ui_open":
    case "ui_open_tab":
      return typeof args.path === "string" ? `Opening ${args.path}` : "Opening a page"
    case "ui_open_thread":
      return "Opening the thread"
    case "ui_open_beside":
      return typeof args.path === "string" ? `Opening ${args.path} beside` : "Opening a page beside"
    case "ui_tab":
      return args.action === "close" ? "Closing a tab" : args.action === "pin" ? "Pinning a tab" : "Switching tabs"
    case "ui_dock":
      return args.action === "preset" && typeof args.preset === "string"
        ? `Arranging as ${args.preset}`
        : typeof args.action === "string"
          ? `${args.action.charAt(0).toUpperCase()}${args.action.slice(1).replaceAll("_", " ")}`
          : "Arranging the workspace"
    case "ui_theme":
      return typeof args.mode === "string" ? `Switching to ${args.mode}` : "Switching the theme"
    case "ui_shortcut":
      return typeof args.id === "string" ? `Pressing ${args.id}` : "Pressing a shortcut"
    default:
      return `Running ${toolName}`
  }
}

/** A created or touched project or thread, as a chip. Other kinds have no
    place of their own to link to, so they get none rather than a guess. */
function refOf(operation: unknown, output: unknown): AssistantStep["ref"] {
  if (typeof operation !== "string") return undefined
  const out = record(output)
  if (!out) return undefined
  const group = operation.split("_")[0]
  const row = record(out.project) ?? record(out.session) ?? out
  const id = typeof row.id === "string" ? row.id : null
  const label = [row.name, row.title, row.key].find((v): v is string => typeof v === "string" && v.length > 0)
  if (!id || !label) return undefined
  if (group === "projects") return { label, path: `/projects/${encodeURIComponent(id)}` }
  if (group === "threads") return { label, path: `/t/${encodeURIComponent(id)}` }
  return undefined
}

export function stepsOf(message: UIMessage | undefined): AssistantStep[] {
  if (!message || message.role !== "assistant") return []
  const steps: AssistantStep[] = []
  for (const part of message.parts) {
    if (!isToolUIPart(part)) continue
    const name = getToolName(part)
    const input = part.input
    let state: StepState = "running"
    let ref: AssistantStep["ref"]
    if (part.state === "output-error") state = "failed"
    else if (part.state === "output-available") {
      const output = record(part.output)
      state = output?.declined === true ? "declined" : "done"
      if (state === "done" && name === "harness_run") ref = refOf(record(input)?.tool, part.output)
    }
    steps.push({ id: part.toolCallId, label: stepLabel(name, input), state, ...(ref ? { ref } : {}) })
  }
  return steps
}

/** The places this turn asked to open, once their tool has answered. */
export function navigationsOf(message: UIMessage | undefined): AssistantNavigation[] {
  if (!message || message.role !== "assistant") return []
  const out: AssistantNavigation[] = []
  for (const part of message.parts) {
    if (!isToolUIPart(part) || part.state !== "output-available") continue
    const name = getToolName(part)
    if (name !== "ui_open" && name !== "ui_open_tab" && name !== "ui_open_thread") continue
    const opened = record(part.output)?.opened
    if (typeof opened !== "string" || !opened.startsWith("/") || opened.startsWith("//")) continue
    out.push({ id: part.toolCallId, path: opened, newTab: name === "ui_open_tab" })
  }
  return out
}

/** Something a client tool asked the app to do (`server/src/helpers/assistant.ts` `clientTools`). */
export type ClientAction =
  | { action: "beside"; path: string; side: "right" | "below" | "left" | "above" }
  | { action: "tab_focus" | "tab_close" | "tab_pin"; id: string }
  | { action: "preset"; preset: "focus" | "columns" | "rows" | "columns3" | "grid" }
  | { action: "theme"; mode: "light" | "dark" | "system" }
  | { action: "shortcut"; id: string }
  | {
      action:
        | "back"
        | "forward"
        | "reopen_closed"
        | "split_right"
        | "split_below"
        | "maximize"
        | "fullscreen"
        | "float"
        | "equalize"
        | "stack_all"
        | "reset_layout"
        | "next_tab"
        | "previous_tab"
        | "close_others"
    }

/** The client actions this turn's tools answered with, in order, each once by call id. */
export function clientActionsOf(message: UIMessage | undefined): Array<{ id: string; act: ClientAction }> {
  if (!message || message.role !== "assistant") return []
  const out: Array<{ id: string; act: ClientAction }> = []
  for (const part of message.parts) {
    if (!isToolUIPart(part) || part.state !== "output-available") continue
    const act = record(record(part.output)?.client)
    if (!act || typeof act.action !== "string") continue
    if (act.action === "beside" && (typeof act.path !== "string" || !act.path.startsWith("/") || act.path.startsWith("//"))) continue
    out.push({ id: part.toolCallId, act: act as unknown as ClientAction })
  }
  return out
}

export function answerOf(message: UIMessage | undefined): string {
  if (!message || message.role !== "assistant") return ""
  return message.parts
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("")
    .trim()
}

export function userTextOf(message: UIMessage | undefined): string {
  if (!message || message.role !== "user") return ""
  return message.parts
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join(" ")
    .trim()
}
