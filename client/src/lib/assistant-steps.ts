/* ── Reading an assistant turn ──
   The voice assistant answers as an AI SDK `UIMessage` (a helper turn), and
   its surface draws two things off it: the steps it took, in plain words, and
   the answer. Page tools (`page_run`) are named by the title the app registered
   them under (`lib/model-context.ts`), passed in as `titleOf`. Pure, so `assistant-steps.check.mjs` reads it without a browser. */
import { getToolName, isToolUIPart, type UIMessage } from "ai"

export type StepState = "running" | "done" | "failed" | "declined"

export interface AssistantStep {
  id: string
  label: string
  state: StepState
  /** Something the step made or opened, as a chip that links to it. */
  ref?: { label: string; path: string }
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

export function stepLabel(toolName: string, input: unknown, titleOf?: (tool: string) => string | undefined): string {
  const args = record(input) ?? {}
  switch (toolName) {
    case "harness_help":
      return typeof args.search === "string" && args.search ? `Looking up "${args.search}"` : "Looking up operations"
    case "harness_run":
      return typeof args.tool === "string" ? operationLabel(args.tool) : "Running an operation"
    case "page_help":
      return "Looking at what the app can do"
    case "page_run": {
      if (typeof args.tool !== "string") return "Using the app"
      return titleOf?.(args.tool) ?? `Running ${args.tool.replaceAll("_", " ")}`
    }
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

export function stepsOf(message: UIMessage | undefined, titleOf?: (tool: string) => string | undefined): AssistantStep[] {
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
    steps.push({ id: part.toolCallId, label: stepLabel(name, input, titleOf), state, ...(ref ? { ref } : {}) })
  }
  return steps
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
