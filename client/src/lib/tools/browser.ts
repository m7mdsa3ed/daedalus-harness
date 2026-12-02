/* ── The project browser's tools ── calls into the server named `browser`,
   which is `builtin:browser`: Google's chrome-devtools-mcp driving the
   project's Chrome through the `/cdp` relay (docs/plans/browser-devtools.md).
   Matched on the *leaf* name, like every other web reader here, and on the
   server too: `click` and `take_snapshot` are words any server may use, so a
   call that does not come from a server named `browser` is not ours.

   chrome-devtools-mcp answers text: a first line saying what happened
   (`Successfully clicked on the element`), and for page-changing tools a
   `## Pages` list, `<n>: <title> (<url>)` per page with `[selected]` on the
   current one. A snapshot is `## Latest page snapshot` then one node per line
   as `uid=<id> role "name" …`. A screenshot adds an image block.

   The harness's earlier tools (`tabs`, `navigate`, `snapshot`, `act`, …, with
   `tab <id>: <url> — <title>` and `[uid] role "name"` lines) are still read:
   a journal keeps the shape it was written in. */
import type { ToolItem } from "../store"
import { asRecord, str } from "./helpers"
import { extractMcpCall, mcpAnswer, mcpServerKey } from "./mcp"
import { bareIdentity } from "./naming"
import { toolOutputText } from "./output"
import { displayUrl } from "./web"

/** chrome-devtools-mcp 1.14's tools. */
export const DEVTOOLS_TOOLS = [
  "click",
  "close_page",
  "drag",
  "emulate",
  "evaluate_script",
  "fill",
  "fill_form",
  "get_console_message",
  "get_css_styles",
  "get_network_request",
  "handle_dialog",
  "hover",
  "lighthouse_audit",
  "list_console_messages",
  "list_network_requests",
  "list_pages",
  "navigate_page",
  "new_page",
  "performance_analyze_insight",
  "performance_start_trace",
  "performance_stop_trace",
  "press_key",
  "resize_page",
  "screencast_start",
  "screencast_stop",
  "select_page",
  "set_logpoints",
  "take_heapsnapshot",
  "take_screenshot",
  "take_snapshot",
  "type_text",
  "upload_file",
  "wait_for",
] as const

/** The harness's own tools before the swap, read for old journals only. */
const LEGACY_TOOLS = ["tabs", "navigate", "snapshot", "act", "screenshot", "evaluate", "logs", "viewport"] as const

export const BROWSER_TOOLS = [...DEVTOOLS_TOOLS, ...LEGACY_TOOLS] as const
export type BrowserTool = (typeof BROWSER_TOOLS)[number]

const LEAVES = new Set<string>(BROWSER_TOOLS)
const SERVER = "browser"

/** Where the page was when the tool answered. */
export interface BrowserPage {
  /** chrome-devtools-mcp's page number, or the legacy tab id. */
  tabId: string
  url: string
  title: string
}

export interface BrowserCall {
  tool: BrowserTool
  args: Record<string, unknown>
  /** The answer's text, image blocks left out. */
  text: string
  /** The answer's first line: `Successfully clicked on the element`, an error. */
  head: string | null
  /** The selected page after the call, when the answer listed pages. */
  page: BrowserPage | null
  /** The snapshot's node lines, indentation kept. Empty when it carried none. */
  snapshot: string[]
  image: { data: string; mimeType: string } | null
  failed: boolean
}

type BrowserItem = Pick<ToolItem, "title" | "meta" | "name" | "rawInput" | "content" | "status"> & {
  rawOutput?: unknown
}

/** A call into the browser server, or null for anything else. */
export function extractBrowserCall(item: BrowserItem): BrowserCall | null {
  const leaf = bareIdentity(item)
  if (leaf === null || !LEAVES.has(leaf)) return null
  const call = extractMcpCall(item)
  if (!call || mcpServerKey(call.server) !== SERVER) return null
  const answer = mcpAnswer(call, item.rawOutput)
  const text = (answer.text.trim() ? answer.text : contentText(item)).replace(/^\[image\]\s*/, "")
  const lines = text.split("\n")
  const page = selectedPage(lines)
  const head = lines.find((line) => line.trim() && !line.startsWith("#") && !NODE_RE.test(line) && !LEGACY_PAGE_RE.test(line.trim())) ?? null
  return {
    tool: leaf as BrowserTool,
    args: asRecord(call.arguments) ?? asRecord(item.rawInput) ?? {},
    text,
    head: head?.trim() ?? null,
    page,
    snapshot: lines.filter((line) => NODE_RE.test(line)),
    image: imageOf(item, call.result ?? item.rawOutput),
    failed: answer.failed || item.status === "failed",
  }
}

/** `2: Example Domain (https://example.com/) [selected]` in a `## Pages` list. */
const PAGE_LINE_RE = /^(\d+): (.*) \((\S+)\)( \[selected\])?$/
/** The legacy `tab t3: https://example.com/ — Example Domain`. */
const LEGACY_PAGE_RE = /^tab (\S+): (\S+)(?: — (.*))?$/

function selectedPage(lines: string[]): BrowserPage | null {
  let only: BrowserPage | null = null
  let count = 0
  for (const raw of lines) {
    const line = raw.trim()
    const match = PAGE_LINE_RE.exec(line)
    if (match) {
      const page = { tabId: match[1], title: match[2].trim(), url: match[3] }
      if (match[4]) return page
      only = page
      count++
      continue
    }
    const legacy = LEGACY_PAGE_RE.exec(line)
    if (legacy) return { tabId: legacy[1], url: legacy[2], title: (legacy[3] ?? "").trim() }
  }
  return count === 1 ? only : null
}

/** A snapshot node: `  uid=1_2 button "Go"`, or the legacy `  [3_12] button "Sign in"`. */
const NODE_RE = /^\s*(?:uid=(\S+)|\[([^\]\s]+)\])\s+(\S+)(?:\s+("(?:[^"\\]|\\.)*"))?/

function contentText(item: BrowserItem): string {
  const text = item.content
    .map((block) => (block.type === "content" && block.content.type === "text" ? block.content.text : ""))
    .filter(Boolean)
    .join("\n")
  return text || toolOutputText(item as ToolItem, 60_000).text
}

/* The image the call already carries: an ACP content block where the adapter
   put the MCP result's blocks, else the MCP envelope itself. */
function imageOf(item: BrowserItem, result: unknown): { data: string; mimeType: string } | null {
  for (const block of item.content) {
    if (block.type === "content" && block.content.type === "image")
      return { data: block.content.data, mimeType: block.content.mimeType }
  }
  const envelope = asRecord(result)
  const blocks = Array.isArray(result) ? result : Array.isArray(envelope?.content) ? envelope.content : []
  for (const entry of blocks as unknown[]) {
    const block = asRecord(entry)
    const data = str(block?.data)
    const mimeType = str(block?.mimeType) ?? str(block?.mime_type)
    if (block?.type === "image" && data && mimeType) return { data, mimeType }
  }
  return null
}

/** One node line as a reader names the element: `button "Sign in"`. */
export function browserNodeLabel(line: string): { uid: string; label: string } | null {
  const match = NODE_RE.exec(line)
  if (!match) return null
  let name = ""
  if (match[4]) {
    try {
      name = JSON.parse(match[4]) as string
    } catch {
      name = match[4].slice(1, -1)
    }
  }
  return { uid: match[1] ?? match[2], label: name ? `${match[3]} "${clip(name, 40)}"` : match[3] }
}

/**
 * The element a uid named, read off the snapshot that issued it: the newest
 * earlier call whose snapshot holds it — never the acting call's own answer,
 * which is the page *after* the act.
 */
export function browserElementName(items: readonly unknown[], before: string, uid: string): string | null {
  const at = items.findIndex((entry) => asRecord(entry)?.id === before)
  for (let i = (at === -1 ? items.length : at) - 1; i >= 0; i--) {
    const entry = items[i] as Partial<ToolItem> | undefined
    if (entry?.kind !== "tool") continue
    const call = extractBrowserCall(entry as ToolItem)
    const line = call?.snapshot.find((node) => browserNodeLabel(node)?.uid === uid)
    if (line) return browserNodeLabel(line)?.label ?? null
  }
  return null
}

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max)}…` : value)

/** Tools drawn as one line: verb, element, where the page ended up. */
export function isBrowserAction(call: BrowserCall): boolean {
  return ACTIONS.has(call.tool)
}
const ACTIONS = new Set<string>(["click", "drag", "fill", "fill_form", "hover", "press_key", "type_text", "upload_file", "handle_dialog", "navigate_page", "new_page", "act", "navigate"])

const LEGACY_ACT_VERBS: Record<string, string> = {
  click: "Click",
  dblclick: "Double-click",
  hover: "Hover",
  fill: "Fill",
  type: "Type into",
  press: "Press",
  select: "Select in",
  scroll: "Scroll",
  drag: "Drag",
  dialog: "Answer the dialog",
}

/** The verb an action row leads with. */
export function browserVerb(call: BrowserCall): string {
  const { args } = call
  switch (call.tool) {
    case "click":
      return args.dblClick === true ? "Double-click" : "Click"
    case "drag":
      return "Drag"
    case "fill":
      return "Fill"
    case "fill_form":
      return "Fill a form"
    case "hover":
      return "Hover"
    case "press_key":
      return "Press"
    case "type_text":
      return "Type"
    case "upload_file":
      return "Upload to"
    case "handle_dialog":
      return str(args.action) === "dismiss" ? "Dismiss the dialog" : "Accept the dialog"
    case "new_page":
      return "Open a tab"
    case "navigate_page": {
      const type = str(args.type)
      if (type === "back") return "Go back"
      if (type === "forward") return "Go forward"
      if (type === "reload") return "Reload"
      return "Open"
    }
    case "act":
      return LEGACY_ACT_VERBS[str(args.action) ?? ""] ?? "Act on"
    case "navigate": {
      const action = str(args.action)
      if (action === "back") return "Go back"
      if (action === "forward") return "Go forward"
      if (action === "reload") return "Reload"
      return "Open"
    }
    default:
      return call.tool
  }
}

/** The element uid an action names, when it names one. */
export function browserTargetUid(call: BrowserCall): string | null {
  return str(call.args.uid) ?? str(call.args.from_uid)
}

/** What a fill, type, key press or upload put in, as the row quotes it. */
export function browserInput(call: BrowserCall): string | null {
  const { args } = call
  switch (call.tool) {
    case "fill":
      return str(args.value) === null ? null : `"${clip(str(args.value)!, 40)}"`
    case "type_text":
      return str(args.text) === null ? null : `"${clip(str(args.text)!, 40)}"`
    case "press_key":
      return str(args.key)
    case "fill_form":
      return Array.isArray(args.elements) ? `${args.elements.length} ${args.elements.length === 1 ? "field" : "fields"}` : null
    case "upload_file":
      return Array.isArray(args.filePaths) ? args.filePaths.map(String).join(", ") : null
    case "act": {
      const action = str(args.action)
      if (action === "press") return str(args.key)
      if (action === "fill" || action === "type") return str(args.text) === null ? null : `"${clip(str(args.text)!, 40)}"`
      if (action === "select" && Array.isArray(args.values)) return args.values.join(", ")
      return null
    }
    default:
      return null
  }
}

/** The row's title and caption, read off the input alone so a running call
    already says what it is doing. */
export function browserHeading(call: BrowserCall): { title: string; detail?: string } {
  const { args } = call
  const uid = browserTargetUid(call)
  const url = str(args.url)
  switch (call.tool) {
    case "list_pages":
      return { title: "List browser tabs" }
    case "select_page":
      return { title: "Switch browser tab", detail: args.pageId === undefined ? undefined : `#${String(args.pageId)}` }
    case "close_page":
      return { title: "Close a browser tab", detail: args.pageId === undefined ? undefined : `#${String(args.pageId)}` }
    case "new_page":
      return { title: "Open a browser tab", detail: url ? displayUrl(url) : undefined }
    case "navigate_page":
    case "navigate":
      return url ? { title: "Open", detail: displayUrl(url) } : { title: browserVerb(call) }
    case "take_snapshot":
    case "snapshot":
      return { title: "Read the page" }
    case "take_screenshot":
    case "screenshot":
      return { title: uid ? "Screenshot an element" : "Screenshot the page", detail: uid ? `[${uid}]` : undefined }
    case "evaluate_script":
    case "evaluate": {
      const code = str(args.function)?.trim().split("\n")[0]
      return { title: "Run JavaScript in the page", detail: code ? clip(code, 48) : undefined }
    }
    case "wait_for": {
      const text = Array.isArray(args.text) ? args.text.map(String).join(" | ") : str(args.text)
      return { title: "Wait for", detail: text ? `"${clip(text, 40)}"` : uid ? `[${uid}]` : undefined }
    }
    case "list_console_messages":
      return { title: "Read the console" }
    case "get_console_message":
      return { title: "Read a console message", detail: args.msgid === undefined ? undefined : `#${String(args.msgid)}` }
    case "list_network_requests":
      return { title: "Read the network log" }
    case "get_network_request":
      return { title: "Read a network request", detail: args.reqid === undefined ? undefined : `#${String(args.reqid)}` }
    case "get_css_styles":
      return { title: "Read an element's styles", detail: uid ? `[${uid}]` : undefined }
    case "emulate":
      return { title: "Emulate a device", detail: str(args.viewport) ?? str(args.networkConditions) ?? undefined }
    case "resize_page":
      return {
        title: "Resize the page",
        detail: typeof args.width === "number" && typeof args.height === "number" ? `${args.width}×${args.height}` : undefined,
      }
    case "performance_start_trace":
      return { title: "Start a performance trace" }
    case "performance_stop_trace":
      return { title: "Stop the performance trace" }
    case "performance_analyze_insight":
      return { title: "Analyze a performance insight", detail: str(args.insightName) ?? undefined }
    case "lighthouse_audit":
      return { title: "Run a Lighthouse audit", detail: str(args.mode) ?? undefined }
    case "take_heapsnapshot":
      return { title: "Take a heap snapshot" }
    case "screencast_start":
      return { title: "Start recording the page" }
    case "screencast_stop":
      return { title: "Stop recording the page" }
    case "set_logpoints":
      return { title: "Set logpoints" }
    case "logs": {
      const request = typeof args.request === "number" ? args.request : null
      if (request !== null) return { title: "Read a network request", detail: `#${request}` }
      return { title: str(args.kind) === "network" ? "Read the network log" : "Read the console" }
    }
    case "viewport":
      return { title: args.reset === true ? "Reset the viewport" : "Set the viewport" }
    case "tabs": {
      const action = str(args.action) ?? "list"
      const title =
        action === "new" ? "Open a browser tab" : action === "select" ? "Switch browser tab" : action === "close" ? "Close a browser tab" : "List browser tabs"
      return { title, detail: url ? displayUrl(url) : undefined }
    }
    default: {
      const input = browserInput(call)
      const detail = [uid ? `[${uid}]` : null, input].filter(Boolean).join(" ")
      return { title: browserVerb(call), detail: detail || undefined }
    }
  }
}

/** The closed row's one line: where the page ended up, how much the snapshot
    held — never the first line of a snapshot dump. */
export function browserSummary(call: BrowserCall): string | null {
  if (call.failed) return "error"
  if (call.tool === "take_screenshot" || call.tool === "screenshot") return call.image ? "image" : null
  if (call.tool === "take_snapshot" || call.tool === "snapshot") {
    const n = call.snapshot.length
    return n ? `${n} ${n === 1 ? "node" : "nodes"}` : null
  }
  if (call.page && (isBrowserAction(call) || call.tool === "list_pages" || call.tool === "select_page" || call.tool === "close_page" || call.tool === "tabs"))
    return displayUrl(call.page.url, 44)
  return call.head ? clip(call.head, 44) : null
}
