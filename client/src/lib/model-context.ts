/* ── The app's tools, for agents (WebMCP-shaped) ──
   Each surface registers the tools it can answer while it is mounted, where its
   logic already lives: the dock its tabs and layout, the theme its mode, the
   shortcut registry its chords. An agent sees one small, changing list and one
   way to call into it, instead of a tool per action spelled on the server.

   The shape is the W3C WebMCP draft's (`document.modelContext`:
   `registerTool({ name, description, inputSchema, execute }, { signal })`,
   `getTools()`, `executeTool()`, a `toolchange` event), so a surface written
   against this registry is a WebMCP tool already. Today's caller is the voice
   assistant's `page_help`/`page_run` (docs/plans/voice-assistant.md "WebMCP");
   mirroring into the browser's own `document.modelContext` is a later step
   behind a setting, and nothing here depends on the browser having it.

   Two registrations under one name stack rather than throw (WebMCP throws):
   a surface mounted twice, or remounted before its last copy unmounted, must
   not lose its tool, so the newest wins and unmounting it restores the one
   beneath. */
import * as React from "react"

export interface ModelToolAnnotations {
  /** Reads and changes nothing. */
  readOnlyHint?: boolean
  /** Cannot be undone: the caller asks a person first. */
  destructiveHint?: boolean
}

export interface ModelTool {
  /** `owner_verb`, unique across the app: `dock_open`, `theme_set`. */
  name: string
  /** What the step timeline says while it runs ("Opening a page"). */
  title: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: ModelToolAnnotations
  /** Its answer goes back to the model as JSON. A throw is the tool's answer, not a crash. */
  execute: (args: Record<string, unknown>) => unknown | Promise<unknown>
}

export type ModelToolInfo = Omit<ModelTool, "execute">

const stacks = new Map<string, ModelTool[]>()
const changes = new EventTarget()
let version = 0

const emit = () => {
  version += 1
  changes.dispatchEvent(new Event("toolchange"))
}

/** Register a tool until `signal` aborts. */
export function registerTool(tool: ModelTool, options: { signal: AbortSignal }): void {
  if (options.signal.aborted) return
  const stack = stacks.get(tool.name) ?? []
  stack.push(tool)
  stacks.set(tool.name, stack)
  emit()
  options.signal.addEventListener(
    "abort",
    () => {
      const current = stacks.get(tool.name)
      if (!current) return
      const at = current.lastIndexOf(tool)
      if (at !== -1) current.splice(at, 1)
      if (current.length === 0) stacks.delete(tool.name)
      emit()
    },
    { once: true },
  )
}

/** The tools registered now, by name, without their functions. */
export function getTools(): ModelToolInfo[] {
  return [...stacks.values()].map((stack) => {
    const { execute: _execute, ...info } = stack[stack.length - 1]!
    return info
  })
}

export function getTool(name: string): ModelToolInfo | undefined {
  const tool = stacks.get(name)?.at(-1)
  if (!tool) return undefined
  const { execute: _execute, ...info } = tool
  return info
}

/** Run a registered tool. Throws when there is none by that name or `args` is not an object. */
export async function executeTool(name: string, args: unknown = {}): Promise<unknown> {
  const tool = stacks.get(name)?.at(-1)
  if (!tool) throw new Error(`no tool named "${name}" is registered here; call page_help for the list`)
  if (args === null || typeof args !== "object" || Array.isArray(args)) throw new Error("args must be an object")
  return await tool.execute(args as Record<string, unknown>)
}

/** `page_help`'s answer: one tool's full entry, or the list (names, titles, descriptions). */
export function describeTools(input: { tool?: string; search?: string }): unknown {
  if (input.tool) {
    const found = getTool(input.tool)
    if (!found) throw new Error(`no tool named "${input.tool}" is registered here`)
    return found
  }
  const needle = input.search?.toLowerCase()
  const tools = getTools()
    .filter((t) => !needle || t.name.toLowerCase().includes(needle) || t.description.toLowerCase().includes(needle))
    .map((t) => ({ name: t.name, description: t.description, ...(t.annotations ? { annotations: t.annotations } : {}) }))
  return { count: tools.length, tools }
}

export function onToolChange(listener: () => void): () => void {
  changes.addEventListener("toolchange", listener)
  return () => changes.removeEventListener("toolchange", listener)
}

/** Re-renders on every registration change; answers a counter, not the list. */
export const useToolsVersion = (): number => React.useSyncExternalStore(onToolChange, () => version)

/**
 * Register a tool for the life of the calling component. The tool's shape is
 * read once per `deps` change; its `execute` is read through a ref, so it always
 * sees the latest render without re-registering on every one.
 */
export function useModelTool(tool: ModelTool, deps: React.DependencyList = []): void {
  const ref = React.useRef(tool)
  ref.current = tool
  React.useEffect(() => {
    const controller = new AbortController()
    const { execute: _execute, ...shape } = ref.current
    registerTool({ ...shape, execute: (args) => ref.current.execute(args) }, { signal: controller.signal })
    return () => controller.abort()
    // The shape is deliberately keyed on the caller's deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool.name, ...deps])
}

/* Small validators for a tool's own arguments: the model may send anything. */
export function oneOf<T extends readonly string[]>(list: T, value: unknown, what: string): T[number] {
  if (typeof value !== "string" || !list.includes(value)) throw new Error(`${what} must be one of: ${list.join(", ")}`)
  return value
}

/** An app path a tab can be pointed at: one leading slash, no scheme, no `//`. */
export function appPath(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || /[\s\\]/.test(value) || value.length > 500) {
    throw new Error("path must be an app path starting with a single slash, e.g. /settings or /t/<threadId>")
  }
  return value
}
