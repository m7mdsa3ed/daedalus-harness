/* ── The transcript's leaf layouts ── the per-kind cards and steps that do not
   recurse back into the row tree: agent prose with its demarcated blocks, a
   background task reporting back, an error, a compaction, a plan, the sources
   strip. The mutually recursive cluster (RowView / ThreadItemView / ToolRun /
   SubagentStep) stays in thread-items, which imports from here — never the
   reverse, so the two files cannot cycle. */
import * as React from "react"
import {
  ChevronRightIcon,
  CopyIcon,
  FoldVerticalIcon,
  InfoIcon,
  ListTodoIcon,
  PaperclipIcon,
  PlayIcon,
  RotateCwIcon,
  SettingsIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
  UserRoundXIcon,
  XCircleIcon,
} from "lucide-react"
import { useNavigate } from "react-router"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Notice } from "@/components/notice"
import { CopyButton } from "@/components/ui/copy-button"
import { GROUP_HEAD, GroupChevron } from "@/components/thread-items/step-list"
import { ItemContextMenu, type MenuItemSpec } from "@/components/item-context-menu"
import {
  CARD,
  ContentBlockView,
  Disclosure,
  CHIP,
  KIND_CHIPS,
  KIND_COLORS,
  KIND_ICONS,
  LABEL,
  ProseWithOpenui,
  ShellPane,
  SmartBlock,
  Favicon,
  Timestamp,
  useSourceOpener,
} from "@/components/tool-parts"
import { Prose } from "@/components/prose"
import { TodoList, checklistEntries, usePreviousChecklist } from "@/components/tool-views"
import { TodoChecklist } from "@/components/todo-checklist"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Message, MessageContent } from "@/components/ui/message"
import { copyText, formatElapsed, StepMeta, StepRow, yieldToTextSelection } from "@/components/step-row"
import { useRowState } from "@/lib/row-open"
import { useStreamedText } from "@/hooks/use-streamed-text"
import type { StreamEffect } from "@/lib/stream-words"
import { resolveStreamEffect, useLayoutOptionsContext } from "@/lib/layout-options"
import { shortPath, toolHeading, type TaskNotification } from "@/lib/tools"
import { groupSourcesBySite, sourceLabel, type SourceSite, type TurnSources } from "@/lib/sources"
import { stripPromptSuggestions } from "@/lib/suggestions"
import { dominantTextDir } from "@/lib/text-direction"
import { cn } from "@/lib/utils"
import type { ConfigNoticeChange } from "@daedalus/protocol"
import { autonomyLine } from "@/lib/autonomy-text"
import type { AutonomyItem, CompactionItem, PlanItem, ShellItem, ThreadItem, VoiceItem } from "@/lib/store"

/* Explanatory agents emit their insight box as two backticked rule lines around
   the body — as markdown that's a pair of code chips with a wall of dashes.
   The rules are the frame, so drop them and render the body as a callout.
   Unterminated matches (still streaming) run to the end of the text. */
const INSIGHT_RE = /`?★[^\n]*?Insight[^\n]*\n([\s\S]*?)(?:\n?`?[─—–-]{5,}`?|$)/g

/* Codex's Plan mode wraps its proposal in a `<proposed_plan>` tag inside an
   ordinary assistant message. It is NOT an ACP plan: codex-acp sends no `plan`
   or `plan_update` frame for it, just the text with the tag in it — so without
   this the single most important thing in the turn arrives as undifferentiated
   prose wrapped in visible markup.

   Anchored to its own line at both ends, because agents talk ABOUT the tag as
   well as with it — this very thread contains "Wrap in <proposed_plan> so it
   renders…" in a question, and a loose pattern runs from that sentence to the
   real closing tag and swallows the conversation in between.

   Unterminated matches run to the end of the text, so a plan renders while it
   is still streaming instead of appearing only once it closes. That end-of-text
   test is `(?![\s\S])` and not `$` on purpose: `$` would need the `m` flag to
   pair with the line anchor, and under `m` it means end-of-LINE, which cuts
   every plan off after its first line. */
const PROPOSED_PLAN_RE =
  /(?:^|\n)<proposed_plan>[ \t]*\n([\s\S]*?)(?:\n[ \t]*<\/proposed_plan>|(?![\s\S]))/g

/* Structured output that agents demarcate inside plain text, because the
   protocol has no channel carrying it. Kept as a table rather than a chain of
   per-agent branches: a convention that earns a panel gets a row here, and the
   renderer never learns which agent it came from. */
const AGENT_BLOCKS = [
  { re: INSIGHT_RE, label: "Insight", mark: "★", accent: false },
  { re: PROPOSED_PLAN_RE, label: "Proposed plan", mark: "◆", accent: true },
] as const

function AgentBlock({
  label,
  mark,
  body,
  accent,
  stream,
  streaming,
}: {
  label: string
  mark: string
  body: string
  accent: boolean
  stream?: StreamEffect
  streaming: boolean
}) {
  return (
    <aside
      className={cn(
        // The card geometry every notice in the flow shares, minus the `my-2`:
        // this one sits inside prose that already spaces its blocks.
        CARD,
        "my-0",
        // A proposal is waiting on a decision, so it reads a shade louder than
        // an aside that is only explaining something.
        accent ? "border-s-2 border-s-primary" : "bg-muted"
      )}
    >
      <p className={cn(LABEL, "mb-1", accent && "text-primary")}>
        <span aria-hidden>{mark}</span> {label}
      </p>
      <ProseWithOpenui text={body} stream={stream} streaming={streaming} />
    </aside>
  )
}

/**
 * Agent prose on the row that is currently being written.
 *
 * A component rather than a hook call at the `case "agent"` site: the kind
 * switch in `RowView` is a chain of returns, so a hook there would be a
 * conditional one. Everything else about the row is unchanged — `item.text` is
 * still the whole message everywhere it is read (copy, sources, search); only
 * the painted slice is paced.
 */
export function StreamedAgentText({ text, streaming }: { text: string; streaming: boolean }) {
  /* Read here rather than in `Prose`: the reveal is chosen once per row being
     written, and `Prose` is drawn a thousand times in a long transcript —
     subscribing every one of them to the option store would be a thousand
     subscriptions for a value only the tail can use. */
  const painted = useStreamedText(text, streaming)
  /* A row that stopped being written is still revealing what it owed
     (`useStreamedText` drains rather than snapping), so the words it paints
     keep their arrival until it has caught up. */
  const revealing = streaming || painted.length < text.length
  const effect = useStreamEffect(revealing)
  return (
    <div className="contents" data-stream-idle={useStreamIdle(painted, revealing) || undefined}>
      <AgentText text={painted} stream={effect} streaming={streaming} />
    </div>
  )
}

/** How long the painted text must hold still before the sweep's edge settles:
 *  past any gap between two words of one answer, well short of the wait for a
 *  tool call the model has moved on to. */
const STREAM_IDLE_MS = 600

/** True once a live row has painted nothing new for `STREAM_IDLE_MS`. Being the
 *  tail of a running turn is not the same as being written: after its last
 *  word the model may spend minutes on a tool call (a subagent), and the ramp
 *  would hold the last words faded for all of it. The next word resets it. */
function useStreamIdle(painted: string, streaming: boolean): boolean {
  const [idle, setIdle] = React.useState(false)
  React.useEffect(() => {
    setIdle(false)
    if (!streaming) return
    const timer = window.setTimeout(() => setIdle(true), STREAM_IDLE_MS)
    return () => window.clearTimeout(timer)
  }, [painted, streaming])
  return idle
}

/** The effect this row should draw with, or nothing when it is not the row
 *  being written. Calm motion has already been folded in. */
function useStreamEffect(streaming: boolean): StreamEffect | undefined {
  const options = useLayoutOptionsContext()
  return streaming ? resolveStreamEffect(options) : undefined
}

/**
 * Any other prose being written live — today, an open thought's detail.
 *
 * The same two halves `StreamedAgentText` puts together, without the block
 * conventions: the pacer decides when each word lands, the per-word reveal
 * decides what landing looks like. A component for the same reason that one is
 * — `RowView`'s kind switch is a chain of returns, so a hook at the call site
 * would be a conditional one.
 *
 * Reasoning arrives in the burstiest shape the wire has (a model goes quiet and
 * then emits a paragraph at once), which is exactly what the pacer is for; and
 * `StepRow` mounts the detail only while it is open, so a thought expanded
 * halfway through starts from what is already there rather than replaying it.
 */
export function StreamedProse({
  text,
  streaming,
  className,
}: {
  text: string
  streaming: boolean
  className?: string
}) {
  const painted = useStreamedText(text, streaming)
  const revealing = streaming || painted.length < text.length
  const effect = useStreamEffect(revealing)
  return (
    <div className="contents" data-stream-idle={useStreamIdle(painted, revealing) || undefined}>
      <ProseWithOpenui text={painted} stream={effect} className={className} streaming={streaming} />
    </div>
  )
}

export function AgentText({
  text,
  stream,
  streaming = false,
}: {
  text: string
  stream?: StreamEffect
  /** The row is still being written — threaded to the openui view so a fence
      that has not closed yet draws as the program it currently is. */
  streaming?: boolean
}) {
  /* The suggestions fence never paints: its prompts live on the suggestion
     card under the answer (`suggestion-group.tsx`), and a raw fence in the
     painted answer is the machinery showing. Stripped for paint only —
     `item.text` is still whole everywhere it is read (copy, search, the
     journal). */
  const painted = stripPromptSuggestions(text)
  const blocks = AGENT_BLOCKS.flatMap(({ re, label, mark, accent }) =>
    [...painted.matchAll(re)].map((m) => ({
      start: m.index,
      end: m.index + m[0].length,
      body: m[1],
      label,
      mark,
      accent,
    }))
  ).sort((a, b) => a.start - b.start)
  /* Every run of prose goes through `ProseWithOpenui`, which is what turns a
     fenced `openui-lang` program into the view it describes — and it has to be
     every run, including this fast path.

     It was only the tail of a message that *also* carried a marked block, so a
     fence in an ordinary answer never reached the renderer at all: the message
     that reported this was drawn as its own source. The fences and the marks are
     independent conventions that happen to share a paragraph, and neither may
     gate the other. */
  if (blocks.length === 0)
    return <ProseWithOpenui text={painted} stream={stream} streaming={streaming} />

  const parts: React.ReactNode[] = []
  let cut = 0
  for (const block of blocks) {
    // Two conventions claiming the same span: the earlier one already took it.
    if (block.start < cut) continue
    if (block.start > cut)
      parts.push(
        <ProseWithOpenui
          key={cut}
          text={painted.slice(cut, block.start)}
          stream={stream}
          streaming={streaming}
        />
      )
    parts.push(
      <AgentBlock key={block.start} {...block} stream={stream} streaming={streaming} />
    )
    cut = block.end
  }
  /* The tail is the *message's* tail, so only the last run of prose asks for a
     reveal — handing it to every part would give each one a ramp of its own and
     soften text that was settled paragraphs ago. */
  if (cut < painted.length)
    parts.push(
      <ProseWithOpenui key={cut} text={painted.slice(cut)} stream={stream} streaming={streaming} />
    )

  return <div className="flex min-w-0 flex-col gap-3">{parts}</div>
}

const compactTokens = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1000)}k` : String(n)

/* ── The transcript's alert vocabulary ──
   Four shapes say "something happened" in the flow, and they are deliberately
   four rather than one — the difference is what the reader has to do about it:

   — `AlertCard` (here): something the app reports, read and moved past. An
     error, or a task reporting back. The stock `Notice` in the told card's
     geometry (`my-2 rounded-xl p-3`, `CARD`'s), a tone, a leading glyph and a
     stack of lines; `TaskNotificationCard` wears it. `ErrorRow` does not any
     more: a failure is drawn in the foot status line's shape
     (`harness-status`), so the two failure surfaces read alike.
   — `AgentRequestCard` (`agent-request.tsx`): something *waiting on the
     reader* — an approval, a question, a held turn. A roomy, borderless tinted
     stack, because it is the one place the app asks rather than tells.
   — the interrupt rule (`thread-items/rows.tsx`): a break in the conversation
     with one line of what happened, no body to read.
   — `Notice` (`components/notice.tsx`): NOT a transcript shape — it belongs to
     the app's surfaces (a page, a dialog, the composer's strip). A transcript
     alert is a card in a column of conversation; a notice is a box on a page.

   The first two carry a payload with a tone and a glyph, which is the part that
   really was three copies of the same markup; the last two are single-purpose
   and share nothing worth extracting. */
const AlertCard = React.memo(function AlertCard({
  tone,
  icon,
  children,
}: {
  tone: "error" | "warn" | "neutral"
  /** The leading glyph, tone-coloured by the caller. */
  icon: React.ReactNode
  children: React.ReactNode
}) {
  return (
    /* The stock alert (`Notice`), with no live-region role: a replayed
       transcript mounts every one of these at once, and they are history, not
       news. */
    <Notice tone={tone} icon={icon} size="md" role={undefined} className="my-2 rounded-xl p-3">
      {children}
    </Notice>
  )
})
AlertCard.displayName = "AlertCard"

/**
 * A background task reporting back.
 *
 * The runtime announces the end of the task as a synthetic user turn holding a
 * `<task-notification>` block (parsed in lib/tools). It is the other half of
 * the launch — the Workflow row started it, this says how it went — so it gets
 * a card of its own rather than a rule, and the failures are the point of it:
 * an audit where every stage died on a rate limit produced nothing, and the
 * only honest way to show that is to say so.
 */
export const TaskNotificationCard = React.memo(function TaskNotificationCard({
  id,
  task,
  at,
  showTimestamp,
}: {
  /** The item it is drawn for, so an opened card survives dormancy. */
  id?: string
  task: TaskNotification
  at?: number
  showTimestamp?: boolean
}) {
  const [open, setOpen] = useRowState(id, false)
  const failed = task.failures.length > 0 || task.status === "failed"
  /* Every stage of a fan-out usually fails for ONE reason (a rate limit, a
     dead endpoint). Listing it five times buries the sentence; the stages that
     share a message are named together in front of it. */
  const grouped = React.useMemo(() => {
    const byMessage = new Map<string, string[]>()
    for (const failure of task.failures) {
      // A lone stage's reason is usually already the tail of the summary.
      if (task.summary?.includes(failure.message)) continue
      byMessage.set(failure.message, [...(byMessage.get(failure.message) ?? []), failure.label])
    }
    return [...byMessage.entries()].map(([message, labels]) => ({ message, labels }))
  }, [task.failures, task.summary])

  const stats = [
    task.agentCount !== undefined && `${task.agentCount} agents`,
    task.agentsDone ? `${task.agentsDone} finished` : null,
    task.agentsError ? `${task.agentsError} failed` : null,
    task.durationMs !== undefined && formatElapsed(task.durationMs),
    task.subagentTokens !== undefined && `${compactTokens(task.subagentTokens)} tokens`,
  ].filter((entry): entry is string => typeof entry === "string")

  return (
    <AlertCard
      tone={failed ? "error" : "neutral"}
      icon={
        failed ? (
          <TriangleAlertIcon className="text-destructive" />
        ) : (
          <ListTodoIcon className="text-muted-foreground" />
        )
      }
    >
      <p dir={dominantTextDir(task.summary ?? "")} className={cn("font-medium", failed ? "text-destructive" : "text-foreground")}>
        {task.summary ?? "Background task finished"}
      </p>
      {stats.length > 0 && (
        <p dir="ltr" className="text-xs tabular-nums text-muted-foreground">{stats.join(" · ")}</p>
      )}
      {grouped.map(({ message, labels }, index) => (
        <div key={index} className="space-y-1">
          <p className="flex flex-wrap gap-1">
            {labels.map((label) => (
              <Badge key={label} variant="destructive" className="font-mono">
                <bdi dir={dominantTextDir(label)}>{label}</bdi>
              </Badge>
            ))}
          </p>
          <p dir={dominantTextDir(message)} className="text-xs text-muted-foreground">{message}</p>
        </div>
      ))}
      {task.result && (
        <Disclosure open={open} onToggle={() => setOpen((value) => !value)}>
          {open ? "Hide result" : "Show result"}
        </Disclosure>
      )}
      {open && task.result && <SmartBlock text={task.result} />}
      {/* The per-agent journal is still on disk, and the panel on the
          launch row above is already tailing it — so this says where the
          detail lives rather than repeating it here. */}
      {task.transcriptDir && (
        <p className="truncate font-mono text-xs text-muted-foreground" title={task.transcriptDir}>
          {shortPath(task.transcriptDir, 60)}
        </p>
      )}
      {showTimestamp && <Timestamp at={at} />}
    </AlertCard>
  )
})
TaskNotificationCard.displayName = "TaskNotificationCard"

/** The one action pill of an error or a status line (Continue, Retry, Reconnect…).
    Tinted in the card's tone (`.status-action`, index.css "A status card"), so
    the thing to do next is the one coloured control in the row. */
export function ActionPill({ variant = "outline", className, ...props }: Omit<React.ComponentProps<typeof Button>, "size">) {
  return <Button variant={variant} size="xs" className={cn(variant === "outline" && "status-action", className)} {...props} />
}

/** "Show details" in a status card's action row: the same button family as the
    actions beside it, its chevron standing on the text column the row starts at
    (`STATUS_ACTIONS`'s `-ms-2` against the button's own `pl-2`). */
export function DetailsToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <Button variant="ghost" size="xs" aria-expanded={open} onClick={onToggle} className="text-muted-foreground hover:text-foreground">
      <ChevronRightIcon data-icon="inline-start" className={cn("transition-transform duration-200", open && "rotate-90")} />
      {open ? "Hide details" : "Show details"}
    </Button>
  )
}

/** A status line's action row: starts on the title's column, and pulls in by a
    ghost button's padding so the first control's glyph stands on that column. */
export const STATUS_ACTIONS = "-ms-2 flex flex-wrap items-center gap-1 pt-1 *:first:ps-2"
/** A status line's body: under the sentence, on the step rows' title column.

    `pt-0.5` rather than nothing: the sentence's own line box is `leading-6`, so a
    paragraph that started flush would read as a second half of the headline.
    The first child's top margin is cancelled (`*:first:mt-0`), because a
    paragraph's own margin on top of that padding put the body 12px under a
    sentence that sits 4px from its neighbours. */
export const STATUS_BODY = "min-w-0 space-y-1 ps-(--step-indent) pt-0.5 text-sm *:first:mt-0"

/* ── A setting that changed ──
   The row for a `config_notice`: a setting a person moved, said in the
   transcript because the menu only ever shows where the thread *is*, and the
   record of when it moved is the reason to read back at all.

   It used to print the two readings it was diffed from, joined by an arrow —
   `MCP: Harness, Autosense, …, Trackright → Harness, Autosense, …, Trackright,
   Bugsnag`. That is the whole catalogue twice to report one addition, and it
   wraps to three lines the moment a library outgrows a row. So:

   — **A set says what moved.** `MCP` + `Bugsnag` when one was added, `- ` for
     one taken away, and `3 added, 1 removed` past the point the names stop
     being worth reading. Names, because "which server" is the question.
   — **A value says the pair.** `Model Fast → Smart` is the change; there is
     nothing to shorten and both ends are the fact.
   — **A line with no reading at all** (`Forked from "…"`, a dropped staged
     change) is prose, said as it was sent.

   It is a line about the thread rather than a break in it, so it is not the
   interrupt rule — and it is not a card either. It was one (a border, a fill,
   a shadow, the new value in bold), and a bookkeeping line then outweighed the
   answer under it. Now it is a bare muted line in the meta scale: the only
   foreground on it is the value the thread moved to, and a reason riding that
   value (`Refactorer — 67% match …`, the classifier's) is a footnote after it. */

/** Past this many names on one side, the row counts them instead of listing —
    `MCP +9` says the same thing as nine chips and does not wrap to a page. */
const DELTA_NAMES_MAX = 4

const DeltaName = React.memo(function DeltaName({
  name,
  added,
}: {
  name: string
  added: boolean
}) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-px font-medium",
        added ? "bg-success/12 text-success" : "bg-destructive/10 text-destructive line-through decoration-destructive/40"
      )}
      title={`${added ? "Added" : "Removed"}: ${name}`}
    >
      <span className="truncate">{name}</span>
    </span>
  )
})
DeltaName.displayName = "DeltaName"

/** One side of a set's delta: the names while they are few, the count after. */
function deltaNames(names: string[], added: boolean) {
  if (names.length === 0) return null
  if (names.length > DELTA_NAMES_MAX) {
    return (
      <span className={cn("font-medium tabular-nums", added ? "text-success" : "text-destructive")}>
        {added ? "+" : "−"}
        {names.length}
      </span>
    )
  }
  return names.map((name) => <DeltaName key={name} name={name} added={added} />)
}

export const ConfigChangeRow = React.memo(function ConfigChangeRow({
  change,
  text,
  at,
  showTimestamp,
}: {
  /** The delta, when the server sent one. Absent on old journals. */
  change?: ConfigNoticeChange
  /** The row as the server wrote it — the fallback, and the source of the
      setting's name when there is no `change`. */
  text: string
  at?: number
  showTimestamp?: boolean
}) {
  /* `Label: detail` — the shape every notice has, whether or not it carries a
     `change`: a notice with no reading (`Forked from "…"`) still names itself
     this way. A name that is not one is the whole line. */
  const parsed = /^([^:]{1,40}):\s+([\s\S]+)$/.exec(text)
  const label = change?.label ?? parsed?.[1]
  const body = change ? undefined : parsed?.[2]
  const added = change?.added ?? []
  const removed = change?.removed ?? []
  const isSet = change !== undefined && (change.added !== undefined || change.removed !== undefined)
  /* A value change — the pair — is only worth an arrow when both ends are
     known; a thread's first model has no `from`. */
  const pair = change && !isSet ? (change.from !== undefined ? [change.from, change.to] : null) : null
  /* A classifier's pick carries why after the value it chose
     (`Refactorer — 67% match for your first message; …`). The value is the
     change; the rest is said, quieter, after it. */
  const cut = pair ? pair[1].indexOf(" — ") : -1
  const value = pair ? (cut > 0 ? pair[1].slice(0, cut) : pair[1]) : undefined
  const why = pair && cut > 0 ? pair[1].slice(cut + 3) : undefined

  return (
    <div className="flex justify-center py-1.5">
      <div className="flex min-w-0 max-w-full items-start gap-2 px-2 text-xs text-muted-foreground">
        <SettingsIcon aria-hidden className="mt-0.5 size-3 shrink-0 opacity-70" />
        {/* Two lines: what moved, then — quiet, on its own line — why it moved.
            A classifier's reason is a sentence, and sharing a row with the value
            it explains turned one setting into an unbroken run of text. */}
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            {label && <span className="shrink-0 font-medium">{label}</span>}
            {isSet ? (
              <>
                {deltaNames(added, true)}
                {deltaNames(removed, false)}
                {added.length === 0 && removed.length === 0 && (
                  <span className="text-muted-foreground">unchanged</span>
                )}
              </>
            ) : pair ? (
              <span className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <span className="sr-only">changed from</span>
                <span className="min-w-0 truncate line-through decoration-border">{pair[0]}</span>
                <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-border" />
                <span className="sr-only">to</span>
                <span className="min-w-0 truncate font-medium text-foreground/85" title={value}>
                  {value}
                </span>
              </span>
            ) : (
              <span className="min-w-0 text-pretty wrap-anywhere">{body ?? change?.to ?? text}</span>
            )}
          </div>
          {why && <span className="min-w-0 text-pretty wrap-anywhere opacity-80">{why}</span>}
        </div>
        {showTimestamp && <Timestamp at={at} className="ml-auto shrink-0" />}
      </div>
    </div>
  )
})
ConfigChangeRow.displayName = "ConfigChangeRow"

/**
 * A failure, in the flow of the conversation. Loud enough not to be missed and
 * quiet enough not to be a modal: the headline says what the app was trying to
 * do, the line under it says why it failed, and the agent's own account of it
 * (a stack, a JSON-RPC `data` blob) stays folded until asked for — that text is
 * for debugging, and putting it on screen unbidden buries the sentence that
 * actually helps. Retry re-sends the exact prompt that died.
 */
export const ErrorRow = React.memo(function ErrorRow({
  item,
  onRetry,
  onRetryAsPaths,
  onContinue,
  onDismiss,
  showTimestamp = false,
  compact = false,
}: {
  item: Extract<ThreadItem, { kind: "error" }>
  /** The foot's status says this failure in full: title and Copy only here. */
  compact?: boolean
  onRetry?: () => void
  /** Present on the newest row of a turn the agent's process ended under —
      the same "Continue." the interrupt rule sends. */
  onContinue?: () => void
  /** Offered only for the failure the capability story exists around: a turn
      that died carrying attachments that were delivered *inline*. It re-sends
      the same bytes pinned to the materialise-and-link branch. */
  onRetryAsPaths?: () => void
  onDismiss?: () => void
  showTimestamp?: boolean
}) {
  const [open, setOpen] = useRowState(item.id, false)
  const navigate = useNavigate()
  /* A missing binary is a setup step, not a fault in the turn: amber, with
     the line that fixes it where it can be copied. */
  const missing = item.notInstalled
  const severity = missing ? "warning" : item.severity
  /* Retry is a text path by construction — `turn_ended` carries the prompt,
     never the bytes — so a turn that had an image says so rather than quietly
     producing prose about a picture that is no longer there. */
  const carried = (item.retryAttachments?.length ?? 0) > 0
  const retryLabel = carried ? "Retry (text only)" : "Retry"
  /* Never gated on `detail`. A failure with only a headline and a reason is
     still a failure someone has to paste into an issue — and it is the case
     with the *least* to select by hand, since there is no expandable well
     under it holding the text. */
  const full = [item.title, item.reason, missing?.install, item.detail].filter(Boolean).join("\n")
  // The pill buttons stay — they are the discoverable path. The menu repeats them.
  const menuItems: MenuItemSpec[] = [
    ...(onRetry ? [{ label: retryLabel, icon: <RotateCwIcon />, onClick: onRetry }] : []),
    ...(onRetryAsPaths
      ? [{ label: "Retry as file paths", icon: <PaperclipIcon />, onClick: onRetryAsPaths }]
      : []),
    { label: "Copy", icon: <CopyIcon />, onClick: () => copyText(full) },
    ...(onDismiss ? [{ label: "Dismiss", onClick: onDismiss }] : []),
  ]
  if (compact)
    return (
      <div className="flex min-w-0 items-start gap-2 text-sm leading-6 text-muted-foreground select-text">
        <span className="flex h-6 w-4 shrink-0 items-center justify-center">
          <TriangleAlertIcon className="size-3" />
        </span>
        <span className="min-w-0 truncate">{item.title}</span>
        <CopyButton text={full} size="icon-xs" className="text-muted-foreground hover:text-foreground" />
      </div>
    )
  /* Drawn as the foot's status line is (`thread-status.tsx`): a soft tinted
     panel in the tone, the glyph in the step rows' mark column, the headline on
     one 24px line, and everything under it — the reason, the fold, the
     actions — indented to the text. A boxed card here sat beside that line
     saying the same kind of thing in a different voice. The agent's own
     reports come softer (`ErrorItem.severity`): a warning in amber, an info
     note muted. */
  const tone = severity === "warning" ? "warn" : severity === "info" ? "neutral" : "error"
  /* `data-ground`: a failure is an interruption, so its line keeps the one wash
     in this design (index.css, "A status line"). It is a bare line otherwise. */
  return (
    <ItemContextMenu
      items={menuItems}
      className="select-text"
      onContextMenu={yieldToTextSelection}
    >
      {/* A failure is an interruption, so its line keeps the one wash this
          design allows; everything else stands on the transcript bare. */}
      <div className="harness-status" data-tone={tone} data-ground={tone === "error" ? "" : undefined}>
        <div
          className={cn(
            "flex min-w-0 items-start gap-2 text-sm leading-6",
            tone === "warn" ? "text-warning" : tone === "neutral" ? "text-muted-foreground" : "text-destructive"
          )}
        >
          <span className="harness-status-figure">
            {tone === "neutral" ? (
              <InfoIcon aria-hidden className="size-4" />
            ) : tone === "warn" ? (
              <TriangleAlertIcon aria-hidden className="size-4" />
            ) : (
              <XCircleIcon aria-hidden className="size-4" />
            )}
          </span>
          <p className="min-w-0 flex-1 font-medium text-pretty">{item.title}</p>
          {showTimestamp && <Timestamp at={item.at} />}
        </div>
        <div className={STATUS_BODY}>
          {item.reason && (
            <p className="max-w-prose leading-relaxed text-muted-foreground">{item.reason}</p>
          )}
          {missing?.install && (
            <code className="block w-fit max-w-full rounded-md bg-muted px-2 py-1 font-mono text-xs break-all text-foreground select-text">
              {missing.install}
            </code>
          )}
          {open && item.detail && (
            <pre className="max-h-56 overflow-auto rounded-lg bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap text-foreground">
              {item.detail}
            </pre>
          )}
          {/* One row for everything the line offers, the fold leading it —
              the status line's order, so the two read alike. */}
          <div className={STATUS_ACTIONS}>
            {item.detail && <DetailsToggle open={open} onToggle={() => setOpen((v) => !v)} />}
            {missing && (
              <ActionPill onClick={() => void navigate("/settings/agents")}>
                <SettingsIcon />
                Open Agents settings
              </ActionPill>
            )}
            {onContinue && (
              <ActionPill
                onClick={onContinue}
                title="Start the agent again and ask it to pick up where it stopped"
              >
                <PlayIcon />
                Continue
              </ActionPill>
            )}
            {onRetry && (
              <ActionPill
                onClick={onRetry}
                title={
                  carried
                    ? "Send that message again — the attachments do not travel with it"
                    : "Send that message again"
                }
              >
                <RotateCwIcon />
                {retryLabel}
              </ActionPill>
            )}
            {onRetryAsPaths && (
              <ActionPill
                onClick={onRetryAsPaths}
                title="Send it again with the files written into the workspace and named by path, rather than inlined"
              >
                <PaperclipIcon />
                Retry as file paths
              </ActionPill>
            )}
            <CopyButton
              text={full}
              label="Copy"
              size="xs"
              className="text-muted-foreground hover:text-foreground"
            />
            {onDismiss && (
              <ActionPill variant="ghost" className="text-muted-foreground" onClick={onDismiss}>
                Dismiss
              </ActionPill>
            )}
          </div>
        </div>
      </div>
    </ItemContextMenu>
  )
})
ErrorRow.displayName = "ErrorRow"

/** A context compaction, in the place in the transcript where it happened —
    the marker saying the history above it is no longer what the agent can see.
    A step row like any other, with the retained summary folded behind it: the
    summary is the only part anyone reads twice, and it can be long. */
export const CompactionStep = React.memo(function CompactionStep({
  item,
  showTimestamp,
}: {
  item: CompactionItem
  showTimestamp?: boolean
}) {
  const running = item.status === "in_progress"
  const failed = item.status === "failed"
  const cancelled = item.status === "cancelled"
  /* While it runs the working line at the foot already says "Compacting the
     context", so the row says nothing of its own until there is a summary
     streaming in to hold — otherwise the same sentence is on screen twice. */
  const label = running
    ? "Context summary"
    : failed
      ? "Compaction failed"
      : cancelled
        ? "Compaction cancelled"
        : "Context compacted"
  // A failure explains itself even with no summary; a summary is worth opening
  // on any status. Nothing to show means a plain rule with no affordance.
  const detail =
    item.summary.length > 0 || item.error ? (
      <div className="min-w-0 space-y-2">
        {item.error && (
          <div className="flex items-start gap-2">
            <p className="min-w-0 flex-1 text-sm text-destructive">{item.error}</p>
            <CopyButton text={item.error} size="icon-xs" className="shrink-0 text-destructive" />
          </div>
        )}
        {item.summary.map((block, i) => (
          <ContentBlockView key={i} block={block} />
        ))}
      </div>
    ) : undefined

  if (running && !detail) return null
  return (
    <StepRow
      icon={FoldVerticalIcon}
      status={running ? "in_progress" : failed ? "failed" : null}
      mono={false}
      target={label}
      metric={[showTimestamp && item.at !== undefined ? <Timestamp at={item.at} compact /> : null]}
      detail={detail}
      persistKey={item.id}
    />
  )
})
CompactionStep.displayName = "CompactionStep"

/**
 * A question the harness answered for the user, in the transcript where it
 * happened.
 *
 * This row is the audit trail. The live permission card appears and resolves
 * itself under a watching reader, but neither event is journaled — so for a run
 * that fired on a schedule with nobody attached, and for every reload
 * afterwards, this is the only thing in the thread that says the agent asked at
 * all. It is drawn as a real row and not a muted aside for that reason: what it
 * records is the moment a routine did something no one was consulted about.
 *
 * `attention` is the ask-timeout, which is a different fact from any stance —
 * nobody came — and is the state a person can act on, so it takes the failed
 * tint the rest do not.
 */
export const AutonomyStep = React.memo(function AutonomyStep({
  item,
  showTimestamp,
}: {
  item: AutonomyItem
  showTimestamp?: boolean
}) {
  const line = autonomyLine(item)
  return (
    <StepRow
      icon={line.attention ? UserRoundXIcon : ShieldCheckIcon}
      status={line.attention ? "failed" : null}
      mono={false}
      target={line.title}
      metric={[showTimestamp && item.at !== undefined ? <Timestamp at={item.at} compact /> : null]}
      detail={<p className="text-sm leading-relaxed text-muted-foreground">{line.detail}</p>}
      persistKey={item.id}
    />
  )
})
AutonomyStep.displayName = "AutonomyStep"

/**
 * A line of the voice conversation, where it was said. Not a step: nothing was
 * invoked and nothing expands. It is drawn as the chat draws the same two
 * speakers — the person's line a tinted bubble to the end, the voice model's a
 * bubble to the start — so a call reads as the conversation it is. The one
 * difference is the voice model's ground (`muted`): it is not the agent, whose
 * own answer is the plain, unboxed row beside it.
 */
export const VoiceStep = React.memo(function VoiceStep({
  item,
  showTimestamp,
}: {
  item: VoiceItem
  showTimestamp?: boolean
}) {
  const user = item.role === "user"
  return (
    <Message align={user ? "end" : undefined} className={cn("flex-col gap-1 py-(--transcript-air)", user ? "items-end" : "items-start")}>
      <MessageContent>
        <Bubble variant={user ? "tinted" : "muted"} align={user ? "end" : undefined}>
          <BubbleContent
            dir={dominantTextDir(item.text)}
            title={user ? "Said by voice" : "Voice"}
          >
            <p className="text-pretty whitespace-pre-wrap">{item.text}</p>
          </BubbleContent>
        </Bubble>
      </MessageContent>
      {showTimestamp && item.at !== undefined && <Timestamp at={item.at} className={user ? "pr-1" : undefined} />}
    </Message>
  )
})
VoiceStep.displayName = "VoiceStep"

/**
 * A `!` command the reader ran against the thread's project, in the transcript
 * where it ran.
 *
 * **Drawn as a Bash step, because that is what it is.** The agent did not make
 * this call and was not told about it, but the thing itself — a shell line and
 * its stream — is exactly an `execute` tool call, so it is drawn the way the app
 * draws one: the same kind icon, the same heading rule (`toolHeading`, which
 * turns a recognisable command into a sentence and leaves the rest as written),
 * and the same `ShellPane` body. Two vocabularies for one act is the thing that
 * reads as a bug.
 *
 * Folded like a Bash step, and drawn from the moment the line starts — a
 * command that showed nothing until it finished would read as one that was
 * ignored. What sets it apart is said rather than shaped: the row wears a "Not
 * sent to the agent" chip, because a line the reader ran is the one step in the
 * transcript the agent never saw. It stood on a tinted wash as well; the
 * outline draws nothing round a row, and the chip is the half that says it.
 */
export const ShellStep = React.memo(function ShellStep({
  item,
  showTimestamp,
}: {
  item: ShellItem
  showTimestamp?: boolean
}) {
  const view = useLayoutOptionsContext()
  const running = item.status === "running"
  const failed = !running && item.exitCode !== null && item.exitCode !== 0
  /* The heading an *agent's* Bash call for this same line would get, from the
     one rule that decides these (`lib/tools/heading.ts`). */
  const heading = toolHeading({ title: "", rawInput: { command: item.command }, toolKind: "execute" })
  return (
    <StepRow
      icon={KIND_ICONS.execute}
      iconAccent={KIND_COLORS.execute}
      status={running ? "in_progress" : failed ? "failed" : null}
      target={heading.title}
      chip={
        <span
          className={cn(CHIP, KIND_CHIPS.execute, KIND_COLORS.execute, "shrink-0 whitespace-nowrap font-sans")}
          title="You ran this with `!`. The agent was not told about it and did not see its output."
          aria-label="Not sent to the agent"
        >
          {/* Short on a narrow panel so the title line keeps room for the
              command; the full sentence from a panel that has the width. */}
          <span aria-hidden className="@panel-sm:hidden">Not sent</span>
          <span aria-hidden className="hidden @panel-sm:inline">Not sent to the agent</span>
        </span>
      }
      /* The command under the sentence, the way a Bash step carries it. The pane
         below says it again in full — which is also what a Bash step does. */
      caption={view.showToolCommand ? heading.detail : undefined}
      mono={!heading.prose}
      metric={[
        failed ? <span className="font-mono text-destructive">exit {item.exitCode}</span> : null,
        showTimestamp && item.at !== undefined ? <Timestamp at={item.at} compact /> : null,
      ]}
      detail={
        <>
          <ShellPane
            command={item.command}
            output={item.output}
            failed={failed}
            running={running}
            /* A settled run that printed nothing says so; a Bash step leaves the
               command line standing alone, and a `!` row has no agent prose
               around it to carry that meaning. */
            emptyNote={running ? undefined : "No output."}
          />
          {item.timedOut && (
            <p className="text-xs text-muted-foreground">
              Stopped at the timeout — this is what it printed first.
            </p>
          )}
        </>
      }
      /* "Expand `!` command output", the way a tool row takes "Expand tool
         output": a default the reader's click outranks. */
      defaultOpen={view.expandShellCommands}
      openSetting={view.expandShellCommands}
      persistKey={item.id}
    />
  )
})
ShellStep.displayName = "ShellStep"

/**
 * A run of `!` commands the reader ran back to back, folded into one row — the
 * same shape as a folded tool run, and for the same reason: the counting line
 * answers "what did I just do" and the blocks under it answer "do I need to read
 * it". Opens on its own while a command is still running, because that is the
 * one thing on the row worth watching.
 */
export const ShellRun = React.memo(function ShellRun({
  items,
  showTimestamps,
}: {
  items: ShellItem[]
  showTimestamps?: boolean
}) {
  const running = items.some((item) => item.status === "running")
  const failed = items.filter(
    (item) => item.status === "done" && item.exitCode !== null && item.exitCode !== 0
  ).length
  /* Derived, never seeded — the `useState` trap the view options document: a run
     that mounted live would stay open for ever, one rebuilt from the journal
     would stay shut. The reader's choice, once made, outranks both. */
  const [choice, setChoice] = useRowState<boolean | null>(items[0] && `shells:${items[0].id}`, null)
  const open = choice ?? running
  return (
    <div data-open={open ? "" : undefined} data-live={running ? "" : undefined} className="step-group">
      {/* A tool group's header (thread-items/rows.tsx): the disclosure in the
          mark's slot, then the count, then the readings at the line's end. */}
      <button type="button" onClick={() => setChoice(!open)} aria-expanded={open} data-group-head="" className={GROUP_HEAD}>
        <GroupChevron open={open} live={running} />
        <span
          className={cn(
            "min-w-0 truncate text-sm leading-6 text-muted-foreground",
            running && "harness-shimmer"
          )}
        >
          {items.length} commands
        </span>
        <StepMeta
          className="ms-auto"
          parts={[failed > 0 ? <span className="text-destructive">{failed} failed</span> : null]}
        />
      </button>
      {open && (
        /* The commands are a group, standing in from the header like any
           other group's rows. */
        <div className="steps">
          {items.map((item) => (
            <ShellStep key={item.id} item={item} showTimestamp={showTimestamps} />
          ))}
        </div>
      )}
    </div>
  )
})
ShellRun.displayName = "ShellRun"

/** How many site icons the folded Sources header stacks before a +N. */
const SOURCE_FACES = 5

/**
 * The pages a turn's answer rests on, under the answer: what the agent read
 * and what it cited, grouped by site (see lib/sources for what counts). A
 * search row above lists everything the agent *saw*; this is the short list of
 * what it used, which is the one a reader wants to follow. The header is the
 * glance — a face per site and the counts — and opening it lists each site
 * with its pages under it. Drawn only once the turn has ended — mid-turn the
 * list would grow under the reader's cursor.
 */
export const SourcesStrip = React.memo(function SourcesStrip({ turn }: { turn: TurnSources }) {
  const sites = React.useMemo(() => groupSourcesBySite(turn.sources), [turn.sources])
  const [open, setOpen] = useRowState(turn.sources[0] && `sources:${turn.sources[0].url}`, false)
  if (sites.length === 0) return null
  const pages = turn.sources.length
  const consulted = [
    turn.searches > 0 && `${turn.searches} ${turn.searches === 1 ? "search" : "searches"}`,
    turn.fetches > 0 && `${turn.fetches} ${turn.fetches === 1 ? "page read" : "pages read"}`,
  ].filter(Boolean)
  const faces = sites.slice(0, SOURCE_FACES)
  const hidden = sites.length - faces.length
  return (
    <div className="mt-1 mb-2 min-w-0 overflow-hidden rounded-xl border bg-card/40">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-start transition-colors duration-150 hover:bg-muted/60"
      >
        <span className={LABEL}>Sources</span>
        <span aria-hidden className="flex shrink-0 items-center -space-x-1">
          {faces.map((site) => (
            <span key={site.host} className="grid size-5 place-items-center rounded-full bg-background ring-2 ring-background">
              <Favicon url={site.sources[0].url} className="size-3.5 rounded-full" />
            </span>
          ))}
          {hidden > 0 && (
            <span className="grid size-5 place-items-center rounded-full bg-muted text-3xs text-muted-foreground ring-2 ring-background">
              +{hidden}
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {sites.length} {sites.length === 1 ? "site" : "sites"}
          {pages > sites.length && ` · ${pages} pages`}
        </span>
        {consulted.length > 0 && (
          <span className="hidden shrink-0 text-xs text-muted-foreground/80 @panel-sm:inline">
            {consulted.join(" · ")}
          </span>
        )}
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-200", open && "rotate-90")}
        />
      </button>
      {open && (
        <ul className="divide-y border-t">
          {sites.map((site) => (
            <SourceSiteGroup key={site.host} site={site} />
          ))}
        </ul>
      )}
    </div>
  )
})
SourcesStrip.displayName = "SourcesStrip"

/** One site in the Sources card: its face and host, whether the agent read it,
    and each page it used from there as a link under the host. */
function SourceSiteGroup({ site }: { site: SourceSite }) {
  const openSource = useSourceOpener()
  return (
    <li className="min-w-0 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <Favicon url={site.sources[0].url} className="size-4" />
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{site.host}</span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {site.fetched ? "read" : "cited"}
          {site.sources.length > 1 && ` · ${site.sources.length} pages`}
        </span>
      </div>
      <ul className="mt-1 ml-[7px] space-y-0.5 border-l pl-4">
        {site.sources.map((source) => (
          <li key={source.url} className="min-w-0">
            <a
              href={source.url}
              target="_blank"
              rel="noreferrer noopener"
              onClick={(event) => openSource(event, source.url)}
              title={source.title ? `${source.title}\n${source.url}` : source.url}
              className="block truncate text-xs leading-5 text-muted-foreground transition-colors hover:text-foreground hover:underline"
            >
              {sourceLabel(source)}
            </a>
          </li>
        ))}
      </ul>
    </li>
  )
}

/** ACP's plan as a checklist, drawn as what it changed since the last one. */
function PlanChecklist({ item }: { item: PlanItem }) {
  const previous = usePreviousChecklist(item)
  const todos = React.useMemo(() => checklistEntries(item), [item])
  return <TodoList todos={todos} previous={previous} />
}

/**
 * The thread's plan as the BOARD has it, drawn as a plan step — for a thread
 * whose transcript does not already end on that plan: a restart, a replay from
 * a journal older than the plan, a plan a person edited in the detail panel, or
 * one another device wrote. Without it a thread that resumed its work showed no
 * plan at all until the agent happened to write another one.
 */
export const BoardPlanStep = React.memo(function BoardPlanStep({
  plan,
}: {
  plan: { task: { id: string; key: string; title: string; status: string } | null; markdown: string; todos: { id: string; text: string; status: "pending" | "in_progress" | "completed" }[]; rev: string }
}) {
  const todos = React.useMemo(
    () => plan.todos.map((t) => ({ content: t.text, key: t.id, status: t.status })),
    [plan.todos]
  )
  const done = todos.filter((t) => t.status === "completed").length
  const current = todos.find((t) => t.status === "in_progress")
  const next = current ?? todos.find((t) => t.status !== "completed")
  const navigate = useNavigate()
  const task = plan.task
  return (
    <StepRow
      icon={ListTodoIcon}
      status={current ? "in_progress" : next ? null : "completed"}
      mono={false}
      target={task ? `Plan · ${task.key}` : "Plan"}
      caption={next ? next.content : "all steps complete"}
      metric={[`${done}/${todos.length}`]}
      /* The prose is the plan's reasoning; clipped, it reads like the sentence
         under a heading and unfolds with the step. */
      detail={
        <div className="flex min-w-0 flex-col gap-2 px-2 pb-2">
          <TodoChecklist items={todos} className="-mx-2" />
          {plan.markdown && (
            <div className="max-h-60 overflow-y-auto overscroll-contain rounded-lg bg-muted/40 px-2 py-1.5">
              <Prose text={plan.markdown} className="text-sm" />
            </div>
          )}
        </div>
      }
      control={
        task ? (
          <Button
            variant="ghost"
            size="xs"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            title={task.title}
            onClick={(event) => {
              event.stopPropagation()
              void navigate(`/board?task=${encodeURIComponent(task.id)}`)
            }}
          >
            Open on board
          </Button>
        ) : undefined
      }
      persistKey={`board-plan:${plan.rev}`}
    />
  )
})
BoardPlanStep.displayName = "BoardPlanStep"

export const PlanStep = React.memo(function PlanStep({ item }: { item: PlanItem }) {
  /* A plan the agent wrote as prose, or parked in a file. Neither has entries,
     so there is no progress to count and nothing to tick off — the content IS
     the plan. Rendering it as an empty checklist (which is what happened before
     these two variants were handled) said the agent had planned nothing. */
  if (item.markdown !== undefined || item.uri !== undefined) {
    return (
      <StepRow
        icon={ListTodoIcon}
        status={null}
        mono={false}
        target={item.uri ? shortPath(item.uri) : "plan"}
        detail={
          item.markdown !== undefined ? (
            <Prose text={item.markdown} />
          ) : (
            <span className="font-mono text-sm text-muted-foreground">{item.uri}</span>
          )
        }
        persistKey={item.id}
      />
    )
  }

  const done = item.entries.filter((e) => e.status === "completed").length
  const current = item.entries.find((e) => e.status === "in_progress")
  // Agents often leave a plan with nothing in_progress (turn ended mid-list).
  // Headline the step that's up next, and only spin while one is actually running.
  const next = current ?? item.entries.find((e) => e.status !== "completed")
  return (
    <StepRow
      icon={ListTodoIcon}
      status={current ? "in_progress" : next ? null : "completed"}
      mono={false}
      target={next?.content ?? "all steps complete"}
      metric={[`${done}/${item.entries.length}`]}
      /* The same drawing a `TodoWrite` gets. Codex sends its checklist down
         ACP's plan channel and Claude Code and OpenCode send theirs as tool
         input, and a reader should not be able to tell which — where the list
         was read from is `lib/tools`' problem, not a difference in how a
         checklist looks. */
      detail={<PlanChecklist item={item} />}
      persistKey={item.id}
    />
  )
})
PlanStep.displayName = "PlanStep"
