/* ── /signals/<id>/runs/<runId> — one run ──
   What it is waiting for and why, what it holds, the threads its Agent turn
   steps used (openable), its asks and scheduled jobs, its state, and the
   timeline it wrote. The operator's three levers are here: wake, go to a step,
   cancel. */
import * as React from "react"
import { useNavigate } from "react-router"
import { AlarmClockIcon, ChevronRightIcon, CircleDotIcon, MessagesSquareIcon, RadioTowerIcon, SkipForwardIcon, XIcon } from "lucide-react"

import { useConfirm } from "@/components/confirm-dialog"
import { ErrorNote } from "@/components/error-note"
import { MetaFact, SurfaceHeader } from "@/components/page-primitives"
import { Group, INSET, Section, StatusBadge } from "@/components/settings/primitives"
import { Button } from "@/components/ui/busy-button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { inlineFromQuery, reportError } from "@/lib/errors"
import { useNodeTypes, useSignalRun, useSignalWrites, type NodeTypeInfo } from "@/lib/queries/signals"
import { notificationsPath, threadPath } from "@/lib/router"
import { useStoreSelect } from "@/lib/store"
import { shortAge } from "@/lib/time"
import { toast } from "@/lib/toast"
import { AskCard } from "./list-page"
import { TraceValue, parseJsonString, traceLine } from "./trace-value"
import { fmtDuration } from "./mawared/readable"
import { StepIcon } from "./mawared/StepIcon"
import { Prose } from "@/components/prose"
import { KindGlyph } from "@/components/notifications/items"
import type { AppNotification } from "@/lib/notifications-inbox"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"
import { Fold } from "@/components/ui/fold"
import { RUN_STATUS, signalPath, signalsPath, untilLabel } from "./status"

function waitSentence(wait: NonNullable<ReturnType<typeof useSignalRun>["data"]>["run"]["wait"], now: number): string {
  if (!wait) return ""
  switch (wait.kind) {
    case "timer":
      return wait.until ? `Waiting ${untilLabel(wait.until, now)} at ${wait.node}` : `Waiting on a timer at ${wait.node}`
    case "event":
      return `Waiting at ${wait.node} for ${wait.event ?? "an event"}${wait.timeoutAt ? `, gives up ${untilLabel(wait.timeoutAt, now)}` : ""}`
    case "resource":
      return `Queued on ${wait.resource} at ${wait.node}`
    case "child":
      return `Waiting at ${wait.node} for a subflow`
    default:
      return `Waiting at ${wait.node}`
  }
}

function brief(data: unknown): string {
  const text = traceLine(data)
  return text.length > 240 ? `${text.slice(0, 239)}…` : text
}

/* A notice as it was sent: the inbox's glyph and level, the title, the body as
   markdown (an agent's report usually is), and the data the step attached. The
   inbox row clamps the body to three lines; here it is the whole thing. */
function NoticeCard({ notice: n, nodeName, fromConfig }: { notice: AppNotification; nodeName?: string; fromConfig?: boolean }) {
  const navigate = useNavigate()
  const level = n.level ?? "info"
  const data = n.data && typeof n.data === "object" && Object.keys(n.data).length > 0 ? n.data : null
  return (
    <article
      className={cn(
        "min-w-0 rounded-xl border p-3 shadow-xs @panel-sm:px-4",
        level === "error" ? "border-destructive/30 bg-destructive/5" : level === "warn" ? "border-warning/30 bg-warning/5" : "bg-card"
      )}
    >
      <header className="flex items-start gap-3">
        <span
          aria-hidden
          className={cn("grid size-8 shrink-0 place-items-center rounded-lg", level === "error" ? "bg-destructive/10" : level === "warn" ? "bg-warning/10" : "bg-muted")}
        >
          <KindGlyph kind={n.kind} level={n.level} read={false} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium break-words">{n.title || "Notification"}</span>
          <span className="block text-xs text-muted-foreground" title={new Date(n.createdAt).toLocaleString()}>
            {fromConfig ? "Notification" : "Sent to the inbox"} · {level}
            {nodeName ? ` · ${nodeName}` : ""}
            {fromConfig ? "" : ` · ${new Date(n.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`}
          </span>
        </span>
        {!fromConfig && (
          <button type="button" onClick={() => void navigate(notificationsPath())} className="shrink-0 text-xs text-muted-foreground hover:text-foreground">
            Inbox
          </button>
        )}
      </header>
      {n.body && <Prose text={n.body} className="mt-2 [overflow-wrap:anywhere]" />}
      {data && (
        <div className={`mt-3 min-w-0 p-3 text-xs ${INSET}`}>
          <TraceValue value={data} />
        </div>
      )}
    </article>
  )
}

type TimelineEvent = NonNullable<ReturnType<typeof useSignalRun>["data"]>["timeline"][number]

/* ── The run as steps ── The timeline is a log; a reader wants what each step
   did. A visit opens at `node.start` and closes at the next `node.done` or
   `node.error` for the same step, so a step that ran twice is two cards. */
type StepVisit = {
  key: number
  nodeId: string
  startedAt: number
  endedAt: number | null
  status: "done" | "error" | "running"
  port: string | null
  output: unknown
  error: string | null
  /** The step's resolved config, as `node.start` recorded it (secrets redacted). */
  config: Record<string, unknown> | null
}

function stepVisits(timeline: TimelineEvent[]): StepVisit[] {
  const visits: StepVisit[] = []
  const open = new Map<string, StepVisit>()
  for (const e of timeline) {
    if (!e.nodeId) continue
    const d = (e.data ?? {}) as { port?: unknown; output?: unknown; error?: unknown; message?: unknown }
    if (e.type === "node.start") {
      const cfg = (d as { config?: unknown }).config
      const config = cfg && typeof cfg === "object" && !Array.isArray(cfg) ? (cfg as Record<string, unknown>) : null
      const v: StepVisit = { key: e.id, nodeId: e.nodeId, startedAt: e.at, endedAt: null, status: "running", port: null, output: undefined, error: null, config }
      visits.push(v)
      open.set(e.nodeId, v)
    } else if (e.type === "node.done" || e.type === "node.error") {
      let v = open.get(e.nodeId)
      if (!v) {
        // A step with no recorded start (a handler, an old run): its own card.
        v = { key: e.id, nodeId: e.nodeId, startedAt: e.at, endedAt: null, status: "running", port: null, output: undefined, error: null, config: null }
        visits.push(v)
      }
      v.endedAt = e.at
      if (e.type === "node.done") {
        v.status = "done"
        v.port = typeof d.port === "string" ? d.port : null
        v.output = d.output
      } else {
        v.status = "error"
        v.error = typeof d.error === "string" ? d.error : typeof d.message === "string" ? d.message : traceLine(e.data)
      }
      open.delete(e.nodeId)
    }
  }
  return visits
}

/* A step's reply, wherever the output keeps it: `text`, or a
   `preview` that is the same object said as (possibly cut) JSON. */
function replyText(v: unknown, depth = 0): string | null {
  if (depth > 4 || v === null || v === undefined) return null
  if (typeof v === "string") {
    const parsed = parseJsonString(v)
    return parsed === undefined ? v : replyText(parsed, depth + 1)
  }
  if (typeof v !== "object" || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  for (const key of ["text", "reply", "answer", "preview"]) if (o[key] !== undefined) return replyText(o[key], depth + 1)
  return null
}

/* The structured half of a turn: `object` when the step had an output schema,
   else the last `json` fence the reply ends with (the brief asked for one).
   The fence is cut out of the prose, so the narration and the report are two
   things rather than the report printed twice. */
function replyObject(v: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 4 || v === null || v === undefined) return null
  if (typeof v === "string") {
    const parsed = parseJsonString(v)
    return parsed === undefined ? null : replyObject(parsed, depth + 1)
  }
  if (typeof v !== "object" || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (o.object && typeof o.object === "object" && !Array.isArray(o.object)) return o.object as Record<string, unknown>
  return o.preview !== undefined ? replyObject(o.preview, depth + 1) : null
}

const JSON_FENCE = /```json\s*\n([\s\S]*?)(?:\n```|$)/g

function splitReport(reply: string, object: Record<string, unknown> | null): { prose: string; report: Record<string, unknown> | null } {
  const fences = [...reply.matchAll(JSON_FENCE)]
  const lastFence = fences[fences.length - 1]
  let report = object
  if (!report && lastFence) {
    try {
      const v: unknown = JSON.parse(lastFence[1])
      if (v && typeof v === "object" && !Array.isArray(v)) report = v as Record<string, unknown>
    } catch {
      // A fence cut by the length cap: leave it in the prose, where it reads as code.
    }
  }
  const prose = report && lastFence ? (reply.slice(0, lastFence.index) + reply.slice(lastFence.index! + lastFence[0].length)).trim() : reply
  return { prose, report }
}

const STATUS_WORDS: Record<string, "ok" | "bad" | "warn"> = { ok: "ok", success: "ok", completed: "ok", pass: "ok", error: "bad", failed: "bad", fail: "bad", warn: "warn", warning: "warn" }

/* A report object as a card: short values (status, flags, counts) as figures
   across the top, the long text fields as markdown under them, anything nested
   through `TraceValue`. Nothing here knows a schema; it reads the shapes. */
function ReportCard({ report }: { report: Record<string, unknown> }) {
  const entries = Object.entries(report).filter(([, v]) => v !== null && v !== undefined && v !== "")
  const facts = entries.filter(([, v]) => typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && v.length <= 40 && !v.includes("\n")))
  const texts = entries.filter(([, v]) => typeof v === "string" && (v.length > 40 || v.includes("\n")))
  const rest = entries.filter(([, v]) => typeof v === "object")
  const label = (k: string) => k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ")
  return (
    <div className="mt-2 min-w-0 overflow-hidden rounded-xl border bg-card shadow-xs">
      {facts.length > 0 && (
        <dl className="grid grid-cols-2 gap-px bg-border @panel-sm:grid-cols-3">
          {facts.map(([k, v]) => {
            const word = typeof v === "string" ? STATUS_WORDS[v.toLowerCase()] : undefined
            const flag = typeof v === "boolean"
            return (
              <div key={k} className="min-w-0 bg-card px-3 py-2">
                <dt className="truncate text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label(k)}</dt>
                <dd
                  className={cn(
                    "mt-0.5 truncate text-sm font-semibold tabular-nums",
                    word === "ok" && "text-success",
                    word === "bad" && "text-destructive",
                    word === "warn" && "text-warning",
                    flag && v === true && "text-warning"
                  )}
                >
                  {flag ? (v ? "Yes" : "No") : String(v)}
                </dd>
              </div>
            )
          })}
        </dl>
      )}
      {texts.map(([k, v]) => (
        <section key={k} className="border-t px-4 py-3 first:border-t-0">
          <h4 className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label(k)}</h4>
          <Prose text={String(v)} className="[overflow-wrap:anywhere]" />
        </section>
      ))}
      {rest.length > 0 && (
        <div className="border-t px-4 py-3 text-xs first:border-t-0">
          <TraceValue value={Object.fromEntries(rest)} />
        </div>
      )}
    </div>
  )
}

/* A message a step composed, read off its resolved config by shape, never by
   step type: a `title` (or `subject`) string makes one, and the body is
   whichever of body/message/text/content it also carries. Notify, an ask, a
   mail or a step added tomorrow all draw the same. The inbox row is preferred
   where one exists (it is what landed); this is what the step meant to send,
   and `node.start` keeps it for the run's life where retention clears inboxes. */
type MessageContent = { title: string; body: string; level: "info" | "warn" | "error"; data: unknown }

const pickString = (c: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) if (typeof c[k] === "string" && (c[k] as string).trim()) return c[k] as string
  return ""
}

function messageContent(v: StepVisit): MessageContent | null {
  const c = v.config
  if (!c) return null
  const title = pickString(c, ["title", "subject"])
  if (!title) return null
  const level = c.level === "warn" || c.level === "error" ? c.level : "info"
  return { title, body: pickString(c, ["body", "message", "text", "content"]), level, data: c.data ?? null }
}

/** The notice a step sent, as a card, from the inbox row or from its config. */
function MessageCard({ content: c }: { content: MessageContent }) {
  const notice: AppNotification = { id: "", kind: "signal", source: "signal", level: c.level, title: c.title, body: c.body || null, data: c.data, read: true, createdAt: 0, ref: null, sessionId: null, threadTitle: null }
  return <NoticeCard notice={notice} fromConfig />
}


const DOT: Record<StepVisit["status"], string> = {
  done: "bg-success text-white",
  error: "bg-destructive text-white",
  running: "bg-primary text-primary-foreground animate-pulse",
}

function StepCard({
  visit: v,
  name,
  type,
  info,
  previous,
  notices,
  threadId,
  last,
}: {
  visit: StepVisit
  name: string
  type?: string
  info?: NodeTypeInfo
  previous?: StepVisit
  notices: AppNotification[]
  threadId?: string
  last: boolean
}) {
  const navigate = useNavigate()
  /* Everything below reads data, not step names: the icon and category are the
     server's catalogue (`ui.icon`, `category`), a reply and a report are shapes
     in the output, a message is a shape in the config. */
  const flow = info?.category === "flow"
  const message = messageContent(v)
  // An output identical to the step before's is a pass-through, not this step's.
  const passThrough = previous !== undefined && previous.output !== undefined && JSON.stringify(previous.output) === JSON.stringify(v.output)
  const own = passThrough ? undefined : v.output
  const reply = replyText(own)
  const { prose, report } = React.useMemo(() => (reply !== null ? splitReport(reply, replyObject(own)) : { prose: "", report: replyObject(own) }), [reply, own])
  const [showProse, setShowProse] = React.useState(false)
  const hasOutput = hasDetail(own) && reply === null && !report && !flow && notices.length === 0 && !message
  const [showOutput, setShowOutput] = React.useState(false)
  const took = v.endedAt !== null ? fmtDuration(v.endedAt - v.startedAt) : null
  return (
    <li className="relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3">
      {/* The track: a line from this step's dot to the next one. */}
      {!last && <span aria-hidden className="absolute top-8 bottom-0 left-[0.8125rem] w-px bg-border" />}
      <span aria-hidden className={cn("relative z-10 mt-0.5 grid size-7 place-items-center rounded-full ring-4 ring-background", DOT[v.status])}>
        {info ? <StepIcon info={info} className="size-3.5" /> : <CircleDotIcon className="size-3.5" />}
      </span>
      <div className={cn("min-w-0", last ? "pb-1" : "pb-6")}>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="min-w-0 truncate text-sm font-medium">{name}</span>
          {message && message.title !== name && <span className="min-w-0 truncate text-xs text-muted-foreground">"{message.title}"</span>}
          {type && <span className="text-[11px] text-muted-foreground">{info?.label ?? type}</span>}
          <span className="ml-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
            {v.port && v.port !== "out" && <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">{v.port}</span>}
            <span title={new Date(v.startedAt).toLocaleString()}>{new Date(v.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
            {took ? <span>· {took}</span> : v.status === "running" ? <span>· running</span> : null}
          </span>
        </div>

        {v.error && <p className="mt-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive [overflow-wrap:anywhere]">{v.error}</p>}

        {report && <ReportCard report={report} />}

        {/* With a report, the narration around it is how the step got there:
            folded. Without one, the reply is the answer and stands open. */}
        {prose && (report ? (
          <div className="mt-1.5">
            <button type="button" aria-expanded={showProse} onClick={() => setShowProse((x) => !x)} className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
              <ChevronRightIcon className={cn("size-3 transition-transform", showProse && "rotate-90")} />
              How it got there
            </button>
            <Fold open={!!(showProse)}>
              {showProse && (
              <div className="mt-1.5 min-w-0 rounded-xl border bg-muted/40 px-4 py-3">
                <Prose text={prose} className="[overflow-wrap:anywhere]" />
              </div>
              )}
            </Fold>
          </div>
        ) : (
          <div className="mt-2 min-w-0 rounded-xl border bg-card px-4 py-3 shadow-xs">
            <Prose text={prose} className="[overflow-wrap:anywhere]" />
          </div>
        ))}

        {threadId && (
          <button type="button" onClick={() => void navigate(threadPath(threadId))} className="mt-2 inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
            <MessagesSquareIcon className="size-3.5" /> Open the thread
          </button>
        )}

        {notices.map((n) => (
          <div key={n.id} className="mt-2">
            <NoticeCard notice={n} />
          </div>
        ))}
        {notices.length === 0 && message && (
          <div className="mt-2">
            <MessageCard content={message} />
          </div>
        )}

        {hasOutput && (
          <div className="mt-1.5">
            <button
              type="button"
              aria-expanded={showOutput}
              onClick={() => setShowOutput((x) => !x)}
              className="flex max-w-full min-w-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <ChevronRightIcon className={cn("size-3 shrink-0 transition-transform", showOutput && "rotate-90")} />
              <span className="truncate">{showOutput ? "Output" : brief(v.output)}</span>
            </button>
            <Fold open={!!(showOutput)}>
              {showOutput && (
              <div className={`mt-1.5 min-w-0 p-3 text-xs ${INSET}`}>
                <TraceValue value={v.output} />
              </div>
              )}
            </Fold>
          </div>
        )}
      </div>
    </li>
  )
}

function Figure({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="min-w-0 rounded-xl border bg-card px-3 py-2.5" title={hint}>
      <div className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label}</div>
      <div className="mt-0.5 truncate text-base font-semibold tabular-nums">{value}</div>
    </div>
  )
}

function hasDetail(data: unknown): boolean {
  if (data === null || data === undefined) return false
  if (typeof data === "object") return Object.keys(data).length > 0
  return String(data).length > 0
}

/* One event-log row, folded to a line. Open, it draws the row's whole data the
   way the canvas trace does (`TraceValue`). */
function TimelineRow({ event: e, nodeName }: { event: TimelineEvent; nodeName?: string }) {
  const detail = hasDetail(e.data)
  const [open, setOpen] = React.useState(false)
  const time = new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
  return (
    <div className="py-2 text-xs">
      <button
        type="button"
        disabled={!detail}
        aria-expanded={detail ? open : undefined}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-baseline gap-2 text-left enabled:hover:text-foreground sm:gap-3"
      >
        <ChevronRightIcon className={`size-3 shrink-0 self-center text-muted-foreground transition-transform ${open ? "rotate-90" : ""} ${detail ? "" : "invisible"}`} />
        <span className="w-14 shrink-0 text-muted-foreground tabular-nums" title={new Date(e.at).toLocaleString()}>{time}</span>
        <span className="shrink-0 font-mono sm:w-28 sm:truncate">{e.type}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {e.nodeId && <span className="mr-2 text-foreground">{nodeName ?? e.nodeId}</span>}
          {!open && brief(e.data)}
        </span>
      </button>
      <Fold open={!!(open && detail)}>
        {open && detail && (
        <div className={`mt-1.5 ml-5 min-w-0 p-3 ${INSET}`}>
          <TraceValue value={e.data} />
        </div>
        )}
      </Fold>
    </div>
  )
}

export function SignalRunPage({ signalId, runId }: { signalId: string; runId: string }) {
  const query = useSignalRun(runId)
  const nodeTypes = useNodeTypes()
  const typeInfo = React.useMemo(() => new Map((nodeTypes.data?.nodeTypes ?? []).map((t) => [t.type, t])), [nodeTypes.data])
  const writes = useSignalWrites()
  const confirm = useConfirm()
  const navigate = useNavigate()
  const sessions = useStoreSelect((s) => s.sessions)
  const [goto, setGoto] = React.useState("")
  const now = Date.now()
  const error = inlineFromQuery(query.error, "Couldn't read the run")
  const back = () => void navigate(signalPath(signalId))

  if (error)
    return (
      <>
        <SurfaceHeader title="Run" onBack={back} />
        <Section>
          <ErrorNote error={error} onRetry={() => void query.refetch()} />
        </Section>
      </>
    )
  if (!query.data)
    return (
      <>
        <SurfaceHeader title="Run" onBack={back} />
        <Skeleton className="h-40 w-full" />
      </>
    )

  const { run, timeline, held, jobs, threads, asks, definition, version } = query.data
  const notices = query.data.notifications ?? []
  const live = run.status === "running" || run.status === "waiting"
  const visits = stepVisits(timeline)
  const nodeOf = (id: string | null | undefined) => (id ? definition?.nodes.find((n) => n.id === id) : undefined)
  const placed = new Set<string>()
  const noticesFor = (v: StepVisit) =>
    notices.filter((n) => {
      if (placed.has(n.id) || (n.ref?.source === "signal" ? n.ref.nodeId : null) !== v.nodeId) return false
      if (n.createdAt < v.startedAt - 1000 || (v.endedAt !== null && n.createdAt > v.endedAt + 1000)) return false
      placed.add(n.id)
      return true
    })
  const stepNotices = new Map(visits.map((v) => [v.key, noticesFor(v)]))
  const strayNotices = notices.filter((n) => !placed.has(n.id))
  const totalMs = (run.completedAt ?? (live ? now : run.updatedAt)) - run.createdAt
  /* The run's headline is what it last told someone: the newest notice title,
     else the newest notify step's configured title. The subject (which is often
     `manual:<id>`) is still in the meta line. */
  const sent = [...visits].reverse().map(messageContent).find(Boolean) ?? null
  const headline = notices.at(-1)?.title || sent?.title || null
  const subject = `${run.subjectType}:${run.subjectId}`
  const tone = RUN_STATUS[run.status]
  const act = async (what: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
      toast.success(what)
    } catch (err) {
      toast.error(reportError(err, what).title)
    }
  }

  return (
    <>
      <SurfaceHeader
        icon={RadioTowerIcon}
        title={headline ?? subject}
        description={run.error ?? (run.status === "waiting" ? waitSentence(run.wait, now) : undefined)}
        onBack={back}
        meta={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <StatusBadge tone={tone.tone}>{tone.label}</StatusBadge>
            {run.context.dryRun && <StatusBadge tone="info" dot={false}>dry run</StatusBadge>}
            <MetaFact icon={RadioTowerIcon} title="Signal">
              <button type="button" className="hover:underline" onClick={back}>
                {run.signalSlug}
              </button>
            </MetaFact>
            {headline && <MetaFact title="Subject">{subject}</MetaFact>}
            {version !== null && <MetaFact title="Published version">v{version}</MetaFact>}
            <MetaFact title={new Date(run.createdAt).toLocaleString()}>started {shortAge(run.createdAt, now)} ago</MetaFact>
            {held.length > 0 && <MetaFact title="Resources this run holds">holds {held.join(", ")}</MetaFact>}
          </span>
        }
        actions={
          live && (
            <div className="flex flex-wrap gap-2">
              {run.status === "waiting" && (run.wait?.kind === "timer" || run.wait?.kind === "event") && (
                <Button variant="outline" onClick={() => act("Woken", () => writes.wakeRun.mutateAsync({ runId }))}>
                  <AlarmClockIcon data-icon="inline-start" />
                  Wake now
                </Button>
              )}
              <Button
                variant="outline"
                onClick={async () => {
                  const ok = await confirm({ title: "Cancel this run?", description: "Its open asks are cancelled and its jobs dropped.", destructive: true, confirmLabel: "Cancel run" })
                  if (ok) await act("Cancelled", () => writes.cancelRun.mutateAsync({ runId, reason: "cancelled by user" }))
                }}
              >
                <XIcon data-icon="inline-start" />
                Cancel
              </Button>
            </div>
          )
        }
      />

      {live && definition && (
        <Section label="Go to a step" hint="Jump the run to another step of its version. It leaves the step it is on.">
          <div className="flex flex-wrap items-center gap-2">
            <Select value={goto} onValueChange={(v) => v && setGoto(v)}>
              <SelectTrigger className="w-64">
                <SelectValue>{goto ? (definition.nodes.find((n) => n.id === goto)?.name ?? goto) : "Pick a step"}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {definition.nodes.map((n) => (
                  <SelectItem key={n.id} value={n.id}>
                    {n.name ?? n.id} <span className="text-muted-foreground">· {n.type}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="outline" disabled={!goto} onClick={() => act(`Moved to ${goto}`, () => writes.gotoRun.mutateAsync({ runId, node: goto }))}>
              <SkipForwardIcon data-icon="inline-start" />
              Go
            </Button>
          </div>
        </Section>
      )}

      {asks.filter((a) => a.status === "open").length > 0 && (
        <Section label="Waiting on you">
          <div className="space-y-3">
            {asks
              .filter((a) => a.status === "open")
              .map((a) => (
                <AskCard key={a.id} ask={a} />
              ))}
          </div>
        </Section>
      )}

      <div className="mb-6 grid grid-cols-2 gap-2 @panel-sm:grid-cols-4">
        <Figure label="Duration" value={fmtDuration(Math.max(0, totalMs))} hint={new Date(run.createdAt).toLocaleString()} />
        <Figure label="Steps" value={visits.length} />
        <Figure label="Notified" value={notices.length} />
        <Figure label="Errors" value={visits.filter((v) => v.status === "error").length} />
      </div>

      {strayNotices.length > 0 && (
        <Section label="Notifications" count={strayNotices.length}>
          <div className="space-y-3">
            {strayNotices.map((n) => (
              <NoticeCard key={n.id} notice={n} nodeName={nodeOf(n.ref?.source === "signal" ? n.ref.nodeId : null)?.name ?? undefined} />
            ))}
          </div>
        </Section>
      )}

      <Section label="Steps" count={visits.length} hint="What each step did, in order. A turn shows its reply; a notify step shows what it sent.">
        {visits.length === 0 ? (
          <p className="text-sm text-muted-foreground">No step has run yet.</p>
        ) : (
          <ol className="min-w-0">
            {visits.map((v, i) => {
              const node = nodeOf(v.nodeId)
              return (
                <StepCard
                  key={v.key}
                  visit={v}
                  name={node?.name ?? v.nodeId}
                  type={node?.type}
                  info={node ? typeInfo.get(node.type) : undefined}
                  previous={visits[i - 1]}
                  notices={stepNotices.get(v.key) ?? []}
                  threadId={threads.find((t) => t.nodeId === v.nodeId)?.sessionId}
                  last={i === visits.length - 1}
                />
              )
            })}
          </ol>
        )}
      </Section>

      {threads.length > 0 && (
        <Group label="Threads" count={threads.length}>
          {threads.map((t) => {
            const title = sessions.find((s) => s.id === t.sessionId)?.title ?? t.sessionId.slice(0, 8)
            return (
              <button
                key={`${t.nodeId}:${t.sessionId}`}
                type="button"
                onClick={() => void navigate(threadPath(t.sessionId))}
                className="flex w-full items-center gap-3 py-2 text-left hover:bg-muted/50"
              >
                <MessagesSquareIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{title}</span>
                  <span className="block text-xs text-muted-foreground">
                    {nodeOf(t.nodeId)?.name ?? t.nodeId} · {t.mode} · {t.turnId ? "turn running" : t.settledAt ? `settled ${shortAge(t.settledAt, now)} ago` : "idle"}
                  </span>
                </span>
              </button>
            )
          })}
        </Group>
      )}

      {jobs.length > 0 && (
        <Group label="Scheduled" count={jobs.filter((j) => j.status === "pending").length}>
          {jobs.map((j) => (
            <div key={j.id} className="flex items-center gap-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="block text-sm">{j.action}</span>
                <span className="block text-xs text-muted-foreground">
                  {j.status === "pending" ? untilLabel(j.at, now) : j.status} · {j.source}
                </span>
              </span>
              {j.status === "pending" && (
                <Button size="sm" variant="ghost" onClick={() => act("Job cancelled", () => writes.cancelJob.mutateAsync({ runId, jobId: j.id }))}>
                  Cancel
                </Button>
              )}
            </div>
          ))}
        </Group>
      )}

      {Object.keys(run.state ?? {}).length > 0 && (
        <Section label="State">
          <div className={`min-w-0 p-3 text-xs ${INSET}`}>
            <TraceValue value={run.state} />
          </div>
        </Section>
      )}

      {/* The raw log, for a reader who wants every event; the steps above are
          what most reads need, so it starts folded. */}
      <Collapsible className="mt-6">
        <CollapsibleTrigger className="group flex w-full items-center gap-1.5 text-start text-sm font-medium text-muted-foreground hover:text-foreground">
          <ChevronRightIcon className="size-4 transition-transform group-data-[panel-open]:rotate-90" />
          Event log <span className="font-normal tabular-nums">· {timeline.length}</span>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-2">
          <div className="divide-y divide-border/60 rounded-xl border px-3">
            {[...timeline].reverse().map((e) => (
              <TimelineRow key={e.id} event={e} nodeName={nodeOf(e.nodeId)?.name ?? undefined} />
            ))}
          </div>
        </CollapsibleContent>
      </Collapsible>
      <div className="mt-6">
        <Button variant="ghost" size="sm" onClick={() => void navigate(signalsPath("runs"))}>
          All runs
        </Button>
      </div>
    </>
  )
}
