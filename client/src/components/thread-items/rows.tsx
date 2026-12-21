/* The tool-call layouts and the boxes they are built from live in their own
   files — see the header comment on each. This one keeps the transcript's own
   rows: a message, a step, a plan, a compaction. The shared step chrome is
   `step-row.tsx`, the non-recursive leaf layouts are `thread-cards.tsx`, and
   a run of them (a workflow, a batch of subagents) is `workflow-run.tsx`;
   what stays here is the mutually recursive cluster (RowView / ThreadItemView
   / ToolRun / SubagentStep / SubagentBody), which cannot move apart without a
   module cycle — which is also why `SubagentStep` reaches a run's list as
   workflow-run's `stepRow` prop rather than as an import. */
/* The three siblings under `thread-items/` are the parts of this file that are
   NOT in that cluster and so could leave it: `summaries.tsx` (what a folded
   run and a folded thought say about themselves), `step-list.tsx` (a group's
   header, its clip and its "N earlier steps" head) and `user-message.tsx` (a user
   bubble's prose and its pasted-text toggles). Each is imported one way, from
   here. There is no barrel above this directory: callers import the file
   that owns what they use (the row views here, `tool-parts.tsx` for the
   kind chips and `Prose`, `thread-cards.tsx` for `SourcesStrip`). */
import * as React from "react"
import { animate, useReducedMotion } from "motion/react"
import {
  ArrowUpRightIcon,
  BotIcon,
  SquareCodeIcon,
  BrainIcon,
  PlayIcon,
  SquareIcon,
} from "lucide-react"
import { ChevronRightIcon, CopyIcon, GitBranch as GitBranchIcon, History as HistoryIcon, Layers as LayersIcon, ListIcon } from "lucide-react"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Button } from "@/components/ui/button"
import { ItemContextMenu } from "@/components/item-context-menu"
import { Message, MessageContent } from "@/components/ui/message"
import { SkeletonText } from "@/components/ui/skeletons"
import { MessageAttachments } from "@/components/message-attachments"
import { splitOpenuiFences } from "@/lib/openui/fences"
import { loadAgentTranscript, useAgentTranscript } from "@/lib/agent-transcripts"
import { api } from "@/lib/settings"
import { reportError } from "@/lib/errors"
import { useServer } from "@/lib/server-context"
import { useThreadId } from "@/lib/thread-id-context"
import { useProjects } from "@/lib/queries/catalog"
import { relativeCwd } from "@/lib/thread/subagent-cwd"
import {
  CHIP,
  DetailSection,
  KIND_COLORS,
  SmartBlock,
  THOUGHT_MAX_H,
  Timestamp,
} from "@/components/tool-parts"
import { ReportBlock } from "@/components/tool-views/report"
import { HarnessPreview } from "@/components/tool-views/harness"
import { useFollowStream } from "@/hooks/use-follow-stream"
import {
  AskAgentChip,
  BriefSection,
  SubagentBrief,
  SubagentReport,
  ToolDetail,
  CodeRunScript,
  CodeRunTools,
  ToolSources,
  toolDetailBare,
  toolHasDetail,
  toolOpensByDefault,
  McpServerChip,
} from "@/components/tool-views"
import {
  copyText,
  ElapsedFigure,
  formatElapsed,
  StepDirContext,
  BATCH_CHIP,
  GLYPH,
  StepMeta,
  StepRow,
  settleMark,
  stepStateOf,
  useElapsed,
  useStepOpen,
  yieldToTextSelection,
} from "@/components/step-row"
import { dominantTextDir } from "@/lib/text-direction"
import {
  collectTools,
  currentActivity,
  stepNameOf,
  stepUsage,
  SubagentBatchRun,
  sessionBriefOf,
  subagentHasBody,
  useStepThread,
  WorkflowRun,
} from "@/components/workflow-run"
import {
  AutonomyStep,
  CompactionStep,
  ErrorRow,
  PlanStep,
  ShellRun,
  ShellStep,
  StreamedAgentText,
  StreamedProse,
  TaskNotificationCard,
  ConfigChangeRow,
} from "@/components/thread-cards"
import {
  pluralNoun,
  RunSummary,
  summarise,
} from "@/components/thread-items/summaries"
import {
  EarlierSteps,
  GROUP_HEAD,
  GroupChevron,
  LIST_FOLD,
  listWords,
  NOTE_RHYTHM,
  PEEK,
  StepListClip,
  StepNestContext,
} from "@/components/thread-items/step-list"
import { BatchLanes } from "@/components/thread-items/group-style"
import { UserMessageText, UserMessageFold } from "@/components/thread-items/user-message"
import {
  arrivalClass,
  arrivesIn,
  GROW_FROM_MARK_MS,
  growFromMark,
  settleHeight,
  leavePlace,
  pulse,
  takeoff,
  takePlace,
  useHeightFollow,
  useMarkMorph,
  useMorphLanding,
} from "@/lib/morph"
import { StepRibbon, useToolMark, type ChipStep } from "@/components/thread-items/run-chips"
import {
  childToolTitle,
  extractSubagent,
  fileRangeOf,
  harnessSummary,
  parseTaskNotification,
  type TaskNotification,
  toolHeading,
  toolViewOf,
  workflowAgentItems,
  workflowAgentResult,
} from "@/lib/tools"
import { backgroundCallOf, buildRows, rowTailId, streamingRowIds } from "@/lib/transcript-rows"
import type { Row, RunItem, SubagentGroup, ToolGroup, WorkflowGroup, WorkFold } from "@/lib/transcript-rows"
import { StepTokens, TokenSummary, useStepCallEntry, useStepTokens } from "@/components/token-usage"
import { Logo } from "@/components/ui/logo"
import { cn, stagger } from "@/lib/utils"
import { thoughtsGroup, useLayoutOptionsContext, type ThoughtPeek } from "@/lib/layout-options"
import { useSessionMeta, type SubagentItem, type TextItem, type ThreadItem, type ToolItem } from "@/lib/store"
import type { SubagentCall } from "@/lib/tools"
import { threadPath } from "@/lib/router"
import { Link } from "react-router"
import { batchSpanOf, burstMs, layoutBatches, type BatchSpan, type StepBatch } from "@/lib/tool-batches"
import { useRowState } from "@/lib/row-open"
import { Spinner } from "@/components/ui/spinner"
import { useToolCardRenderer } from "@/lib/tool-cards"

/** How long a row's own box takes to play a new height. Slower than the
    status line's (`useGrowGlide`'s default) because a transcript row gaining
    a line moves everything under it, and the step rows beside it land on a
    600ms clock: the same movement on two faster clocks read as a cut. */
const ROW_GLIDE_MS = 620

/**
 * One row of a transcript list, on a box that follows its content's height
 * (`useHeightFollow`). A live row's own height can still move — a command
 * streaming into its title, a result landing under it — and taking that whole
 * on one frame stepped every row below it. Only while `live`; a settled row
 * takes its height as it is, as before.
 *
 * An *arriving* row (`arriving`) starts as its own mark and opens out to this
 * box (`growFromMark`): a step is a point that becomes the line, not a block
 * stamped onto the page. */
function GrowingRow({
  live = false,
  arriving = false,
  className,
  ...rest
}: React.ComponentProps<"div"> & { live?: boolean; arriving?: boolean }) {
  const ref = React.useRef<HTMLDivElement>(null)
  /* Held past the end of being written: a group folds a beat after its work
     moves on (`LIVE_HOLD_MS`), and that fold is a height change too. */
  useHeightFollow(ref, useHeldTrue(live, LIVE_HOLD_MS + ROW_GLIDE_MS + 200), ROW_GLIDE_MS)
  /* Read once, at mount: a row that mounted arriving is the only one that
     plays the mark's opening, and a later render must not restart it. */
  const [grow] = React.useState(arriving)
  React.useLayoutEffect(() => {
    if (grow) growFromMark(ref.current)
  }, [grow])
  return <div ref={ref} className={className} {...rest} />
}

/** How long a group stays open after it stops being written. Being written is
    read off instantaneous state — the last row of its parent, a call in
    flight — and a thought or a queued call landing after it flips that off
    for a frame or two, which folded the group shut and opened it again on the
    next one: the whole list's height out and back in. */
const LIVE_HOLD_MS = 600

/** `value`, still true for `ms` after it last was. */
function useHeldTrue(value: boolean, ms: number): boolean {
  const [held, setHeld] = React.useState(value)
  React.useEffect(() => {
    if (value) {
      setHeld(true)
      return
    }
    const timer = window.setTimeout(() => setHeld(false), ms)
    return () => window.clearTimeout(timer)
  }, [value, ms])
  return value || held
}

/* One empty set for every fold that is not the tail, so its memoised children
   do not see a new identity per render. */
const EMPTY_ROWS: ReadonlySet<string> = new Set()
export const ToolRun = React.memo(function ToolRun({
  items,
  nestedRows,
  showTimestamps,
  tail,
  parallel,
  nested,
  script,
}: {
  items: RunItem[]
  nestedRows?: ToolGroup["children"]
  /** This group is a `repl` script and the calls it made (`ScriptGroup`): the
      script is the rail's first step and the header says it, on the same wash
      a parallel batch wears. `items` are its calls. */
  script?: ToolItem
  showTimestamps?: boolean
  /** This group is one response's parallel batch (`transcript-rows.ts`
      `foldStretch`): drawn on the batch wash, with its count in the header. */
  parallel?: boolean
  /** This group is the transcript's last row and the turn is still open — the
      agent has said nothing since, so the run is not finished being written
      even in the gaps between its calls. */
  tail?: boolean
  /** This group is drawn inside another run's rail: its header sits in the same
      title column as the step rows beside it, so it wears one mark. */
  nested?: boolean
}) {
  /* A run's steps are calls, the thoughts leading or between them and the
     setting changes between them (`groupToolRuns`), and its summary and its
     status are the calls' own: the counting line says what the group did, which
     is what a call is for. */
  const tools = items.filter((item): item is ToolItem => item.kind === "tool")
  const failed = tools.filter((item) => item.status === "failed").length
  /* What the agent said between the calls ("Notes inside groups"). The counting
     line counts calls, so a folded group says how many notes it is holding:
     words folded behind a line that never mentions them are words nobody
     knows to open it for. */
  const notes = items.filter((item) => item.kind === "agent").length
  const active =
    tools.some((item) => item.status === "in_progress" || item.status === "pending") ||
    (script !== undefined && (script.status === "in_progress" || script.status === "pending"))
  const summary = summarise(tools)
  /* One direction for the whole run, from its first call: its steps share a
     rail, and a rail cannot sit on both sides. */
  const dir = dominantTextDir(tools.map((tool) => tool.title).join(" "))
  const displayItems: ToolGroup["children"] = nestedRows ?? items
  const displayLength = displayItems.length
  const view = useLayoutOptionsContext()
  const systemReducedMotion = useReducedMotion()
  const reduceMotion = view.calmMotion || systemReducedMotion
  /* Open while it runs, folded once it has. A group is a sequence of tool calls
     with the thoughts drawn as steps among them — `groupToolRuns` breaks on
     other content, a block-drawn thought included — so the summary line heads
     the steps that belong together; while they are happening that heading is a
     number that ticks, and the work belongs on screen. Finished, the counting line IS the
     reading ("read 12 files"), and a scrolled-back transcript should be the
     prose with its work folded beside it rather than every step the agent
     ever took.

     `active` alone is the wrong test for "still going", and that is what `tail`
     is for. A step settles the instant its call returns, so between two calls
     of one run there is a moment with nothing pending — on `active` alone the
     group folded and re-opened around every gap, which is the transcript
     rewriting itself while it is being read. The group at the *end* of an open
     turn is still being written whatever its steps are doing at this instant,
     and it stops being that the moment a different row lands after it: the
     agent has moved on, so the run becomes the history the counting line
     describes.

     Derived rather than seeded, and this is the `useState` trap the view
     options warn about: an initialiser reading these is read once, so a run
     that mounted live would stay open forever and one replayed from the
     journal would stay shut. `open` is the reader's answer when they have
     given one and the run's own state otherwise, so a hand-opened group stays
     open through the turn that follows it and a hand-closed one stays closed. */
  /* Remembered across a dormant row's revival (`lib/row-open`), keyed by the
     run's first item — the id the run's row carries. */
  /* A parallel group shares its first item with the stretch it opens, so it
     keeps its own key. */
  const choiceKey = script ? `script:${script.id}` : items[0]?.id && `${parallel ? "batch" : "run"}:${items[0].id}`
  const [choice, setChoice] = useRowState<boolean | null>(choiceKey, null)
  /* A step the transcript would have opened on its own keeps that answer inside
     the run: a single edit shows its diff without being asked, and a batch of
     edits grouped into one run may not fold away the thing each step exists to
     show. The run's own fold is about counting finished work; the steps inside
     a run opened this way keep their own defaultOpen (reads and searches stay
     one-line rows), and the reader's hand still wins over all of it. */
  const live = active || tail === true
  /* What the fold reads: the group stays open through a moment of not being
     written (`LIVE_HOLD_MS`) rather than folding and reopening around it. */
  const liveHeld = useHeldTrue(live, LIVE_HOLD_MS)
  const open = choice ?? ((view.openRunningGroup && liveHeld) || tools.some((tool) => toolOpensByDefault(tool, view.expandEdits)))
  const setOpen = (value: boolean | ((previous: boolean) => boolean)) =>
    setChoice(typeof value === "function" ? value(open) : value)

  /* A run the reader has closed by hand while it is *still running* keeps its
     tail visible rather than going fully dark: the group the agent is inside
     is the one thing on screen that is actually happening, and a live process
     reduced to a number that ticks is not a reading of it. `PEEK` is one row —
     the newest, which is the step being written — because a peek is a sign of
     life, not a second copy of the run; anything earlier is one click away
     inside the group. A finished run shows nothing, which is what the counting
     line is for — so the peek closes on its own when the run ends. */
  /* `live`, not `active`: folded by the option, a peek keyed on `active` would
     blink out in every gap between two calls — the flicker `tail` exists for. */
  /* Inside another group this one is a row of its list that expands in place
     (`StepNestContext`, thread-items/step-list.tsx), and its detail is all of
     its rows; its own open state is that row's. */
  const inGroup = React.useContext(StepNestContext)
  const drill = inGroup
  /* A nested group is a row that expands in place rather than a ribbon that
     gives way to a list, so its fold used to be `StepRow`'s own state and the
     mark flight below never saw it move (its `folded` was the constant
     `drill`). Hoisted here, both ends flip in the same render: the ribbon's
     glyphs fly to the rows' own marks on open and back on fold. */
  const [nestedOpen, setNestedOpen] = useStepOpen(
    inGroup ? choiceKey && `sub:${choiceKey}` : undefined,
    tools.some((tool) => toolOpensByDefault(tool, view.expandEdits)),
    inGroup ? view.expandEdits : undefined,
    inGroup && view.openRunningGroup && liveHeld ? true : undefined
  )
  const showing = drill ? displayItems : open ? displayItems : live ? displayItems.slice(-PEEK) : []
  const hidden = !drill && live && !open ? displayLength - showing.length : 0
  /* The group's root: where its ribbon and its rows' glyphs are found. */
  const capRef = React.useRef<HTMLDivElement>(null)
  /* The header's disclosure button. The whole line toggles the group as a
     group's header does, and this button is the stop a keyboard and a screen
     reader get. A click that belongs to another control on the line — the
     script's popover trigger above all — is left alone rather than opening the
     group through React's bubbling. */
  const toggleRef = React.useRef<HTMLButtonElement>(null)
  const onHeadClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return
    const control = event.target.closest("button, a, [role='button']")
    if (control && control !== toggleRef.current) return
    setOpen((value) => !value)
  }
  const wide = !drill && showing.length > 0
  /* Folded, the header wears a glyph per step; opened, each glyph flies to its
     row and is that row's own (lib/morph.ts, "A group's chips are its steps"),
     on the clock the rows are uncovered on. */
  const chipSteps = React.useMemo(() => chipStepsOf(displayItems), [displayItems])
  /* Folded, a top-level group wears the ribbon in its header (`!wide`); a
     nested group never leaves the ribbon and the list at once, so it is the
     ribbon's own presence that says folded - hidden while the row's detail is
     open, which is what lets the glyphs fly either way. */
  useMarkMorph(capRef, inGroup ? !nestedOpen : drill || !wide, LIST_FOLD, !!reduceMotion)
  /* Folding and opening move the card's height by its whole list. The list
     itself takes its height at once (`StepListClip`), so the card plays it:
     the height it had, read in the render that flips the fold while the DOM
     still shows it, eased to the new one on the arrivals' clock — the glyphs
     fly on `LIST_FOLD` inside it. A nested group is a row and opens on
     `StepRow`'s own disclosure, so only the top-level card does this. */
  const foldKey = `${wide}|${open}`
  const foldWas = React.useRef(foldKey)
  const foldFrom = React.useRef<number | null>(null)
  if (!inGroup && foldWas.current !== foldKey) {
    foldWas.current = foldKey
    foldFrom.current = capRef.current?.offsetHeight ?? null
  }
  React.useLayoutEffect(() => {
    const from = foldFrom.current
    foldFrom.current = null
    if (from !== null && !reduceMotion) settleHeight(capRef.current, from, GROW_FROM_MARK_MS)
  }, [foldKey, reduceMotion])

  /* Keep the identities already on screen, not just their count: regrouping a
     live tail can change its wrapper without making old tools new. When a live
     singleton becomes a run, all but the newest child were already visible as
     standalone rows before this component mounted. */
  const shown = React.useRef(new Set(tail ? displayItems.slice(0, -1).map((item) => item.id) : []))
  const already = shown.current
  /* A row is *arriving* only when it joins rows already standing: a step
     landing in a live group settles in and takes the newest-row wash. Rows
     that come with the list itself (the group opening) are uncovered by its
     clip and do nothing of their own — one movement, not a row's worth of
     them. */
  const stood = React.useRef(tail ? 1 : 0)
  const entranceIndex = new Map<string, number>()
  if (stood.current > 0) {
    let nextEntrance = 0
    for (const item of showing) if (!already.has(item.id)) entranceIndex.set(item.id, nextEntrance++)
  }
  /* And they are whole from the first frame: `data-revived` (index.css) takes
     back the pop, wipe and arrival a step plays when it is news, so a glyph
     flying in from the header is not also fading in under the flight. Kept
     for as long as the list stands - taking the attribute off is what would
     start the animations it holds back. */
  const uncovered = React.useRef(new Set<string>())
  if (stood.current === 0) for (const item of showing) uncovered.current.add(item.id)
  React.useEffect(() => {
    shown.current = new Set(showing.map((item) => item.id))
    stood.current = showing.length
  })

  /* A parallel group's reading is taken over ALL of it, never over the part on
     screen: a peeked group shows its newest one, so the group reads its batch
     off its own members, and `layoutBatches` puts the span and the running
     count on the batch's last CALL — not on its last row, which may be a
     thought riding between two of them. */
  const batchOf = React.useMemo(
    () =>
      parallel
        ? layoutBatches(displayItems.map(batchSpanOfRow), { burstMs: burstMs(view.batchBurst) })
        : null,
    [parallel, displayItems, view.batchBurst]
  )
  const batchEnd = batchOf?.find((row) => row.spanMs !== undefined || row.running !== undefined)
  /* The step rows' own clock, so the header's span shortens on a phone the
     way every call's does ("2s 582ms" there reads "2.5s"). */
  const batchSpan = batchEnd?.spanMs !== undefined ? <ElapsedFigure ms={batchEnd.spanMs} /> : null
  const batchRunning = batchEnd?.running
  /* The lanes' clock: a call still out grows its bar each second; settled,
     the strip is drawn from the calls' own stamps and does not tick. */
  const framed = parallel === true || script !== undefined
  const laneNow = useElapsed(0, framed && active)
  const scriptHeading = script ? toolHeading(script).title : null
  /* Folded while it works, the header says which step is out right now: the
     ribbon shows how many, this says what. Peeking, the running row is on
     screen already and says it itself. */
  const now = (drill || !wide) && active ? runningHeading(tools) : null
  /* A host's cards for the calls in this run (`lib/tool-cards`), drawn under
     the run rather than inside its rail, so folding the work keeps them. */
  const renderCard = useToolCardRenderer()
  const cards = renderCard && !nested ? tools.map((tool) => ({ id: tool.id, card: renderCard(tool) })).filter((entry) => entry.card) : []
  /* The group's words and readings, the same in its header, in the row it is
     inside another group's list, and over its own view. */
  const titleWords = scriptHeading ? (
    <>
      <span>{scriptHeading}</span>
      {summary.length > 0 && (
        <>
          {" · "}
          <RunSummary summary={summary} />
        </>
      )}
    </>
  ) : (
    <RunSummary summary={summary} />
  )
  const metaParts = [
    parallel ? (
      <span
        title="Calls the agent made in one response, run side by side"
        /* The app's own chip shape (`CHIP`) with the batch's tint in
           place of `muted`, which is the bargain `McpServerChip` and a
           `!` run's chip already make — one size, one radius and one line
           box as everything beside it, told apart by colour alone. */
        className={cn(CHIP, BATCH_CHIP, "font-sans")}
      >
        <LayersIcon aria-hidden className="size-3 shrink-0" />
        {tools.length}
        {/* The words only where there is room: on a phone the glyph and
            the count are the chip and the title keeps the line. The
            tooltip and the screen reader still get the sentence. */}
        <span className="sr-only @panel-sm:not-sr-only">in parallel</span>
      </span>
    ) : null,
    /* What the fan-out cost: `layoutBatches` reads the batch's span (its
       first call starting to its latest ending) — since the calls ran
       side by side, that is the length of all of them, not a sum. While
       any are still out, how many, so a batch of three that is one short
       does not read as finished. */
    parallel && batchSpan !== null ? <span title="From the first call of this batch starting to its last one ending">{batchSpan}</span> : null,
    parallel && batchRunning !== undefined ? <span>{batchRunning} of {batchEnd?.size ?? tools.length} running</span> : null,
    notes > 0 ? (
      <span title="What the agent wrote between these calls">
        {notes} {notes === 1 ? "note" : "notes"}
      </span>
    ) : null,
    failed > 0 ? <span className="text-destructive">{failed} failed</span> : null,
  ]
  /* A batch's lanes are its timing, read with the calls: with the rows, so
     they open and fold with them. */
  const rowsList = (
    <>
      {parallel && <BatchLanes tools={tools} now={laneNow} />}
      <div className="steps">
        {hidden > 0 && <EarlierSteps count={hidden} onClick={() => setOpen(true)} />}
        {showing.map((item, index) => {
          const arriving = entranceIndex.get(item.id)
          const fold = item.kind === "run" || item.kind === "tool-group" || item.kind === "script"
          return (
            <GrowingRow
              key={item.id}
              /* A row with rows under it in a group still being written: an
                 earlier call's result landing after the next one started, a
                 caption leaving as a call settles. The newest row is not
                 followed — nothing in the list is under it, the transcript is
                 pinned to the end, and holding it short of content that keeps
                 streaming (a thought, output) cut its last line and the card's
                 border off for as long as it was written. */
              live={live && index < showing.length - 1}
              /* A step joining rows already standing opens out of its mark. */
              arriving={arriving !== undefined}
              /* Where the regroup travel finds this row (lib/morph.ts): a
                 thought or a note that stood under the group a shape ago is
                 carried here rather than cut here. A nested fold is not one
                 item, so it is not a place. */
              data-place={fold ? undefined : item.id}
              /* A note is words, so it starts on the title column with the
                 steps' titles and "N earlier steps". */
              data-words={listWords(item.kind)}
              data-revived={uncovered.current.has(item.id) ? "" : undefined}
              style={arriving === undefined ? undefined : (stagger(arriving) as React.CSSProperties)}
              className={cn(
                "min-w-0",
                arriving !== undefined && "harness-item-in harness-row-arrive",
                item.kind === "agent" && NOTE_RHYTHM
              )}
            >
              {/* A nested group is one row that opens as a view of this
                  group's stack; direct items use the ordinary step renderer
                  and preserve a live thought tail. */}
              {fold ? (
                <RowView row={item} showTimestamps={showTimestamps} streaming={tail && index === showing.length - 1} nested />
              ) : item.kind === "tool" ? (
                <ToolStep item={item} showTimestamp={showTimestamps} />
              ) : (
                <ThreadItemView
                  item={item}
                  showTimestamps={showTimestamps}
                  streaming={tail && index === showing.length - 1}
                />
              )}
            </GrowingRow>
          )
        })}
      </div>
    </>
  )
  const cardList = cards.map((entry) => (
    <div key={entry.id} className="pt-1.5 pb-1">
      {entry.card}
    </div>
  ))

  if (inGroup) {
    const RowIcon = script ? SquareCodeIcon : parallel ? LayersIcon : ListIcon
    const rowStatus = failed > 0 && !active ? "failed" : active ? "in_progress" : "completed"
    return (
      <StepDirContext.Provider value={dir}>
        {/* A group inside a group is a row of its list that expands in place,
            the way a tool call does (`StepRow`, `disclosure="end"`): its
            kind's glyph, its summary, what it is doing now, its steps' glyphs,
            its readings and a chevron that turns as it opens into a card whose
            rows stand edge to edge inside it - never indented under the row. */}
        <div ref={capRef} className="min-w-0">
          <StepRow
            dir={dir}
            icon={RowIcon}
            /* The colour of the work it mostly holds, as its steps wear it. */
            iconAccent={KIND_COLORS[summary[0]?.kind ?? ""] ?? "text-primary"}
            target={titleWords}
            mono={false}
            status={rowStatus}
            /* Open, the ribbon is gone: the rows' own glyphs carry the steps,
               and the chips fly to them (`useMarkMorph`). */
            firstRow={
              <>
                <NowLine now={now} />
                {!nestedOpen && <StepRibbon steps={chipSteps} />}
              </>
            }
            metric={metaParts}
            control={script ? <CodeRunScript item={script} count={tools.length} /> : undefined}
            disclosure="end"
            detailFlush
            open={nestedOpen}
            onOpenChange={setNestedOpen}
            detail={rowsList}
          />
        </div>
        {cardList}
      </StepDirContext.Provider>
    )
  }

  return (
    <StepDirContext.Provider value={dir}>
    <StepNestContext.Provider value={true}>
    {/* A group is a card: its header and, under it, its rows (index.css, "A
        group is a card"). Folded and open are the same line in the same place,
        so all that opening does is uncover the rows and carry the header's
        glyphs to them; a group inside it expands in place as a row does. */}
    <div
      ref={capRef}
      dir={dir}
      data-open={wide ? "" : undefined}
      /* `live`, not `active`: between two calls nothing is in flight, and a
         frame keyed on `active` dropped its ring and snapped its ground on
         every step of a running group. */
      data-live={live ? "" : undefined}
      className="step-group"
    >
      <div
        data-group-head=""
        onClick={onHeadClick}
        className={cn(
          GROUP_HEAD,
          "has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-inset has-[>button:focus-visible]:ring-ring/50"
        )}
      >
        <button
          ref={toggleRef}
          type="button"
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-start gap-2 text-start outline-none"
        >
          {/* The disclosure stands in the mark's slot, where a step's glyph
              does, so the header and its rows share one column. */}
          <GroupChevron open={open} live={live} dir={dir} />
          {/* English UI words, isolated: in an RTL run "2 files" would otherwise
              reorder into "files 2". */}
          <span
            dir="auto"
            className={cn(
              "min-w-0 truncate text-sm leading-6 font-medium text-muted-foreground transition-colors group-hover/fold:text-foreground",
              dir === "rtl" ? "text-right" : "text-left",
              now && "max-w-[55%] shrink-0"
            )}
          >
            {titleWords}
          </span>
          <NowLine now={now} />
          {/* The steps themselves, a glyph each, while the rows are away. */}
          {!wide && <StepRibbon steps={chipSteps} />}
        </button>
        {/* The run's own trailing column, on the same group its steps use — a
            count that sits a pixel off the rows it heads reads as a different
            kind of thing than it is. */}
        <StepMeta className={cn("ms-auto", framed && "text-primary")} parts={metaParts} />
        {/* A script's code, opened from the header rather than as a row of its
            own: the program is something to check, not a step the group took.
            Beside the disclosure button, not inside it — a button may not hold
            a button, and this one opens a popover. */}
        {script && <CodeRunScript item={script} count={tools.length} />}
      </div>
      {/* One list for both states, so expanding a peeking run grows the list
          in place instead of swapping one layout for another. */}
      <StepListClip show={wide}>
        {rowsList}
      </StepListClip>
    </div>
    {cardList}
    </StepNestContext.Provider>
    </StepDirContext.Provider>
  )
})
ToolRun.displayName = "ToolRun"

/**
 * One row of the transcript, whichever shape `buildRows` gave it. The top
 * level and every subagent's rail draw through this, which is what makes a
 * nested transcript the same transcript — same step rows, same prose, same
 * grouping — and not a summary of one.
 */
export const RowView = React.memo(function RowView({
  row,
  onContinue,
  onRetry,
  onRetryAsPaths,
  onDismiss,
  onRewind,
  onFork,
  showTimestamps,
  streaming,
  compactError,
  nested,
}: {
  row: Row
  compactError?: boolean
  /** Drawn inside a run's rail (see `ToolRun`'s `nested`). */
  nested?: boolean
  onContinue?: () => void
  onRetry?: () => void
  onRetryAsPaths?: () => void
  onDismiss?: () => void
  /** Present on a finished user turn that can be rewound — see ThreadItemView. */
  onRewind?: () => void
  /** Present where the agent's runtime can branch: a new thread carrying the
      conversation through this turn. Same surface as rewind, minus the scope —
      a fork never touches the parent, so there is nothing to choose. */
  onFork?: () => void
  showTimestamps?: boolean
  /** This row is the transcript's tail and the turn is still open — it is the
      one thing still being written. Only a thought draws differently for it
      (see ThreadItemView); prose streams visibly on its own. */
  streaming?: boolean
}) {
  if (row.kind === "run")
    return <ToolRun items={row.items} parallel={row.parallel} showTimestamps={showTimestamps} tail={streaming} nested={nested} />
  if (row.kind === "tool-group")
    return (
      <ToolRun items={row.items} nestedRows={row.children} parallel={row.parallel} showTimestamps={showTimestamps} tail={streaming} nested={nested} />
    )
  if (row.kind === "shell-run")
    return <ShellRun items={row.items} showTimestamps={showTimestamps} />
  if (row.kind === "work-fold")
    return <WorkFoldRow row={row} showTimestamps={showTimestamps} streaming={streaming} />
  if (row.kind === "subagent-group") return <SubagentStep group={row} showTimestamps={showTimestamps} />
  if (row.kind === "script")
    return (
      <ToolRun
        items={collectTools(row.children)}
        nestedRows={row.children}
        script={row.head}
        showTimestamps={showTimestamps}
        tail={streaming}
        nested={nested}
      />
    )
  if (row.kind === "workflow-group")
    return <WorkflowRun group={row} showTimestamps={showTimestamps} stepRow={SubagentStep} />
  if (row.kind === "subagent-batch")
    return <SubagentBatchRun group={row} showTimestamps={showTimestamps} stepRow={SubagentStep} />
  return (
    <ThreadItemView
      item={row}
      onContinue={onContinue}
      onRetry={onRetry}
      onRetryAsPaths={onRetryAsPaths}
      onDismiss={onDismiss}
      onRewind={onRewind}
      onFork={onFork}
      showTimestamps={showTimestamps}
      streaming={streaming}
      compactError={compactError}
    />
  )
})
RowView.displayName = "RowView"

/** The tools a fold's own level holds — inside its runs and tool groups, but
    never inside a subagent or a workflow, which say what they did themselves.
    What the fold's counting line is summed from. */
/** The steps a folded group draws a chip for, in order: its calls, the
    thoughts between them (a step inside a group, so each has a mark to fly
    to), and the calls of whatever is nested in it. A setting change is a
    rule in the list, not a step. */
function chipStepsOf(children: ReadonlyArray<Row>): ChipStep[] {
  const out: ChipStep[] = []
  for (const row of children) {
    if (row.kind === "tool") out.push(row)
    /* Inside a group a thought is always a step (`ThreadItemView`), so it
       always has a glyph to fly to. */
    else if (row.kind === "thought") out.push({ kind: "thought", id: row.id })
    else out.push(...surfaceTools([row]))
  }
  return out
}

/** The newest call of these still out, by the words its row would read: what
    a folded group says it is doing *now*, beside what it has done. */
function runningHeading(tools: ReadonlyArray<ToolItem>): { id: string; title: string } | null {
  for (let i = tools.length - 1; i >= 0; i--) {
    const tool = tools[i]
    if (tool.status === "in_progress" || tool.status === "pending") return { id: tool.id, title: toolHeading(tool).title }
  }
  return null
}

/** A folded live group's "now": the running step's title after the group's
    summary, quieter and shimmering. Keyed on the step, so a new step is a new
    line that fades in rather than the old one's words being rewritten. */
function NowLine({ now }: { now: { id: string; title: string } | null }) {
  if (!now) return null
  return (
    <span
      key={now.id}
      dir="auto"
      title={now.title}
      className="step-now harness-fade-in min-w-0 flex-1 truncate text-start text-xs leading-6 text-muted-foreground"
    >
      <span className="sr-only">Now: </span>
      <span>{now.title}</span>
    </span>
  )
}

function surfaceTools(rows: Row[]): ToolItem[] {
  const out: ToolItem[] = []
  for (const row of rows) {
    if (row.kind === "tool") out.push(row)
    else if (row.kind === "run")
      out.push(...row.items.filter((item): item is ToolItem => item.kind === "tool"))
    else if (row.kind === "tool-group") out.push(...collectTools(row.children))
    else if (row.kind === "script") out.push(row.head)
  }
  return out
}

/**
 * The work between two things said, folded into one line (`answersOnly`,
 * layout-options). Collapsed by default and only ever opened by hand — this is
 * the one fold whose entire job is to not be read.
 *
 * It draws its rows back through `RowView`, which is what makes opening it
 * give the transcript back: the same steps, rails, cards and prose, re-shaped
 * by nothing. That recursion is also why it lives here, in the cluster that
 * may not come apart.
 */
const WorkFoldRow = React.memo(function WorkFoldRow({
  row,
  showTimestamps,
  streaming,
}: {
  row: WorkFold
  showTimestamps?: boolean
  /** The fold holds the transcript's tail and the turn is still open — its
      counting line speaks while the work is being written. */
  streaming?: boolean
}) {
  const view = useLayoutOptionsContext()
  const systemReducedMotion = useReducedMotion()
  const reduceMotion = view.calmMotion || systemReducedMotion
  const [open, setOpen] = useRowState(row.id, false)
  const rows = row.rows
  /* Which of the fold's own rows are still being written. The fold is handed
     one boolean for the tail of the whole transcript, and the newest item may
     sit a level down — the run a trailing thought belongs to is inside this
     fold, so the question is asked against these rows (`streamingRowIds`). */
  const liveChildren = React.useMemo(
    () =>
      streaming
        ? streamingRowIds(rows, rowTailId(rows[rows.length - 1]), view.groupNotes, thoughtsGroup(view))
        : EMPTY_ROWS,
    [rows, streaming, view.groupNotes, view.thoughtStep, view.answersOnly]
  )
  const tools = surfaceTools(rows)
  const failed = tools.filter((tool) => tool.status === "failed").length
  const summary = summarise(tools)
  /* The fold whose whole job is to not be read still says what is happening
     while it is being written (see `ToolRun`'s `now`). */
  const now = !open && streaming ? runningHeading(tools) : null

  const capRef = React.useRef<HTMLDivElement>(null)
  const chipSteps = React.useMemo(() => chipStepsOf(rows), [rows])
  useMarkMorph(capRef, !open, LIST_FOLD, !!reduceMotion)
  /* The rows that come with the list are uncovered whole (see `ToolRun`). */
  const stood = React.useRef(false)
  const uncovered = React.useRef(new Set<string>())
  if (open && !stood.current) for (const inner of rows) uncovered.current.add(inner.id)
  React.useEffect(() => {
    stood.current = open
  })
  return (
    <div
      ref={capRef}
      data-open={open ? "" : undefined}
      data-live={streaming ? "" : undefined}
      /* A group with a failed call in it says so on its band, not only on the
         row: folded, the failure is the one thing the header must not hide
         (index.css, "A group is a card"). */
      data-tone={!streaming && failed > 0 ? "failed" : undefined}
      className="step-group"
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        data-group-head=""
        className={GROUP_HEAD}
      >
        <GroupChevron open={open} live={streaming} />
        {/* English UI words, isolated: in an RTL fold "2 files" would otherwise
            reorder into "files 2". */}
        <span
          dir="auto"
          className={cn(
            "min-w-0 truncate text-left text-sm leading-6 font-medium text-muted-foreground transition-colors group-hover/fold:text-foreground",
            now && "max-w-[55%] shrink-0"
          )}
        >
          {summary.length > 0 ? (
            <RunSummary summary={summary} />
          ) : (
            <>
              <span className="text-foreground">{rows.length}</span> {pluralNoun("step", rows.length)}
            </>
          )}
        </span>
        <NowLine now={now} />
        {!open && <StepRibbon steps={chipSteps} />}
        <StepMeta className="ms-auto" parts={[failed > 0 ? <span className="text-destructive">{failed} failed</span> : null]} />
      </button>
      <StepListClip show={open}>
        {/* A group inside it expands in place, as a row does. */}
        <StepNestContext.Provider value={true}>
          <div className="steps">
            {rows.map((inner, i) => (
              <GrowingRow
                key={inner.id}
                /* A row with rows under it while the fold is still being written. */
                live={streaming && i < rows.length - 1}
                data-words={listWords(inner.kind)}
                data-revived={uncovered.current.has(inner.id) ? "" : undefined}
                className={cn("min-w-0", inner.kind === "agent" && NOTE_RHYTHM)}
              >
                <RowView
                  row={inner}
                  showTimestamps={showTimestamps}
                  streaming={liveChildren.has(inner.id)}
                />
              </GrowingRow>
            ))}
          </div>
        </StepNestContext.Provider>
      </StepListClip>
    </div>
  )
})
WorkFoldRow.displayName = "WorkFoldRow"

/**
 * The runs working past the turn that launched them, on the composer (the
 * prototypes' `above` slot). The thread view says which runs those may be;
 * each draws itself only while it is live (`RunRow`), so this is nothing at
 * all — no height, no node — until one is. As wide as the composer's card.
 */
export function RunDock({
  runs,
  showTimestamps,
  children,
}: {
  runs: WorkflowGroup[]
  showTimestamps?: boolean
  /** More capsules in the same column, after the runs (the background shell
      commands, `ShellDock`). */
  children?: React.ReactNode
}) {
  return (
    <div data-run-dock="" className="pointer-events-none px-4">
      <div className="mx-auto flex w-full max-w-[var(--harness-composer-width)] flex-col">
        {runs.map((group) => (
          <WorkflowRun key={group.id} group={group} showTimestamps={showTimestamps} stepRow={SubagentStep} where="dock" />
        ))}
        {children}
      </div>
    </div>
  )
}

/**
 * A subagent: the step that launched it, with everything it did underneath,
 * drawn as a group of the outline — a line folded, the same line over what it
 * was asked, did and said once it is open.
 *
 * Brief, then the rail of steps and prose, then the report — the order the
 * work happened in. The rail peeks its newest step while live, like a run
 * does (a worker's rail is the one live thing on screen; dark, the transcript
 * would go quiet exactly where the agent is busiest), and what the reader
 * opened stays open when it finishes: the default is latched, not re-read, so
 * a rail you were watching does not snap shut under you.
 *
 * `head` is a Task tool call (Claude Code, OpenCode, Codex's legacy rows) or
 * the session the agent announced (the ACP subagent RFD). The RFD's brief is
 * the spawn's `task` and it has no report of its own — the child's prose IS
 * the report, and it is in the rail.
 */
export const SubagentStep = React.memo(function SubagentStep({
  group,
  showTimestamps,
  variant = "row",
}: {
  group: SubagentGroup
  showTimestamps?: boolean
  /** `body`: only what the step produced, without its header row — a run's
      navigation has already said whose step it is, and gives it the width. */
  variant?: "row" | "body"
}) {
  const { head, children } = group
  const view = useLayoutOptionsContext()
  /* A session head may carry the call that launched it (`group.launch`): the
     call brings the brief, the report and the agent type, the session the
     state. One step either way, whichever runtime announced it. */
  const tool = head.kind === "tool" ? head : (group.launch ?? null)
  const session = head.kind === "subagent" ? head : null
  const call = tool ? extractSubagent(tool) : null
  /* The RFD's states onto the step vocabulary: `failed` is a failure,
     `cancelled`/`disconnected` are endings that are not — they get the word
     in the label column, in the quiet colour, rather than "failed". */
  const headStatus = !session
    ? tool!.status
    : session.state === "running"
      ? "in_progress"
      : session!.state === "failed"
        ? "failed"
        : "completed"
  const label =
    session && (session.state === "cancelled" || session.state === "disconnected") ? session.state : undefined
  /* Whether it is at work is the row builder's call (`subagentActive` in
     lib/transcript-rows), the same answer the count above the composer
     reads — a launch call can settle before its child does, and the head's
     own status alone would say "done" of a worker mid-rail. */
  const active = group.active
  const status = active ? "in_progress" : headStatus

  /* One naming rule for a subagent, in a run or on its own: the workflow
     definition's name for the step when there is one, else what the worker was
     asked to do. Shared with the run's list (`stepNameOf`) so a step does not
     change its name depending on where it is read. */
  const target = stepNameOf(group)
  const runsOn = subagentModelOf(group, call)
  /* An ask of another pair: the only worker here that is not this thread's own
     agent, so its row says who answered (`AskAgentChip`) and wears the app's
     accent rather than a tool kind's. Everything else about it is the plain
     subagent it already is — it is a real child thread of the parent's, and a
     launch call names the pair before the spawn has landed. */
  const ask = session?.ask
  const asked = ask !== undefined || call?.ask === true
  /* The pair is the chip's to say for an ask, so the raw `agent` argument — an
     id half the time — does not also sit in the caption under the title. */
  const captionOf = asked ? session?.name : (call?.agentType ?? runsOn.role ?? session?.name)
  /* Who the worker is and what it has done so far share the second line, not
     the trailing column: that column is `shrink-0` (it holds figures that must
     not wrap), and a sentence parked in it took a narrow panel's whole width
     and left the name nothing. The caption truncates; the figures stay. */
  const who =
    [captionOf === target ? undefined : captionOf, runsOn.model].filter(Boolean).join(" · ") || undefined
  /* Where the runtime placed the child (`subagent_update.cwd`), said against
     the thread's project so the news is `src/api` rather than the project's
     own prefix again; absent, the child works where its parent does and the
     caption says nothing. */
  const where = useSubagentPlace(session?.cwd)
  const steps = collectTools(children)
  const prose = summarise(steps)
    .map(({ verb, noun, count }) => `${verb} ${count} ${pluralNoun(noun, count)}`)
    .join(", ")
  const caption = [who, where, prose].filter(Boolean).join(" · ") || undefined
  const stepThread = useStepThread(group)
  const hasBody = subagentHasBody(group, stepThread)
  const tokens = view.showTokens ? stepUsage(group) : undefined
  const peek = view.subagentPeek === "always" || (view.subagentPeek === "live" && active)
  /* Stoppable when the spawn said so and it is still at work. A workflow step
     is the run's to stop, from its card. */
  const stoppable = session?.state === "running" && session.capabilities.cancel === true && !session.workflow
  const failed = status === "failed"

  /* ── A worker is a group (index.css, "Steps are a timeline") ── a line
     saying who it is and what it is on, and under it, standing in, what it was
     asked, what it did and what it said back. Opening is the reader's and
     "Expand tool output"'s (the rule every step keeps, `useStepOpen`); the
     peek is its own option and never a reason to open it: the newest step
     of a folded worker stand under its line the way a peeking run's do. */
  const systemReducedMotion = useReducedMotion()
  const reduceMotion = view.calmMotion || !!systemReducedMotion
  const [wantsOpen, setOpen] = useStepOpen(group.id, view.showToolDetails, view.showToolDetails)
  const open = hasBody && wantsOpen
  const peeking = !open && peek && (!!session?.transcript || children.length > 0 || active)
  const capRef = React.useRef<HTMLDivElement>(null)
  const markRef = React.useRef<HTMLSpanElement>(null)
  const toggleRef = React.useRef<HTMLButtonElement>(null)
  /* The same worker, regrouped (a lone one joining a batch): it is not
     arriving, so its entrances are taken back (lib/morph.ts). */
  React.useLayoutEffect(() => {
    if (variant === "body") return
    const el = capRef.current
    takePlace(group.id, el)
    return () => leavePlace(group.id, el)
  }, [group.id, variant])
  /* At work, then not: the mark takes the result with one beat, in the success
     colour when the worker finished well. */
  const wasActive = React.useRef(active)
  React.useEffect(() => {
    if (wasActive.current && !active && !reduceMotion) {
      if (!failed) settleMark(markRef.current)
      pulse(markRef.current)
    }
    wasActive.current = active
  }, [active, failed, reduceMotion])
  const ticking = useElapsed(head.startedAt ?? 0, active && head.startedAt !== undefined && variant !== "body")
  const runDir = React.useContext(StepDirContext)

  if (variant === "body")
    return hasBody ? (
      <SubagentBody group={group} stepThread={stepThread} showTimestamps={showTimestamps} />
    ) : (
      <p className="text-sm text-muted-foreground">This step left nothing to show.</p>
    )

  /* Only a tool head has an ending to hand: the call that launched the worker
     settles when the worker does. A session head's end is the state update
     that closed it, which is not stamped on the item. */
  const settledMs =
    !active && head.kind === "tool" && head.startedAt !== undefined && head.endedAt !== undefined && head.endedAt >= head.startedAt
      ? head.endedAt - head.startedAt
      : null
  /* A live clock waits two seconds before it ticks; a settled worker always
     says how long it took (the step row's own rule). */
  const clock =
    ticking !== null ? (ticking >= 2000 ? <ElapsedFigure ms={ticking} /> : null) : settledMs !== null ? <ElapsedFigure ms={settledMs} /> : null
  /* Folded and at work, the line is what it is on this second; otherwise who it
     is and what it has done. */
  const line = (active && !open ? currentActivity(group) : undefined) ?? caption
  const d = runDir ?? dominantTextDir(target)
  /* The whole line opens it, as a group's does; the button inside is the
     control a keyboard and a screen reader get. The readings and the Stop are
     controls of their own, so a click that belongs to one of them — or to a
     popover it opened, which React bubbles through here — is left alone. */
  const onHeadClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!hasBody || !(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return
    const control = event.target.closest("button, a, [role='button']")
    if (control && control !== toggleRef.current) return
    setOpen((value) => !value)
  }
  return (
    <div
      ref={capRef}
      dir={d}
      data-worker=""
      data-open={open ? "" : undefined}
      data-live={active ? "" : undefined}
      /* A worker that failed wears it on its band, the run's own spelling of a
         state (index.css, "A group is a card"). */
      data-tone={failed ? "failed" : undefined}
      className="step-group"
    >
      {/* One line where there is room for one. On a narrow panel the readings
          wrap under the name rather than squeezing it to nothing. */}
      <div
        data-group-head=""
        onClick={onHeadClick}
        className={cn(
          "group/step step-line flex-wrap gap-x-2 @panel-sm:flex-nowrap",
          "has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-inset has-[>button:focus-visible]:ring-ring/50",
          /* The header's hover ground is the group card's own (index.css,
             "A group is a card"). */
          hasBody && "cursor-pointer"
        )}
      >
        <button
          ref={toggleRef}
          type="button"
          disabled={!hasBody}
          aria-expanded={hasBody ? open : undefined}
          className="flex max-w-full min-w-0 shrink items-start gap-2 text-start outline-none"
        >
          {/* The mark every step wears, in its slot: the worker's glyph, and
              the chevron in its place on hover and while it is open. Named for
              the worker, so a group's glyph flies to it (lib/morph.ts). An ask
              wears the app's accent rather than a tool kind's. */}
          <span
            ref={markRef}
            data-state={stepStateOf(failed ? "failed" : active ? "in_progress" : "completed")}
            className={cn(
              "step-node harness-mark-in",
              failed ? "text-destructive" : asked || active ? "text-primary" : KIND_COLORS.other
            )}
          >
            <span data-step-mark={group.id} className={GLYPH}>
              {active && !failed ? (
                /* The button's loading mark, as a running step wears: the
                   worker's glyph becomes a spinner and the node's arc orbits
                   the disc (index.css, "Steps are a timeline"). */
                <Spinner
                  aria-hidden
                  className={cn("step-glyph size-4 text-primary", hasBody && (open ? "opacity-0" : "group-hover/step:opacity-0"))}
                />
              ) : (
                <BotIcon
                  aria-hidden
                  className={cn("step-glyph size-4", hasBody && (open ? "opacity-0" : "group-hover/step:opacity-0"))}
                />
              )}
            </span>
            {hasBody && (
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "absolute size-4 text-muted-foreground transition-[opacity,transform] duration-150",
                  d === "rtl" && "-scale-x-100",
                  open
                    ? d === "rtl" ? "-rotate-90 opacity-100" : "rotate-90 opacity-100"
                    : "opacity-0 group-hover/step:opacity-100"
                )}
              />
            )}
          </span>
          <span
            className={cn(
              "min-w-0 truncate text-sm leading-6 font-medium transition-colors",
              /* Quieter than the answer, as every step is (index.css). */
              failed ? "text-destructive" : open || active ? "text-foreground" : "text-muted-foreground group-hover/step:text-foreground"
            )}
          >
            {target}
          </span>
        </button>
        {ask && <AskAgentChip ask={ask} />}
        {/* Always here, so the readings stand at the line's end whether or not
            there is a sentence before them. A narrow panel has no room for it
            beside the name; open, it is the body's first line there. */}
        <span
          dir={line ? dominantTextDir(line) : undefined}
          className={cn(
            "min-w-0 flex-1 truncate text-xs leading-6 text-muted-foreground"
          )}
        >
          <span className="hidden @panel-sm:inline">{line}</span>
        </span>
        <StepMeta
          parts={[
            clock,
            tokens ? <TokenSummary usage={tokens} label="This step" /> : null,
            /* Only a stamp that will draw: a part that renders nothing still
               took its separator, and the readings ended on a dot. */
            showTimestamps && head.at ? <Timestamp at={head.at} compact /> : null,
            failed ? <span className="text-destructive">failed</span> : label,
          ]}
        />
        {stoppable ? <SubagentStop childId={session.sessionId} /> : null}
      </div>
      {/* A worker is a surface of its own: a group in its body is a group card,
          not a row of the group the worker sits in. */}
      <StepNestContext.Provider value={false}>
      <div className="step-body">
        {/* The newest step of a folded worker, with the same "N earlier
            steps" head a peeking tool run has — which opens the worker, as it
            opens a run. Open, the body carries the whole list, so the peek
            steps aside rather than drawing its tail twice. */}
        {peeking && (
          <div className="harness-fade-in min-w-0 pb-0.5 empty:hidden">
            {session?.transcript ? (
              <NativeStepTranscript
                transcript={session.transcript}
                active={active}
                showTimestamps={showTimestamps}
                limit={PEEK}
                onEarlier={() => setOpen(true)}
              />
            ) : (
              <SubagentTranscript
                rows={children}
                active={active}
                showTimestamps={showTimestamps}
                limit={PEEK}
                onEarlier={() => setOpen(true)}
              />
            )}
          </div>
        )}
        {open && (
          <div className="min-w-0 overflow-visible">
            <div className="min-w-0 space-y-2 pt-1 pb-2">
              {/* The line a narrow panel had no room for in the head. */}
              {caption && <p className="ps-(--step-pad) text-xs leading-5 text-muted-foreground @panel-sm:hidden">{caption}</p>}
              <SubagentBody group={group} stepThread={stepThread} showTimestamps={showTimestamps} />
            </div>
          </div>
        )}
      </div>
      </StepNestContext.Provider>
    </div>
  )
})
SubagentStep.displayName = "SubagentStep"

/** `in <dir>` for a child placed somewhere, relative to the thread's project
    when under it. The project is read off the routed thread's row; a row with
    no thread around it (a popout, a preview) falls back to the absolute path. */
function useSubagentPlace(cwd: string | undefined): string | undefined {
  const threadId = useThreadId()
  const meta = useSessionMeta(threadId ?? "")
  const root = useProjects().find((project) => project.id === meta?.projectId)?.cwd
  if (!cwd) return undefined
  return `in ${relativeCwd(cwd, root)}`
}

/** Stop on a running child's row. The child's own `subagent_update` (its
    `idle` snapshot) is what redraws the row, so success leaves the button
    disabled until it goes. */
function SubagentStop({ childId }: { childId: string }) {
  const settings = useServer()
  const threadId = useThreadId()
  const [busy, setBusy] = React.useState(false)
  if (!threadId) return null
  const stop = async () => {
    setBusy(true)
    try {
      await api(settings, `/api/sessions/${threadId}/subagents/${encodeURIComponent(childId)}/cancel`, {
        method: "POST",
        body: "{}",
      })
    } catch (err) {
      setBusy(false)
      reportError(err, "Couldn't stop the subagent")
    }
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      disabled={busy}
      onClick={(event) => {
        event.stopPropagation()
        void stop()
      }}
      title="Stop this subagent"
      className="text-muted-foreground"
    >
      <SquareIcon />
      <span className="sr-only">Stop</span>
    </Button>
  )
}

/**
 * Which helper role a subagent was spawned on and the model it runs on: our
 * runtime's spawn says both (`SubagentItem.model`/`role` — on the head, or
 * nested under the `task` call that launched it); else a call that named its
 * own model (an OpenCode or Codex call) says that (docs/model-roles.md).
 */
function subagentModelOf(group: SubagentGroup, call: SubagentCall | null): { role?: string; model?: string } {
  const spawn: SubagentItem | undefined =
    group.head.kind === "subagent"
      ? group.head
      : group.children.find(
          (row): row is SubagentGroup & { head: SubagentItem } =>
            row.kind === "subagent-group" && row.head.kind === "subagent"
        )?.head
  return { role: spawn?.role ?? call?.agentType, model: spawn?.model || call?.model || undefined }
}

/**
 * Everything a subagent produced: brief, its own thread, its rail, its report.
 *
 * Split out of `SubagentStep` because a workflow step is drawn twice — as an
 * ordinary step row on its own, and as a row of the run's table — and the two
 * differ only in the header above this. A tool head brings its brief and
 * report; an RFD child's brief is its spawn's `task` (`sessionBriefOf`), and
 * its prose IS the report, already in the rail.
 */
function SubagentBody({
  group,
  stepThread,
  showTimestamps,
}: {
  group: SubagentGroup
  stepThread: string | null
  showTimestamps?: boolean
}) {
  const tool = group.head.kind === "tool" ? group.head : (group.launch ?? null)
  const session = group.head.kind === "subagent" ? group.head : null
  const brief = sessionBriefOf(group)
  const active = group.active
  return (
    <div className="step-body-parts space-y-2">
      {tool && <SubagentBrief item={tool} />}
      {/* A step the runtime previews rather than streams (a native workflow's
          agent — see `nativeWorkflowRun`). The same two sections a tool-headed
          step gets, from the only source there is for one of these. */}
      {session?.activity && active && (
        <p className="text-xs text-muted-foreground harness-shimmer">{session.activity}</p>
      )}
      {brief && <BriefSection text={brief} />}
      {stepThread && (
        <Link
          to={threadPath(stepThread)}
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          Open thread <ArrowUpRightIcon className="size-3" />
        </Link>
      )}
      {/* The rail is drawn while the subagent is live even with nothing on it
          yet, so the working line at its foot has somewhere to sit and the
          first step lands in place rather than opening a rail. */}
      {(group.children.length > 0 || (active && !session?.transcript)) && (
        <SubagentTranscript rows={group.children} active={active} showTimestamps={showTimestamps} />
      )}
      {session?.transcript && (
        <NativeStepTranscript
          transcript={session.transcript}
          active={active}
          showTimestamps={showTimestamps}
        />
      )}
      {tool && <SubagentReport item={tool} active={active} />}
      {session?.report && <NativeStepReport session={session} active={active} />}
    </div>
  )
}

/* The runtime's report is a 400-character preview, which never holds a whole
   JSON report — so once the step's transcript is read (`NativeStepTranscript`,
   mounted beside this, does the reading) its final answer replaces it. A
   failure keeps the runtime's error, which is not in the transcript. */
function NativeStepReport({ session, active }: { session: SubagentItem; active: boolean }) {
  const failed = session.state === "failed"
  const events = useAgentTranscript(session.transcript?.dir ?? "", session.transcript?.agentId ?? "")
  const full = React.useMemo(
    () => (failed || !session.transcript ? undefined : workflowAgentResult(events)),
    [events, failed, session.transcript]
  )
  return (
    <DetailSection label={failed ? "Error" : active ? "Report so far" : "Report"}>
      <ReportBlock text={full ?? session.report!} tone={failed ? "error" : undefined} />
    </DetailSection>
  )
}

/** How often an open, still-working step re-reads its file. The agent is
    writing to it from another process, so there is nothing to push us. */
const NATIVE_STEP_REFRESH_MS = 6_000

/**
 * The rail of a native workflow step, read off the server's disk.
 *
 * Its agent runs inside the CLI and produces no ACP frames, so unlike every
 * other subagent this one has no children in the store — what it did is a file
 * (`agent-<agentId>.jsonl` beside the run's journal) that only the server can
 * read. Fetched only while its preview or details are visible: a run of thirty
 * agents is thirty files, and we never fetch the whole batch up front.
 *
 * The records become ordinary `ThreadItem`s (`workflowAgentItems`) and then
 * ordinary rows, so the rail, the tool views and the nesting are the same ones
 * the rest of the transcript uses — the file is where this history came from,
 * and the only place that fact is known.
 */
function NativeStepTranscript({
  transcript,
  active,
  showTimestamps,
  limit,
  onEarlier,
}: {
  transcript: { dir: string; agentId: string }
  active: boolean
  showTimestamps?: boolean
  limit?: number
  onEarlier?: () => void
}) {
  const events = useAgentTranscript(transcript.dir, transcript.agentId)
  const [failed, setFailed] = React.useState(false)
  const { dir, agentId } = transcript
  // The transcript's own thread's server — this row is drawn inside it.
  const settings = useServer()

  React.useEffect(() => {
    let cancelled = false
    const read = (force: boolean) =>
      loadAgentTranscript(settings, dir, agentId, force).then(
        () => !cancelled && setFailed(false),
        () => !cancelled && setFailed(true)
      )
    void read(false)
    // A settled agent's file does not change, so only a live one is re-read.
    if (!active) return () => {
      cancelled = true
    }
    const timer = setInterval(() => void read(true), NATIVE_STEP_REFRESH_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [settings, dir, agentId, active])

  const rows = React.useMemo(() => buildRows(workflowAgentItems(events), false, active), [events, active])

  if (rows.length === 0) {
    /* Still being read: lines where the transcript will be, not a sentence
       saying so — the tool-call views already stand in this way. */
    if (active && !failed) return <SkeletonText lines={3} className="py-0.5" />
    return (
      <p className="text-xs text-muted-foreground">
        {failed ? "Couldn't read this agent's transcript on the server." : "This agent left no transcript."}
      </p>
    )
  }
  return (
    <SubagentTranscript
      rows={rows}
      active={active}
      showTimestamps={showTimestamps}
      limit={limit}
      onEarlier={onEarlier}
    />
  )
}

/* ── A long rail mounts in pieces ──
   A worker's rail can be a whole session — 275 steps and 7,500 nodes was 1.7s
   of React mounting before its body's first frame. So a full list mounts
   the first `RAIL_FIRST` rows with the open (more than a screen of them, so
   nothing visible is missing) and fills in the rest after the open has played
   (`RAIL_FILL_AFTER_MS`, the disclosure's own length), `RAIL_STEP` rows a
   frame, each a transition React can set aside for input. The rows filled in
   are history, not news: they wear `data-revived`, which turns their
   entrances and rail draw off (index.css), as a row woken from dormancy does.
   A row that arrives live later is not one of them and enters as before. */
const RAIL_FIRST = 24
const RAIL_STEP = 24
const RAIL_FILL_AFTER_MS = 420

/** How many of `total` rows a full rail has mounted so far, and from which
    index the rows were filled in after the open. */
function useRailFill(total: number, enabled: boolean): { shown: number; filledFrom: number; filledTo: number } {
  /* Read once, at mount: the rows there were when the rail opened. */
  const [opened] = React.useState(() => ({ from: enabled ? Math.min(total, RAIL_FIRST) : total, to: total }))
  const [shown, setShown] = React.useState(opened.from)
  const filled = shown >= opened.to
  React.useEffect(() => {
    if (filled) return
    let frame = 0
    const step = () =>
      React.startTransition(() => setShown((n) => Math.min(opened.to, n + RAIL_STEP)))
    const timer = window.setTimeout(() => {
      frame = requestAnimationFrame(step)
    }, shown === opened.from ? RAIL_FILL_AFTER_MS : 0)
    return () => {
      window.clearTimeout(timer)
      cancelAnimationFrame(frame)
    }
  }, [filled, shown, opened])
  /* Once whole, every row is drawn — the live ones arriving after too. */
  return { shown: filled ? total : shown, filledFrom: opened.from, filledTo: opened.to }
}

/** A subagent's rows, on a rail: all of them, or — given a `limit` — the
    newest few under an "N earlier steps" head that `onEarlier` answers. */
function SubagentTranscript({
  rows: all,
  active,
  showTimestamps,
  limit,
  onEarlier,
}: {
  rows: Row[]
  active: boolean
  showTimestamps?: boolean
  limit?: number
  onEarlier?: () => void
}) {
  const view = useLayoutOptionsContext()
  const fill = useRailFill(all.length, !limit)
  const rows = limit ? all.slice(-limit) : fill.shown < all.length ? all.slice(0, fill.shown) : all
  const hidden = limit ? all.length - rows.length : 0
  /* Still filling in: the working line waits for the rail's real foot. */
  const filling = !limit && fill.shown < all.length
  /* What this worker is still writing — the same reading the thread's own
     transcript makes, asked of the rail: a trailing thought stands outside the
     fold it explains, so "the last row" alone left its run folding shut every
     time the child started thinking. */
  const liveRows = React.useMemo(
    // A running child with no steps yet mounts with no rows (the working line's slot).
    () =>
      active && rows.length
        ? streamingRowIds(rows, rowTailId(rows[rows.length - 1]), view.groupNotes, thoughtsGroup(view))
        : EMPTY_ROWS,
    [rows, active, view.groupNotes, view.thoughtStep, view.answersOnly]
  )
  /* The rows this list mounted with are uncovered by whatever opened it; a
     row that joins them afterwards is news, and rises in. */
  const seen = React.useRef<Set<string> | null>(null)
  const [mounted] = React.useState(() => new Set(rows.map((row) => row.id)))
  if (seen.current === null) seen.current = new Set(mounted)
  const known = seen.current
  React.useEffect(() => {
    for (const row of rows) known.add(row.id)
  })
  return (
    /* Flush: what holds it (a worker's body) has already stood it in. */
    <div className="steps" data-flush="">
      {hidden > 0 && onEarlier && <EarlierSteps count={hidden} onClick={onEarlier} />}
      {(() => {
        let batchOrder = 0
        return rows.map((row, i) => {
          const arriving = !known.has(row.id)
          const order = arriving ? batchOrder++ : undefined
          return (
            <GrowingRow
              key={row.id}
              /* A row with rows under it while the worker is still being
                 written (see `ToolRun`'s rows: the newest is never followed). */
              live={active && i < rows.length - 1}
              data-words={listWords(row.kind)}
              /* Whole from the first frame: the rows the list mounted with, and
                 the ones filled in after it opened. */
              data-revived={mounted.has(row.id) || (!limit && i >= fill.filledFrom && i < fill.filledTo) ? "" : undefined}
              style={arriving ? (stagger(order!) as React.CSSProperties) : undefined}
              className={cn("min-w-0", arrivalClass(arriving, arrivesIn(row.kind)), row.kind === "agent" && NOTE_RHYTHM)}
            >
              <RowView
                row={row}
                showTimestamps={showTimestamps}
                streaming={liveRows.has(row.id)}
              />
            </GrowingRow>
          )
        })
      })()}
      {/* The subagent's own working line, at the foot of its list: the thread's
          indicator under the composer says the *turn* is running, which is
          true whether or not this worker is — and between two of its steps,
          or before its first, its list would otherwise just stop. */}
      {active && !filling && (
        <div aria-label="Subagent working" className="step-line items-center text-sm leading-6 text-primary">
          {/* The steps' mark slot, so the Logo stands in their glyphs' column. */}
          <span className="flex h-6 w-4 shrink-0 items-center justify-center">
            <Logo working className="size-4" />
          </span>
          <span className="harness-shimmer">{rows.length === 0 ? "Starting…" : "Working…"}</span>
        </div>
      )}
    </div>
  )
}

/* Memoized — the transcript's row discriminator, and the thing that makes
   memo work up the tree: `item` is referentially stable for everything the
   reducer did not touch, so a streaming chunk re-renders only the changed rows
   instead of all n. The `useLayoutOptionsContext` inside reads the same
   context value across a re-render storm, so it does not break memo. */
export const ThreadItemView = React.memo(function ThreadItemView({
  item,
  onContinue,
  onRetry,
  onRetryAsPaths,
  onDismiss,
  onRewind,
  onFork,
  showTimestamps = false,
  streaming = false,
  compactError = false,
}: {
  item: ThreadItem
  /** The foot's status line is standing in for this failure — see ErrorRow. */
  compactError?: boolean
  /** Present only on the transcript's last interrupt notice — see ThreadView. */
  onContinue?: () => void
  /** Present on an error row that knows the prompt it killed. */
  onRetry?: () => void
  /** Present when that prompt's attachments were delivered inline — see ErrorRow. */
  onRetryAsPaths?: () => void
  onDismiss?: () => void
  /** Present on a finished user turn: rewind the thread to before it. Absent
      while the turn runs, on untagged bubbles, and off the transcript's own
      turns (a subagent's prose is its report, not a turn to cut at). */
  onRewind?: () => void
  /** Present on a finished user turn whose agent can branch: fork the
      conversation through this turn into a new thread. Absent wherever rewind
      is, and on agents with no fork-point door (`rewindVia`). */
  onFork?: () => void
  showTimestamps?: boolean
  /** See RowView. */
  streaming?: boolean
}) {
  const view = useLayoutOptionsContext()
  const renderCard = useToolCardRenderer()
  /* Whether this row stands inside a group's list: a thought drawn as a step is
     a step, so outside one it wears the same lone-call card a tool call does
     (see `ToolStep`), and inside one it is a row of the group like any other. */
  const inGroup = React.useContext(StepNestContext)
  /* Read here rather than in the one case that prints it: a switch is not a
     place a hook can live. Only a thought uses it — a tool row draws its own
     inside ToolStep, and the other kinds are not steps. */
  const stepTokens = useStepTokens(item.id)
  const stepCalls = useStepCallEntry(item.id)
  /* From when thinking began (`startedAt`, the step before it) to its last
     chunk — or to its only one: a thought sent whole has no `endedAt`, and its
     arrival is where it ended. */
  const thoughtElapsed = useThoughtElapsed(
    item.kind === "thought" ? (item.startedAt ?? item.at) : undefined,
    item.kind === "thought" ? (item.endedAt ?? item.at) : undefined,
    item.kind === "thought" && streaming
  )
  switch (item.kind) {
    case "error":
      return (
        <ErrorRow
          item={item}
          onRetry={onRetry}
          onRetryAsPaths={onRetryAsPaths}
          onContinue={onContinue}
          onDismiss={onDismiss}
          showTimestamp={showTimestamps}
          compact={compactError}
        />
      )
    case "user": {
      /* A background run's report that *started* a turn (the harness's `fire`)
         is a user item, not a `notice`: it carries the turn id the rail and
         rewind read. It draws as the same card the `notice` below does. */
      const reported = parseTaskNotification(item.text)
      if (reported) {
        return <TaskNotificationCard id={item.id} task={reported} at={item.at} showTimestamp={showTimestamps} />
      }
      return (
        <ItemContextMenu
          items={[
            { label: "Copy text", icon: <CopyIcon />, onClick: () => copyText(item.text) },
            ...(onRewind
              ? [
                  {
                    label: "Rewind to here",
                    icon: <HistoryIcon />,
                    onClick: onRewind,
                  } as const,
                ]
              : []),
            ...(onFork
              ? [
                  {
                    label: "Fork from here",
                    icon: <GitBranchIcon />,
                    onClick: onFork,
                  } as const,
                ]
              : []),
          ]}
          className="select-text"
          onContextMenu={yieldToTextSelection}
        >
          {/* Tinted, not filled: a soft wash of the accent with foreground text
              rather than the primary-on-primary-foreground pair, which is the
              loudest thing the theme has and made every prompt shout over the
              answer under it. The bubble hugs the right edge and may grow to
              the full width; its shape is the stock bubble's. */}
          <Message align="end" className="flex-col items-end gap-1 py-(--transcript-air) data-[align=end]:flex-col">
            <MessageContent>
              <SentBubble text={item.text} optimistic={!!item.local && !item.turnId}>
                <BubbleContent
                  dir={dominantTextDir(item.text)}
                  className="[&_.chip]:bg-background [&_.chip]:ring-1 [&_.chip]:ring-foreground/10 [&_.chip:hover]:bg-background"
                >
                  {/* Above the prose, inside the same tinted bubble: what was
                      attached is part of the message, not a note beside it. */}
                  <UserMessageFold>
                    {item.attachments && item.attachments.length > 0 && (
                      <MessageAttachments attachments={item.attachments} />
                    )}
                    {item.text && <UserMessageText text={item.text} />}
                  </UserMessageFold>
                </BubbleContent>
              </SentBubble>
            </MessageContent>
            {showTimestamps && <Timestamp at={item.at} className="pr-1" />}
          </Message>
        </ItemContextMenu>
      )
    }
    case "agent": {
      const hasOpenui = splitOpenuiFences(item.text, streaming).some((part) => typeof part !== "string")
      return (
        <ItemContextMenu
          items={[{ label: "Copy text", icon: <CopyIcon />, onClick: () => copyText(item.text) }]}
          className="select-text"
          onContextMenu={yieldToTextSelection}
        >
          {/* The transcript is ONE column: prose, steps and notices all start on
              the same left edge, with nothing inset for a gutter. */}
          <Message className="flex-col items-start gap-1 py-(--transcript-air)">
            <MessageContent>
              <Bubble variant="ghost" className={hasOpenui ? "w-full max-w-full" : undefined}>
                <BubbleContent
                  dir={dominantTextDir(item.text)}
                  className={hasOpenui ? "w-full max-w-full" : undefined}
                >
                  <StreamedAgentText text={item.text} streaming={streaming} />
                </BubbleContent>
              </Bubble>
            </MessageContent>
            {showTimestamps && <Timestamp at={item.at} />}
          </Message>
        </ItemContextMenu>
      )
    }
    case "notice": {
      // Two things arrive as agent-authored transcript events: an interrupt
      // (one line, a rule) and a background task reporting back (a card — see
      // TaskNotificationCard). The store keeps the raw block; this is where it
      // becomes one or the other.
      const task = parseTaskNotification(item.text)
      /* A background job's end, joined to the call that sent it
         (`backgroundCallOf`, lib/transcript-rows): drawn as that call's step,
         where it can group with the work around it. */
      const call = task ? backgroundCallOf(item) : null
      if (task && call) {
        return <BackgroundReportStep id={item.id} task={task} call={call} at={item.at} showTimestamp={showTimestamps} />
      }
      if (task) {
        return <TaskNotificationCard id={item.id} task={task} at={item.at} showTimestamp={showTimestamps} />
      }
      // A break in the conversation, so it reads as one: hairline across the
      // column with the reason inline. An interrupt you can still resume gets
      // the resume button right there in the rule — picking the turn back up
      // is the only thing anyone wants after stopping it.
      /* A setting change is a line about the thread, not a break in it: its words
         can be long (`Persona: kept — …`), so they wrap in the column instead of
         holding their width and pushing the rule and the time out of the panel.
         An interrupt stays one short line that does not give. */
      const wraps = item.kind === "notice" && item.config === true
      if (wraps) {
        /* A setting change draws in `thread-cards` beside the transcript's other
           cards, and the delta inside it is the server's (`configNoticeChange`):
           a set says what moved, a value says the pair, and anything without a
           reading is said as it was sent. */
        return (
          <ConfigChangeRow
            change={item.configChange}
            text={item.text}
            at={item.at}
            showTimestamp={showTimestamps}
          />
        )
      }
      return (
        <div className="flex items-center gap-2 py-(--transcript-air) text-xs text-muted-foreground">
          <span aria-hidden className={cn("h-px bg-border", wraps ? "min-w-3 flex-1 @panel-sm:min-w-6" : "flex-1")} />
          <span dir={dominantTextDir(item.text)} className={cn(wraps ? "min-w-0 max-w-[85%] text-center text-balance wrap-anywhere" : "shrink-0")}>
            {item.text}
          </span>
          {showTimestamps && <Timestamp at={item.at} />}
          {onContinue && (
            <Button
              variant="outline"
              size="xs"
              className="shrink-0"
              onClick={onContinue}
              title="Ask the agent to pick up where it stopped"
            >
              <PlayIcon />
              Continue
            </Button>
          )}
          <span aria-hidden className={cn("h-px bg-border", wraps ? "min-w-3 flex-1 @panel-sm:min-w-6" : "flex-1")} />
        </div>
      )
    }
    case "thought": {
      const reasoning = item.text.trim()
      /* A request that ended on its thinking — no tool call after it — files
         its cost here, and this is the row that has to print it or the reading
         is simply lost. Never while it streams: the figure lands with the
         request that is still being written. */
      const tokens = view.showTokens && !streaming ? stepTokens : undefined
      const calls = view.showTokens && !streaming ? stepCalls : undefined
      /* The clock is the block's own title, not a trailing reading: the whole
         point of the thought is the duration, and a label parked at the row's
         end left the reasoning squeezed into the column beside it. */
      const durationLabel =
        thoughtElapsed !== null
          ? `${streaming ? "Thinking" : "Thought for"} ${formatElapsed(thoughtElapsed)}`
          : undefined

      /* "Thinking as a step": the row is a tool call's shape — a mark in the
         gutter, the clock as its title, the reasoning where a call's body goes
         — so it lines up with the calls around it, whether it stands on its own
         or on a fold's rail (a run never holds it: `groupToolRuns`). The title
         is the clock for the reason it always was: the whole point of a thought
         is how long it took, and a label parked at the row's end squeezed the
         reasoning into the column beside it. */
      /* Inside a group the thought is a step whatever the option says: a
         group's list is a column of step rows with no room for a prose block,
         and "Answers only" folds every thought into one - the block used to
         sit there as a card inside a card, off the rows' grid. */
      if (view.thoughtStep || inGroup) {
        const peek = view.thoughtPeek
        return (
          <StepRow
            dir={dominantTextDir(reasoning)}
            status={streaming ? "in_progress" : null}
            icon={BrainIcon}
            iconAccent={KIND_COLORS.think}
            mono={false}
            target={durationLabel ?? "Thinking"}
            /* Open for exactly as long as the thought streams: a live view you
               watch, not a block left standing in the transcript. "Show
               thinking" arms it: off, the row stays on its title line. */
            autoOpen={view.showThinking && streaming}
            openSetting={view.showThinking}
            persistKey={item.id}
            /* A thought standing alone is a lone step, so it wears the card a
               lone call wears (`.step[data-framed]`) rather than a bare line: the
               two are one object at two sizes, and a thought beside a call read
               as the odd line out. Inside a run it is a row of the run's list and
               takes none of it. */
            framed={!inGroup}
            /* The reasoning is prose, not a payload: it keeps the muted voice it
               has as a block even while the card is open, where a tool call's
               body turns to ink because it is the thing being read. This row's
               title is the clock and the reasoning is what it is measuring —
               quiet, one step under the answer. */
            muted
            metric={[tokens || calls ? <StepTokens usage={tokens} calls={calls} itemId={item.id} /> : null]}
            /* The reader's "Lines shown" ("Thinking as a step"'s own child): a
               few lines of the reasoning standing under the clock, so a thought
               says what it was about without being opened. Rendered only while
               the row is closed — opened, the detail below IS the reading, and
               showing it twice is the same words in two places. */
            below={
              peek === "off"
                ? undefined
                : (open) =>
                    open ? null : (
                      <ThoughtPeekStrip text={reasoning} streaming={streaming} lines={THOUGHT_PEEK_LINES[peek]} />
                    )
            }
            detail={
              /* No label of its own: the row's title is the clock already. The
                 reading takes the detail's own padding rather than a column of
                 its own, so an opened thought's prose stands as far from the
                 card's edge as an opened call's body does. */
              <div className="thought-surface">
                <ThoughtReading text={reasoning} streaming={streaming} open />
              </div>
            }
          />
        )
      }
      return (
        <StepRow
          dir={dominantTextDir(reasoning)}
          plain
          status={streaming ? "in_progress" : null}
          metric={[tokens || calls ? <StepTokens usage={tokens} calls={calls} itemId={item.id} /> : null]}
          mono={false}
          /* The block the step shape replaced, kept for a reader who reads
             thinking as prose: its own clock over the reasoning, three lines of
             it while folded, and the whole of it on click. One body for both
             states (`plainBody`), so the fold slides like a step's rather than
             swapping one card for another. */
          autoOpen={view.showThinking && streaming}
          openSetting={view.showThinking}
          persistKey={item.id}
          target=""
          plainBody={(open) => (
            <ThoughtBlock text={reasoning} streaming={streaming} label={durationLabel} open={open} />
          )}
        />
      )
    }
    case "tool": {
      const card = renderCard?.(item)
      return (
        <>
          <ToolStep item={item} showTimestamp={showTimestamps} />
          {card && <div className="pt-1.5 pb-1">{card}</div>}
        </>
      )
    }
    case "plan":
      return <PlanStep item={item} />
    case "compaction":
      return <CompactionStep item={item} showTimestamp={showTimestamps} />
    case "autonomy":
      return <AutonomyStep item={item} showTimestamp={showTimestamps} />
    case "shell":
      return <ShellStep item={item} showTimestamp={showTimestamps} />
    case "subagent":
      // An announced session with nothing filed under it yet — `buildRows`
      // wraps every one it sees, so this is the bare item reaching a row view
      // directly (a rail's own list). Same step, empty rail.
      return (
        <SubagentStep
          group={{ kind: "subagent-group", id: item.id, head: item, active: item.state === "running", children: [] }}
          showTimestamps={showTimestamps}
        />
      )
  }
})
ThreadItemView.displayName = "ThreadItemView"

/* The clock for a thought. Unlike a tool step's `useElapsed`, this one outlives
   the stream — a settled thought keeps saying "Thought for 12s" — but it must
   be *measured*, never re-derived. `at` is when the thought started, so
   `Date.now() - at` on any later mount (a scroll, a reload, a journal replay)
   is the age of the row, not how long it thought: that is where "Thought for
   177m 45s" came from. So the figure ticks while it streams and the last
   reading is frozen when the stream ends.

   A thought read back out of the journal is the case the freeze cannot cover —
   it mounts settled, with nothing frozen — and it used to say nothing at all.
   It now arrives with both ends: `at` is the run's first chunk as the journal
   wrote it and `endedAt` the last, so the length is the gap between them,
   measured server-side at the only moment it could be (see `coalescedPage`,
   which is what merges the run and can therefore see its end). Live, `endedAt`
   is absent and the ticking `elapsed` above stands. */
function useThoughtElapsed(
  startedAt: number | undefined,
  endedAt: number | undefined,
  streaming: boolean
): number | null {
  const [elapsed, setElapsed] = React.useState<number | null>(null)
  const settled = React.useRef<number | null>(null)

  React.useEffect(() => {
    if (startedAt === undefined) {
      settled.current = null
      setElapsed(null)
      return
    }
    if (!streaming) {
      setElapsed(settled.current)
      return
    }
    settled.current = null
    const update = () => setElapsed(Date.now() - startedAt)
    update()
    const timer = setInterval(update, 1000)
    return () => {
      clearInterval(timer)
      settled.current = Date.now() - startedAt
    }
  }, [startedAt, streaming])

  /* After the hooks, never before: a return above them would change what the
     next render calls. The order matters, because an item can have both
     readings. `endedAt` is the last chunk's arrival (live chunks move it as
     they join the run), so it wins: the frozen figure is taken when the row
     stops being the tail, which is when the tool call after it landed — later
     than the thinking ended by however long the model spent writing the call. */
  if (!streaming && startedAt !== undefined && endedAt !== undefined) {
    return Math.max(0, endedAt - startedAt)
  }
  if (!streaming && settled.current !== null) return settled.current
  return elapsed
}

/* Folded and expanded thoughts share one muted prose renderer. In expanded
   streaming state, cap and follow it so new text stays in view; settled detail
   starts at its beginning. */
function ThoughtLabel({ label }: { label?: string }) {
  return <span className="min-w-0 truncate text-sm leading-6 font-medium">{label ?? "Thinking"}</span>
}

/** How many lines each "Lines shown" pick stands under a closed step. A record
    rather than a `===` chain, so a pick added to `THOUGHT_PEEKS` without a line
    count fails the build instead of drawing the wrong one. */
const THOUGHT_PEEK_LINES: Record<Exclude<ThoughtPeek, "off">, number> = { one: 1, three: 3 }

/**
 * A few lines of a step-drawn thought, standing under its clock while the row
 * is closed ("Lines shown", `thoughtPeek`). `.thought-peek` (index.css) is what
 * cuts it: the prose is never clamped, so a line box is whole and the mask fades
 * the last one - the same cue the block's own fold gives, on a body that is a
 * step's line rather than a card.
 *
 * While it streams the shown lines are the newest, not the first: the reading
 * slides up inside the cut, so what the model is writing now is what the peek
 * shows (`ThoughtReading`'s rule, kept here so the two agree).
 */
function ThoughtPeekStrip({ text, streaming, lines }: { text: string; streaming: boolean; lines: number }) {
  const proseRef = React.useRef<HTMLDivElement>(null)
  const [cut, setCut] = React.useState<{ height: number; line: number } | null>(null)
  const [content, setContent] = React.useState(0)

  /* Measured before paint, so a settled peek never draws its whole reading for
     a frame; re-measured as the body grows (a stream, a panel resize, a theme
     whose type scale moved). An entrance scales the row, so a rect is a few
     percent short of the layout - the width says by how much (`foldCut`). */
  React.useLayoutEffect(() => {
    const prose = proseRef.current
    if (!prose) return
    const measure = () => {
      const box = prose.getBoundingClientRect()
      const scale = prose.offsetWidth > 0 && box.width > 0 ? box.width / prose.offsetWidth : 1
      setContent(box.height / scale)
      setCut(foldCut(prose.querySelector<HTMLElement>(".thought-prose") ?? prose, scale, lines))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(prose)
    return () => observer.disconnect()
  }, [lines])

  const tailing = streaming && cut !== null
  const lift = tailing ? Math.max(0, content - cut.height) : 0
  const clipped = cut !== null && content - cut.height > 1
  const style = cut !== null ? ({ height: cut.height + "px", "--thought-fade": cut.line + "px" } as React.CSSProperties) : undefined

  return (
    <div
      className={cn("thought-peek", lift > 0 && "thought-peek-tail")}
      data-cut={clipped ? "" : undefined}
      style={clipped ? style : undefined}
    >
      <div
        style={lift > 0 ? { transform: "translateY(" + -lift + "px)" } : undefined}
        className={cn(
          "transition-transform duration-[260ms] ease-[cubic-bezier(0.3,0.1,0.3,1)]",
          !streaming && lift === 0 && "transition-none"
        )}
      >
        <div ref={proseRef}>
          <StreamedProse text={text} streaming={streaming} className="thought-prose" />
        </div>
      </div>
    </div>
  )
}

/* The reading itself, in both shapes: a capped scroller that follows its own
   newest text while the thought streams. Its `max-h` is the open ceiling
   (`THOUGHT_MAX_H`) — which is also what a step's disclosure measures, since a
   scroller's height is min(content, max-height) — so it is drawn open and
   inside the step's clip as it stands. */
function ThoughtReading({
  text,
  streaming,
  open,
  scrollerRef,
  proseRef,
}: {
  text: string
  streaming: boolean
  /** Whether the reading is being shown. Folded, the box is not a scroller: the
   *  clip above it is three lines tall, and a scrollbar caught in that cut is
   *  chrome for a viewport nobody can reach. */
  open: boolean
  /** Both are optional so the step shape, which needs neither, draws the same
      reading: the caller measures what it has to. */
  scrollerRef?: React.RefObject<HTMLDivElement | null>
  proseRef?: React.RefObject<HTMLDivElement | null>
}) {
  const follow = useFollowStream(streaming)
  const full = useLayoutOptionsContext().thoughtFullHeight
  /* Stable callbacks, not inline arrows: a new ref function per render is
     detached (null) and re-attached on every streamed chunk, which set the
     follow hook's viewport to null and back — two synchronous re-renders and
     its scroll listeners and ResizeObserver torn down and rebuilt per token. */
  const { viewportRef } = follow
  const scrollerBox = React.useCallback(
    (el: HTMLDivElement | null) => {
      if (scrollerRef) scrollerRef.current = el
      viewportRef(el)
    },
    [scrollerRef, viewportRef]
  )
  const proseBox = React.useCallback(
    (el: HTMLDivElement | null) => {
      if (proseRef) proseRef.current = el
    },
    [proseRef]
  )
  /* Whether the capped reading is actually cut by its box. Written to the DOM
     rather than to state, so a streamed line never re-renders the reading to
     learn it: `data-overflow` gives the scroll room at its end and fades the
     edge it scrolls under (`.thought-scroller`, index.css). A reading that
     fits keeps the detail's own padding and no fade. */
  const capped = open && !full
  const scrollEl = React.useRef<HTMLDivElement | null>(null)
  React.useLayoutEffect(() => {
    const el = scrollEl.current
    if (!capped || !el) return
    const content = el.firstElementChild
    const mark = () => el.toggleAttribute("data-overflow", el.scrollHeight > el.clientHeight + 1)
    const observer = new ResizeObserver(mark)
    observer.observe(el)
    if (content) observer.observe(content)
    mark()
    return () => {
      observer.disconnect()
      el.removeAttribute("data-overflow")
    }
  }, [capped])
  const scrollerAndMeasure = React.useCallback(
    (el: HTMLDivElement | null) => {
      scrollEl.current = el
      scrollerBox(el)
    },
    [scrollerBox]
  )
  return (
    <div
      ref={scrollerAndMeasure}
      /* The gutter is the scrollbar's: 4px off the reading's end, so a capped
         scroller's text is not under its bar. The block-end is the overflow's
         to say (above): a reading that fits gets none, the detail under it
         already pads by `--step-pad`. */
      className={cn(!full && THOUGHT_MAX_H, capped && "thought-scroller overflow-y-auto overscroll-contain pe-1")}
    >
      <div ref={follow.contentRef}>
        <div ref={proseBox}>
          <StreamedProse text={text} streaming={streaming} className="thought-prose" />
        </div>
      </div>
    </div>
  )
}

/* The block shape, folded and open, as ONE card whose height animates — the
   same movement a step's disclosure makes (`StepRow`'s clip), so the two shapes
   of thinking fold alike. It used to swap two cards (`foldedTarget` → `detail`),
   and a swap is a remount: the exchange had nothing to animate, so the block
   jumped between three clamped lines and the whole reading while every tool
   call around it slid.

   Two heights, both measured rather than assumed: three lines of the prose's
   own line box while folded, and the open body's natural height, which its
   `max-h` already caps (a scroller's own height is min(content, max-height), so
   the cap needs no second copy of the CSS in JS). The prose is never clamped —
   the clip is what cuts it, at exactly the third line, and `.thought-fold` keeps
   the same fade the old clamp drew. */
/** How many lines of a thought a fold shows. */
const FOLD_LINES = 3

/**
 * Where a folded thought is cut: the bottom of its last shown line box (`limit`
 * lines — three for the block's fold, one or three for a step's own peek), read
 * off the reading's own text, and that line's height for the fade over it.
 * `null` when nothing is hidden, so there is nothing to cut.
 *
 * It used to be three times a line height, and both halves of that were wrong.
 * The height was read off the wrapper, whose type is the transcript's and not
 * the reasoning's, so the cut fell a few pixels into the fourth line. And lines
 * are not all a fold holds: a paragraph break inside the first three pushed the
 * third line down by its gap, so the fold showed two lines, a blank band, and
 * the top of a line cut through the middle.
 */
function foldCut(root: HTMLElement, scale: number, limit = FOLD_LINES): { height: number; line: number } | null {
  const top = root.getBoundingClientRect().top
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let lines = 0
  let lineTop = 0
  let last: { bottom: number; glyph: number; node: Node } | null = null
  /* The line box around the last line's glyphs: half the leading under them. */
  const cut = () => {
    if (!last) return null
    const parent = last.node.parentElement
    const leading = parent ? Number.parseFloat(window.getComputedStyle(parent).lineHeight) : Number.NaN
    /* Rects are the screen's and the line height is the layout's: `scale` is
       what a row still arriving is drawn at, taken back out. */
    const glyph = last.glyph / scale
    const line = Number.isFinite(leading) && leading > glyph ? leading : glyph
    return { height: (last.bottom - top) / scale + (line - glyph) / 2, line }
  }
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.nodeValue?.trim()) continue
    range.selectNodeContents(node)
    for (const rect of range.getClientRects()) {
      if (rect.width === 0 || rect.height === 0) continue
      /* A new line starts more than half a glyph below the one being read:
         inline code and a raised figure sit a pixel or two off their line. */
      if (lines === 0 || rect.top - lineTop > rect.height / 2) {
        /* One line past the limit is the proof the fold hides something. */
        if (lines === limit) return cut()
        lines += 1
        lineTop = rect.top
        last = { bottom: rect.bottom, glyph: rect.height, node }
      } else if (last && rect.bottom > last.bottom) {
        last = { bottom: rect.bottom, glyph: Math.max(last.glyph, rect.height), node: last.node }
      }
    }
  }
  /* Nothing to read a line off (a reading that is one image, say): the type's
     own line height, `limit` of them, and only where there is more than that. */
  if (lines === 0) {
    const line = Number.parseFloat(window.getComputedStyle(root).lineHeight)
    const whole = root.getBoundingClientRect().height / scale
    return Number.isFinite(line) && line > 0 && whole > line * limit + 1 ? { height: line * limit, line } : null
  }
  return null
}

function ThoughtBlock({
  text,
  streaming,
  label,
  open,
}: {
  text: string
  streaming: boolean
  label?: string
  open: boolean
}) {
  const proseRef = React.useRef<HTMLDivElement>(null)
  const scrollerRef = React.useRef<HTMLDivElement>(null)
  const [folded, setFolded] = React.useState<number | null>(null)
  const [opened, setOpened] = React.useState<number | null>(null)
  const [content, setContent] = React.useState(0)
  /* The height of the line the fold fades over, for the mask. */
  const [fade, setFade] = React.useState<number | null>(null)
  const { calmMotion } = useLayoutOptionsContext()
  const systemReducedMotion = useReducedMotion()
  const reduceMotion = calmMotion || systemReducedMotion

  /* Measured before paint, so a settled thought never draws its whole reading
     for a frame on mount, and re-measured as the body grows (a stream, a panel
     resize, a theme whose type scale moved). The open height is the scroller's
     own, so its `max-h` already decides the cap — one copy of that number. */
  React.useLayoutEffect(() => {
    const prose = proseRef.current
    const scroller = scrollerRef.current
    if (!prose || !scroller) return
    const measure = () => {
      /* Measured while its row may still be arriving, and an entrance scales
         the row: a rect is then a few percent short of the layout, and nothing
         re-measures when the animation ends (a transform resizes nothing). The
         width says by how much — wide enough that `offsetWidth`'s rounding is
         noise — and every height is taken back to the layout's own pixels. */
      const box = prose.getBoundingClientRect()
      const scale = prose.offsetWidth > 0 && box.width > 0 ? box.width / prose.offsetWidth : 1
      const content = box.height / scale
      /* The first three lines as they are laid out (`foldCut`) — and all of a
         reading that has no fourth, so a short thought folded leaves no blank
         under it and nothing to fade. */
      const cut = foldCut(prose.querySelector<HTMLElement>(".thought-prose") ?? prose, scale)
      setFolded(cut ? Math.min(cut.height, content) : content)
      setFade(cut ? cut.line : null)
      setContent(content)
      /* The scroller's own height is what the open clip has to become: its
         `max-h` already caps it, so there is no second copy of that number. */
      setOpened(scroller.clientHeight)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(prose)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [])

  /* Only the fold itself animates. A figure that moves because the reading grew
     (a stream, a reflow) is taken as it is — easing towards every new chunk
     would trail the words it is revealing — and so is the first measurement,
     which is where the row arrives rather than something it did. */
  const wasOpen = React.useRef(open)
  const toggled = wasOpen.current !== open
  wasOpen.current = open
  const target = open ? opened : folded
  /* The fold glides; so does the block growing while it is written, on a
     shorter curve. Snapping it made a streaming thought grow a whole line at a
     time — the one jerky thing in a reveal that is otherwise paced. Short
     enough that it never trails the words by more than a beat. */
  const growing = streaming && !toggled
  const glide = !reduceMotion && (toggled || growing)
  const glideTiming = toggled
    ? { duration: 0.26, ease: [0.22, 1, 0.36, 1] as const }
    : { duration: 0.22, ease: [0.25, 1, 0.5, 1] as const }

  /* Written to the clip before paint, never handed to motion as an instant
     animation: motion applies a `duration: 0` value on its next frame, after
     that frame has already resolved an enclosing fold's `height: "auto"`. A run
     opening onto a thought then measured the thought's whole reading, slid to
     that height, and snapped back to the folded three lines when it finished. */
  const clipRef = React.useRef<HTMLDivElement>(null)
  const glideRef = React.useRef<ReturnType<typeof animate> | null>(null)
  React.useLayoutEffect(() => {
    const clip = clipRef.current
    if (!clip || target === null) return
    glideRef.current?.stop()
    glideRef.current = null
    if (glide) glideRef.current = animate(clip, { height: target }, glideTiming)
    else clip.style.height = `${target}px`
    // The timing is chosen by `glide`'s reason, read when the height moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, glide])
  React.useEffect(() => () => glideRef.current?.stop(), [])

  /* Folded and still being written, the three lines shown are the newest: the
     reading slides up inside the clip as lines are added, so what the model is
     writing now is what the fold shows, not its opening sentence. Finished (or
     opened), it slides back to the first three — the reading as it settles. A
     transform on the reading, so the clip's height and everything around the
     block stay exactly where they are. */
  const tailing = !open && streaming && folded !== null
  const lift = tailing ? Math.max(0, content - folded) : 0
  /* The fade is a promise of more: a fold that shows the whole reading wears
     none, or its last line greyed out over nothing. */
  const cut = folded !== null && content - folded > 1

  return (
    /* It arrives the way a step does: the label wipes in from the start edge
       (a step's title), the reading a beat behind it (`harness-part-in`). A
       row that only moved (`data-rejoined`) or a replay plays neither. */
    <div className="thought-surface thought-block">
      {/* The clock on the transcript's own column and the reading under it: the
          block draws no glyph and reserves no gutter for one, so its words start
          where the answer's prose does — this shape exists for a reader who
          reads thinking as prose, and a mark column with nothing in it was
          indent for an icon the shape does not have. */}
      <div className="thought-head harness-part-in harness-wipe-in [--part-i:1]">
        <ThoughtLabel label={label} />
      </div>
      <div
        ref={clipRef}
        /* `thought-fold` fades the third line the way the old clamp did; the
           clip is what cuts it, so the prose itself is never clamped and the
           same nodes serve both states. */
        className={cn(
          "harness-part-in [--part-i:2] overflow-hidden",
          /* Tailing, the cut is at the top: the newest line is the one being
             read, so the fade moves to the oldest line instead. */
          !open && cut && (lift > 0 ? "thought-fold-tail" : "thought-fold")
        )}
        /* Only the variable: the height is written to this node before paint
           (above), and React leaves alone what it did not set. */
        style={fade !== null ? ({ "--thought-fade": `${fade}px` } as React.CSSProperties) : undefined}
      >
        <div
          style={lift > 0 ? { transform: `translateY(${-lift}px)` } : undefined}
          className={cn(
            /* Retargeted on every new line, so close to linear at the start:
               a front-loaded ease restarts its burst on each line and reads as
               a stutter (the same reason `--stream-glide` exists). */
            "transition-transform duration-[260ms] ease-[cubic-bezier(0.3,0.1,0.3,1)]",
            reduceMotion && "transition-none"
          )}
        >
          {/* Paced and revealed folded too: the three lines a folded thought
              shows are the ones being written, and gating this on `open`
              painted them in raw bursts while an answer beside it glided. */}
          <ThoughtReading
            text={text}
            streaming={streaming}
            open={open}
            scrollerRef={scrollerRef}
            proseRef={proseRef}
          />
        </div>
      </div>
    </div>
  )
}

// ─── Per-kind layouts ────────────────────────────────────────────────────────

/** A row's span for the batch layout: a call's own; a nested group's is its
    calls together, so the wait after it is still drawn; anything else has none. */
function batchSpanOfRow(item: ToolGroup["children"][number]): BatchSpan {
  if (item.kind === "tool") return batchSpanOf(item)
  if (item.kind === "thought") return { end: item.endedAt ?? item.at, quiet: true }
  if (item.kind === "script") return batchSpanOf(item.head)
  if (item.kind !== "run" && item.kind !== "tool-group") return {}
  const spans = item.items.map(batchSpanOfRow)
  const start = Math.min(...spans.map((span) => span.start ?? Infinity))
  if (!Number.isFinite(start)) return {}
  const timed = spans.filter((span) => span.start !== undefined || span.quiet)
  const end = timed.some((span) => span.end === undefined) ? undefined : Math.max(...timed.map((span) => span.end ?? 0))
  return { start, end }
}

/** What a report says happened, without the command it already names:
    `Background command "Run tests" exited 0 after 25s` reads `exited 0 after
    25s` under that command's own title. */
function reportOutcome(summary: string | undefined): string | undefined {
  if (!summary) return undefined
  const quoted = /^[^"]*"[^"]*"\s+(.+)$/.exec(summary)
  return quoted ? quoted[1] : summary
}

/**
 * A background job's end, drawn as the step it belongs to: the call's own
 * glyph and title, what became of it, and its output a click behind. It used
 * to be a free-standing alert card that only repeated the command in quotes,
 * with nothing to say which call above had started it. "Go to the call" finds
 * the call's glyph wherever it is drawn - its own row, or a chip on a folded
 * group's ribbon (`data-step-mark`) - and beats it.
 */
const BackgroundReportStep = React.memo(function BackgroundReportStep({
  id,
  task,
  call,
  at,
  showTimestamp,
}: {
  id: string
  task: TaskNotification
  call: ToolItem
  at?: number
  showTimestamp?: boolean
}) {
  const inGroup = React.useContext(StepNestContext)
  const mark = useToolMark(call)
  const heading = toolHeading(call)
  const failed = task.status === "failed" || task.status === "killed" || task.failures.length > 0
  const outcome = reportOutcome(task.summary)
  const goToCall = (event: React.MouseEvent) => {
    event.stopPropagation()
    const target = document.querySelector<HTMLElement>(`[data-step-mark="${CSS.escape(call.id)}"]`)
    if (!target) return
    target.scrollIntoView({ block: "center", behavior: "smooth" })
    pulse(target)
  }
  return (
    <StepRow
      persistKey={id}
      status={failed ? "failed" : "completed"}
      icon={mark.Icon}
      iconAccent={mark.accent}
      mono={false}
      framed={!inGroup}
      target={heading.title}
      firstRow={<span className="shrink-0 text-xs text-muted-foreground">finished in background</span>}
      metric={[
        outcome ? <span className={failed ? "text-destructive" : undefined}>{outcome}</span> : null,
        showTimestamp && at ? <Timestamp at={at} compact /> : null,
      ]}
      detail={
        <div className="space-y-2">
          <button
            type="button"
            onClick={goToCall}
            className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            Go to the call that started it
          </button>
          {task.result ? <SmartBlock text={task.result} /> : <p className="text-xs text-muted-foreground">No output.</p>}
        </div>
      }
    />
  )
})
BackgroundReportStep.displayName = "BackgroundReportStep"

const ToolStep = React.memo(function ToolStep({
  item,
  showTimestamp,
}: {
  item: ToolItem;
  showTimestamp?: boolean;
}) {
  /* Outside every group, the call wears a group card's shell. */
  const inGroup = React.useContext(StepNestContext)
  const active = item.status === "in_progress" || item.status === "pending"
  const toolView = toolViewOf(item)
  const isHarnessTool = toolView === "harness"
  /* The mark is chosen once, for this row and for the chip that stands for it
     in a folded group's header (`useToolMark`, run-chips.tsx): an MCP call
     wears its server's own, the harness's tools the mark of their act, a
     checklist and a skill their own, everything else its kind's. */
  const mark = useToolMark(item)
  const view = useLayoutOptionsContext()
  /* Both of these are `tool-views`' to answer, not this row's: whether an
     expansion would hold anything, and whether it should start open, both
     depend on which layout the call resolved to — and a chevron that opens an
     empty box is worse than no chevron. "Expand tool output" overrides the
     second, so the body is there to read without a click. */
  /* Raw data on, every step has a body — the call itself is always something. */
  const hasBody = toolHasDetail(item) || view.showRawToolData
  /* What the request that ended on this call cost. Only the step it ended on
     carries one, so most rows in a run have none — that is the reading being
     honest about which step it can be pinned to, not a gap. */
  const stepTokens = useStepTokens(item.id)
  const stepCalls = useStepCallEntry(item.id)
  const tokens = view.showTokens ? stepTokens : undefined
  const calls = view.showTokens ? stepCalls : undefined
  /* What the agent said it was doing beats what it typed: a Bash call carries
     both, and the command truncates to nothing useful in a row this wide.
     A subagent's step drops the child's name its runtime may have prefixed —
     the rail it sits in is already headed by that name. */
  const heading = toolHeading(item.parentId ? { ...item, title: childToolTitle(item) } : item)
  /* An MCP call is two facts, and the row draws them as two shapes: the tool in
     the title ("Get Task" is what happened) and the integration on a chip beside
     it. `heading.title` still holds the pair for every surface with no chip slot
     — the approval card, the inspector, the composer's activity line. */
  const integration = heading.integration

  return (
    <StepRow
      status={item.status}
      icon={mark.Icon}
      iconAccent={mark.accent}
      target={integration ? integration.tool : heading.title}
      /* "Show the command" off leaves the sentence alone on the row. What was
         typed is still in the body, which is where it is read once the line
         above it says what the call was for. */
      caption={view.showToolCommand ? heading.detail : undefined}
      chip={integration ? <McpServerChip label={integration.server} /> : undefined}
      file={heading.file}
      filePath={heading.filePath}
      fileRange={fileRangeOf(item) ?? undefined}
      mono={!heading.prose}
      /* No outcome here. The header line is the title and the command that
         produced it; churn counts and echoed output lines competed with both
         for the same strip of row, and a long one pushed the command it
         belonged to out of view. What happened is in the body — the diff, the
         output, the matches — where it is the thing being read rather than a
         teaser for it. `failed` still reaches the row, as the label. */
      metric={[
        isHarnessTool && item.status !== "failed" ? harnessSummary(item) : null,
        tokens || calls ? <StepTokens usage={tokens} calls={calls} itemId={item.id} /> : null,
        /* Only a stamp that will draw: a part that renders nothing still took
           its separator, and the readings ended on a dot. */
        showTimestamp && item.at ? <Timestamp at={item.at} compact /> : null,
      ]}
      startedAt={item.startedAt}
      endedAt={item.endedAt}
      waitedMs={item.waitedMs}
      waitingSince={item.waitingSince}
      detail={hasBody || active ? <ToolDetail item={item} active={active} /> : undefined}
      firstRow={view.showToolSourcesOnFirstRow ? <ToolSources item={item} /> : undefined}
      below={
        isHarnessTool
          ? <HarnessPreview item={item} />
          : toolView === "code"
            ? <CodeRunTools item={item} />
          : !view.showToolSourcesOnFirstRow
            ? <ToolSources item={item} />
            : undefined
      }
      defaultOpen={view.showToolDetails || toolOpensByDefault(item, view.expandEdits)}
      openSetting={`${view.showToolDetails}:${view.expandEdits}`}
      persistKey={item.id}
      framed={!inGroup}
      /* The raw-data section is headings and a JSON well, so it keeps the
         wrapper's inset even on a view that otherwise fills the card. */
      detailBare={!view.showRawToolData && toolDetailBare(item)}
    />
  )
})
ToolStep.displayName = "ToolStep"

/* The user's bubble, as the place a message lands (lib/morph.ts): the words
   taken off the composer, or the queued row that was holding them, fly to this
   box when it mounts. A component only so the landing is asked once, at mount —
   a replay or a row waking from dormancy finds no flight and draws as before.

   It is also where they leave from when the send is taken back: an optimistic
   bubble (this device's, not yet a turn's) is dropped when nothing reached the
   agent, so it takes off as it unmounts and whoever holds the words next lands
   it — the composer (a send that failed) or the queued row (a server that was
   busy). A bubble a turn has claimed never takes off: its unmount is a row
   scrolling out or a thread closing. */
function SentBubble({ text, optimistic, children }: { text: string; optimistic: boolean; children: React.ReactNode }) {
  const ref = useMorphLanding<HTMLDivElement>("msg", text)
  const droppable = React.useRef(optimistic)
  droppable.current = optimistic
  React.useLayoutEffect(() => {
    const el = ref.current
    return () => {
      if (droppable.current) takeoff("msg", el, text)
    }
    // Unmount only: the bubble's words do not change under it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <Bubble ref={ref} variant="tinted" align="end" className="max-w-full">
      {children}
    </Bubble>
  )
}
