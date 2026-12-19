import * as React from "react"
import { cn } from "@/lib/utils"
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  useReactFlow,
  useStore,
  useUpdateNodeInternals,
  ViewportPortal,
  type Connection,
  type ConnectionLineComponentProps,
  type Edge,
  type EdgeChange,
  type EdgeProps,
  type FinalConnectionState,
  type Node,
  type NodeChange,
  type NodeProps,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { BanIcon, CalendarClockIcon, CircleAlertIcon, CornerDownRightIcon, PlayIcon, XIcon, ZapIcon } from "lucide-react"
import { BRANCH_HANDLE_OUT, STRIP_INSET_X, STRIP_INSET_Y, branchSlots, branchStripHeight } from "./branch-layout"
import type { LayoutDirection, NodeTypeInfo, PortDef, WorkflowDefinition, WorkflowEventHandler, WorkflowInterrupt, WorkflowNode, WorkflowTrigger } from "./workflows-api"
import { sectionFrames, sectionMap } from "./structure"
import { useTheme } from "@/lib/theme"
import { Popover, PopoverContent, PopoverTrigger, Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { StepLinks } from "./StepLinks"
import { StepIcon } from "./StepIcon"
import { TRACE_ROWS, TraceValue } from "../trace-value"
import { fmtDuration, readableExpr, readableStep, readableTrigger, receivedValues, shortValue, type StepTrace } from "./readable"
import {
  DESC_FONT_PX,
  DESC_LINE_H,
  DESC_MAX_LINES,
  SUMMARY_LINE_H,
  SUMMARY_MAX_LINES,
  TEXT_W,
  EVENT_TEXT_W,
  wrapLines,
  DESC_PAD_B,
  FALLBACK_ICON,
  ANCHOR_Y,
  NODE_W,
  TRIGGER_H,
  FACTS_H,
  RULES_PAD_Y,
  RULE_ROW_H,
  nodeFacts,
  ruleRows,
  rulesHeight,
  triggerDescription,
  triggerHeight,
  TRIGGER_ICON,
  descriptionLines,
  directionOf,
  entryOf,
  inputFits,
  inputOffsets,
  floatingPositions,
  handlerCardId,
  handlerIdOf,
  EVENT_CARD_W,
  EVENT_STEPS_PAD,
  eventStepHeight,
  eventWhenHeight,
  handlerStepName,
  handlerStepSummary,
  handlerCardHeight,
  handlerHow,
  handlerLinks,
  handlerTitle,
  interruptCardHeight,
  interruptHow,
  interruptTitle,
  interruptCardId,
  interruptIdOf,
  interruptLinks,
  nodeHeight,
  nodePorts,
  nodeSummary,
  templateSummary,
  singleOut,
  triggerCardId,
  triggerIdOf,
  triggerIdOfEdge,
  triggerKindLabel,
  triggerLinks,
  triggerPositions,
  triggerSummary,
  removeCards,
  withEntry,
  portKey,
} from "./node-meta"


/** A traced run's pending job, attached to the step that planned it. */
export type CanvasPendingJob = { action: string; at: number; source: string; count: number }

type NodeData = {
  node: WorkflowNode
  info: NodeTypeInfo | undefined
  ports: PortDef[]
  vertical: boolean
  breakpoint: boolean
  isEntry: boolean
  issue: "error" | "warning" | null
  activity: "current" | "visited" | "idle" | null
  /** While tracing a run: the pending job this step planned (soonest), drawn as a badge. */
  pendingJob: CanvasPendingJob | null
  /** While tracing a run: what this step did in it (its latest visit). */
  trace: StepTrace | null
  /** The section the step belongs to, drawn as a chip beside its kind. */
  section: { title: string; css: string } | null
}

type TriggerData = {
  trigger: WorkflowTrigger
  vertical: boolean
  issue: "error" | "warning" | null
  /** Set on a schedule or poll trigger the page can fire now (a published version exists). */
  onRun?: () => void
}

type InterruptData = {
  interrupt: WorkflowInterrupt
  /** The name of the step a goto moves the run to. */
  gotoName?: string
}

type HandlerData = {
  handler: WorkflowEventHandler
  nodeInfo: Map<string, NodeTypeInfo>
}

type StepNode = Node<NodeData, "wf">
type TriggerNodeType = Node<TriggerData, "trigger">
type InterruptNodeType = Node<InterruptData, "interrupt">
type HandlerNodeType = Node<HandlerData, "handler">
type FlowNode = StepNode | TriggerNodeType | InterruptNodeType | HandlerNodeType

/**
 * What starts a run, drawn before the steps: a header-only card with one
 * output linked to the step it starts at. Nothing links into it.
 */
const TriggerNode = React.memo(function TriggerNode({ id, data, selected }: NodeProps<TriggerNodeType>) {
  const { trigger, vertical, issue, onRun } = data
  const updateInternals = useUpdateNodeInternals()
  React.useLayoutEffect(() => updateInternals(id), [id, vertical, updateInternals])
  const Icon = TRIGGER_ICON[trigger.type] ?? FALLBACK_ICON
  const desc = triggerDescription(trigger)
  const lines = descriptionLines(desc)
  const own = typeof trigger.notes === "string" && trigger.notes.trim() !== ""
  const said = readableTrigger(trigger)
  return (
    <div key={vertical ? "down" : "right"} className="wf-node" data-cat="trigger" data-selected={selected || undefined} data-issue={issue ?? undefined} style={{ minHeight: triggerHeight(trigger) }}>
      <CardHead
        pill={<KindPill icon={<Icon className="size-3" strokeWidth={2.4} />}>Trigger</KindPill>}
        aside={
          onRun ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="Run now"
                  className="wf-run-now nodrag nopan"
                  onClick={(e) => {
                    // The card's own click selects it; this one only fires the trigger.
                    e.stopPropagation()
                    onRun()
                  }}
                >
                  <PlayIcon className="size-2.5 fill-current" /> Run now
                </button>
              </TooltipTrigger>
              <TooltipContent>Run the published trigger now, without waiting for its schedule</TooltipContent>
            </Tooltip>
          ) : undefined
        }
        title={triggerKindLabel(trigger)}
        summary={said ?? triggerSummary(trigger)}
        prose={said !== null}
        raw={said !== null ? triggerSummary(trigger) : null}
        issue={issue}
      />
      {lines ? <NodeDescription text={desc} lines={lines} title={triggerKindLabel(trigger)} className={own ? "text-[var(--wf-ink-2)]" : "text-[var(--wf-ink-3)]"} /> : null}
      <Handle id="out" type="source" position={vertical ? Position.Bottom : Position.Right} style={vertical ? undefined : { top: ANCHOR_Y }} />
    </div>
  )
})

/**
 * An event that breaks into a running instance, drawn read-only: a goto links
 * (dashed) down into the step it moves the run to; a cancel stands alone.
 */
const InterruptNode = React.memo(function InterruptNode({ data }: NodeProps<InterruptNodeType>) {
  const { interrupt, gotoName } = data
  const Icon = interrupt.action === "goto" ? CornerDownRightIcon : BanIcon
  return (
    <div className="wf-node wf-event-card" data-cat="interrupt" style={{ width: EVENT_CARD_W, minHeight: interruptCardHeight(interrupt, gotoName) }} title="Click to edit in Events.">
      <EventCardHead icon={Icon} title={interruptTitle(interrupt, gotoName)} event={interrupt.event} kind="Interrupt" />
      {interrupt.when ? <EventCardWhen when={interrupt.when} /> : null}
      <p className="wf-event-how">{interruptHow(interrupt, gotoName)}</p>
      {interrupt.action === "goto" ? <Handle id="out" type="source" position={Position.Bottom} isConnectable={false} /> : null}
    </div>
  )
})

/**
 * A card's description, clamped to DESC_MAX_LINES. Longer text gets a "See more"
 * row that opens the whole of it in a popover: the card's height is computed
 * before render (descriptionBlockHeight), so it never grows in place.
 */
function NodeDescription({ text, lines, title, className }: { text: string; lines: number; title: string; className?: string }) {
  const clamped = lines > DESC_MAX_LINES
  return (
    <div className={cn("px-3", className)} style={{ paddingBottom: DESC_PAD_B }}>
      <p
        className="wf-node-desc"
        style={{ fontSize: DESC_FONT_PX, lineHeight: `${DESC_LINE_H}px`, ...(clamped ? clampStyle(DESC_MAX_LINES) : null) }}
      >
        {text}
      </p>
      {clamped ? <SeeMore text={text} title={title} fontPx={DESC_FONT_PX} lineH={DESC_LINE_H} /> : null}
    </div>
  )
}

/** Inline style that clamps a block to a number of lines. */
function clampStyle(lines: number): React.CSSProperties {
  return { display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: lines, overflow: "hidden" }
}

/** The "See more" row under clamped card text: opens the whole text in a popover without selecting or dragging the card. */
function SeeMore({ text, title, fontPx, lineH, mono }: { text: string; title: string; fontPx: number; lineH: number; mono?: boolean }) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="nodrag nopan block font-medium font-sans text-[var(--wf-accent)] hover:underline"
            style={{ fontSize: fontPx, lineHeight: `${lineH}px` }}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          />
        }
      >
        See more
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" className="w-80 max-h-80 overflow-y-auto">
        <div className="mb-1 text-xs font-semibold">{title}</div>
        <p className={cn("whitespace-pre-wrap text-xs leading-relaxed [overflow-wrap:anywhere]", mono && "wf-mono")}>{text}</p>
      </PopoverContent>
    </Popover>
  )
}

/** What a card is (Trigger, Agent turn, Handler...): its icon and kind, in the category colour. */
function KindPill({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="wf-kind-pill">
      {icon}
      <span>{children}</span>
    </span>
  )
}

/**
 * Every card's header: the kind pill (with anything that rides beside it),
 * then the title and the summary, each wrapped in full. Sizes match
 * headHeight in node-meta, which the layout reads before anything renders.
 */
function CardHead({ pill, aside, title, summary, issue, width = TEXT_W, prose = false, raw }: { pill: React.ReactNode; aside?: React.ReactNode; title: string; summary: string; issue?: "error" | "warning" | null; width?: number; prose?: boolean; raw?: string | null }) {
  const clamped = wrapLines(summary, prose ? "prose" : "mono", width) > SUMMARY_MAX_LINES
  return (
    <div className="wf-node-head">
      <div className="wf-node-head-row">
        {pill}
        {aside ? <div className="ml-auto flex shrink-0 items-center gap-1.5">{aside}</div> : null}
      </div>
      <div className="wf-node-title">
        <span>{title}</span>
        {issue === "error" ? <CircleAlertIcon aria-label="Has errors" className="ml-1 inline size-3.5 align-[-2px] text-[var(--wf-bad)]" /> : null}
      </div>
      {summary ? (
        <div>
          <div className={cn("wf-node-summary", !prose && "wf-mono")} style={clamped ? clampStyle(SUMMARY_MAX_LINES) : undefined} title={prose && raw ? raw : undefined}>
            {summary}
          </div>
          {clamped ? <SeeMore text={prose && raw ? `${summary}\n\n${raw}` : summary} title={title} fontPx={DESC_FONT_PX} lineH={SUMMARY_LINE_H} mono={!prose} /> : null}
        </div>
      ) : null}
    </div>
  )
}

/** The header of a handler or interrupt card: what it is and the full event name. */
function EventCardHead({ icon: Icon, title, event, kind }: { icon: React.ComponentType<{ className?: string; strokeWidth?: number }>; title: string; event: string; kind: string }) {
  return <CardHead pill={<KindPill icon={<Icon className="size-3" strokeWidth={2.4} />}>{kind}</KindPill>} title={title} summary={event || "no event"} width={EVENT_TEXT_W} />
}

function EventCardWhen({ when }: { when: string }) {
  const said = readableExpr(when)
  return (
    <div className="wf-event-when" style={{ minHeight: eventWhenHeight(when) }} title={said ? when : undefined}>
      <span className="wf-eyebrow shrink-0 text-[9px]">only if</span>
      <span className={cn("min-w-0 flex-1 [overflow-wrap:anywhere]", !said && "wf-mono")}>{said ?? when}</span>
    </div>
  )
}

/**
 * A multi-output step's branches: a strip at the card's foot, laid out by
 * branch-layout.ts (the same slots handleAnchors and the tidy layout read).
 */
function BranchStrip({ ports, direction }: { ports: PortDef[]; direction: LayoutDirection }) {
  const slots = branchSlots(ports.length, direction)
  return (
    <div className="wf-node-ports relative" data-direction={direction} style={{ height: branchStripHeight(ports.length, direction) }}>
      {ports.map((p, i) => {
        const { box, side } = slots[i]
        const name = (p.label ?? p.id).replace(/_/g, " ")
        return (
          <div key={p.id} className="wf-branch" data-side={side} style={box}>
            <span className="wf-node-port" data-port={p.id} title={name}>
              {name}
            </span>
            {/* Out past the strip inset to the card edge, then BRANCH_HANDLE_OUT beyond it: branchAnchor's numbers. */}
            <Handle id={p.id} type="source" position={side === "bottom" ? Position.Bottom : Position.Right} style={side === "bottom" ? { bottom: -(STRIP_INSET_Y + BRANCH_HANDLE_OUT) } : { right: -(STRIP_INSET_X + BRANCH_HANDLE_OUT) }} />
          </div>
        )
      })}
    </div>
  )
}

/**
 * A decision table's rows, label then the port it leads to, so the card reads
 * like the table. Fixed size (rulesHeight); long tables end with "+N more rows".
 */
function DecisionRows({ node }: { node: WorkflowNode }) {
  const { rows, more } = ruleRows(node)
  if (rows.length === 0) return null
  return (
    <ol className="wf-node-rules px-3" style={{ height: rulesHeight(node), paddingBlock: RULES_PAD_Y }}>
      {rows.map((r, i) => (
        <li key={i} className="flex min-w-0 items-center gap-1.5" style={{ height: RULE_ROW_H }} title={`${r.label} -> ${r.port || "?"}`}>
          <span className="w-3.5 shrink-0 text-right tabular-nums text-[var(--wf-ink-3)]">{i + 1}</span>
          <span className="min-w-0 flex-1 truncate text-[var(--wf-ink-2)]">{r.label}</span>
          <span className="wf-mono max-w-[45%] shrink-0 truncate text-[var(--wf-ink-3)]">&rarr; {(r.port || "?").replace(/_/g, " ")}</span>
        </li>
      ))}
      {more ? (
        <li className="pl-5 text-[var(--wf-ink-3)]" style={{ height: RULE_ROW_H }}>
          +{more} more row{more === 1 ? "" : "s"}
        </li>
      ) : null}
    </ol>
  )
}

const WfNode = React.memo(function WfNode({ id, data, selected }: NodeProps<StepNode>) {
  const { node, info, ports, section, vertical, breakpoint, isEntry, issue, activity, pendingJob, trace } = data
  // Switching direction moves the handles without resizing the card, so React
  // Flow keeps the old handle bounds (and edges miss their routes) unless told.
  // The card is keyed by direction so the handles remount instead of running
  // their CSS transform transition, which React Flow would measure mid-way.
  const updateInternals = useUpdateNodeInternals()
  const handleKey = `${vertical}:${ports.map((p) => p.id).join(",")}`
  React.useLayoutEffect(() => updateInternals(id), [id, handleKey, updateInternals])
  if (node.type === "note") {
    return <div className="wf-node-note">{String(node.config?.text ?? "Note")}</div>
  }
  const summary = nodeSummary(node, info)
  const prose = readableStep(node, info) !== null
  const single = singleOut(ports)
  const facts = nodeFacts(node, info)
  return (
    <div key={vertical ? "down" : "right"} className="wf-node" data-cat={info?.category} data-selected={selected || undefined} data-issue={issue ?? undefined} data-activity={activity ?? undefined} data-breakpoint={breakpoint || undefined}>
      <Handle type="target" position={vertical ? Position.Top : Position.Left} style={vertical ? undefined : { top: ANCHOR_Y }} />
      <CardHead
        pill={<KindPill icon={<StepIcon info={info} className="size-3" strokeWidth={2.4} />}>{info?.label ?? node.type}</KindPill>}
        aside={
          <>
            {section ? (
              <span className="wf-section-chip" style={{ "--wf-sec": section.css } as React.CSSProperties} title={`Section: ${section.title}`}>
                {section.title}
              </span>
            ) : null}
            <StepLinks node={node} />
            {isEntry ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span aria-label="Start" className="inline-flex size-4 items-center justify-center rounded-full bg-[var(--wf-accent)] text-[var(--wf-accent-ink)]">
                    <PlayIcon className="size-2.5 fill-current" />
                  </span>
                </TooltipTrigger>
                <TooltipContent>Start</TooltipContent>
              </Tooltip>
            ) : null}
          </>
        }
        title={node.name || info?.label || node.type}
        summary={summary ?? info?.label ?? node.type}
        prose={prose}
        raw={prose ? templateSummary(node, info) : null}
        issue={issue}
      />
      {node.notes?.trim() ? <NodeDescription text={node.notes} lines={descriptionLines(node.notes)} title={node.name || info?.label || node.type} className="text-[var(--wf-ink-2)]" /> : null}
      {/* Facts row: what the step touches and how it fails. Fixed height (FACTS_H), drawn only when there are facts. */}
      <DecisionRows node={node} />
      {facts.length > 0 ? (
        <div className="wf-node-facts flex items-center gap-1 overflow-hidden px-3" style={{ height: FACTS_H }}>
          {facts.map((f) => (
            <span key={f.label} className="wf-fact shrink-0" data-tone={f.tone}>
              {f.label}
            </span>
          ))}
        </div>
      ) : null}
      {single ? (
        <Handle id="out" type="source" position={vertical ? Position.Bottom : Position.Right} style={vertical ? undefined : { top: ANCHOR_Y }} />
      ) : ports.length > 0 ? (
        <BranchStrip ports={ports} direction={vertical ? "down" : "right"} />
      ) : null}
      {trace ? <TraceChip trace={trace} title={node.name || info?.label || node.type} /> : null}
      {pendingJob ? (
        // Hangs below the card so the laid-out height (and every edge route) stays as computed.
        <div className="wf-node-pending" title={`${pendingJob.action} planned by ${pendingJob.source}${pendingJob.count > 1 ? `, ${pendingJob.count - 1} more pending` : ""}`}>
          <CalendarClockIcon className="size-3 shrink-0" />
          <span className="truncate">
            next {pendingJob.action.replace(/_/g, " ")} {fmtDue(pendingJob.at)}
          </span>
          {pendingJob.source !== "workflow" ? <span className="shrink-0 opacity-75">· {pendingJob.source === "agent" ? "AI" : pendingJob.source}</span> : null}
        </div>
      ) : null}
    </div>
  )
})

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })

/**
 * A traced step's run, hung above the card (like the pending badge below it, so
 * the laid-out height and every edge route stay as computed): when it ran, how
 * long, and the first values it was handed. Click for all of them and the output.
 */
function TraceChip({ trace, title }: { trace: StepTrace; title: string }) {
  const values = receivedValues(trace.config)
  const took = trace.startedAt && trace.endedAt ? fmtDuration(trace.endedAt - trace.startedAt) : null
  const at = trace.startedAt ?? trace.endedAt
  const preview = values.slice(0, 3).map(([k, v]) => `${k}=${shortValue(v, 18)}`).join(" ")
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="wf-node-trace nodrag nopan"
            data-status={trace.status}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          />
        }
      >
        <span className="shrink-0 wf-mono">{at ? clock(at) : "--:--"}</span>
        {took ? <span className="shrink-0 opacity-75">{took}</span> : trace.status === "waiting" ? <span className="shrink-0 opacity-75">waiting</span> : null}
        {preview ? <span className="min-w-0 truncate wf-mono">{preview}</span> : null}
      </PopoverTrigger>
      {/* Sized to the space Base UI measures, not a fixed box: on a phone the
          popover is the screen's width less a margin and as tall as the room
          the side it opens on leaves, and the header stays put while it scrolls. */}
      <PopoverContent
        side="top"
        align="start"
        collisionPadding={8}
        className="@container w-[min(28rem,var(--available-width))] max-h-[min(32rem,var(--available-height))] overflow-y-auto overscroll-contain p-0 text-xs"
      >
        <div className="sticky top-0 z-10 border-b bg-popover px-3 py-2">
          <div className="font-semibold">{title}</div>
          <div className="mt-0.5 text-muted-foreground">
            {trace.startedAt ? `Started ${new Date(trace.startedAt).toLocaleString()}` : at ? `Finished ${new Date(at).toLocaleString()}` : "Not timed"}
            {took ? ` · took ${took}` : ""}
            {trace.port ? ` · left by ${trace.port}` : ""}
            {trace.visits > 1 ? ` · visit ${trace.visits}` : ""}
          </div>
        </div>
        <div className="px-3 py-2">
          <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Received</div>
          {trace.config === null ? (
            <p className="text-muted-foreground">This run was recorded before step inputs were kept.</p>
          ) : values.length === 0 ? (
            <p className="text-muted-foreground">No data.</p>
          ) : (
            <dl className={TRACE_ROWS}>
              {values.map(([k, v]) => (
                <React.Fragment key={k}>
                  <dt className="wf-mono text-muted-foreground">{k}</dt>
                  <dd className="min-w-0"><TraceValue value={v} /></dd>
                </React.Fragment>
              ))}
            </dl>
          )}
        </div>
        {trace.error ? (
          <div className="border-t px-3 py-2 text-[var(--wf-bad)]">
            <div className="mb-1 text-[10px] font-medium uppercase tracking-wide">Error</div>
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{trace.error}</p>
          </div>
        ) : trace.output !== undefined && trace.output !== null ? (
          <div className="border-t px-3 py-2">
            <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Output</div>
            <TraceValue value={trace.output} />
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

/** "today 16:00", "tomorrow 09:00", "Mon 14:00", "Dec 12 10:00". */
function fmtDue(ms: number): string {
  const d = new Date(ms)
  const now = new Date()
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((startOf(d) - startOf(now)) / 86_400_000)
  if (days === 0) return `today ${hm}`
  if (days === 1) return `tomorrow ${hm}`
  if (days > 1 && days < 7) return `${d.toLocaleDateString([], { weekday: "short" })} ${hm}`
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${hm}`
}

/**
 * An event handler (definition.on): steps that run beside the main flow when
 * the event reaches the run, e.g. an agent event scheduling a follow-up.
 * Drawn read-only; it never links into the graph because it never moves the run.
 */
const HandlerNode = React.memo(function HandlerNode({ data }: NodeProps<HandlerNodeType>) {
  const { handler, nodeInfo } = data
  const steps = handler.steps ?? []
  return (
    <div className="wf-node wf-event-card" data-cat="handler" style={{ width: EVENT_CARD_W, minHeight: handlerCardHeight(handler, nodeInfo) }} title="Click to edit in Events.">
      <EventCardHead icon={ZapIcon} title={handlerTitle(handler)} event={handler.event} kind="Handler" />
      {handler.when ? <EventCardWhen when={handler.when} /> : null}
      <ol className="wf-event-steps" style={{ paddingBlock: EVENT_STEPS_PAD / 2 }}>
        {steps.length === 0 ? <li className="wf-event-step text-[var(--wf-ink-3)]" style={{ minHeight: eventStepHeight("No steps yet", null) }}>No steps yet</li> : null}
        {steps.map((s) => {
          const info = nodeInfo.get(s.type)
          const name = handlerStepName(s, nodeInfo)
          const what = handlerStepSummary(s, nodeInfo)
          return (
            <li key={s.id} className="wf-event-step" data-cat={info?.category} style={{ minHeight: eventStepHeight(name, what) }}>
              <span className="wf-tile size-5 shrink-0">
                <StepIcon info={info} className="size-3" strokeWidth={2.2} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-medium [overflow-wrap:anywhere]">{name}</span>
                <span className="wf-mono block text-[10px] text-[var(--wf-ink-3)] [overflow-wrap:anywhere]">{what}</span>
              </span>
            </li>
          )
        })}
      </ol>
      <p className="wf-event-how">{handlerHow(handler)}</p>
      <Handle id="out" type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  )
})

const nodeTypes = { wf: WfNode, trigger: TriggerNode, interrupt: InterruptNode, handler: HandlerNode }

/** Rounded orthogonal path through absolute points. */
function routePath(points: Array<{ x: number; y: number }>, radius = 10): string {
  if (points.length < 2) return ""
  let d = `M ${points[0].x} ${points[0].y}`
  for (let i = 1; i < points.length - 1; i++) {
    const [a, b, c] = [points[i - 1], points[i], points[i + 1]]
    const r = Math.min(radius, Math.hypot(b.x - a.x, b.y - a.y) / 2, Math.hypot(c.x - b.x, c.y - b.y) / 2)
    const inX = b.x - Math.sign(b.x - a.x) * r
    const inY = b.y - Math.sign(b.y - a.y) * r
    const outX = b.x + Math.sign(c.x - b.x) * r
    const outY = b.y + Math.sign(c.y - b.y) * r
    d += ` L ${inX} ${inY} Q ${b.x} ${b.y} ${outX} ${outY}`
  }
  const last = points[points.length - 1]
  return d + ` L ${last.x} ${last.y}`
}

type RoutedData = {
  route?: Array<{ x: number; y: number }>
  /** Position of this edge among its target's incoming edges, and their count. */
  lane: number
  lanes: number
  /** Set when the edge can be removed from its delete button (selected, editable). */
  onDelete?: () => void
  /** Branch name drawn on the link. */
  label?: string
  /** The link's own description (WorkflowEdge.label), drawn under the branch name. */
  note?: string
  /** Set on a step-to-step link while it is editable: double-click edits its description. */
  onNote?: (text: string) => void
  port?: string
  /** Where the label goes on the routed path, chosen so labels do not overlap. */
  labelAt?: { x: number; y: number }
  /** On a traced link: its place in the run's order of exits, and how many there are. */
  hop?: { i: number; n: number }
  /** The link lies outside the spotlight: its label recedes with it. */
  dim?: boolean
}

type Pt = { x: number; y: number }
type Rect = { x0: number; y0: number; x1: number; y1: number }

/** Rough pill size for a label (11.5px medium text, 9px padding each side). */
const pillSize = (text: string) => ({ w: text.length * 6.6 + 20, h: 22 })

/**
 * Places every routed label on its own path without overlapping another: each slides along
 * its segments that cross the flow (the horizontal bars when flowing down) to the first free
 * spot, preferring the source end. Labels with the least room are placed first.
 */
function placeLabels(items: Array<{ id: string; text: string; route: Pt[] }>, vertical: boolean): Map<string, Pt> {
  const GAP = 4
  const STEP = 6
  const candidates = items.map((it) => {
    const segs: Array<[Pt, Pt]> = []
    for (let i = 1; i < it.route.length; i++) {
      const [a, b] = [it.route[i - 1], it.route[i]]
      const across = vertical ? Math.abs(b.x - a.x) > 1 : Math.abs(b.y - a.y) > 1
      if (across) segs.push([a, b])
    }
    // Straight link: anywhere along it.
    if (segs.length === 0) for (let i = 1; i < it.route.length; i++) segs.push([it.route[i - 1], it.route[i]])
    const pts: Pt[] = []
    for (const [a, b] of segs) {
      const len = Math.hypot(b.x - a.x, b.y - a.y)
      const n = Math.max(1, Math.floor(len / STEP))
      for (let k = 0; k <= n; k++) pts.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n })
    }
    return { ...it, size: pillSize(it.text), pts }
  })
  candidates.sort((a, b) => a.pts.length - b.pts.length)
  const placed: Rect[] = []
  const out = new Map<string, Pt>()
  const rectAt = (c: Pt, s: { w: number; h: number }): Rect => ({ x0: c.x - s.w / 2 - GAP, y0: c.y - s.h / 2 - GAP, x1: c.x + s.w / 2 + GAP, y1: c.y + s.h / 2 + GAP })
  const hits = (r: Rect) => placed.some((q) => r.x0 < q.x1 && r.x1 > q.x0 && r.y0 < q.y1 && r.y1 > q.y0)
  for (const c of candidates) {
    if (c.pts.length === 0) continue
    let best = c.pts.find((pt) => !hits(rectAt(pt, c.size)))
    // No free spot on its path: the one that overlaps the fewest.
    if (!best) {
      let score = Infinity
      for (const pt of c.pts) {
        const r = rectAt(pt, c.size)
        const n = placed.filter((q) => r.x0 < q.x1 && r.x1 > q.x0 && r.y0 < q.y1 && r.y1 > q.y0).length
        if (n < score) [score, best] = [n, pt]
      }
    }
    placed.push(rectAt(best!, c.size))
    out.set(c.id, best!)
  }
  return out
}

function EdgeLabel({ x, y, text, note, port, dim, onNote, editing, onEditing }: { x: number; y: number; text?: string; note?: string; port?: string; dim?: boolean; onNote?: (t: string) => void; editing?: boolean; onEditing?: (on: boolean) => void }) {
  const [draft, setDraft] = React.useState(note ?? "")
  React.useEffect(() => setDraft(note ?? ""), [note, editing])
  if (!text && !note && !editing) return null
  const commit = () => {
    onNote?.(draft.trim())
    onEditing?.(false)
  }
  return (
    <EdgeLabelRenderer>
      <div
        className={cn("wf-edge-label", onNote && "nodrag nopan pointer-events-auto cursor-text")}
        data-port={port}
        data-dim={dim || undefined}
        data-note={note || editing ? "" : undefined}
        style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
        onDoubleClick={onNote ? (e) => (e.stopPropagation(), onEditing?.(true)) : undefined}
        title={onNote && !editing ? "Double-click to describe this link" : undefined}
      >
        {text ? <span className="wf-edge-port">{text}</span> : null}
        {editing ? (
          <input
            autoFocus
            value={draft}
            placeholder="What this link means"
            className="wf-edge-note-input"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === "Enter") commit()
              else if (e.key === "Escape") onEditing?.(false)
            }}
          />
        ) : note ? (
          <span className="wf-edge-note">{note}</span>
        ) : null}
      </div>
    </EdgeLabelRenderer>
  )
}

/** Midpoint along a polyline, for the edge's delete button. */
function midOf(points: Array<{ x: number; y: number }>): { x: number; y: number } {
  const lens = points.slice(1).map((b, i) => Math.hypot(b.x - points[i].x, b.y - points[i].y))
  let half = lens.reduce((s, l) => s + l, 0) / 2
  for (let i = 0; i < lens.length; i++) {
    if (half <= lens[i] && lens[i] > 0) {
      const t = half / lens[i]
      return { x: points[i].x + (points[i + 1].x - points[i].x) * t, y: points[i].y + (points[i + 1].y - points[i].y) * t }
    }
    half -= lens[i]
  }
  return points[0]
}

function EdgeDelete({ x, y, onDelete }: { x: number; y: number; onDelete: () => void }) {
  return (
    <EdgeLabelRenderer>
      <button
        type="button"
        aria-label="Remove link"
        className="wf-edge-delete nodrag nopan"
        style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
        onClick={(e) => {
          e.stopPropagation()
          onDelete()
        }}
      >
        <XIcon className="size-3" strokeWidth={2.6} />
      </button>
    </EdgeLabelRenderer>
  )
}

/** A light travelling a link the run took, source to target, so it runs toward
    the step the run is on. Drawn on every edge and shown only under
    `.wf-edge-trace`; `pathLength` makes the dash one fraction of any length. */
const HOP_MS = 550
function EdgePulse({ path, hop }: { path: string; hop?: RoutedData["hop"] }) {
  /* A relay: one cycle is `n` hops and the dash pattern's period is 1, so the
     path is drawn 1/n long and the dash crosses it in its own hop's slice of
     the cycle, then waits off it. Plain numbers, never calc(), in the SVG
     dash properties. */
  const n = Math.max(1, hop?.n ?? 1)
  const dash = 0.12 / n
  const style: React.CSSProperties = {
    strokeDasharray: `${dash} ${1 - dash}`,
    animationDuration: `${n * HOP_MS}ms`,
    // Negative, so no edge idles at frame 0 with its dash parked at the start.
    animationDelay: `${((hop?.i ?? 0) - n) * HOP_MS}ms`,
  }
  return <path d={path} pathLength={1 / n} className="wf-edge-pulse" fill="none" style={style} aria-hidden />
}

/**
 * Draws the tidy layout's route while both ends are still where the layout put
 * them (the end may land anywhere on the target's input span: each incoming
 * edge has its own entry point); otherwise falls back to a smoothstep whose
 * entry point and bend offset vary per incoming edge so they do not stack.
 */
const RoutedEdge = React.memo(function RoutedEdge(props: EdgeProps<Edge<RoutedData>>) {
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, style, data } = props
  const route = data?.route
  const vertical = targetPosition === Position.Top
  const direction = vertical ? "down" : "right"
  const [editing, setEditing] = React.useState(false)
  const labelProps = { text: data?.label, note: data?.note, port: data?.port, dim: data?.dim, onNote: data?.onNote, editing, onEditing: setEditing }
  const fits =
    route &&
    route.length >= 2 &&
    Math.abs(route[0].x - sourceX) < 2 &&
    Math.abs(route[0].y - sourceY) < 2 &&
    inputFits({ x: targetX, y: targetY }, route[route.length - 1], direction)
  if (fits) {
    const mid = data?.onDelete ? midOf(route) : null
    const at = data?.labelAt ?? midOf(route)
    return (
      <>
        <BaseEdge path={routePath(route)} markerEnd={markerEnd} style={style} interactionWidth={20} />
        <EdgePulse path={routePath(route)} hop={data?.hop} />
        <EdgeLabel x={at.x} y={at.y} {...labelProps} />
        {mid && data?.onDelete ? <EdgeDelete x={mid.x} y={mid.y} onDelete={data.onDelete} /> : null}
      </>
    )
  }
  const lane = data?.lane ?? 0
  const shift = inputOffsets(data?.lanes ?? 1, direction)[lane] ?? 0
  const [fallback, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX: vertical ? targetX + shift : targetX,
    targetY: vertical ? targetY : targetY + shift,
    sourcePosition,
    targetPosition,
    borderRadius: 10,
    offset: 18 + (lane % 6) * 10,
  })
  return (
    <>
      <BaseEdge path={fallback} markerEnd={markerEnd} style={style} interactionWidth={20} />
      <EdgePulse path={fallback} hop={data?.hop} />
      {/* Smoothstep turns at the midpoint between the ends: put the pill on that bar, in line with the target. */}
      <EdgeLabel x={vertical ? targetX + shift : (sourceX + targetX) / 2} y={vertical ? (sourceY + targetY) / 2 : targetY + shift} {...labelProps} />
      {data?.onDelete ? <EdgeDelete x={labelX} y={labelY} onDelete={data.onDelete} /> : null}
    </>
  )
})

/** The line drawn while dragging a new link: dashed accent with a landing dot. */
function ConnectionLine({ fromX, fromY, toX, toY, fromPosition, toPosition }: ConnectionLineComponentProps) {
  const [path] = getSmoothStepPath({ sourceX: fromX, sourceY: fromY, targetX: toX, targetY: toY, sourcePosition: fromPosition, targetPosition: toPosition, borderRadius: 10 })
  return (
    <g className="wf-connection-line">
      <path d={path} fill="none" />
      <circle cx={toX} cy={toY} r={4} />
    </g>
  )
}

const edgeTypes = { routed: RoutedEdge }

/** Below this zoom a card's text cannot be read: the sections' titles grow into landmarks. */
const LANDMARK_ZOOM = 0.6

/**
 * A titled frame behind each section's steps (structure.ts sectionFrames: only
 * where the sections' bands do not run into each other). The frame is drawn in
 * the viewport under the links and cards; its title takes clicks (it puts the
 * section in focus). Zoomed out, the title is scaled back up to a readable
 * size (as far as its frame is wide) and drawn over the cards, so a big
 * signal still says where its parts are.
 */
function SectionFrames({ frames, focused, onFocus }: { frames: ReturnType<typeof sectionFrames>; focused: string | null; onFocus?: (id: string | null) => void }) {
  const zoom = useStore((s) => s.transform[2])
  if (frames.length === 0) return null
  return (
    <ViewportPortal>
      {frames.map(({ section, box, count }) => {
        const dim = focused !== null && focused !== section.id ? "" : undefined
        const sec = { "--wf-sec": section.css } as React.CSSProperties
        // The title's own width at scale 1 (12px semibold, its count and padding), to keep the scaled title inside its frame.
        const natural = section.title.length * 7 + 52
        const scale = zoom < LANDMARK_ZOOM ? Math.max(1, Math.min(0.75 / zoom, (box.w - 24) / natural)) : 1
        return (
          <React.Fragment key={section.id}>
            <div className="wf-section-frame" data-section={section.id} data-dim={dim} style={{ ...sec, transform: `translate(${box.x}px, ${box.y}px)`, width: box.w, height: box.h }} />
            <button
              type="button"
              className="wf-section-frame-title nodrag nopan"
              data-section={section.id}
              data-dim={dim}
              data-landmark={scale > 1 ? "" : undefined}
              aria-pressed={focused === section.id}
              disabled={!onFocus}
              title={section.description || (focused === section.id ? "Show every section" : "Focus this section")}
              style={{ ...sec, transform: `translate(${box.x + 12}px, ${box.y + 9}px) scale(${scale})`, maxWidth: box.w - 24 }}
              onClick={() => onFocus?.(focused === section.id ? null : section.id)}
            >
              <span className="truncate">{section.title}</span>
              <span className="wf-section-frame-count">{count}</span>
            </button>
          </React.Fragment>
        )
      })}
    </ViewportPortal>
  )
}

export type CanvasProps = {
  definition: WorkflowDefinition
  nodeInfo: Map<string, NodeTypeInfo>
  issues: Map<string, "error" | "warning">
  /** `taken` holds the "node:port" exits the run actually left through (portKey). */
  activity?: { current: string | null; visited: Set<string>; taken: Set<string> } | null
  /** While tracing a run: its pending jobs by the step that planned them (soonest first). */
  pendingByNode?: Map<string, CanvasPendingJob> | null
  /** While tracing a run: what each step did in it (stepTraces). */
  traces?: Map<string, StepTrace> | null
  selectedId: string | null
  onSelect: (id: string | null) => void
  onChange: (definition: WorkflowDefinition, opts?: { transient?: boolean }) => void
  /** A connection was dropped on empty canvas: ask which node to add there (flow position and screen point). */
  onConnectToEmpty?: (from: { node: string; port: string }, at: { x: number; y: number }, screen: { x: number; y: number }) => void
  /** Empty canvas was double-clicked: add a step there (flow position and screen point). */
  onPaneDoubleClick?: (at: { x: number; y: number }, screen: { x: number; y: number }) => void
  /** Right-click on empty canvas (flow position and screen point). */
  onPaneMenu?: (at: { x: number; y: number }, screen: { x: number; y: number }) => void
  /** Right-click on a step. */
  onNodeMenu?: (nodeId: string, screen: { x: number; y: number }) => void
  readOnly?: boolean
  showMiniMap?: boolean
  /** Cards to keep lit (a section in focus, the steps that use a state key): every other card and link dims. */
  spotlight?: Set<string> | null
  /** The section in focus: the other sections' frames dim with their steps. */
  focusedSection?: string | null
  /** A section frame's title was clicked: focus it, or null to show every section again. Absent: the titles do nothing. */
  onFocusSection?: (id: string | null) => void
  /** Rendered inside React Flow (overlays such as NodeToolbar need its context). */
  children?: React.ReactNode
  /** Steps marked to stop at during a step-by-step simulation. */
  breakpoints?: Set<string>
  /** An interrupt card was clicked (interrupts are edited outside the canvas). */
  /** A handler or interrupt card was clicked (they are edited in the Events sheet). */
  onEventCardClick?: (kind: "handler" | "interrupt", id: string) => void
  /** Fire a schedule or poll trigger now. Absent: no Run now on the cards (unpublished, read-only). */
  onRunTrigger?: (triggerId: string) => void
}

export function WorkflowCanvas({ definition, nodeInfo, issues, activity, pendingByNode, traces, selectedId, onSelect, onChange, onConnectToEmpty, onPaneDoubleClick, onPaneMenu, onNodeMenu, readOnly, showMiniMap = true, spotlight, focusedSection = null, onFocusSection, children, breakpoints, onEventCardClick, onRunTrigger }: CanvasProps) {
  const { resolved } = useTheme()
  const flow = useReactFlow()
  // Scopes marker/pattern SVG ids; rfId defaults to "1" for every flow on the page.
  const canvasId = `wf${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`
  const direction = directionOf(definition)
  const vertical = direction === "down"
  const links = React.useMemo(() => triggerLinks(definition), [definition])
  // The Start marker only where no trigger card already points: a workflow without triggers.
  const entry = links.length ? null : entryOf(definition)

  const triggerCards: TriggerNodeType[] = React.useMemo(() => {
    const at = triggerPositions(definition)
    return definition.triggers.map((t) => ({
      id: triggerCardId(t.id),
      type: "trigger" as const,
      position: at.get(t.id) ?? { x: 0, y: 0 },
      initialWidth: NODE_W,
      initialHeight: triggerHeight(t),
      measured: { width: NODE_W, height: triggerHeight(t) },
      selected: triggerCardId(t.id) === selectedId,
      connectable: !readOnly,
      data: {
        trigger: t,
        vertical,
        issue: issues.get(triggerCardId(t.id)) ?? null,
        onRun: onRunTrigger && (t.type === "schedule" || t.type === "poll") ? () => onRunTrigger(t.id) : undefined,
      },
    }))
  }, [definition, selectedId, readOnly, vertical, issues, onRunTrigger])

  const sections = React.useMemo(() => sectionMap({ sections: definition.sections }), [definition.sections])
  const stepCards: StepNode[] = React.useMemo(
    () =>
      definition.nodes.map((n) => {
        const info = nodeInfo.get(n.type)
        const ports = nodePorts(n, info)
        const height = nodeHeight(n, info, direction)
        const section = n.section !== undefined ? sections.get(n.section) : undefined
        return {
          id: n.id,
          type: "wf" as const,
          position: n.position ?? { x: 0, y: 0 },
          // Known size before measurement: the minimap and fitView need it.
          initialWidth: NODE_W,
          initialHeight: height,
          // Controlled nodes must carry their size, or the minimap draws nothing.
          measured: { width: NODE_W, height },
          selected: n.id === selectedId,
          data: {
            node: n,
            info,
            ports,
            vertical,
            breakpoint: breakpoints?.has(n.id) ?? false,
            isEntry: n.id === entry,
            issue: issues.get(n.id) ?? null,
            activity: activity ? (activity.current === n.id ? "current" : activity.visited.has(n.id) ? "visited" : "idle") : null,
            pendingJob: pendingByNode?.get(n.id) ?? null,
            trace: traces?.get(n.id) ?? null,
            section: section ? { title: section.title, css: section.css } : null,
          },
        }
      }),
    [definition.nodes, definition.edges, nodeInfo, issues, activity, pendingByNode, traces, selectedId, entry, direction, vertical, breakpoints, sections],
  )
  const floating = React.useMemo(() => floatingPositions(definition), [definition])
  // Interrupt and handler cards can be moved (position is editor-only) but not selected, deleted or wired.
  const interruptCards: InterruptNodeType[] = React.useMemo(
    () =>
      (definition.interrupts ?? []).map((i) => {
        // Measured with the step's name, as the card draws it.
        const gotoName = i.goto ? definition.nodes.find((n) => n.id === i.goto)?.name : undefined
        const height = interruptCardHeight(i, gotoName)
        return {
          id: interruptCardId(i.id),
          type: "interrupt" as const,
          position: floating.interrupts.get(i.id) ?? { x: 0, y: 0 },
          initialWidth: EVENT_CARD_W,
          initialHeight: height,
          measured: { width: EVENT_CARD_W, height },
          draggable: !readOnly,
          selectable: false,
          deletable: false,
          connectable: false,
          data: { interrupt: i, gotoName },
        }
      }),
    [definition.interrupts, definition.nodes, floating, readOnly],
  )
  const handlerCards: HandlerNodeType[] = React.useMemo(
    () =>
      (definition.on ?? []).map((h) => ({
        id: handlerCardId(h.id),
        type: "handler" as const,
        position: floating.handlers.get(h.id) ?? { x: 0, y: 0 },
        initialWidth: EVENT_CARD_W,
        initialHeight: handlerCardHeight(h),
        measured: { width: EVENT_CARD_W, height: handlerCardHeight(h) },
        draggable: !readOnly,
        selectable: false,
        deletable: false,
        connectable: false,
        data: { handler: h, nodeInfo },
      })),
    [definition.on, floating, readOnly, nodeInfo],
  )
  const interruptEdgeLinks = React.useMemo(() => interruptLinks(definition), [definition])
  const handlerEdgeLinks = React.useMemo(() => handlerLinks(definition), [definition])

  const unordered: FlowNode[] = React.useMemo(() => [...triggerCards, ...interruptCards, ...handlerCards, ...stepCards], [triggerCards, interruptCards, handlerCards, stepCards])
  // Opening the canvas reveals the cards one after another in reading order (along the flow, then across it).
  // The class is dropped once the sequence has played, so later edits and new cards appear at once.
  const [revealing, setRevealing] = React.useState(true)
  const count = unordered.length
  React.useEffect(() => {
    if (!revealing) return
    const t = window.setTimeout(() => setRevealing(false), Math.min(count, 24) * 45 + 700)
    return () => window.clearTimeout(t)
  }, [revealing, count])
  const frames = React.useMemo(
    () => sectionFrames({ nodes: definition.nodes, sections: definition.sections }, (n) => (n.position ? { x: n.position.x, y: n.position.y, w: NODE_W, h: nodeHeight(n, nodeInfo.get(n.type), direction) } : null)),
    [definition.nodes, definition.sections, nodeInfo, direction],
  )
  const nodes: FlowNode[] = React.useMemo(() => {
    // In the spotlight: the lit cards keep their look, every other card recedes (.wf-has-spotlight).
    const lit: FlowNode[] = spotlight ? unordered.map((n) => (spotlight.has(n.id) ? { ...n, className: "wf-lit" } : n)) : unordered
    if (!revealing) return lit
    const along = (n: FlowNode) => (vertical ? n.position.y : n.position.x)
    const across = (n: FlowNode) => (vertical ? n.position.x : n.position.y)
    const order = new Map([...lit].sort((a, b) => along(a) - along(b) || across(a) - across(b)).map((n, i) => [n.id, i]))
    return lit.map((n) => ({ ...n, style: { ...n.style, "--wf-i": order.get(n.id) ?? 0 } as React.CSSProperties }))
  }, [unordered, revealing, vertical, spotlight])

  // A clicked edge is held here (edges are derived, so React Flow's own selection would not stick).
  // Selecting a step clears it.
  const [pickedEdge, setSelectedEdge] = React.useState<string | null>(null)
  const selectedEdge = selectedId ? null : pickedEdge
  const deleteEdge = React.useCallback((id: string) => void flow.deleteElements({ edges: [{ id }] }), [flow])
  // A link's description is part of the definition: it goes through onChange like any edit, so undo and save see it.
  const setEdgeNote = React.useCallback(
    (id: string, text: string) =>
      onChange({ ...definition, edges: definition.edges.map((e) => (e.id === id ? (text ? { ...e, label: text } : (({ label: _l, ...rest }) => rest)(e)) : e)) }),
    [definition, onChange],
  )

  const edges: Edge[] = React.useMemo(() => {
    const lanes = new Map<string, number>()
    for (const e of definition.edges) lanes.set(e.target, (lanes.get(e.target) ?? 0) + 1)
    for (const l of links) lanes.set(l.target, (lanes.get(l.target) ?? 0) + 1)
    for (const l of interruptEdgeLinks) lanes.set(l.target, (lanes.get(l.target) ?? 0) + 1)
    // In the spotlight a link stays lit only between two lit cards.
    const lit = (a: string, b: string) => !spotlight || (spotlight.has(a) && spotlight.has(b))
    const seen = new Map<string, number>()
    /* A relay's hops are distances along the traced path, never the order of
       events: the trigger's link into the step the run entered is hop 0, and a
       traced link fires one hop after the link into its source, so the light
       walks from the trigger to the step the run is on. */
    const isTraced = (source: string, port: string, target: string) =>
      !!activity && activity.taken.has(portKey(source, port)) && activity.visited.has(target)
    const entries = new Set(links.filter((l) => activity?.visited.has(l.target)).map((l) => l.target))
    const depth = new Map([...entries].map((id) => [id, 0]))
    for (let frontier = [...entries]; frontier.length; ) {
      const next: string[] = []
      for (const e of definition.edges) {
        if (!frontier.includes(e.source) || depth.has(e.target)) continue
        if (!isTraced(e.source, e.sourcePort ?? "out", e.target)) continue
        depth.set(e.target, depth.get(e.source)! + 1)
        next.push(e.target)
      }
      frontier = next
    }
    // A link fires on its source's depth + 1, which reaches one past the deepest step.
    const hops = Math.max(0, ...depth.values()) + 2
    const hop = (i: number | undefined): RoutedData["hop"] => (i === undefined ? undefined : { i, n: hops })
    // Trigger links first, so they take the outer lanes of the step they enter. Dashed: the
    // trigger names no entry and follows whichever step has no incoming link.
    const fromTriggers = links.map((l): Edge => {
      const lane = seen.get(l.target) ?? 0
      seen.set(l.target, lane + 1)
      return {
        id: l.id,
        source: l.source,
        sourceHandle: "out",
        target: l.target,
        type: "routed",
        data: { route: l.route, lane, lanes: lanes.get(l.target) ?? 1, hop: entries.has(l.target) ? hop(0) : undefined } satisfies RoutedData,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        className: [
          "wf-edge-trigger",
          entries.has(l.target) ? "wf-edge-trace" : "",
          l.explicit ? "" : "wf-edge-implied",
          selectedId && (l.source === selectedId || l.target === selectedId) ? "wf-edge-active" : "",
          lit(l.source, l.target) ? "wf-edge-lit" : "",
        ].filter(Boolean).join(" "),
        deletable: l.explicit,
      }
    })
    // Interrupt links: dashed, read-only, from a card above into the step the run jumps to.
    const fromInterrupts = interruptEdgeLinks.map((l): Edge => {
      const lane = seen.get(l.target) ?? 0
      seen.set(l.target, lane + 1)
      return {
        id: l.id,
        source: l.source,
        sourceHandle: "out",
        target: l.target,
        type: "routed",
        data: { lane, lanes: lanes.get(l.target) ?? 1 } satisfies RoutedData,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        className: ["wf-edge-interrupt", selectedId && l.target === selectedId ? "wf-edge-active" : "", lit(l.source, l.target) ? "wf-edge-lit" : ""].filter(Boolean).join(" "),
        deletable: false,
      }
    })
    // Handler links: dotted, read-only, from a handler card to the steps it works with. They do not
    // enter the step (the run never moves along them), so they take no input lane.
    const fromHandlers = handlerEdgeLinks.map((l): Edge => ({
      id: l.id,
      source: l.source,
      sourceHandle: "out",
      target: l.target,
      type: "routed",
      data: { lane: 0, lanes: 1, label: l.label, dim: !lit(l.source, l.target) } satisfies RoutedData,
      className: ["wf-edge-handler", selectedId && l.target === selectedId ? "wf-edge-active" : "", lit(l.source, l.target) ? "wf-edge-lit" : ""].filter(Boolean).join(" "),
      deletable: false,
      selectable: false,
    }))
    const all: Edge[] = [...fromTriggers, ...fromInterrupts, ...fromHandlers, ...definition.edges.map((e) => {
      const port = e.sourcePort ?? "out"
      const lane = seen.get(e.target) ?? 0
      seen.set(e.target, lane + 1)
      const traced = isTraced(e.source, port, e.target)
      return {
        id: e.id,
        source: e.source,
        sourceHandle: port,
        target: e.target,
        type: "routed",
        data: {
          route: e.route,
          lane,
          lanes: lanes.get(e.target) ?? 1,
          note: e.label || undefined,
          onNote: readOnly ? undefined : (text: string) => setEdgeNote(e.id, text),
          port,
          dim: !lit(e.source, e.target),
          // One hop after the link into its source; a link off the walked path (or a loop back) still pulses, after it.
          hop: traced ? hop(depth.has(e.source) ? depth.get(e.source)! + 1 : undefined) : undefined,
        } satisfies RoutedData,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        className: [
          port === "error" ? "wf-edge-error" : traced ? "wf-edge-trace" : "",
          selectedId && (e.source === selectedId || e.target === selectedId) ? "wf-edge-active" : "",
          lit(e.source, e.target) ? "wf-edge-lit" : "",
        ].filter(Boolean).join(" ") || undefined,
      } as Edge
    })]
    const at = placeLabels(
      all.flatMap((e) => {
        const d = e.data as RoutedData
        const text = [d?.label, d?.note].filter(Boolean).join(" ")
        return text && d.route && d.route.length >= 2 ? [{ id: e.id, text, route: d.route }] : []
      }),
      vertical,
    )
    return all.map((e) => {
      if (at.has(e.id)) e = { ...e, data: { ...(e.data as RoutedData), labelAt: at.get(e.id) } }
      if (e.id !== selectedEdge) return e
      const canDelete = !readOnly && e.deletable !== false
      return { ...e, selected: true, data: { ...(e.data as RoutedData), onDelete: canDelete ? () => deleteEdge(e.id) : undefined } }
    })
  }, [definition.edges, links, interruptEdgeLinks, handlerEdgeLinks, activity, selectedId, selectedEdge, readOnly, deleteEdge, vertical, setEdgeNote, spotlight])

  const onNodesChange = React.useCallback(
    (changes: NodeChange<FlowNode>[]) => {
      if (readOnly) return
      const moves = changes.filter((c): c is Extract<NodeChange<FlowNode>, { type: "position" }> => c.type === "position" && !!c.position)
      const removed = new Set(changes.filter((c) => c.type === "remove").map((c) => c.id))
      if (moves.length === 0 && removed.size === 0) return
      const pos = new Map(moves.map((m) => [m.id, m.position!]))
      // Drag frames are transient (no undo entry); the drop commits.
      const dragging = moves.some((m) => m.dragging)
      const moved = {
        ...definition,
        nodes: definition.nodes.map((n) => (pos.has(n.id) ? { ...n, position: pos.get(n.id) } : n)),
        edges: definition.edges.map((e) => (e.route && (pos.has(e.source) || pos.has(e.target)) ? { ...e, route: undefined } : e)),
        triggers: definition.triggers.map((t) => {
          const p = pos.get(triggerCardId(t.id))
          const target = t.entry ?? entryOf(definition)
          // Its routed link is stale once the card or the step it enters moves.
          const stale = t.route && (p || (target && pos.has(target)))
          if (!p && !stale) return t
          const next = { ...t, ...(p ? { position: p } : {}) }
          if (stale) delete next.route
          return next
        }),
        ...(definition.interrupts
          ? { interrupts: definition.interrupts.map((i) => (pos.has(interruptCardId(i.id)) ? { ...i, position: pos.get(interruptCardId(i.id)) } : i)) }
          : {}),
        ...(definition.on ? { on: definition.on.map((h) => (pos.has(handlerCardId(h.id)) ? { ...h, position: pos.get(handlerCardId(h.id)) } : h)) } : {}),
      }
      onChange(removeCards(moved, removed), { transient: dragging && removed.size === 0 })
      if (removed.has(selectedId ?? "")) onSelect(null)
    },
    [definition, onChange, onSelect, readOnly, selectedId],
  )

  const onEdgesChange = React.useCallback(
    (changes: EdgeChange[]) => {
      if (readOnly) return
      const removed = new Set(changes.filter((c) => c.type === "remove").map((c) => c.id))
      // A trigger card being deleted takes its link along: onNodesChange handles it.
      const removedCards = new Set(changes.filter((c) => c.type === "remove").map((c) => triggerIdOfEdge(c.id)).filter((id): id is string => !!id))
      if (removed.size === 0) return
      onChange({
        ...definition,
        edges: definition.edges.filter((e) => !removed.has(e.id)),
        // Removing a trigger's link: it starts at the default entry again.
        triggers: definition.triggers.map((t) => (removedCards.has(t.id) && t.entry ? withEntry(t, undefined) : t)),
      })
    },
    [definition, onChange, readOnly],
  )

  const onConnect = React.useCallback(
    (c: Connection) => {
      if (readOnly || !c.source || !c.target || c.source === c.target) return
      // Nothing links into a trigger card.
      if (triggerIdOf(c.target)) return
      // From a trigger card: that trigger now starts at the target step.
      const fromTrigger = triggerIdOf(c.source)
      if (fromTrigger) {
        onChange({ ...definition, triggers: definition.triggers.map((t) => (t.id === fromTrigger ? withEntry(t, c.target!) : t)) })
        return
      }
      const port = c.sourceHandle ?? "out"
      // One edge per output port: a new connection replaces the old one.
      const others = definition.edges.filter((e) => !(e.source === c.source && (e.sourcePort ?? "out") === port))
      onChange({ ...definition, edges: [...others, { id: `e_${c.source}_${port}_${c.target}`, source: c.source, sourcePort: port === "out" ? undefined : port, target: c.target }] })
    },
    [definition, onChange, readOnly],
  )

  const onConnectEnd = React.useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      if (readOnly || state.isValid || !state.fromNode || !onConnectToEmpty) return
      const point = "changedTouches" in event ? event.changedTouches[0] : event
      const at = flow.screenToFlowPosition({ x: point.clientX, y: point.clientY })
      onConnectToEmpty({ node: state.fromNode.id, port: state.fromHandle?.id ?? "out" }, at, { x: point.clientX, y: point.clientY })
    },
    [flow, onConnectToEmpty, readOnly],
  )

  // React Flow has no pane double-click event, and d3-zoom on the pane stops dblclick from
  // bubbling: catch it in the capture phase on the wrapper, only on the empty pane.
  const onDoubleClick = React.useCallback(
    (e: React.MouseEvent) => {
      if (readOnly || !onPaneDoubleClick) return
      if (!(e.target as HTMLElement).classList.contains("react-flow__pane")) return
      e.preventDefault()
      e.stopPropagation()
      onPaneDoubleClick(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }), { x: e.clientX, y: e.clientY })
    },
    [flow, onPaneDoubleClick, readOnly],
  )

  return (
    <ReactFlow
      id={canvasId}
      style={{ "--wf-n": count } as React.CSSProperties}
      onDoubleClickCapture={onDoubleClick}
      zoomOnDoubleClick={!onPaneDoubleClick || readOnly}
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      colorMode={resolved}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      onConnect={onConnect}
      onConnectEnd={onConnectEnd}
      onNodeClick={(_, n) => {
        setSelectedEdge(null)
        const interruptId = interruptIdOf(n.id)
        if (interruptId) {
          onEventCardClick?.("interrupt", interruptId)
          return
        }
        const handlerId = handlerIdOf(n.id)
        if (handlerId) {
          onEventCardClick?.("handler", handlerId)
          return
        }
        onSelect(n.id)
      }}
      onEdgeClick={(_, e) => {
        onSelect(null)
        setSelectedEdge(e.id)
      }}
      onPaneClick={() => {
        setSelectedEdge(null)
        onSelect(null)
      }}
      connectionLineComponent={ConnectionLine}
      connectionRadius={36}
      className={cn(selectedId && "wf-has-focus", spotlight && "wf-has-spotlight", revealing && "wf-reveal") || undefined}
      onPaneContextMenu={
        onPaneMenu && !readOnly
          ? (e) => {
              e.preventDefault()
              onPaneMenu(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }), { x: e.clientX, y: e.clientY })
            }
          : undefined
      }
      onNodeContextMenu={
        onNodeMenu && !readOnly
          ? (e, n) => {
              e.preventDefault()
              if (interruptIdOf(n.id) || handlerIdOf(n.id)) return
              onSelect(n.id)
              onNodeMenu(n.id, { x: e.clientX, y: e.clientY })
            }
          : undefined
      }
      nodesDraggable={!readOnly}
      nodesConnectable={!readOnly}
      deleteKeyCode={readOnly ? null : ["Backspace", "Delete"]}
      // Not the `fitView` prop: nodes arrive pre-measured, so React Flow runs that fit on the
      // first setNodes, before its panZoom exists, and drops it. onInit fires once it does.
      onInit={(instance) => void instance.fitView({ padding: 0.2, maxZoom: 1 })}
      minZoom={0.05}
      maxZoom={1.75}
      onlyRenderVisibleElements={definition.nodes.length > 120}
      snapToGrid
      snapGrid={[8, 8]}
      proOptions={{ hideAttribution: true }}
    >
      <Background id="wf-minor" variant={BackgroundVariant.Dots} gap={20} size={1.1} />
      <Background id="wf-major" variant={BackgroundVariant.Cross} gap={160} size={6} className="wf-bg-major" />
      {showMiniMap ? (
        <MiniMap
          pannable
          zoomable
          position="bottom-right"
          style={{ width: 168, height: 108 }}
          nodeBorderRadius={6}
          nodeStrokeWidth={0}
          nodeColor={(n) => (n.type === "trigger" ? "var(--wf-cat-trigger)" : n.type === "interrupt" ? "var(--wf-cat-interrupt)" : n.type === "handler" ? "var(--wf-cat-handler)" : `var(--wf-cat-${(n.data as NodeData).info?.category ?? "flow"})`)}
          maskColor="color-mix(in oklch, var(--wf-bg) 72%, transparent)"
          ariaLabel="Workflow map"
        />
      ) : null}
      <SectionFrames frames={frames} focused={focusedSection} onFocus={onFocusSection} />
      {children}
    </ReactFlow>
  )
}
