/* ── Targets and headings ── the strings a step row prints about a call. */
import type * as acp from "@daedalus/acp"
import type { ToolItem } from "../store"
import { browserHeading, extractBrowserCall } from "./browser"
import { describeCommand } from "./describe"
import { asRecord, str, vendorMeta } from "./helpers"
import { extractHarnessCall, harnessOperationLabel, harnessSubject } from "./harness"
import { extractPlanBoardCall, planBoardHeading, planBoardTodos, planStepHeading } from "./plan-board"
import { extractMcpCall, mcpCallLabel, mcpSubject } from "./mcp"
import { NAME_RE, toolDisplayName, toolIdentity, toolKindOf } from "./naming"
import { extractSkill } from "./structured"
import { agentLabel, extractAgentMessage } from "./subagents"
import { extractToolSearch } from "./tool-search"
import { displayUrl, webInput } from "./web"

// ─── Paths ───────────────────────────────────────────────────────────────────

/** Elide from the middle: the basename and the top of the tree both survive. */
export function shortPath(path: string, max = 48): string {
  if (path.length <= max) return path
  const parts = path.split("/")
  if (parts.length <= 2) return `…${path.slice(-(max - 1))}`
  const last = parts[parts.length - 1]
  let out = last
  for (let i = parts.length - 2; i > 0; i--) {
    const next = `${parts[i]}/${out}`
    if (next.length + 2 > max) break
    out = next
  }
  return `…/${out}`
}

// ─── Input ───────────────────────────────────────────────────────────────────

/* A heredoc script is one "command" but twenty lines long. Collapsing all of
   its whitespace turns the row into a run-on smear, so a multi-line value shows
   its first line and says there is more. */
function firstLine(value: string): string {
  const lines = value.split("\n")
  const index = lines.findIndex((line) => line.trim().length > 0)
  if (index === -1) return ""
  const head = lines[index].trim().replace(/\s+/g, " ")
  const more = lines.slice(index + 1).some((line) => line.trim().length > 0)
  return more ? `${head} …` : head
}

/** Whether a title is the command back again rather than a sentence about it.
    Full equality is not enough: a runtime that titles a call with its own
    command elides a long one (ours at 80 characters, `codex` at its own
    width), and the stub then failed the test and was printed as prose the
    agent had written — the derived phrase was dropped for exactly the long
    commands that needed it most. A stem is required to be substantial before
    it counts, so a title of "ls …" beside a different command stays prose. */
function echoesCommand(description: string, command: string): boolean {
  const said = firstLine(description)
  const ran = firstLine(command)
  if (said === ran) return true
  const stem = said.replace(/(\s*(?:…|\.\.\.))+$/, "").trim()
  return stem.length >= 12 && ran.startsWith(stem)
}

/** Keys that carry "the thing acted on", in the order worth showing. */
const TARGET_KEYS = [
  "command",
  "file_path",
  "filePath",
  "path",
  "pattern",
  "query",
  "url",
  "description",
  "prompt",
]

/**
 * The single string for a step row's target column: the thing acted on, with
 * no tool name in front of it. The kind icon already says what happened, so
 * repeating "bash" before the command only costs horizontal space.
 */
export function toolTarget(item: Pick<ToolItem, "title" | "rawInput" | "meta" | "toolKind">): string {
  /* A skill's target is the skill, whichever runtime loaded it — a skill tool
     names it in its input, a read names it in the file's directory. */
  const skill = extractSkill(item)
  if (skill) return skill.args ? `${skill.name} ${skill.args}` : skill.name
  /* A web search is about its query and a fetch about its page, whichever
     server answered — these come before the MCP rule below, which would
     otherwise print `web-search · web search` for every one of them. */
  const web = webInput(item)
  if (web?.query) return `“${firstLine(web.query)}”`
  if (web?.url) return displayUrl(web.url)
  // An MCP call names its server first whichever runtime sent it, and its
  // arguments are the server's business — `{"server":"crm","tool":"search"}`
  // is not a target, it is the address of one.
  const mcp = extractMcpCall(item)
  if (mcp) {
    const { server, tool } = mcpCallLabel(mcp)
    return tool ? `${server} · ${tool}` : server
  }
  const input = asRecord(item.rawInput)
  if (input) {
    /* A search is about its pattern, not about the directory it ran in:
       `pattern` sits after `path` in the general order (a read IS about its
       path), so a search reorders the two rather than the table doing it for
       everyone. */
    const keys =
      toolKindOf(item) === "search"
        ? ["pattern", "query", ...TARGET_KEYS]
        : TARGET_KEYS
    for (const key of keys) {
      const value = str(input[key])
      if (!value) continue
      if (key.toLowerCase().includes("path")) return shortPath(value, 72)
      return firstLine(value)
    }
  }
  /* The title beats the tool's own name whenever it is prose — "Update TODOs:
     rewire the reducer" says more than "todowrite", and every adapter writes
     one. The name is the answer only when the title IS the name, which is what
     NAME_RE is testing. */
  const name = toolIdentity(item)
  if (!name || (!NAME_RE.test(item.title.trim()) && !/^select:/i.test(name))) {
    return item.title.trim() ? firstLine(item.title) : (name ? toolDisplayName(name) : item.title)
  }
  return toolDisplayName(name)
}

/**
 * The sentence the agent wrote about the call, when it sent one apart from the
 * thing it invoked.
 *
 * Claude Code's `Bash` carries a `description` in its input and repeats it on
 * `_meta.jetbrains.air.commandTitle` (older adapters: `_meta.claudeCode.title`), while ACP's `title` and the input's `command` are
 * both the raw shell line: "Show recent git history and remote" is what the
 * agent meant to do, `git log --oneline -20 && echo "---BRANCH---" && …` is
 * what it typed. The sentence is the better row title — a 200-character
 * one-liner truncates to `git log --oneline -20 && echo "---BRA…`, which says
 * nothing the `run` label had not already said.
 *
 * With no explicit description, ACP's own prose `title` ("Update TODOs: rewire
 * the reducer") is the same thing the description field provides — it says what
 * the agent meant, where an identifier or a bare command does not. Only a
 * prose title counts: a title that `NAME_RE` accepts is a label ("Bash",
 * "todowrite"), which is the tool's name, not a description of the call.
 */
export function toolDescription(item: {
  meta?: unknown
  rawInput?: unknown
  title?: string | null
}): string | null {
  /* claude-agent-acp ≥ 0.84 says it as `_meta.jetbrains.air.commandTitle`
     for an AIR client; `claudeCode.title` is the older adapters' (and every
     journal they wrote). */
  const meta =
    str(vendorMeta(item.meta, "air")?.commandTitle) ?? str(vendorMeta(item.meta, "claudeCode")?.title)
  const inputDescription = str(asRecord(item.rawInput)?.description)
  const explicit = meta ?? inputDescription
  if (explicit) return explicit
  const title = item.title?.trim()
  return title && !NAME_RE.test(title) ? title : null
}

/**
 * What a step row prints: the description as the title when there is one, with
 * the thing actually invoked underneath it. `detail` is absent when the two
 * would say the same thing — a `Task` names itself with its description and
 * nothing else, so repeating it as a second line is just a taller row.
 *
 * `file`/`filePath` are the row the call acted on, when it acted on a file: the
 * path is drawn as a badge (basename) rather than as a truncated mono line, so
 * "Read /path/to/file" reads as "Read" + a file chip instead of an elided path.
 */
export interface ToolHeading {
  title: string
  /** The pair a row wears as two parts, when what acted on what is *two* facts
      rather than one sentence: an MCP call names the integration and the tool,
      and the row draws the tool in its title with the integration on a chip
      beside it (`StepRow`'s `chip`). `title` still holds the joined pair, so a
      surface with no chip slot — the approval card, the inspector, the
      composer's activity line — reads what it always read. */
  integration?: { server: string; tool: string }
  /** The command/path/pattern, when the title is prose *about* it. */
  detail?: string
  /** The title is a sentence, not an identifier — don't set it in mono. */
  prose: boolean
  /** The file this call acted on, as a basename — rendered as a badge chip. */
  file?: string
  /** The full path behind the badge, for its tooltip. */
  filePath?: string
}

/* The keys that mean "a file", as opposed to a command, pattern or url. When
   the target came from one of these, the row acts on a file — and the path is
   better drawn as a badge (its basename) than as a mono line that elides the
   middle and keeps a directory we were only ever going to truncate. */
const FILE_KEYS = new Set(["file_path", "filePath", "path", "notebook_path"])

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Drop a file reference from a sentence, so "Read src/index.ts" (the
    description) and a `src/index.ts` badge never say the path twice — the path
    the row acted on belongs in the badge, once.

    Two rules, because the two references are not equally safe to cut. A
    reference that *looks* like a path — it has a separator or an extension — is
    distinctive, so it goes wherever it appears: an agent writes "Read
    src/index.ts (lines 1-80)" and "Reading src/index.ts to find the reducer"
    as readily as it writes the path last, and the tail-only rule this replaces
    left the whole path in the row for both. A bare word is not distinctive, and
    "Update the index page" must not lose a word because the call read
    `src/index`, so that one is still only cut from the tail. */
const looksLikePath = (value: string): boolean => value.includes("/") || value.includes(".")

function stripFileRef(text: string, path: string, name: string): string {
  let out = text
  for (const ref of path === name ? [path] : [path, name]) {
    const escaped = escapeRegExp(ref)
    // `\b` only where it can match: an absolute path starts with "/", and a
    // boundary between a space and a slash is not a boundary at all.
    const start = /^\w/.test(ref) ? "\\b" : ""
    out = looksLikePath(ref)
      ? out.replace(new RegExp(`${start}${escaped}`, "gi"), " ")
      : out.replace(new RegExp(`(?:\\s*[-–:]?\\s*${escaped})\\s*$`, "i"), " ")
  }
  return out
    // Whatever the reference was sitting in: an empty pair of brackets or
    // quotes, the separator that introduced it, the space it left behind.
    .replace(/[([{'"`]\s*[)\]}'"`]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–:,]+|[\s/\-–:,]+$/g, "")
    .trim()
}

/** The path this call acted on, when it acted on a file. Returns the full text
    (to strip out of a heading that repeats it) and the basename (the badge).
    Null when the target is a command/pattern/url/name — so a grep over a path
    doesn't badge the pattern it searched for as if that pattern were a file.
    Falls back to the first location only when no input key picked the target,
    which is where a write's path lives when the arguments carry the body only. */
function fileTargetOf(
  item: {
    rawInput?: unknown
    meta?: Record<string, unknown>
    toolKind?: ToolItem["toolKind"]
    locations?: acp.ToolCallLocation[]
    title?: string | null
  }
): { path: string; name: string } | null {
  const input = asRecord(item.rawInput)
  const normalized = { ...item, title: item.title ?? "" }
  if (input && !extractMcpCall(normalized)) {
    /* Same key order `toolTarget` uses — the key that produced the target is
       the one that decides whether the target IS a file. */
    const keys =
      toolKindOf(normalized) === "search"
        ? ["pattern", "query", ...TARGET_KEYS]
        : TARGET_KEYS
    for (const key of keys) {
      const value = str(input[key])
      if (!value) continue
      if (!FILE_KEYS.has(key)) return null
      const path = value.replace(/\\/g, "/")
      return { path, name: path.split("/").pop() ?? path }
    }
  }
  const location = item.locations?.[0]?.path
  if (location) {
    const path = location.replace(/\\/g, "/")
    return { path, name: path.split("/").pop() ?? path }
  }
  return null
}

/** The verb a kind's label becomes when there is no description to lead with —
    "Read package.json", "Run git log…" — so a row says what happened rather
    than echoing the bare identifier the agent typed. The kind `other` is left
    out: its label ("tool") is not a verb. */
const KIND_VERB: Record<string, string> = {
  read: "Read",
  edit: "Edit",
  delete: "Delete",
  move: "Move",
  search: "Search",
  execute: "Run",
  fetch: "Fetch",
}

export function toolHeading(
  item: {
    title?: string | null
    rawInput?: unknown
    meta?: Record<string, unknown>
    toolKind?: ToolItem["toolKind"]
    locations?: acp.ToolCallLocation[]
    name?: string
    rawOutput?: unknown
    content?: ToolItem["content"]
  }
): ToolHeading {
  /* A tool search reads the same from every runtime: what it looked for, or —
     for a `select:` — that it loaded tools by name, which the list says. */
  const search = extractToolSearch({ ...item, title: item.title ?? "" })
  if (search) {
    return search.query
      ? { title: "Search tools", detail: search.query, prose: true }
      : { title: "Load tools", detail: search.selected.map(toolDisplayName).join(", ") || undefined, prose: true }
  }
  /* A follow-up to a subagent names who it went to; Claude Code's recap of
     the message is the caption. */
  const message = extractAgentMessage({ ...item, title: item.title ?? "" })
  if (message) {
    return {
      title: message.to ? `Message ${agentLabel(message.to)}` : "Message agent",
      detail: message.summary,
      prose: true,
    }
  }
  /* The plan server's tools say what they did to the plan, not "Plan · Plan
     Step". (`plan_set` is a todo list and is drawn as one before this.) */
  const planCall = extractPlanBoardCall({ ...item, title: item.title ?? "" })
  if (planCall) {
    const heading =
      planCall.tool === "plan_step"
        ? planStepHeading(planCall, planBoardTodos({ ...item, content: item.content ?? [], status: "", toolKind: "other", locations: [] } as never))
        : planBoardHeading(planCall)
    return { ...heading, prose: true }
  }
  /* The harness server's two tools reach every part of the harness, so the row
     names the operation rather than the server-and-tool pair it arrived as. */
  const harness = extractHarnessCall({ ...item, title: item.title ?? "" })
  if (harness) {
    if (harness.verb === "help") {
      return {
        title: "Find a harness operation",
        detail: harness.search ?? harness.operation ?? undefined,
        prose: true,
      }
    }
    return {
      title: harness.operation ? harnessOperationLabel(harness.operation) : "Run a harness operation",
      detail: harnessSubject(harness) ?? harness.operation ?? undefined,
      prose: true,
    }
  }
  /* The project browser's tools say what they did to the page — "Click",
     "Open example.com" — rather than "Browser · Act". Before the web rules,
     which would read `navigate {url}` as a fetch. */
  const browser = extractBrowserCall({ ...item, title: item.title ?? "", content: item.content ?? [], status: "" })
  if (browser) return { ...browserHeading(browser), prose: true }
  /* A skill load leads with its name: the call is "load this skill", and which
     skill is the whole fact — so it goes in the title rather than the caption,
     which the reader can turn off. */
  const skill = extractSkill({ ...item, title: item.title ?? "" })
  if (skill) {
    return { title: `Load skill: ${skill.name}`, detail: skill.args || undefined, prose: true }
  }
  const target = toolTarget({ ...item, title: item.title ?? "" })
  /* The web has its own two verbs, and they beat whatever the agent titled
     the call: Claude Code's built-in `WebSearch` titles itself `"query"` in
     quotes and the harness's server `mcp__web-search__web_search`, and one
     row should read the same as the other. A search is not a "Fetch" (the
     kind the name table files it under, for the globe icon) and a page is
     not a file, so neither goes through the badge logic below: the query or
     the address IS the row. */
  const web = webInput({ ...item, title: item.title ?? "" })
  if (web?.query) return { title: `Search the web for ${target}`, prose: true }
  if (web?.url) return { title: `Fetch ${target}`, prose: false }
  /* An MCP call's row names the integration and the tool, and captions it with
     the thing acted on. The pair alone is the address of the call, not a fact
     about it — `Clickup · Get task` never said which task, and the argument
     that does (`name`, `query`, `path`) is the one a reader is scanning for.
     After the web rules, which claim the tools that are about a query or a
     page whichever server answers them. */
  const mcp = extractMcpCall({ ...item, title: item.title ?? "" })
  if (mcp) {
    const { server, tool } = mcpCallLabel(mcp)
    return {
      title: tool ? `${server} · ${tool}` : server,
      integration: tool ? { server, tool } : undefined,
      detail: mcpSubject(mcp) ?? undefined,
      prose: false,
    }
  }
  const description = toolDescription(item)
  /* The file badge: if the target IS a file, that is the chip, and the
     description's own mention of the path is cut so the sentence doesn't repeat
     the badge ("Read src/index.ts" becomes "Read" + a `src/index.ts` chip). */
  const file = fileTargetOf(item)

  /* A shell call is the one case where the sentence can be *derived*: the
     command says what it does, in a vocabulary that is the same across
     runtimes. `describeCommand` answers null for anything it does not
     recognise, so this only ever replaces the command with something that
     reads — and the command itself stays on the caption line either way.

     It has to outrank `description`, not merely fill in for a missing one:
     with no `description` in the input, ACP's `title` for a Bash call is the
     command, which has spaces in it, so `toolDescription` reads it as prose
     and answers with the very thing this is here to describe. So the test is
     whether the sentence says anything the command does not — an echo of the
     command is not a description of it, whichever field it arrived in. */
  const command = str(asRecord(item.rawInput)?.command)
  const derived = command ? describeCommand(command) : null
  if (derived && (!description || echoesCommand(description, command!))) {
    return { title: derived, detail: target, prose: true }
  }

  if (!description) {
    /* The agent sent no prose, so the title is the thing it acted on. Prefix it
       with the kind's verb rather than printing the command alone — a bash row
       that said "git log --oneline" said nothing the kind icon hadn't. The verb
       is skipped when the target already reads as one ("Read package.json" as
       the title), which is the prose-title fallback's own wording. */
    const verb = KIND_VERB[toolKindOf({ ...item, title: item.title ?? "" })]
    const hasVerb = verb && target.trim() && !new RegExp(`^${verb}\\s`, "i").test(target)
    /* The file IS the title: drop the path from the row and let the badge carry
       it, so "Read /path/to/file" reads as "Read" + a `file` chip instead of an
       elided mono path. */
    if (file) return { title: hasVerb ? verb : "", file: file.name, filePath: file.path, prose: false }
    return hasVerb ? { title: `${verb} ${target}`, prose: false } : { title: target, prose: false }
  }
  const title = firstLine(description)
  /* The description leads and the file is drawn as the chip — the path is
     dropped from both the title and the mono caption, so a call that acted on
     a file says the file exactly once, in the badge. That holds whether or not
     the sentence happened to mention it: the caption is `target`, and for a
     file call the target IS the path, so leaving it printed the path under
     every prose-titled read. A title that was nothing *but* the path falls
     back to the kind's verb ("Read"), which is what the badge needs beside it
     to read as a sentence. */
  if (file) {
    const cleaned = stripFileRef(title, file.path, file.name)
    const verb = KIND_VERB[toolKindOf({ ...item, title: item.title ?? "" })] ?? "Read"
    return {
      title: cleaned || verb,
      detail: undefined,
      file: file.name,
      filePath: file.path,
      prose: true,
    }
  }
  return { title, detail: title === target ? undefined : target, prose: true }
}

/** The most useful single string in the input, if any — the "command". */
export function toolPrimaryText(item: Pick<ToolItem, "rawInput">): string | null {
  const input = asRecord(item.rawInput)
  if (!input) return typeof item.rawInput === "string" ? item.rawInput : null
  for (const key of ["command", "prompt", "query", "pattern", "url", "plan", "new_source", "content"]) {
    const value = str(input[key])
    if (value) return value
  }
  return null
}
