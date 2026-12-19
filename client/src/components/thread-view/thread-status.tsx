/* ── The one thing the foot of a transcript says about the thread itself ──
   `statusFor` is the ladder; this draws every rung of it. One container, one
   `PhaseLine` that is never remounted (so a change of kind is the sentence
   swapping, not a cut), and a body under it that is mounted once and opens and
   closes with a grid-rows transition (`harness-status-body`, index.css).
   Approvals, the held-on-failure card and the queue stay their own rows. */
import * as React from "react"
import {
  ActivityIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  CircleHelpIcon,
  NetworkIcon,
  PaperclipIcon,
  PauseIcon,
  PlayIcon,
  PowerOffIcon,
  RotateCwIcon,
  SettingsIcon,
  SquareIcon,
  SquareTerminalIcon,
  TargetIcon,
  Trash2Icon,
  TriangleAlertIcon,
  WifiOffIcon,
  WorkflowIcon,
  XCircleIcon,
  type LucideIcon,
} from "lucide-react"
import { useNavigate } from "react-router"
import { PhaseLine } from "@/components/composer-status"
import { useNow } from "@/components/composer/agents-indicator"
import { formatElapsed } from "@/components/step-row"
import { useTranscriptJump } from "@/components/thread-view/dormant"
import { TimeSummary } from "@/components/thread-view/time-summary"
import { useGrowGlide } from "@/lib/morph"
import { ActionPill, DetailsToggle, STATUS_ACTIONS, STATUS_BODY } from "@/components/thread-cards"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { CopyButton } from "@/components/ui/copy-button"
import { Progress } from "@/components/ui/progress"
import type { Actions } from "@/lib/actions"
import { useLayoutOptionsContext } from "@/lib/layout-options"
import type { BackgroundWork, StatusActionKind, ThreadStatus as Status } from "@/lib/thread/status"
import { formatDuration } from "@/lib/tokens"

/** A wait this long gets its extra sentence, and one this long gets a clock and a way out. */
const SLOW_MS = 6_000
const CLOCK_MS = 10_000
/** Replays smaller than this fold imperceptibly; a bar for them is noise. */
const LONG_REPLAY_EVENTS = 400
/** How many readings the head shows before the log itself is the only place to
    read them: a tick per rung this line has been through, newest last. */
const TICKS = 5

/** Where the thread stands, in the head's last column: one word for the family
    this rung belongs to, never the sentence again. A screen reader reads it
    first (`PhaseLine`'s label says the same), and it is dropped on a narrow
    panel (`harness-status-standing`, index.css) where the sentence carries it. */
const STANDING: Partial<Record<Status["kind"], string>> = {
  reconnecting: "Connecting",
  parked: "Offline",
  failed: "Offline",
  trashed: "Trashed",
  archived: "Stopped",
  held: "Held",
  retrying: "Retrying",
  sending: "Sending",
  working: "Working",
  waiting: "Waiting",
  "turn-failed": "Failed",
  background: "Running",
}

const LABEL: Partial<Record<Status["kind"], string>> = {
  reconnecting: "Connection status",
  parked: "Connection status",
  failed: "Connection status",
  trashed: "Connection status",
  archived: "Agent stopped",
  held: "Turn held",
  retrying: "Agent retrying",
  sending: "Sending message",
  working: "Agent working",
  waiting: "Agent working",
  "turn-failed": "Turn failed",
  /* Not "Agent working": the turn is over, and that label is what Stop and the
     composer read from. This one is the work the agent left going — which is
     not always a workflow (`BACKGROUND_MARK` says what it is). */
  background: "Background work running",
}

/** A `background` line's mark, by what the work is: the glyph each of those
    already wears elsewhere (the agents count's network, a run's workflow). */
const BACKGROUND_MARK: Record<BackgroundWork, LucideIcon> = {
  commands: SquareTerminalIcon,
  workflow: WorkflowIcon,
  agents: NetworkIcon,
  goal: TargetIcon,
  unknown: ActivityIcon,
}

/* The mark at the head of the line: what the reading *is*, before the sentence
   is read. Absent means the app's own mark, which is the honest answer for the
   readings where the harness itself is doing the work on the thread's behalf —
   opening it, spawning the agent, folding a replay, the agent writing a reply.
   Everything else wears the glyph and the colour the rest of the app already
   gives that meaning (amber needs you, red failed, grey stopped), so a thread
   waiting on you and a thread reconnecting are told apart at the mark rather
   than by reading two sentences whose first words agree. */
function statusMark(status: Status): React.ReactNode {
  switch (status.kind) {
    case "waiting":
      return <CircleHelpIcon aria-hidden className="size-4 text-warning" />
    case "retrying":
      return <RotateCwIcon aria-hidden className="size-4 animate-spin text-warning" />
    case "reconnecting":
      return <WifiOffIcon aria-hidden className="size-4 text-warning" />
    case "parked":
      return <WifiOffIcon aria-hidden className="size-4 text-destructive" />
    case "failed":
      return <XCircleIcon aria-hidden className="size-4 text-destructive" />
    case "turn-failed":
      return status.tone === "error" ? (
        <XCircleIcon aria-hidden className="size-4 text-destructive" />
      ) : (
        <TriangleAlertIcon aria-hidden className="size-4 text-warning" />
      )
    case "trashed":
      return <Trash2Icon aria-hidden className="size-4 text-muted-foreground" />
    case "archived":
      return <PowerOffIcon aria-hidden className="size-4 text-muted-foreground" />
    case "held":
      return <PauseIcon aria-hidden className="size-4 text-muted-foreground" />
    case "background": {
      const Mark = BACKGROUND_MARK[status.work ?? "unknown"]
      return <Mark aria-hidden className="size-4 text-primary" />
    }
    case "sending":
      return <ArrowUpIcon aria-hidden className="size-4 text-primary" />
    default:
      return undefined
  }
}

/** Whole seconds until `at`, ticking once a second only while there is one. */
function useSecondsUntil(at: number | null): number | null {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (at === null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [at])
  return at === null ? null : Math.max(0, Math.ceil((at - now) / 1000))
}

/** The opening wait's two clocks. Only a wait that can be given up on ticks:
    a clock re-rendering a replay once a second would be motion with nothing behind it. */
function useWaitClock(waiting: boolean, cancellable: boolean) {
  const [slow, setSlow] = React.useState(false)
  React.useEffect(() => {
    setSlow(false)
    if (!waiting) return
    const timer = setTimeout(() => setSlow(true), SLOW_MS)
    return () => clearTimeout(timer)
  }, [waiting])
  const [waited, setWaited] = React.useState(0)
  React.useEffect(() => {
    setWaited(0)
    if (!cancellable) return
    const since = Date.now()
    const timer = setInterval(() => setWaited(Date.now() - since), 1000)
    return () => clearInterval(timer)
  }, [cancellable])
  return { slow, waited }
}

/**
 * The shell commands the agent left running, each as a row: what it is, how long
 * it has run, and the newest lines it printed — the progress a person is
 * waiting on, which the line above can only summarise. The command itself is
 * the row's title when the model gave it no words of its own, and its tooltip
 * when it did. The clock ticks here and nowhere else in the body.
 *
 * With `onReveal`, a job that names the `bash` call that started it is a
 * button to that call in the transcript; the output under it stays text, so it
 * can still be selected and copied.
 */
export function BackgroundJobs({
  jobs,
  onReveal,
  onCancel,
}: {
  jobs: NonNullable<Status["jobs"]>
  onReveal?: (toolCallId: string) => void
  /** Stop one running job, where the runtime takes a per-job stop. */
  onCancel?: (jobId: string) => void | Promise<unknown>
}) {
  const now = useNow(true)
  const [stopping, setStopping] = React.useState<string | null>(null)
  const cancel = (jobId: string) => {
    if (!onCancel) return
    setStopping(jobId)
    Promise.resolve(onCancel(jobId))
      .catch(() => {})
      .finally(() => setStopping((id) => (id === jobId ? null : id)))
  }
  return (
    <ul className="harness-part-in [--part-i:2] space-y-1.5 pt-0.5" aria-label="Background commands">
      {jobs.map((job) => {
        const name = job.description || job.command
        const head = (
          <>
            <span
              className={cn(
                "min-w-0 truncate text-foreground",
                !job.description && "font-mono",
                onReveal && job.toolCallId && "underline-offset-2 group-hover/job:underline"
              )}
              title={job.command}
            >
              {name}
            </span>
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {formatDuration(Math.max(0, now - job.startedAt))}
            </span>
          </>
        )
        const toolCallId = job.toolCallId
        return (
          <li key={job.id} className="min-w-0">
            <div className="flex min-w-0 items-center gap-1">
              <div className="min-w-0 flex-1">
                {onReveal && toolCallId ? (
                  <button
                    type="button"
                    className="group/job flex max-w-full min-w-0 items-baseline gap-2 rounded-sm text-start text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    aria-label={`Show ${name} in the transcript`}
                    onClick={() => onReveal(toolCallId)}
                  >
                    {head}
                  </button>
                ) : (
                  <div className="flex min-w-0 items-baseline gap-2 text-xs">{head}</div>
                )}
              </div>
              {onCancel && (
                <button
                  type="button"
                  disabled={stopping === job.id}
                  title="Stop this background command"
                  aria-label={`Stop ${name}`}
                  onClick={() => cancel(job.id)}
                  className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-40"
                >
                  <SquareIcon aria-hidden className="size-3" />
                </button>
              )}
            </div>
            {job.tail && (
              <pre className="mt-0.5 max-h-12 overflow-hidden font-mono text-[11px] leading-4 break-all whitespace-pre-wrap text-muted-foreground select-text">
                {job.tail}
              </pre>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** The jobs with their jump: `locate` names the transcript row a call is drawn
    in (a call nested in a tool group or a fold is inside a row of its own), and
    the scroll is the same one the Agents panel's jump makes. Its own component
    because the scroller's hook only answers inside a transcript, and this line
    is also drawn where there is none (the assistant panel). */
export function JumpableJobs({
  jobs,
  locate,
  onCancel,
}: {
  jobs: NonNullable<Status["jobs"]>
  locate: (id: string) => string | undefined
  onCancel?: (jobId: string) => void | Promise<unknown>
}) {
  const jump = useTranscriptJump()
  const onReveal = React.useCallback(
    (toolCallId: string) => {
      const row = locate(toolCallId)
      if (row) jump(row, { align: "start", behavior: "smooth" })
    },
    [locate, jump]
  )
  return <BackgroundJobs jobs={jobs} onReveal={onReveal} onCancel={onCancel} />
}

/** What the line has said, per thread, newest last. Module-level so a remount keeps it.
    ponytail: this device's view of the status only; not journaled, gone on reload. */
const LOG_MAX = 50
const logs = new Map<string, { at: number; text: string }[]>()
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false })

/* Memoized: it sits at the transcript's foot, and the view above re-renders
   on every streamed chunk while every prop here holds (`status` is the
   store's stable reading, the handlers are one identity per view). */
export const ThreadStatus = React.memo(function ThreadStatus({
  status,
  sessionId,
  actions,
  onAction,
  canRetryAsPaths = false,
  locate,
  onCancelJob,
}: {
  status: Status
  sessionId: string
  actions: Actions
  /** The failed turn's own doors (`turn-failed`): the same handlers its `ErrorRow` is given. */
  onAction?: (kind: StatusActionKind, itemId?: string) => void
  /** Whether "Retry as file paths" would change anything (`wentInline`). */
  canRetryAsPaths?: boolean
  /** The transcript row an item is drawn in, when this line is inside a
      transcript: what makes a background job a jump to the call that started it. */
  locate?: (id: string) => string | undefined
  /** Stop one background shell job, where the runtime takes a per-job stop. */
  onCancelJob?: (jobId: string) => void | Promise<unknown>
}) {
  const navigate = useNavigate()
  const [busy, setBusy] = React.useState(false)
  const [open, setOpen] = React.useState(false)
  const [showLog, setShowLog] = React.useState(false)
  const [, bump] = React.useReducer((n: number) => n + 1, 0)
  // Read at render, never seeded into state: the switch has to land on a status
  // line that is already on screen.
  const { showStatusDetail } = useLayoutOptionsContext()
  const opening = !!status.opening
  const cancellable = !!status.actions?.some((a) => a.kind === "cancel")
  const { slow, waited } = useWaitClock(opening, cancellable)
  const seconds = useSecondsUntil(status.kind === "reconnecting" ? (status.nextAt ?? null) : null)
  // The backoff is counted from the moment this retry was announced.
  const retry = status.retry
  const retryAt = React.useMemo(
    () => (retry?.delayMs ? Date.now() + retry.delayMs : null),
    [retry?.attempt, retry?.delayMs] // eslint-disable-line react-hooks/exhaustive-deps
  )
  const retrySeconds = useSecondsUntil(retryAt)
  /* The thread's time, drawn beside the sentence and outside its swap: a clock
     that ticks must not re-key the words (see `PhaseLine`'s `trail`). */
  const runtime = status.timing ? <TimeSummary timing={status.timing} /> : undefined
  // A detail folded for one failure must not stay open for the next.
  React.useEffect(() => setOpen(false), [status.kind, status.itemId])

  /* Silence is what makes a wait feel broken, so the next attempt is counted
     out; and a device with no network is told that, not blamed on the server.
     ponytail: only the two phases that are waiting on the network say it. */
  const offline = typeof navigator !== "undefined" && !navigator.onLine
  let detail = status.detail
  if (status.kind === "reconnecting" || status.kind === "parked") {
    if (offline) detail = "You are offline. This reconnects as soon as the network is back."
    else if (seconds && detail) detail = `${detail} Next attempt in ${seconds}s.`
  }
  React.useEffect(() => {
    const log = logs.get(sessionId) ?? []
    if (log[log.length - 1]?.text === status.headline) return
    log.push({ at: Date.now(), text: status.headline })
    if (log.length > LOG_MAX) log.shift()
    logs.set(sessionId, log)
    bump()
  }, [sessionId, status.headline])
  const log = logs.get(sessionId) ?? []
  const bar = status.bar && status.bar.total >= LONG_REPLAY_EVENTS ? status.bar : null

  const run = (kind: StatusActionKind) => {
    if (kind === "cancel") return actions.cancelWait(sessionId)
    if (kind === "settings") return void navigate("/settings/agents")
    if (kind === "retryNow") {
      setBusy(true)
      actions
        .retryNow(sessionId)
        .catch(() => {})
        .finally(() => setBusy(false))
      return
    }
    if (kind === "revive" || kind === "reconnect" || kind === "restore") {
      setBusy(true)
      const go = kind === "restore" ? actions.restoreThread : actions.reconnectThread
      /* The failure is already in the thread — `reconnectThread` records it and
         the phase puts it back here — so a toast would be a third telling. */
      go(sessionId)
        .catch(() => {})
        .finally(() => setBusy(false))
      return
    }
    onAction?.(kind, status.itemId)
  }

  const visible = (status.actions ?? []).filter(
    (a) => a.kind !== "cancel" && (a.kind !== "retryAsPaths" || canRetryAsPaths)
  )
  const showCopy = status.tone === "error" || status.kind === "turn-failed" || !!status.more
  const copyText = [status.headline, detail, status.install, status.more].filter(Boolean).join("\n\n")
  /* A retry is *waiting*, not working: the shimmer is what the app wears while
     words are being produced, and a backoff that shimmered read as an answer
     arriving slowly rather than as a request that died and is being re-sent.
     The spinning mark still moves, so the line is not mistaken for dead. */
  const live = status.tone === "progress"
  const text = status.kind === "working" || status.kind === "waiting" ? `${status.headline.replace(/[.…]+$/, "")}…` : status.headline
  const hasBody =
    opening ||
    !!retry ||
    !!status.jobs?.length ||
    !!((showStatusDetail && (detail || status.slow)) || status.more || status.install || bar || visible.length || showCopy)

  /* One body for the life of the line, never remounted: a change of kind used to
     cut the old body away and re-open a new one from nothing. It stays, its
     parts fade in as they appear, and it closes on the last content it held
     (a closing box with nothing in it is just a cut). */
  const last = React.useRef<React.ReactNode>(null)
  /* The box the body is drawn in, glided rather than snapped. A rung change adds
     a row (an attempt, a bar, an install line) and the height arrived whole on
     one frame, so everything under the line stepped. `useGrowGlide` plays the
     new height from the one it had, on the same curve the rest of the app moves
     on, and only while this line is live — a settled card takes its height as it
     is. The grid-rows transition above still opens and closes the *clip*; this is
     what makes the space it uncovers belong to one movement. */
  const bodyRef = React.useRef<HTMLDivElement>(null)
  useGrowGlide(bodyRef, live)
  if (hasBody) {
    last.current = (
      <div className={cn(STATUS_BODY, "pt-1")}>
          {/* The attempt, as one meta line. It used to lead with a row of dots
              — one per attempt, the current one pulsing — which is a picture
              nothing else in the app draws and which restated a count the words
              already give. What survives is the reading itself: which attempt
              this is, and how long the wait is, separated the way every other
              meta line in the app separates two facts. */}
          {retry && (
            /* The attempt as a chip in the line's own tone, the countdown as
               muted meta beside it — one voice with the headline above,
               rather than a bold white label between an amber title and
               muted actions. */
            <div className="harness-part-in flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
              <span className="rounded-md bg-warning/10 px-1.5 py-0.5 leading-4 font-medium text-warning ring-1 ring-warning/20">
                Attempt {retry.attempt}
                {retry.of ? ` of ${retry.of}` : ""}
              </span>
              {retrySeconds ? <span>Next try in {retrySeconds}s</span> : null}
            </div>
          )}
          {bar && (
            <div className="harness-part-in [--part-i:1] flex max-w-xs items-center gap-2">
              <Progress value={bar.done} max={bar.total} className="flex-1 [&_[data-slot=progress-track]]:h-1" />
              <span className="text-xs text-muted-foreground tabular-nums">
                {Math.min(99, Math.floor((bar.done / bar.total) * 100))}%
              </span>
            </div>
          )}
          {/* Always said, never taken over by the slow line: the detail is the
              only thing that says nothing was lost. A description, so the one
              switch takes it — what a status *offers* (Retry, Copy, the JSON
              under Show details) is not a description and stays. */}
          {showStatusDetail && (detail || (opening && slow && status.slow)) && (
            <div key={detail} className="harness-part-in [--part-i:1] max-w-prose leading-relaxed whitespace-pre-line text-muted-foreground">
              {detail}
              {opening && slow && status.slow && <span className="mt-1 block">{status.slow}</span>}
            </div>
          )}
          {/* Not a description, so the detail switch does not take it: the
              jobs and their output are the progress itself. */}
          {status.jobs && status.jobs.length > 0 &&
            (locate ? (
              <JumpableJobs jobs={status.jobs} locate={locate} onCancel={onCancelJob} />
            ) : (
              <BackgroundJobs jobs={status.jobs} onCancel={onCancelJob} />
            ))}
          {status.install && (
            <code className="harness-part-in [--part-i:2] block w-fit max-w-full rounded-md bg-muted px-2 py-1 font-mono text-xs break-all text-foreground select-text">
              {status.install}
            </code>
          )}
          {/* One row for everything the line offers. It used to be two — a
              "Show details" line of its own, then a bar of actions under it —
              so a retry that had nothing but a fold and a Copy drew three
              stacked rows of one short thing each, and the last one was an
              orphaned glyph. `ErrorRow` puts its fold above a bar because it
              carries five actions; a status line carries one or two, so they
              share the line and the fold leads it. */}
          {(visible.length > 0 || showCopy || status.more) && (
            <div className={cn("harness-part-in [--part-i:3]", STATUS_ACTIONS)}>
              {status.more && <DetailsToggle open={open} onToggle={() => setOpen((v) => !v)} />}
              {visible.map((a) => (
                <ActionPill
                  key={a.kind}
                  variant={a.kind === "dismiss" ? "ghost" : "outline"}
                  className={a.kind === "dismiss" ? "text-muted-foreground" : undefined}
                  disabled={
                    busy && (a.kind === "revive" || a.kind === "reconnect" || a.kind === "restore" || a.kind === "retryNow")
                  }
                  onClick={() => run(a.kind)}
                >
                  {a.kind === "continue" && <PlayIcon />}
                  {a.kind === "retry" && <RotateCwIcon />}
                  {a.kind === "retryNow" && <RotateCwIcon className={busy ? "animate-spin" : undefined} />}
                  {a.kind === "retryAsPaths" && <PaperclipIcon />}
                  {a.kind === "settings" && <SettingsIcon />}
                  {(a.kind === "revive" || a.kind === "reconnect" || a.kind === "restore") && (
                    <RotateCwIcon className={busy ? "animate-spin" : undefined} />
                  )}
                  {busy && a.busyLabel ? a.busyLabel : a.label}
                </ActionPill>
              ))}
              {/* Every drawn error carries a Copy, whether or not there is a
                  detail — and it wears the word, the way `ErrorRow`'s does. A
                  lone icon in the action row was a glyph with nothing to say it
                  copies the failure. */}
              {showCopy && (
                <CopyButton
                  text={copyText}
                  label="Copy"
                  size="xs"
                  className="text-muted-foreground hover:text-foreground"
                />
              )}
            </div>
          )}
          {/* The way out of a wait that has stopped looking like one. Cancel
              gives up the wait, never the words: the message goes back in the box. */}
          {cancellable && waited >= CLOCK_MS && (
            <div className="harness-part-in [--part-i:3] flex items-center gap-2 pt-1 text-xs text-muted-foreground">
              <span className="tabular-nums">Waiting {formatElapsed(waited)}</span>
              <Button variant="outline" size="xs" onClick={() => run("cancel")}>
                Cancel
              </Button>
            </div>
          )}
      </div>
    )
  }

  return (
    /* No padding of its own: the foot gives every item one `py-(--transcript-air)` wrapper
       (thread-view), this one included. */
    /* A question and a failure keep the one wash this design allows — a page of
       text should stop a reader rather than slide past them. A working line, a
       backoff, a connection and an opening put nothing round themselves at all
       (index.css, "A status line"). */
    <div
      className="harness-status"
      data-tone={status.tone}
      data-ground={status.kind === "waiting" || status.kind === "turn-failed" ? "" : undefined}
    >
      {/* The head is a strip, not a button. The whole of it used to be one,
          because a press anywhere on the line opened the log of past readings —
          which made the sentence unselectable (the one thing in a transcript
          that gets copied into a bug report) and put a disclosure on a status
          nobody would guess was there. The sentence is now text, and the log is
          behind the affordance in the last column, where a disclosure is. */}
      <div className="harness-status-head">
        <div className="harness-status-reading">
          <PhaseLine
            text={text}
            still={!live}
            /* The sentence takes the reading's own tone, so the line and the pill
               under it say the same thing: a retry is amber, not primary. */
            tone={status.tone === "error" ? "error" : status.tone === "warn" ? "warn" : live ? "progress" : "normal"}
            label={opening ? "Opening this thread" : (LABEL[status.kind] ?? "Agent status")}
            mark={statusMark(status)}
            markKey={status.kind}
            trail={runtime}
          />
        </div>
        <span className="harness-status-standing" aria-hidden>
          {STANDING[status.kind] ?? "Status"}
        </span>
        {/* The log, as a run of ticks rather than a word: one per reading this
            line has carried, the newest filled. A thread that has moved through
            four rungs says so at a glance, and the disclosure is only drawn once
            there is more history than the head can show. */}
        <button
          type="button"
          className="harness-status-log-toggle"
          aria-expanded={showLog}
          aria-label={showLog ? "Hide events" : "Show events"}
          title={showLog ? "Hide events" : "Show events"}
          onClick={() => setShowLog((v) => !v)}
        >
          {log.length > 1 && (
            <span className="harness-status-ticks" aria-hidden>
              {log.slice(-TICKS).map((_, i, all) => (
                <span key={i} data-current={i === all.length - 1 ? "" : undefined} />
              ))}
            </span>
          )}
          <ChevronDownIcon aria-hidden className={cn("size-3 transition-transform", showLog && "rotate-180")} />
        </button>
      </div>
      {showLog && (
        <ul className="harness-status-log">
          {[...log].reverse().map((e, i) => (
            <li key={i} className="flex gap-2">
              <time className="shrink-0 tabular-nums">{clock(e.at)}</time>
              <span className="min-w-0 break-words">{e.text}</span>
            </li>
          ))}
        </ul>
      )}
      {last.current && (
        <div ref={bodyRef} className="harness-status-body" data-open={hasBody} inert={!hasBody}>
          <div className="harness-status-clip">{last.current}</div>
        </div>
      )}
    </div>
  )
})
