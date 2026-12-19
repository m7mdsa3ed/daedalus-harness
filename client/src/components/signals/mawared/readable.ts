/* Plain-English lines for the canvas: a step's config and a condition said as
   a sentence ("If new commits were pushed") instead of the raw expression
   (`event.action == "synchronize"`). Every function answers null when it
   cannot read its input, and the caller falls back to the raw text, so an
   unusual expression is shown as written rather than paraphrased wrongly. */
import { describePlan, readPlan, zoneLabel } from "@/lib/automation-schedule"
import type { NodeTypeInfo, WorkflowNode, WorkflowTrigger } from "./workflows-api"

/** GitHub webhook actions said as what happened. */
const ACTIONS: Record<string, string> = {
  synchronize: "new commits were pushed",
  opened: "it was opened",
  reopened: "it was reopened",
  closed: "it was closed",
  edited: "it was edited",
  labeled: "a label was added",
  unlabeled: "a label was removed",
  assigned: "someone was assigned",
  unassigned: "someone was unassigned",
  review_requested: "a review was requested",
  ready_for_review: "it was marked ready for review",
  converted_to_draft: "it was turned into a draft",
  submitted: "a review was submitted",
  created: "it was created",
  deleted: "it was deleted",
  completed: "it completed",
}

const ROOTS: Record<string, string> = { input: "the input", event: "the event", state: "the run's state", last: "the previous step", subject: "the subject", settings: "the settings", body: "the request body" }

/** `pull_request` / `headSha` -> "pull request" / "head sha". */
function words(segment: string): string {
  return segment.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase()
}

/** A path read as a noun: `event.pull_request.head.sha` -> "the pull request's head sha". */
export function readablePath(path: string): string | null {
  const parts = path.trim().split(".")
  if (!parts.every((p) => /^[A-Za-z_$][\w$]*$/.test(p))) return null
  const [root, ...rest] = parts
  if (root === "nodes" && rest.length >= 1) {
    const [step, ...field] = rest
    const tail = field.filter((f) => f !== "output" && f !== "object")
    return tail.length ? `${step}'s ${tail.map(words).join(" ")}` : `${step}'s output`
  }
  if (rest.length === 0) return ROOTS[root] ?? words(root)
  if (rest.length === 1) return `${ROOTS[root] ?? `the ${words(root)}`.replace(/^the the /, "the ")}'s ${words(rest[0])}`.replace(/^the the /, "the ")
  // Drop the root and say the last two segments: what it is, of what.
  const owner = words(rest[rest.length - 2])
  return `the ${owner}'s ${words(rest[rest.length - 1])}`
}

function literal(v: string): string | null {
  const s = v.trim()
  if (/^"(?:[^"\\]|\\.)*"$/.test(s) || /^'(?:[^'\\]|\\.)*'$/.test(s)) return `"${s.slice(1, -1)}"`
  if (/^-?\d+(\.\d+)?$/.test(s)) return s
  if (s === "true" || s === "false") return s
  if (s === "null") return "empty"
  return readablePath(s)
}

/** Split on a top-level operator, outside quotes and parentheses. */
function splitTop(expr: string, op: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]
    if (quote) {
      if (c === "\\") i++
      else if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") quote = c
    else if (c === "(") depth++
    else if (c === ")") depth--
    else if (depth === 0 && expr.startsWith(op, i)) {
      out.push(expr.slice(start, i))
      start = i + op.length
      i += op.length - 1
    }
  }
  out.push(expr.slice(start))
  return out
}

const COMPARE: Array<[string, string]> = [
  ["==", "is"],
  ["!=", "is not"],
  [">=", "is at least"],
  ["<=", "is at most"],
  [">", "is more than"],
  ["<", "is less than"],
]

function readableTerm(raw: string): string | null {
  let s = raw.trim()
  while (s.startsWith("(") && s.endsWith(")") && splitTop(s.slice(1, -1), ")").length === 1) s = s.slice(1, -1).trim()
  if (s.startsWith("!") && !s.startsWith("!=")) {
    const bare = readablePath(s.slice(1))
    if (bare) return `${bare} is not set`
    const inner = readableTerm(s.slice(1))
    return inner ? `not (${inner})` : null
  }
  for (const [op, said] of COMPARE) {
    const sides = splitTop(s, op)
    if (sides.length !== 2) continue
    const [left, right] = sides.map((x) => x.trim())
    // `x.action == "synchronize"` says what happened.
    const action = /(^|\.)action$/.test(left) ? /^["'](.+)["']$/.exec(right)?.[1] : undefined
    if (action && (op === "==" || op === "!=")) {
      const happened = ACTIONS[action] ?? `the action was "${action}"`
      return op === "==" ? happened : `not (${happened})`
    }
    const l = literal(left)
    const r = literal(right)
    return l && r ? `${l} ${said} ${r}` : null
  }
  const path = readablePath(s)
  return path ? `${path} is set` : null
}

/** A condition as a clause ("new commits were pushed and ..."); null when it cannot be read. */
export function readableExpr(expr: unknown): string | null {
  if (typeof expr !== "string") return null
  const s = expr.trim().replace(/^=/, "").trim()
  if (!s) return null
  const ors = splitTop(s, "||").map((part) => {
    const ands = splitTop(part, "&&").map(readableTerm)
    return ands.every(Boolean) ? ands.join(" and ") : null
  })
  return ors.every(Boolean) ? ors.join(", or ") : null
}

/** An event name said as a thing that arrives: `webhook.github` -> "the next GitHub webhook". */
export function readableEvent(event: unknown): string | null {
  if (typeof event !== "string" || !event) return null
  const [kind, ...rest] = event.split(".")
  const name = rest.join(" ")
  const brand: Record<string, string> = { github: "GitHub", gitlab: "GitLab", slack: "Slack", stripe: "Stripe" }
  if (kind === "webhook") return `the next ${brand[name] ?? (name || "")} webhook`.replace(/\s+/g, " ")
  if (kind === "agent") return `the agent to report "${name}"`
  return `the "${event}" event`
}

/** A value that is only a setting (`{{settings.crmServer}}`, `=settings.line`) said as that setting: "the crm server setting". */
function settingName(v: unknown): string | null {
  if (typeof v !== "string") return null
  const m = /^(?:\{\{\s*settings\.([\w.]+)\s*\}\}|=?\s*settings\.([\w.]+))$/.exec(v.trim())
  const path = m?.[1] ?? m?.[2]
  return path ? `the ${words(path.split(".").pop() ?? path)} setting` : null
}

/** A time rule (calendar.ts TimeRule) in words; null when it is an expression or a kind this does not know. */
function readableRule(rule: unknown): string | null {
  if (!rule || typeof rule !== "object") return null
  const r = rule as Record<string, unknown>
  const days = typeof r.dayOffset === "number" && r.dayOffset > 0 ? `${r.dayOffset} day${r.dayOffset === 1 ? "" : "s"} later, ` : ""
  switch (r.kind) {
    case "offset": {
      const parts = [r.days && `${r.days} d`, r.hours && `${r.hours} h`, r.minutes && `${r.minutes} min`].filter(Boolean)
      return parts.length ? `${parts.join(" ")} later` : "at once"
    }
    case "window":
      return "when the window next opens"
    case "slot":
      return `${days}in ${r.slot === "next" ? "the next part of the day" : r.slot === "same" ? "the same part of the day" : r.slot === "first" ? "the first part of the day" : r.slot === "unused" ? "a part of the day not used yet" : `the ${words(String(r.slotId ?? "named"))} slot`}`
    case "sameDayRetry":
      return `later the same day (about ${Math.round(Number(r.preferredMinutes) / 60) || 1} h, at least ${r.minMinutes} min)`
    case "prefer": {
      const first = Array.isArray(r.rules) ? readableRule(r.rules[0]) : null
      return first ? `${first}, if that is still today` : null
    }
    default:
      return null
  }
}

const PICKS: Record<string, string> = { first: "the first", random: "one at random", leastUsed: "the least used, ties at random", min: "the lowest", max: "the highest" }

/** `{{subject.id}}: {{last.error}}` -> "‹id›: ‹error›", so a template reads as text. */
function readableTemplate(t: unknown): string {
  if (typeof t !== "string") return ""
  return t.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, p: string) => `<${words(p.split(".").pop() ?? p)}>`).replace(/^=/, "")
}

/**
 * The top-level keys of an object expression (`={ repo: input.repo, number: ... }`)
 * or a plain object: the data a step is handed, by name. Empty when unreadable.
 */
export function dataKeys(v: unknown): string[] {
  if (v && typeof v === "object" && !Array.isArray(v)) return Object.keys(v)
  if (typeof v !== "string") return []
  const s = v.trim().replace(/^=/, "").trim()
  if (!s.startsWith("{") || !s.endsWith("}")) return []
  const keys: string[] = []
  for (const part of splitTop(s.slice(1, -1), ",")) {
    const m = /^\s*["']?([A-Za-z_$][\w$]*)["']?\s*(:|$)/.exec(part)
    if (m) keys.push(m[1])
  }
  return keys
}

/** "repo, number, title and head" from data keys; keeps a long list short. */
function fieldList(keys: string[], max = 5): string {
  const shown = keys.slice(0, max).map(words)
  const more = keys.length - shown.length
  return more > 0 ? `${shown.join(", ")} and ${more} more` : list(shown)
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

function cronField(field: string, names?: string[], offset = 0): string | null {
  if (field === "*") return null
  const name = (n: string) => (names ? names[(Number(n) - offset + names.length) % names.length] ?? n : n)
  const step = /^\*\/(\d+)$/.exec(field)
  if (step) return `every ${step[1]}`
  return field
    .split(",")
    .map((p) => {
      const range = /^(\d+)-(\d+)$/.exec(p)
      return range ? `${name(range[1])} to ${name(range[2])}` : /^\d+$/.test(p) ? name(p) : p
    })
    .join(", ")
}

/**
 * A cron expression in words: the app's own presets first ("Weekdays at 09:00
 * Cairo time", read by the routines form's parser), then a field-by-field
 * sentence for the rest. Null for anything that is not five plain fields.
 */
export function readableCron(cron: unknown, tz?: unknown): string | null {
  if (typeof cron !== "string" || !cron.trim()) return null
  const zone = typeof tz === "string" ? tz : ""
  const plan = readPlan({ cron: cron.trim(), tz: zone, atMs: null, intervalMs: null })
  if (plan.preset !== "custom") return describePlan(plan)
  const f = cron.trim().split(/\s+/)
  if (f.length !== 5 || !f.every((x) => /^[\d*,/-]+$/.test(x))) return null
  const [min, hour, dom, mon, dow] = f
  const pad = (n: string) => n.padStart(2, "0")
  let when: string
  if (/^\d+$/.test(min) && /^\d+$/.test(hour)) when = `at ${pad(hour)}:${pad(min)}`
  else if (/^\*\/\d+$/.test(min) && hour === "*") when = `every ${min.slice(2)} minutes`
  else if (/^\d+$/.test(min) && /^\*\/\d+$/.test(hour)) when = `every ${hour.slice(2)} hours at :${pad(min)}`
  else if (/^\d+$/.test(min) && /^\d+-\d+$/.test(hour)) when = `hourly at :${pad(min)} from ${pad(hour.split("-")[0])}:00 to ${pad(hour.split("-")[1])}:00`
  else if (/^\d+$/.test(min) && hour === "*") when = `every hour at :${pad(min)}`
  else if (min === "*" && hour === "*") when = "every minute"
  else return null
  const parts = [when]
  const d = cronField(dow, DAYS)
  if (d) parts.push(`on ${d}`)
  const dm = cronField(dom)
  if (dm) parts.push(`on day ${dm} of the month`)
  const m = cronField(mon, MONTHS, 1)
  if (m) parts.push(`in ${m}`)
  const s = parts.join(" ")
  return `${s[0].toUpperCase()}${s.slice(1)}${zone ? ` ${zoneLabel(zone)}` : ""}`
}

/** What a webhook's payload is, read from the fields its trigger maps (GitHub's shape is recognised). */
function webhookSource(t: WorkflowTrigger): string {
  const text = JSON.stringify([t.input, t.subject, t.when ?? null])
  const github = /body\.repository\.full_name|x-github|body\.sender\.login/.test(text)
  const what = /body\.pull_request/.test(text) ? "a pull request event" : /body\.issue\b/.test(text) ? "an issue event" : /body\.release\b/.test(text) ? "a release event" : /body\.commits|body\.ref\b/.test(text) ? "a push" : null
  if (github) return `When GitHub sends ${what ?? "an event"}`
  return what ? `When a webhook brings ${what}` : "When the webhook is called"
}

/**
 * A trigger in words, with the data it hands the run: what fires it, then which
 * subject keys its runs and the fields it passes on. Null when it cannot be read.
 */
export function readableTrigger(t: WorkflowTrigger): string | null {
  let head: string | null = null
  switch (t.type) {
    case "manual":
      head = "When you start it from the builder or the API"
      break
    case "webhook":
      head = webhookSource(t)
      break
    case "event": {
      const ev = readableEvent(t.event)
      head = ev ? `On ${ev.replace(/^the next /, "each ")}` : null
      break
    }
    case "schedule": {
      const cron = readableCron(t.cron, t.tz)
      if (cron) head = cron
      else if (typeof t.everyMinutes === "number" && t.everyMinutes > 0) {
        const w = t.window as { start?: unknown; end?: unknown } | undefined
        const span = w && typeof w.start === "string" && typeof w.end === "string" ? ` between ${w.start} and ${w.end}` : ""
        head = `Every ${t.everyMinutes} minutes${span}`
      }
      break
    }
    case "poll": {
      const s = t.source as { kind?: unknown; tool?: unknown; url?: unknown } | undefined
      const what = s?.kind === "http" ? (typeof s.url === "string" && s.url ? s.url.replace(/^https?:\/\//, "").split(/[?#]/)[0] : "") : typeof s?.tool === "string" ? s.tool : ""
      if (typeof t.everyMinutes === "number" && t.everyMinutes > 0) head = `Checks ${what || "a source"} every ${t.everyMinutes} minutes`
      break
    }
  }
  if (!head) return null
  const extra: string[] = []
  const when = readableExpr(t.when)
  if (when) extra.push(`only if ${when}`)
  const subject = t.subject as { id?: unknown; type?: unknown } | undefined
  if (subject && typeof subject.id === "string" && subject.id) {
    // Short subject types are acronyms ("pr" -> "PR").
    const kind = typeof subject.type === "string" && subject.type ? (subject.type.length <= 3 ? subject.type.toUpperCase() : words(subject.type)) : "subject"
    extra.push(t.onExisting === "signal" ? `one run per ${kind}, later events go to it` : `one run per ${kind}`)
  }
  const keys = dataKeys(t.input)
  if (keys.length) extra.push(`passes ${fieldList(keys)}`)
  return extra.length ? `${head}; ${extra.join("; ")}` : head
}

/** What one step did in a traced run: when, for how long, what it was handed and what it gave back. */
export type StepTrace = {
  startedAt: number | null
  endedAt: number | null
  status: "running" | "done" | "error" | "waiting"
  port: string | null
  /** The step's settings with expressions resolved (node.start); null for a run journaled before inputs were recorded. */
  config: Record<string, unknown> | null
  output: unknown
  error: string | null
  visits: number
}

type JournalEvent = { nodeId: string | null; type: string; data: unknown; at: number }

/** Each step's latest visit, read from a run's timeline. */
export function stepTraces(events: JournalEvent[]): Map<string, StepTrace> {
  const out = new Map<string, StepTrace>()
  for (const e of events) {
    if (!e.nodeId) continue
    const d = (e.data ?? {}) as Record<string, unknown>
    const prev = out.get(e.nodeId)
    if (e.type === "node.start") {
      out.set(e.nodeId, { startedAt: e.at, endedAt: null, status: "running", port: null, config: (d.config as Record<string, unknown>) ?? null, output: undefined, error: null, visits: (prev?.visits ?? 0) + 1 })
      continue
    }
    const t: StepTrace = prev ?? { startedAt: null, endedAt: null, status: "running", port: null, config: null, output: undefined, error: null, visits: 1 }
    if (e.type === "node.done" || e.type === "node.end") Object.assign(t, { endedAt: e.at, status: "done", port: typeof d.port === "string" ? d.port : e.type === "node.end" ? "end" : null, output: d.output })
    else if (e.type === "node.error") Object.assign(t, { endedAt: e.at, status: "error", error: typeof d.error === "string" ? d.error : "error" })
    else if (e.type.startsWith("wait.")) t.status = "waiting"
    else continue
    out.set(e.nodeId, t)
  }
  return out
}

/** Where a step type keeps the data it is handed, in order of preference. */
const DATA_KEYS = ["context", "input", "payload", "args", "body", "data"]
/** Settings that are instructions or shapes, not data: left out of the value list. */
const NOT_DATA = new Set(["prompt", "schema", "events", "thread", "sessionId", "sideEffect", "dryRunResult", "level", "model", "effort"])

/** One value as a short string: "acme/api", "42", "{3 keys}", "[5 items]". */
export function shortValue(v: unknown, max = 40): string {
  let s: string
  if (v === null || v === undefined) s = "empty"
  else if (typeof v === "string") s = v
  else if (typeof v === "number" || typeof v === "boolean") s = String(v)
  else if (Array.isArray(v)) s = `[${v.length} item${v.length === 1 ? "" : "s"}]`
  else if ((v as { truncated?: unknown }).truncated) s = "(too large)"
  else s = `{${Object.keys(v).length} keys}`
  s = s.replace(/\s+/g, " ")
  return s.length > max ? `${s.slice(0, max - 1)}...` : s
}

/** The name=value pairs a step received: its data object if it has one, else its plain settings. */
export function receivedValues(config: Record<string, unknown> | null): Array<[string, unknown]> {
  if (!config) return []
  for (const k of DATA_KEYS) {
    const v = config[k]
    if (v && typeof v === "object" && !Array.isArray(v) && !(v as { truncated?: unknown }).truncated) return Object.entries(v)
  }
  return Object.entries(config).filter(([k, v]) => !NOT_DATA.has(k) && v !== undefined && v !== "" && !(typeof v === "string" && v.length > 200))
}

/** "850ms", "2.3s", "4m 12s", "2h 5m", "3d 4h". */
export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${Math.round(s % 60)}s`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

function str(v: unknown): string {
  return typeof v === "string" ? v.replace(/^=/, "") : v === undefined || v === null ? "" : String(v)
}

/** A field's stored value as the card says it: the name the step type knows it by (`NodeTypeInfo.labels`), else as written. */
export function valueLabel(info: NodeTypeInfo | undefined, key: string, v: unknown): string {
  return (typeof v === "string" ? info?.labels?.[key]?.[v] : undefined) ?? str(v)
}

function schemaFields(schema: unknown): string[] {
  if (!schema || typeof schema !== "object") return []
  const s = schema as { required?: unknown; properties?: Record<string, unknown> }
  const req = Array.isArray(s.required) ? s.required.filter((x): x is string => typeof x === "string") : []
  return req.length ? req : Object.keys(s.properties ?? {})
}

function list(items: string[]): string {
  if (items.length <= 1) return items.join("")
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`
}

/**
 * One sentence for what a step does, from its type and config. Null for a type
 * this file does not know (the card falls back to its type's summary template).
 */
export function readableStep(node: WorkflowNode, info?: NodeTypeInfo): string | null {
  const c = (node.config ?? {}) as Record<string, unknown>
  switch (node.type) {
    case "agent.run": {
      const where = c.thread === "new" ? "in a new thread" : c.thread === "session" ? "in an existing thread" : "in this run's thread"
      const fields = schemaFields(c.schema)
      const timeout = c.timeoutMinutes ? `, giving up after ${str(c.timeoutMinutes)} min` : ""
      const given = dataKeys(c.context)
      return `The agent works ${where}${given.length ? ` on ${fieldList(given)}` : ""}${fields.length ? ` and answers with ${list(fields)}` : ""}${timeout}`
    }
    case "if": {
      const cond = readableExpr(c.condition)
      return cond ? `If ${cond}` : null
    }
    case "switch": {
      const n = Array.isArray(c.cases) ? c.cases.length : 0
      // No value: each case carries its own condition, and the first that holds wins.
      if (!str(c.value)) return n ? `Takes the first of ${n} condition${n === 1 ? "" : "s"} that holds, else the default` : null
      const v = readableExpr(c.value) ?? readablePath(str(c.value))
      return v ? `Branches on ${v}${n ? ` (${n} case${n === 1 ? "" : "s"} + default)` : ""}` : null
    }
    case "decision": {
      const inputs = Array.isArray(c.inputs) ? c.inputs.filter((i): i is Record<string, unknown> => !!i && typeof i === "object") : []
      const names = inputs.map((i) => (typeof i.label === "string" && i.label ? i.label : (readableExpr(i.value) ?? str(i.id)))).filter(Boolean)
      const rows = Array.isArray(c.rules) ? c.rules.length : 0
      return names.length ? `Decides on ${list(names)}${rows ? ` (${rows} row${rows === 1 ? "" : "s"}, first match wins)` : ""}` : null
    }
    case "wait.event": {
      const ev = readableEvent(c.event)
      if (!ev) return null
      const t = c.timeoutMinutes ? `, up to ${str(c.timeoutMinutes)} min` : c.timeoutAt ? ", until a deadline" : ""
      return `Waits for ${ev}${t}`
    }
    case "wait": {
      if (c.until) {
        const u = readablePath(str(c.until))
        return u ? `Waits until ${u}` : null
      }
      return c.minutes ? `Waits ${str(c.minutes)} min` : null
    }
    case "notify": {
      const title = readableTemplate(c.title)
      const loud = c.level === "error" ? "Alerts you" : c.level === "warning" ? "Warns you" : "Notifies you"
      const kept = dataKeys(c.data)
      return `${title ? `${loud}: ${title}` : loud}${kept.length ? `; keeps ${fieldList(kept)}` : ""}`
    }
    case "set": {
      const ops = Array.isArray(c.ops) ? c.ops : []
      const paths = ops.map((o) => (o && typeof o === "object" ? str((o as Record<string, unknown>).path) : "")).filter(Boolean)
      return paths.length ? `Remembers ${list(paths.map(words))}` : "Updates the run's state"
    }
    case "compute": {
      const v = readableExpr(c.value) ?? readablePath(str(c.value))
      return v ? `Works out ${v}` : null
    }
    case "script":
      return "Runs a script over the run's data"
    case "end":
      return `Ends the run${c.status ? ` as ${str(c.status)}` : ""}${c.reason ? `: ${readableTemplate(c.reason)}` : ""}`
    case "http": {
      const sent = dataKeys(c.body)
      return c.url ? `Sends ${str(c.method) || "GET"} to ${readableTemplate(c.url)}${sent.length ? ` with ${fieldList(sent)}` : ""}` : null
    }
    case "tool": {
      const args = dataKeys(c.args)
      const server = c.server ? (settingName(c.server) ?? valueLabel(info, "server", c.server)) : ""
      // A tool that starts a job: the step waits for the job, not just the call.
      const waits = c.async && typeof c.async === "object" ? ", then waits for it to finish" : ""
      return c.tool ? `Calls ${str(c.tool)}${server ? ` on ${server}` : ""}${args.length ? ` with ${fieldList(args)}` : ""}${waits}` : null
    }
    case "emit": {
      const sent = dataKeys(c.payload)
      return c.event ? `Announces "${str(c.event)}"${sent.length ? ` with ${fieldList(sent)}` : ""}` : null
    }
    case "raise":
      return c.event ? `Hands "${str(c.event)}" to the handlers` : null
    case "foreach": {
      const items = readablePath(str(c.items))
      return items ? `For each of ${items}${c.signal ? `, runs ${valueLabel(info, "signal", c.signal)}` : ""}` : null
    }
    case "parallel": {
      const n = Array.isArray(c.branches) ? c.branches.length : 0
      return n ? `Runs ${n} branches at once` : null
    }
    case "ask":
      return `Asks ${str(c.assignee) || "a person"}${c.title ? `: ${readableTemplate(c.title)}` : ""}`
    case "subflow":
      return c.signal ? `Runs signal ${valueLabel(info, "signal", c.signal)}${c.wait === false ? " without waiting" : ""}${c.state === "share" ? ", sharing this run's state" : ""}` : null
    case "resource.acquire": {
      if (!c.resource) return null
      const how = [c.priority ? "by priority" : "", c.window ? "only inside its time window" : ""].filter(Boolean).join(", ")
      return `${c.onBusy === "skip" ? "Takes" : "Queues for"} ${settingName(c.resource) ?? str(c.resource)}${how ? `, ${how}` : ""}`
    }
    case "resource.release":
      return c.resource ? `Gives back ${settingName(c.resource) ?? str(c.resource)}` : null
    case "resource.pause":
      return c.resource ? `${c.paused === false ? "Resumes" : "Pauses"} ${settingName(c.resource) ?? str(c.resource)}` : null
    case "respond":
      return "Answers whoever is waiting on the trigger"
    case "cadence.record":
      return c.key ? `Counts this attempt on the ${words(str(c.key))} cadence and works out the next one` : null
    case "cadence.plan":
      return c.key ? `Plans the next ${words(str(c.action) || "job")} from the ${words(str(c.key))} cadence, unless one is already planned` : null
    case "cadence.reset":
      return c.key ? `Starts the ${words(str(c.key))} cadence over` : null
    case "time.next": {
      const rule = readableRule(c.rule) ?? (settingName(c.rule) ? `by ${settingName(c.rule)}` : null)
      const from = c.base ? readablePath(str(c.base)) : null
      return rule ? `Works out a time: ${rule}${from ? `, counted from ${from}` : ""}` : null
    }
    case "schedule.add": {
      if (!c.action) return null
      const when = c.in !== undefined && c.in !== null && c.in !== "" ? ` in ${str(c.in)} min` : c.at ? ` at ${readablePath(str(c.at)) ?? "a set time"}` : ""
      return `Plans "${words(str(c.action))}"${when}${c.key ? ", replacing the one already planned" : ""}`
    }
    case "schedule.cancel":
      return c.all === true ? "Cancels every planned job of this run" : `Cancels the planned ${words(str(c.action) || str(c.key) || "job")}`
    case "schedule.next":
      return `Looks up the next planned ${words(str(c.action) || "job")}`
    case "schedule.done":
      return c.error ? "Marks the job as failed" : "Marks the job as handled"
    case "select": {
      const items = readablePath(str(c.items))
      const pick = PICKS[str(c.strategy) || "first"] ?? str(c.strategy)
      return items ? `Picks ${pick} of ${items}${c.filter ? " that pass a filter" : ""}${c.increment === true ? ", and counts the pick" : ""}` : null
    }
    case "counter": {
      const what = settingName(c.key) ?? readableTemplate(c.key)
      return what ? `${c.op === "inc" ? "Adds to" : c.op === "reset" ? "Resets" : "Reads"} the counter ${what}` : null
    }
    case "ai.classify": {
      const ids = Array.isArray(c.questions) ? c.questions.map((q) => (q && typeof q === "object" ? str((q as Record<string, unknown>).id) : "")).filter(Boolean) : []
      return ids.length ? `Has the decision model answer ${list(ids.map(words))}` : null
    }
    case "knowledge.add":
      return c.title ? `Saves "${readableTemplate(c.title)}" to the knowledge base` : null
    case "task.create":
      return c.title ? `Puts "${readableTemplate(c.title)}" on the task board` : null
    default:
      void info
      return null
  }
}
