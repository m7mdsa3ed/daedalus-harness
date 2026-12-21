/* ── How full the window is, and what the turn cost ──
   The context ring the composer footer's cluster ends on and the tab strip
   wears the other way up, and its per-turn telemetry. What is left of the
   *plan* the thread spends is a reading of its own beside it (`plan-indicator`)
   — different question, different urgency. */
import * as React from "react"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import { Panel, PanelTrigger } from "@/components/ui/panel"
import { Notice } from "@/components/notice"
import {
  OpenInInspector,
  READING_TRIGGER,
  ReadingPopoverContent,
  Ring,
} from "@/components/composer/indicator"
import { useFeature } from "@/lib/queries/surfaces"
import { addUsage, sameJson, useThreadSelect, type ThreadState } from "@/lib/store"
import { spendTime, subagentSpend } from "@/lib/subagent-spend"
import {
  formatDuration,
  formatTokens,
  formatTps,
  windowEstimated,
} from "@/lib/tokens"
import { cn } from "@/lib/utils"
import { Meter, ReadingSection, Tile, TokenBreakdown, cacheTone } from "@/components/reading-kit"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { ChevronRightIcon } from "lucide-react"
import { tpsAverage } from "@daedalus/tps"

/** Above this the agent is about to compact, so the popover says so. */
const COMPACTION_WARN = 85

/** One figure on one line: the label at the start, the value at the end, so a
    column of them reads down like a receipt rather than across like a grid. */
function Row({
  label,
  value,
  hint,
  valueClass,
}: {
  label: string
  value: string
  hint?: string
  valueClass?: string
}) {
  return (
    <div className="flex items-baseline gap-2 text-sm">
      <dt className="min-w-0 flex-1 truncate text-muted-foreground">{label}</dt>
      {hint && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{hint}</span>}
      <dd className={cn("shrink-0 font-medium tabular-nums", valueClass)}>{value}</dd>
    </div>
  )
}

/** Children listed by name before the rest fold into "N more"; the Agents
    panel has the whole list. */
const SUBAGENT_ROWS = 4

/**
 * The single home for per-turn telemetry: context occupancy on the ring, and
 * tokens / cache rate / TTFT inside its popover. The header carries none of it.
 */
/** What the ring and its popover draw, read off the thread. The counts over
    the items (`requests`, `spend`) are taken here so the reading can be
    compared: a streamed chunk replaces the items but leaves every one of these
    as it was, and the ring does not render for it. */
function contextReadingOf(thread: ThreadState) {
  return {
    context: thread.context,
    ttftMs: thread.ttftMs,
    usage: thread.usage,
    liveUsage: thread.liveUsage,
    tps: thread.tps,
    turnToolDuration: thread.turnToolDuration,
    turnUsage: thread.turnUsage,
    requests: thread.items.filter((item) => item.kind === "user").length,
    spend: subagentSpend(thread.items),
  }
}

type ContextReading = ReturnType<typeof contextReadingOf>

function sameContextReading(a: ContextReading, b: ContextReading): boolean {
  return (
    a.context === b.context &&
    a.ttftMs === b.ttftMs &&
    a.usage === b.usage &&
    a.liveUsage === b.liveUsage &&
    a.tps === b.tps &&
    a.turnToolDuration === b.turnToolDuration &&
    a.turnUsage === b.turnUsage &&
    a.requests === b.requests &&
    sameJson(a.spend, b.spend)
  )
}

/** The finished turns plus the running one's steps so far, so every figure
    moves per step rather than jumping once at `turn_ended`. */
function usageOf(reading: ContextReading) {
  return reading.liveUsage ? addUsage(reading.usage, reading.liveUsage) : reading.usage
}

/** Everything the ring and its body derive from one reading. */
function contextFiguresOf(reading: ContextReading, usage: ReturnType<typeof usageOf>) {
  const { context } = reading
  const percent = context
    ? Math.min(100, Math.max(0, Math.round((context.used / context.size) * 100)))
    : 0
  /* The window was not in any catalog, so the runtime reported a fallback and
     said so. Everything derived from it is drawn as an approximation and the
     compaction warning is withheld — a warning about a threshold nobody can
     locate is worse than silence. */
  const estimated = windowEstimated(context)
  const about = estimated ? "~" : ""
  // thread.usage is the store's running total over the session's turns (agents
  // report Usage per turn), so the rate below is a genuine average.
  // `inputTokens` counts only tokens NOT served from cache — the rest of the
  // prompt arrives as cachedRead (hit) or cachedWrite (miss, being cached now).
  // Dividing by inputTokens alone pins the rate at ~100%: the whole prompt is
  // the denominator.
  // One user message === one session/prompt (actions.send is the only caller),
  // and items are rebuilt from the journal on reconnect — so no counter to keep.
  const { requests } = reading
  const cached = usage?.cachedReadTokens ?? 0
  const prompt = usage ? usage.inputTokens + cached + (usage.cachedWriteTokens ?? 0) : 0
  const cacheRate = prompt > 0 ? Math.round((cached / prompt) * 100) : null
  /* Session-average output speed, token-weighted over the turns whose model
     calls were timed (`tps.ts`); throughput over wall clock only for a thread
     that has none, and labelled as that. */
  const average = tpsAverage(reading.tps)
  const avgRate = average ? formatTps(average.rate) : null
  const minRate = reading.tps ? formatTps(reading.tps.min) : null
  const maxRate = reading.tps ? formatTps(reading.tps.max) : null
  const toolDurationMs = reading.tps?.toolDurationMs ??
    Object.values(reading.turnToolDuration).reduce((sum, duration) => sum + duration, 0)

  const cacheToneClass = cacheTone(cacheRate)
  /* The gaps between the model's requests, and what the agent could tell apart
     in them; the rest of the total is the tools (approvals too) and the
     harness's own work. */
  const waits = reading.tps?.waits
  const waitRows = waits
    ? ([
        ["Tools & other", waits.totalMs - (waits.heldMs ?? 0) - (waits.compactMs ?? 0) - (waits.retryMs ?? 0)],
        ["Held", waits.heldMs ?? 0],
        ["Compacting", waits.compactMs ?? 0],
        ["Retry backoff", waits.retryMs ?? 0],
      ] as const).filter(([, ms]) => ms > 0)
    : []
  const { spend } = reading
  const spendTotal = spend.reduce((n, child) => n + child.tokens, 0)
  /* `turnUsage` is filled in turn order, so its last entry is the newest turn. */
  const lastTurn = Object.values(reading.turnUsage).at(-1)
  return {
    percent, estimated, about, requests, cacheRate, average, avgRate, minRate, maxRate,
    toolDurationMs, cacheToneClass, waits, waitRows, spend, spendTotal, lastTurn,
  }
}
type ContextFigures = ReturnType<typeof contextFiguresOf>

/** The window and what the turn cost, in full — the ring's popover body, and
    the Details panel's Context section. What the prompt is made of is the
    Trace panel's to say. */
/** A closed fold under the window's bar: what the thread has billed and how fast,
    named by its own headline so a folded one still says something. */
function ContextFold({ summary, children }: { summary: string; children: React.ReactNode }) {
  return (
    <Collapsible className="group/fold">
      <CollapsibleTrigger className="group/trigger flex w-full min-w-0 items-center gap-1 rounded-sm text-start text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring">
        <ChevronRightIcon aria-hidden className="size-3 shrink-0 transition-transform group-data-[panel-open]/trigger:rotate-90 motion-reduce:transition-none" />
        <span className="min-w-0 flex-1 truncate tabular-nums">{summary || "Usage"}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-3 pt-2">{children}</CollapsibleContent>
    </Collapsible>
  )
}

function ContextBody({
  reading,
  figures: f,
  usage,
  compact = false,
}: {
  reading: ContextReading
  figures: ContextFigures
  usage: ReturnType<typeof usageOf>
  /** The Details panel's measure: a bar for the window, the bill and the speed
      folded under one line instead of drawn open. */
  compact?: boolean
}) {
  const { context, ttftMs } = reading
  const { percent, estimated, about, requests, cacheRate, average, avgRate, minRate, maxRate, toolDurationMs, cacheToneClass, waits, waitRows, spend, spendTotal, lastTurn } = f
  const rest = (
    <>
      {/* The three numbers looked for first, read across. Billed, not held:
          every request re-sends the context, so these run far above the
          window. Totals over the session; a revive resets them. */}
      {usage && (
        <div className="flex gap-2">
          <Tile label="Billed" value={formatTokens(usage.totalTokens)} hint={`${requests} ${requests === 1 ? "request" : "requests"}`} />
          <Tile label="Last turn" value={lastTurn ? formatTokens(lastTurn.totalTokens) : "—"} />
          {/* Cost is cumulative for the session; agents that don't price turns omit it. */}
          {context?.cost ? (
            <Tile label="Cost" value={`${context.cost.amount.toFixed(2)} ${context.cost.currency}`} />
          ) : (
            <Tile label="Cache hit" value={cacheRate !== null ? `${cacheRate}%` : "—"} valueClass={cacheToneClass} />
          )}
        </div>
      )}

      {usage && (
        <ReadingSection title="Billed tokens" meta={cacheRate !== null && context?.cost ? `${cacheRate}% from cache` : undefined}>
          <TokenBreakdown usage={usage} />
        </ReadingSection>
      )}

      {(avgRate || ttftMs !== null || toolDurationMs > 0) && (
        <ReadingSection title="Speed">
          <div className="flex gap-2">
            {ttftMs !== null && <Tile label="First token" value={`${ttftMs}ms`} hint="last turn" />}
            {avgRate && (
              <Tile
                label={average?.kind === "throughput" ? "Throughput" : "Output"}
                value={avgRate}
                hint={minRate && maxRate ? `${minRate.replace(" tok/s", "")}–${maxRate}` : undefined}
              />
            )}
            {toolDurationMs > 0 && <Tile label="In tools" value={formatDuration(toolDurationMs)} />}
          </div>
        </ReadingSection>
      )}

      {waits && (
        <ReadingSection title="Between requests" meta={formatDuration(waits.totalMs)}>
          <dl className="space-y-1">
            {waitRows.map(([label, ms]) => (
              <Row key={label} label={label} value={formatDuration(ms)} />
            ))}
          </dl>
        </ReadingSection>
      )}

      {/* Each child's own bill, apart from the session's: some runtimes count a
          child in the turn that launched it, so adding them would double those. */}
      {spend.length > 0 && (
        <ReadingSection title="Subagents" meta={`${spend.length} · ${formatTokens(spendTotal)}`}>
          <dl className="space-y-1">
            {spend.slice(0, SUBAGENT_ROWS).map((child) => (
              <Row
                key={child.id}
                label={child.name}
                hint={[child.workflow && "workflow", spendTime(child)].filter(Boolean).join(" · ") || undefined}
                value={formatTokens(child.tokens)}
              />
            ))}
            {spend.length > SUBAGENT_ROWS && <Row label={`${spend.length - SUBAGENT_ROWS} more`} value="" />}
          </dl>
        </ReadingSection>
      )}
    </>
  )
  return (
    <>
      {compact ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
            <span className="min-w-0 truncate text-sm font-medium">
              {context ? `${formatTokens(context.used)} of ${about}${formatTokens(context.size)}` : "Window not reported"}
            </span>
            {context && (
              <span className="shrink-0 text-muted-foreground">
                {about}{formatTokens(Math.max(0, context.size - context.used))} free
              </span>
            )}
          </div>
          {context && (
            <Meter value={context.used} max={context.size} tone={!estimated && percent >= COMPACTION_WARN ? "warn" : undefined} />
          )}
        </div>
      ) : (
        <>
          {/* The window, first and largest: the dial the footer wears, at a size
              that can hold its own figure, beside what is held and what is left.
              What the prompt is made of is the Trace panel's to say. */}
          <div className="flex items-center gap-3">
            <div className="relative grid size-14 shrink-0 place-items-center">
              <Ring percent={percent} thin className="absolute inset-0 size-14 text-foreground" />
              <span className="text-sm font-medium tabular-nums">{context ? `${about}${percent}%` : "—"}</span>
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-medium tabular-nums">
                {context ? `${formatTokens(context.used)} of ${about}${formatTokens(context.size)}` : "Not reported"}
              </p>
              <p className="truncate text-xs tabular-nums text-muted-foreground">
                {context
                  ? `${about}${formatTokens(Math.max(0, context.size - context.used))} free`
                  : "This agent does not report its window"}
              </p>
            </div>
          </div>
        </>
      )}
      {estimated && (
        <p className="text-xs text-muted-foreground">
          This model's window size isn't in the catalog, so the size is a default and every share is
          approximate.
        </p>
      )}
      {context && !estimated && percent >= COMPACTION_WARN && (
        <Notice tone="warn">
          Context is nearly full — the agent compacts the history soon to keep the turn going.
        </Notice>
      )}

      {compact ? (
        <ContextFold
          summary={[usage && `${formatTokens(usage.totalTokens)} billed`, cacheRate !== null && `${cacheRate}% cached`, avgRate].filter(Boolean).join(" · ")}
        
        >
          {rest}
        </ContextFold>
      ) : (
        rest
      )}
    </>
  )
}

/** The Details panel's Context section: the same reading as the composer's
    ring, drawn open. Null where the agent reports nothing to read. */
export function ContextReadingBody({ sessionId, compact = false }: { sessionId: string; compact?: boolean }) {
  const reading = useThreadSelect(sessionId, contextReadingOf, sameContextReading)
  const usage = usageOf(reading)
  if (!reading.context && !usage && reading.ttftMs === null) return null
  return (
    <div className={cn("flex flex-col", compact ? "gap-2" : "gap-3")}>
      <ContextBody reading={reading} figures={contextFiguresOf(reading, usage)} usage={usage} compact={compact} />
    </div>
  )
}

/** Whether the agent has reported anything to read — a window, a bill, a first token. */
export function useContextReadable(sessionId: string): boolean {
  return useThreadSelect(sessionId, (thread) => !!(thread.context || thread.usage || thread.liveUsage || thread.ttftMs !== null))
}

/** Percent of the window used, for a section's heading. */
export function useContextPercent(sessionId: string): number | null {
  return useThreadSelect(sessionId, (thread) =>
    thread.context && thread.context.size > 0
      ? Math.min(100, Math.max(0, Math.round((thread.context.used / thread.context.size) * 100)))
      : null
  )
}

export function ContextIndicator({
  sessionId,
  side = "top",
  size = "icon-xs",
  triggerClassName,
}: {
  sessionId: string
  /** Where the popover opens. The composer's ring opens upward; the header's
      rides at the top of the screen, so it opens downward. */
  side?: "top" | "bottom"
  /** The trigger's scale: 24px on the composer's toolbar, 32px in the header
      beside the bell, which is the header's other silent-size control. */
  size?: "icon-xs" | "icon-sm"
  /** Extra trigger classes. The header rounds its controls like the bell's
      pill, which the composer's own toolbar wears too. */
  triggerClassName?: string
}) {
  const [open, setOpen] = useState(false)
  /* Where the prompt went is the Trace panel's to say — on a server that
     records model calls. */
  const modelCalls = useFeature("modelCalls")
  const reading = useThreadSelect(sessionId, contextReadingOf, sameContextReading)
  const { context, ttftMs } = reading
  /* The finished turns plus the running one's steps so far, so every figure
     below moves per step rather than jumping once at `turn_ended`. */
  const usage = usageOf(reading)
  if (!context && !usage && ttftMs === null) return null

  const f = contextFiguresOf(reading, usage)
  const { percent, estimated, about } = f
  return (
    <Panel open={open} onOpenChange={setOpen}>
      <PanelTrigger
        render={
          <Button
            variant="ghost"
            size={size}
            className={cn(
              /* A reading, not a button: the dial is the mark, and the panel's
                 own width decides whether it also gets words. Deliberately
                 uncoloured — the fill that turned amber then red was a second,
                 quieter way of saying what the warning in the popover says once,
                 and a mark that changes colour as a thread fills reads as an
                 alarm in a cluster of settled facts. */
              READING_TRIGGER,
              "text-muted-foreground hover:text-foreground",
              triggerClassName,
            )}
            title={
              context
                ? `Context window — ${about}${percent}% used${estimated ? " (window size estimated)" : ""}`
                : "Turn stats"
            }
          >
            {/* The figure lives inside its own dial: one mark, one number, the
                same on every width. */}
            <span className="inline-flex shrink-0 items-center gap-1">
              <Ring percent={percent} className="size-3.5" />
              <span className="text-xs leading-none font-medium tabular-nums">
                {context ? `${percent}%` : "—"}
              </span>
            </span>
          </Button>
        }
      />
      <ReadingPopoverContent
        side={side}
        wide
        heading="Context window"
        meta={estimated ? "Size estimated" : undefined}
        className="gap-3"
        action={
          <>
            {/* Where the window is read in full, beside what the thread runs on. */}
            <OpenInInspector tab="details" label="Open Details panel" onOpen={() => setOpen(false)} />
            {modelCalls && <OpenInInspector tab="trace" label="Open Trace panel" onOpen={() => setOpen(false)} />}
          </>
        }
      >
        <ContextBody reading={reading} figures={f} usage={usage} />
      </ReadingPopoverContent>
    </Panel>
  )
}
