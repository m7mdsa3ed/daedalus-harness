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
   run and a folded thought say about themselves), `rail.tsx` (the run rail's
   geometry and its "N earlier steps" head) and `user-message.tsx` (a user
   bubble's prose and its pasted-text toggles). Each is imported one way, from
   here. There is no barrel above this directory: callers import the file
   that owns what they use (the row views here, `tool-parts.tsx` for the
   kind chips and `Prose`, `thread-cards.tsx` for `SourcesStrip`). */
import * as React from "react"
import { AnimatePresence, animate, m, useReducedMotion } from "motion/react"
import {
  ArrowUpRightIcon,
  BotIcon,
  SquareCodeIcon,
  BrainIcon,
  PlayIcon,
  SquareIcon,
} from "lucide-react"
import { ChevronRightIcon, CopyIcon, GitBranch as GitBranchIcon, History as HistoryIcon, Layers as LayersIcon } from "lucide-react"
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
  KIND_CHIPS,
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
  CodeRunTools,
  ToolSources,
  toolHasDetail,
  toolOpensByDefault,
  McpServerChip,
} from "@/components/tool-views"
import {
  copyText,
  DISCLOSE_EXIT,
  foldTiming,
  ElapsedFigure,
  finishedOpening,
  formatElapsed,
  StepDirContext,
  BATCH_CHIP,
  StepMeta,
  StepRow,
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
  VoiceStep,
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
  PEEK,
  RAIL_ELBOW,
  RAIL_TAIL,
  RAIL_THROUGH,
  RUN_RAIL_CLASS,
  railPlain,
  useRailSlots,
} from "@/components/thread-items/rail"
import { BatchLanes } from "@/components/thread-items/group-style"
import { UserMessageText, UserMessageFold } from "@/components/thread-items/user-message"
import { leavePlace, pulse, takeoff, takePlace, useCapsuleMorph, useMarkMorph, useMorphLanding } from "@/lib/morph"
import { GroupMark, RunChips, useToolMark, type ChipStep } from "@/components/thread-items/run-chips"
import {
  childToolTitle,
  extractSubagent,
  fileRangeOf,
  harnessSummary,
  parseTaskNotification,
  toolHeading,
  toolViewOf,
  workflowAgentItems,
  workflowAgentResult,
} from "@/lib/tools"
import { buildRows, rowTailId, streamingRowIds } from "@/lib/transcript-rows"
import type { Row, RunItem, SubagentGroup, ToolGroup, WorkflowGroup, WorkFold } from "@/lib/transcript-rows"
import { StepTokens, TokenSummary, useStepCallEntry, useStepTokens } from "@/components/token-usage"
import { Logo } from "@/components/ui/logo"
import { cn, stagger } from "@/lib/utils"
import { toolVariantOf, useLayoutOptionsContext } from "@/lib/layout-options"
import { useSessionMeta, type SubagentItem, type TextItem, type ThreadItem, type ToolItem } from "@/lib/store"
import type { SubagentCall } from "@/lib/tools"
import { threadPath } from "@/lib/router"
import { Link } from "react-router"
import { BranchGutter, gutterWidth } from "@/components/thread-items/branch-gutter"
import { layoutRun } from "@/lib/tool-graph"
import { batchSpanOf, burstMs, layoutBatches, type BatchSpan, type StepBatch } from "@/lib/tool-batches"
import { useRowState } from "@/lib/row-open"
import { useToolCardRenderer } from "@/lib/tool-cards"

/* One empty set for every fold that is not the tail, so its memoised children
   do not see a new identity per render. */
const EMPTY_ROWS: ReadonlySet<string> = new Set()
/* A rail's opening, and the same two timings as its fold into the header's
   marks is told them (lib/morph.ts), so the width moves on the height's clock. */
const RAIL_OPEN = { duration: 0.4, ease: [0.16, 1, 0.3, 1] as const }
const RAIL_FOLD = { open: foldTiming(RAIL_OPEN), close: foldTiming(DISCLOSE_EXIT) }
/* A group's header, as the face of its capsule (index.css, "A group is a
   capsule"): the pill's own line when the group is folded, the card's first
   line when it is open. The ground is the capsule's, so the hover is a wash
   over it rather than a second surface. */
const CAP_HEAD =
  "group/fold relative flex min-h-8 min-w-0 items-center gap-2 rounded-[inherit] px-2.5 py-1 text-start outline-none transition-colors duration-150 hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/50"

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
     with their interleaved thoughts — `groupToolRuns` breaks on other content —
     so the summary line heads the steps that belong together; while they are happening that
     heading is a number that ticks,
     and the work belongs on screen. Finished, the counting line IS the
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
  const [choice, setChoice] = useRowState<boolean | null>(
    script ? `script:${script.id}` : items[0]?.id && `${parallel ? "batch" : "run"}:${items[0].id}`,
    null
  )
  const railRef = React.useRef<HTMLDivElement>(null)
  const isRun = tools.length > 1 || nestedRows !== undefined
  const [showRunHeader] = React.useState(isRun)
  /* A step the transcript would have opened on its own keeps that answer inside
     the run: a single edit shows its diff without being asked, and a batch of
     edits grouped into one run may not fold away the thing each step exists to
     show. The run's own fold is about counting finished work; the steps inside
     a run opened this way keep their own defaultOpen (reads and searches stay
     one-line rows), and the reader's hand still wins over all of it. */
  const live = active || tail === true
  const open = choice ?? ((view.openRunningGroup && live) || tools.some((tool) => toolOpensByDefault(tool, view.expandEdits)))
  const setOpen = (value: boolean | ((previous: boolean) => boolean)) =>
    setChoice(typeof value === "function" ? value(open) : value)

  /* A run the reader has closed by hand while it is *still running* keeps its
     tail visible rather than going fully dark: the group the agent is inside
     is the one thing on screen that is actually happening, and a live process
     reduced to a number that ticks is not a reading of it. Three: enough to
     see what it just did and what it is doing, few enough that the transcript
     is not re-expanding itself behind your back. A finished run shows nothing,
     which is what the counting line is for — so the peek closes on its own
     when the run ends. */
  /* `live`, not `active`: folded by the option, a peek keyed on `active` would
     blink out in every gap between two calls — the flicker `tail` exists for. */
  const showing = open ? displayItems : live ? displayItems.slice(-PEEK) : []
  const hidden = live && !open ? displayLength - showing.length : 0
  const headRef = React.useRef<HTMLButtonElement>(null)
  /* The group is a capsule: a pill while it shows nothing but its line, a card
     across the column once it holds rows — or always, for a batch or a script,
     whose strip of lanes is part of its closed face. */
  const capRef = React.useRef<HTMLDivElement>(null)
  const wide = showing.length > 0
  useCapsuleMorph(capRef, wide, RAIL_FOLD, !!reduceMotion)
  /* Folded, the header wears a chip per step; opened, each chip flies to its
     row and is that row's mark (lib/morph.ts, "A group's chips are its
     steps"), and one mark stands where they stood for the rail to drop from. */
  const chipSteps = React.useMemo(() => chipStepsOf(displayItems, view.thoughtStep), [displayItems, view.thoughtStep])
  useMarkMorph(capRef, !wide, RAIL_FOLD, !!reduceMotion)

  /* Keep the identities already on screen, not just their count: regrouping a
     live tail can change its wrapper without making old tools new. When a live
     singleton becomes a run, all but the newest child were already visible as
     standalone rows before this component mounted. */
  const shown = React.useRef(new Set(tail ? displayItems.slice(0, -1).map((item) => item.id) : []))
  const already = shown.current
  const entranceIndex = new Map<string, number>()
  let nextEntrance = 0
  for (const item of showing) {
    if (!already.has(item.id)) entranceIndex.set(item.id, nextEntrance++)
  }
  React.useEffect(() => {
    shown.current = new Set(showing.map((item) => item.id))
  })
  /* Each row's slot in the rail's one drawing sequence (index.css "Drawing
     it"): rows already drawn hold slot 0 and draw nothing new; rows new in this
     render follow in order, one slot after them — so a step joining a live run
     draws after the tail above it, and a run opening draws top to bottom. */
  const railOffset = hidden > 0 || showing.some((item) => already.has(item.id)) ? 1 : 0
  const railSlot = (id: string) => {
    const entering = entranceIndex.get(id)
    return entering === undefined ? 0 : entering + railOffset
  }

  /* The Branch layout draws the run as a commit graph instead of the elbow
     rail: lanes from the steps' own timing (`lib/tool-graph.ts`). */
  const branch = view.toolLayout === "branch"
  const branchVariant = toolVariantOf("branch", view.toolVariant)
  const graph = React.useMemo(
    () =>
      branch
        ? layoutRun(
            showing.map((item) =>
              item.kind === "tool"
                ? {
                    start: item.startedAt,
                    end: item.endedAt ?? (item.status === "in_progress" || item.status === "pending" ? undefined : item.startedAt),
                  }
                : {}
            )
          )
        : null,
    [branch, showing]
  )
  const gutter = graph ? gutterWidth(Math.max(0, ...graph.map((row) => row.lane)), branchVariant) : 0
  /* A parallel group's reading is taken over ALL of it, never over the part on
     screen: a peeked group shows its last three, so the group reads its batch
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
  /* How this group is bracketed, and whether it is alive — said by the
     frame's colour on one weight, never by a heavier box. A plain run has no
     frame, so the treatment is only read for a batch. */
  /* The lanes' clock: a call still out grows its bar each second; settled,
     the strip is drawn from the calls' own stamps and does not tick. */
  const framed = parallel === true || script !== undefined
  const laneNow = useElapsed(0, framed && active)
  const scriptHeading = script ? toolHeading(script).title : null
  /* A host's cards for the calls in this run (`lib/tool-cards`), drawn under
     the run rather than inside its rail, so folding the work keeps them. */
  const renderCard = useToolCardRenderer()
  const cards = renderCard && !nested ? tools.map((tool) => ({ id: tool.id, card: renderCard(tool) })).filter((entry) => entry.card) : []
  return (
    <StepDirContext.Provider value={dir}>
    {/* A batch is highlighted as a wash, the calls on the run's rail like any
        other step. The chrome
        lives in `group-style.tsx`, so this row asks for a treatment rather
        than spelling it. */}
    <div
      ref={capRef}
      dir={dir}
      data-wide={wide ? "" : undefined}
      data-live={active ? "" : undefined}
      data-nested={nested ? "" : undefined}
      className="run-cap"
    >
      {/* The capsule's box: one empty element under the group, so the pill can
          grow into the card without anything inside being laid out again. */}
      <span aria-hidden data-cap-ground="" />
      <button
        ref={headRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        data-cap-head=""
        className={CAP_HEAD}
      >
        {/* The header starts on its marks — the stack is this row's mark column,
            and the rail leaves from under it — and what opens the run rides the
            row's end instead. See below. */}
        {wide ? (
          <GroupMark icon={script ? SquareCodeIcon : parallel ? LayersIcon : ChevronRightIcon} live={active} />
        ) : (
          <RunChips steps={chipSteps} max={nested ? 4 : undefined} />
        )}
        {/* English UI words, isolated: in an RTL run "2 files" would otherwise
            reorder into "files 2". */}
        <span
          dir="auto"
          data-cap-title=""
          className={cn(
            "min-w-0 flex-1 truncate text-sm leading-6 text-muted-foreground",
            dir === "rtl" ? "text-right" : "text-left",
            active && "harness-shimmer"
          )}
        >
          {scriptHeading ? (
            <>
              <span className="text-foreground/80">{scriptHeading}</span>
              {summary.length > 0 && (
                <>
                  {" · "}
                  <RunSummary summary={summary} />
                </>
              )}
            </>
          ) : (
            <RunSummary summary={summary} />
          )}
        </span>
        {/* The run's own trailing column, on the same group its steps use — a
            count that sits a pixel off the rows it heads reads as a different
            kind of thing than it is. */}
        <StepMeta
          className={framed ? "text-primary" : undefined}
          parts={[
            script ? (
              <span title="Calls one script made, in the order it made them" className={cn(CHIP, BATCH_CHIP, "font-sans")}>
                <SquareCodeIcon aria-hidden className="size-3 shrink-0" />
                {tools.length}
                <span className="sr-only @panel-sm:not-sr-only">{tools.length === 1 ? "call" : "calls"} from code</span>
              </span>
            ) : null,
            parallel ? (
              <span
                title="Calls the agent made in one response, run side by side"
                /* The app's own chip shape (`CHIP`) with the batch's tint in
                   place of `muted`, which is the bargain `McpServerChip` and a
                   `!` run's chip already make — one size, one radius and one line
                   box as everything beside it, told apart by colour alone. Not a
                   pill of its own: a rounded-full badge in this column read as a
                   second kind of thing parked on the row. */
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
          ]}
        />
        {/* The disclosure, at the row's end: the line is a sentence about what
            the run did, so the arrow that opens it comes after the sentence
            rather than in front of it. */}
        <span className="flex h-6 w-4 shrink-0 items-center justify-center">
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 text-muted-foreground transition-transform duration-200",
              dir === "rtl" && "-scale-x-100",
              open && (dir === "rtl" ? "-rotate-90" : "rotate-90")
            )}
          />
        </span>
      </button>
      {/* The group's shape under its header, folded or open: a batch's calls as
          lanes on its own clock, so the overlap is drawn rather than said; a
          script's as a ribbon in the order the code made them. */}
      <div data-cap-body="">
      <AnimatePresence initial={false}>
        {showing.length > 0 && (
          /* One rail for both states, so expanding a peeking run grows the list
             in place instead of swapping one layout for another. */
          <m.div
            key="run-rail-clip"
            ref={railRef}
            initial={reduceMotion ? false : { height: 0 }}
            animate={{ height: "auto" }}
            exit={{ height: 0, transition: reduceMotion ? { duration: 0 } : DISCLOSE_EXIT }}
            transition={reduceMotion ? { duration: 0 } : RAIL_OPEN}
            onAnimationStart={() => {
              /* Clipped below and at the sides, open above: a row's mark flies in
                 from the header's chips, which stand over this box's top edge
                 (lib/morph.ts, useMarkMorph), and `overflow: hidden` would cut it. */
              if (railRef.current) Object.assign(railRef.current.style, { overflow: "visible", clipPath: "inset(-56px -8px 0px -8px)" })
            }}
            onAnimationComplete={(definition) => {
              if (finishedOpening(definition) && railRef.current) railRef.current.style.clipPath = ""
            }}
            /* `-mx-2 px-2`: a nested row's hover ground bleeds 4px past its
               box on both sides, so the clip carries that room rather than
               clipping the hover. A framed group's edge is its own `border`
               (`groupTreatment`), painted inside its box, so it needs none of
               this and its row sits flush to the clip's bottom. */
            className="-mx-2 overflow-hidden px-2"
          >
            {/* A batch's lanes are its timing, read with the calls: inside the
                clip, so they open and fold with the rows. A script's ribbon is
                gone — the header's chips are the same sequence, a mark a call. */}
            {!branch && parallel && <BatchLanes tools={tools} now={laneNow} />}
            {/* The rail's spacing lives inside the clip, so it collapses with it.
                A batch keeps the rail and its indent; its wash is the frame's. */}
            <div className={branch ? "space-y-0.5 pt-0.5" : RUN_RAIL_CLASS}>
            {hidden > 0 && (
              <div className={branch ? undefined : RAIL_THROUGH} style={branch ? { paddingInlineStart: gutter } : undefined}>
                <EarlierSteps count={hidden} onClick={() => setOpen(true)} />
              </div>
            )}
            {/* Not `[data-message-id]` rows, so the transcript's entrance does
                not reach them on its own — the class is the same animation. */}
            {showing.map((item, index) => (
              <div
                key={item.id}
                style={{
                  ...stagger(entranceIndex.get(item.id) ?? -1),
                  ...(branch ? { paddingInlineStart: gutter } : { "--rail-i": railSlot(item.id) }),
                } as React.CSSProperties}
                className={cn(
                  branch && !already.has(item.id) && "harness-item-in",
                  branch ? "relative flow-root" : RAIL_ELBOW,
                  /* A call draws a mark in the column the rail aims at; a thought
                     does when drawn as a step, and a notice is a plain rule. */
                  !branch && railPlain(item.kind, item.kind === "thought" && view.thoughtStep),
                  !branch && index < showing.length - 1 && RAIL_TAIL
                )}
              >
                {graph && (
                  <BranchGutter
                    row={graph[index]}
                    width={gutter}
                    variant={branchVariant}
                    status={item.kind === "tool" ? item.status : "completed"}
                    last={index === showing.length - 1}
                  />
                )}
                {/* The entrance rides an inner box: the rail is this wrapper's
                    pseudos, and a row sliding in must not take the line with it. */}
                <div
                  /* Where the regroup travel finds this row (lib/morph.ts): a
                     thought or a note that stood under the group a shape ago
                     is carried here rather than cut here. A nested fold is not
                     one item, so it is not a place. */
                  data-place={item.kind === "run" || item.kind === "tool-group" || item.kind === "script" ? undefined : item.id}
                  className={cn("relative isolate", !branch && !already.has(item.id) && "harness-item-in")}
                >
                  {/* Nested rows retain their own same-view fold; direct items use
                      the ordinary step renderer and preserve a live thought tail. */}
                  {item.kind === "run" || item.kind === "tool-group" || item.kind === "script" ? (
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
                </div>
              </div>
            ))}
            </div>
          </m.div>
        )}
      </AnimatePresence>
      </div>
    </div>
    {cards.map((entry) => (
      <div key={entry.id} className="pt-1.5 pb-1">
        {entry.card}
      </div>
    ))}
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
        nestedRows={[row.head, ...row.children]}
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
    thoughts between them where a thought is drawn as a step (it has a mark to
    fly to), and the calls of whatever is nested in it. A setting change is a
    rule in the list, not a step. */
function chipStepsOf(children: ReadonlyArray<Row>, thoughts: boolean): ChipStep[] {
  const out: ChipStep[] = []
  for (const row of children) {
    if (row.kind === "tool") out.push(row)
    else if (row.kind === "thought") {
      if (thoughts) out.push({ kind: "thought", id: row.id })
    } else out.push(...surfaceTools([row]))
  }
  return out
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
  const railRef = React.useRef<HTMLDivElement>(null)
  const rows = row.rows
  /* Which of the fold's own rows are still being written. The fold is handed
     one boolean for the tail of the whole transcript, and the newest item may
     sit a level down — the run a trailing thought belongs to is inside this
     fold, so the question is asked against these rows (`streamingRowIds`). */
  const liveChildren = React.useMemo(
    () => (streaming ? streamingRowIds(rows, rowTailId(rows[rows.length - 1]), view.groupNotes) : EMPTY_ROWS),
    [rows, streaming, view.groupNotes]
  )
  const tools = surfaceTools(rows)
  const failed = tools.filter((tool) => tool.status === "failed").length
  const summary = summarise(tools)

  const railSlot = useRailSlots(rows.map((row) => row.id), open)
  const headRef = React.useRef<HTMLButtonElement>(null)
  const capRef = React.useRef<HTMLDivElement>(null)
  useCapsuleMorph(capRef, open, RAIL_FOLD, !!reduceMotion)
  const chipSteps = React.useMemo(() => chipStepsOf(rows, view.thoughtStep), [rows, view.thoughtStep])
  useMarkMorph(capRef, !open, RAIL_FOLD, !!reduceMotion)
  return (
    <div ref={capRef} data-wide={open ? "" : undefined} className="run-cap">
      <span aria-hidden data-cap-ground="" />
      <button
        ref={headRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        data-cap-head=""
        className={CAP_HEAD}
      >
        {/* The fold starts on its marks, like a run's header; the disclosure is
            at the row's end. */}
        {open ? <GroupMark icon={ChevronRightIcon} live={streaming} /> : <RunChips steps={chipSteps} />}
        {/* English UI words, isolated: in an RTL fold "2 files" would otherwise
            reorder into "files 2". */}
        <span
          dir="auto"
          data-cap-title=""
          className={cn(
            "min-w-0 flex-1 truncate text-sm leading-6 text-left text-muted-foreground",
            streaming && "harness-shimmer"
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
        <StepMeta parts={[failed > 0 ? <span className="text-destructive">{failed} failed</span> : null]} />
        {/* The disclosure, at the row's end — the same place a run's is. */}
        <span className="flex h-6 w-4 shrink-0 items-center justify-center">
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 text-muted-foreground transition-transform duration-200", open && "rotate-90")}
          />
        </span>
      </button>
      <div data-cap-body="">
      <AnimatePresence initial={false}>
        {open && (
          <m.div
            key="work-fold-clip"
            ref={railRef}
            initial={reduceMotion ? false : { height: 0 }}
            animate={{ height: "auto" }}
            exit={{ height: 0, transition: reduceMotion ? { duration: 0 } : DISCLOSE_EXIT }}
            transition={reduceMotion ? { duration: 0 } : RAIL_OPEN}
            onAnimationStart={() => {
              /* Clipped below and at the sides, open above: a row's mark flies in
                 from the header's chips, which stand over this box's top edge
                 (lib/morph.ts, useMarkMorph), and `overflow: hidden` would cut it. */
              if (railRef.current) Object.assign(railRef.current.style, { overflow: "visible", clipPath: "inset(-56px -8px 0px -8px)" })
            }}
            onAnimationComplete={(definition) => {
              if (finishedOpening(definition) && railRef.current) railRef.current.style.clipPath = ""
            }}
            /* `-mx-2 px-2`: a nested row's hover ground bleeds 4px past its
               box on both sides, so the clip carries that room rather than
               clipping the hover. A framed group's edge is its own `border`
               (`groupTreatment`), painted inside its box, so it needs none of
               this and its row sits flush to the clip's bottom. */
            className="-mx-2 overflow-hidden px-2"
          >
            {/* The rail's spacing lives inside the clip, so it collapses with it. */}
            <div className={RUN_RAIL_CLASS}>
              {rows.map((inner, index) => (
                <div key={inner.id} style={railSlot(inner.id)} className={cn(RAIL_ELBOW, railPlain(inner.kind, inner.kind === "thought" && view.thoughtStep), index < rows.length - 1 && RAIL_TAIL)}>
                  <RowView
                    row={inner}
                    showTimestamps={showTimestamps}
                    streaming={liveChildren.has(inner.id)}
                  />
                </div>
              ))}
            </div>
          </m.div>
        )}
      </AnimatePresence>
      </div>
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
export function RunDock({ runs, showTimestamps }: { runs: WorkflowGroup[]; showTimestamps?: boolean }) {
  return (
    <div data-run-dock="" className="pointer-events-none px-4">
      <div className="mx-auto flex w-full max-w-[var(--harness-composer-width)] flex-col">
        {runs.map((group) => (
          <WorkflowRun key={group.id} group={group} showTimestamps={showTimestamps} stepRow={SubagentStep} where="dock" />
        ))}
      </div>
    </div>
  )
}

/**
 * A subagent: the step that launched it, with everything it did underneath,
 * drawn as a capsule — a pill folded, a card open.
 *
 * Brief, then the rail of steps and prose, then the report — the order the
 * work happened in. The rail peeks its last few steps while live, like a run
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

  /* ── A worker is a capsule (index.css, "A workflow run, and a worker, are
     capsules too") ── a pill saying who it is and what it is on, and the same
     box grown into a card holding what it was asked, what it did and what it
     said back. Opening is the reader's and "Expand tool output"'s (the rule
     every step keeps, `useStepOpen`); the peek is its own option and never a
     reason to open it, but it is a reason to be a card: the latest few steps of
     a folded worker hang from its mark on the same rail a peeking run has. */
  const systemReducedMotion = useReducedMotion()
  const reduceMotion = view.calmMotion || !!systemReducedMotion
  const [wantsOpen, setOpen] = useStepOpen(group.id, view.showToolDetails, view.showToolDetails)
  const open = hasBody && wantsOpen
  const peeking = !open && peek && (!!session?.transcript || children.length > 0 || active)
  const wide = open || peeking
  const capRef = React.useRef<HTMLDivElement>(null)
  const bodyRef = React.useRef<HTMLDivElement>(null)
  const markRef = React.useRef<HTMLSpanElement>(null)
  const toggleRef = React.useRef<HTMLButtonElement>(null)
  useCapsuleMorph(capRef, wide, RAIL_FOLD, reduceMotion)
  /* The same worker, regrouped (a lone one joining a batch): it is not
     arriving, so its entrances are taken back (lib/morph.ts). */
  React.useLayoutEffect(() => {
    if (variant === "body") return
    const el = capRef.current
    takePlace(group.id, el)
    return () => leavePlace(group.id, el)
  }, [group.id, variant])
  /* At work, then not: the mark takes the result with one beat. */
  const wasActive = React.useRef(active)
  React.useEffect(() => {
    if (wasActive.current && !active && !reduceMotion) pulse(markRef.current)
    wasActive.current = active
  }, [active, reduceMotion])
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
  const chevron = cn(
    "size-3.5 text-muted-foreground transition-transform duration-200",
    d === "rtl" && "-scale-x-100",
    open && (d === "rtl" ? "-rotate-90" : "rotate-90")
  )

  return (
    <div
      ref={capRef}
      dir={d}
      data-worker=""
      data-wide={wide ? "" : undefined}
      data-live={active ? "" : undefined}
      data-tone={failed ? "failed" : undefined}
      className="run-cap"
    >
      <span aria-hidden data-cap-ground="" />
      {/* One line where there is room for one. On a narrow panel the readings
          wrap under the name rather than squeezing it to nothing. */}
      <div
        data-cap-head=""
        onClick={onHeadClick}
        className={cn(
          "group/fold relative flex min-h-8 min-w-0 flex-wrap items-center gap-x-2 rounded-[inherit] px-2.5 py-1 transition-colors duration-150 @panel-sm:flex-nowrap",
          hasBody && "cursor-pointer hover:bg-foreground/[0.04]"
        )}
      >
        <button
          ref={toggleRef}
          type="button"
          data-cap-title=""
          disabled={!hasBody}
          aria-expanded={hasBody ? open : undefined}
          className="flex max-w-full min-w-0 shrink items-center gap-2 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {/* The tile every step and chip wears, named for the worker: a run's
              segment and a group's chip fly to it (lib/morph.ts). An ask wears
              the app's accent rather than a tool kind's. */}
          <span
            ref={markRef}
            data-step-mark={group.id}
            className={cn(
              "harness-mark-in grid size-5 shrink-0 place-items-center rounded-[6px]",
              failed
                ? "bg-destructive/10 text-destructive"
                : asked
                  ? "bg-primary/10 text-primary"
                  : cn(KIND_CHIPS.other, KIND_COLORS.other)
            )}
          >
            <BotIcon aria-hidden className="size-3" />
          </span>
          <span
            className={cn(
              "min-w-0 truncate text-sm leading-6 font-medium",
              failed ? "text-destructive" : "text-foreground/90",
              active && "harness-shimmer"
            )}
          >
            {target}
          </span>
          {hasBody && <ChevronRightIcon aria-hidden className={cn(chevron, "shrink-0 @panel-sm:hidden")} />}
        </button>
        {ask && <AskAgentChip ask={ask} />}
        {/* Always here, so the line's end keeps its place in the capsule's
            morph: a pill's short line folded, the card's spare room open. */}
        <span
          dir={line ? dominantTextDir(line) : undefined}
          className={cn(
            "min-w-0 truncate text-xs leading-6 text-muted-foreground",
            wide ? "flex-1" : line ? "hidden max-w-56 @panel-sm:block" : "hidden",
            active && !open && "harness-shimmer"
          )}
        >
          <span className={wide ? "hidden @panel-sm:inline" : undefined}>{line}</span>
        </span>
        <StepMeta
          parts={[
            clock,
            tokens ? <TokenSummary usage={tokens} label="This step" /> : null,
            showTimestamps ? <Timestamp at={head.at} compact /> : null,
            failed ? <span className="text-destructive">failed</span> : label,
          ]}
        />
        {stoppable ? <SubagentStop childId={session.sessionId} /> : null}
        {hasBody && (
          <span className="hidden h-6 w-4 shrink-0 items-center justify-center @panel-sm:flex">
            <ChevronRightIcon aria-hidden className={chevron} />
          </span>
        )}
      </div>
      <div data-cap-body="">
        {/* The latest few steps of a folded worker, with the same "N earlier
            steps" head a peeking tool run has — which opens the capsule, as it
            opens a run. Open, the body carries the whole rail, so the peek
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
        <AnimatePresence initial={false}>
          {open && (
            <m.div
              key="worker-body"
              ref={bodyRef}
              initial={reduceMotion ? false : { opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{
                opacity: 0,
                height: 0,
                transition: reduceMotion
                  ? { duration: 0 }
                  : { ...DISCLOSE_EXIT, opacity: { duration: DISCLOSE_EXIT.duration, ease: "easeIn" } },
              }}
              transition={reduceMotion ? { duration: 0 } : RAIL_OPEN}
              onAnimationStart={() => {
                if (bodyRef.current) bodyRef.current.style.overflow = "hidden"
              }}
              onAnimationComplete={(definition) => {
                if (finishedOpening(definition) && bodyRef.current) bodyRef.current.style.overflow = "visible"
              }}
              className="overflow-hidden"
            >
              <div className="min-w-0 space-y-2 pt-1 pb-1.5">
                {/* The line a narrow panel had no room for in the head. */}
                {caption && <p className="text-xs leading-5 text-muted-foreground @panel-sm:hidden">{caption}</p>}
                <SubagentBody group={group} stepThread={stepThread} showTimestamps={showTimestamps} />
              </div>
            </m.div>
          )}
        </AnimatePresence>
      </div>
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
    <div className="space-y-2">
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
   of React mounting before its capsule's first frame. So a full rail mounts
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
    () => (active && rows.length ? streamingRowIds(rows, rowTailId(rows[rows.length - 1]), view.groupNotes) : EMPTY_ROWS),
    [rows, active, view.groupNotes]
  )
  const railSlot = useRailSlots([...rows.map((row) => row.id), ...(active ? ["working"] : [])], true, hidden > 0)
  return (
    <div className={RUN_RAIL_CLASS}>
      {hidden > 0 && onEarlier && (
        <div className={RAIL_THROUGH}>
          <EarlierSteps count={hidden} onClick={onEarlier} />
        </div>
      )}
      {rows.map((row, i) => (
        <div
          key={row.id}
          style={railSlot(row.id)}
          data-revived={!limit && i >= fill.filledFrom && i < fill.filledTo ? "" : undefined}
          className={cn(RAIL_ELBOW, railPlain(row.kind, row.kind === "thought" && view.thoughtStep), (i < rows.length - 1 || active || filling) && RAIL_TAIL)}
        >
          {/* The entrance on an inner box, so the rail does not slide with it. */}
          <div className="harness-item-in">
            <RowView
              row={row}
              showTimestamps={showTimestamps}
              streaming={liveRows.has(row.id)}
            />
          </div>
        </div>
      ))}
      {/* The subagent's own working line, at the foot of its rail: the thread's
          indicator under the composer says the *turn* is running, which is
          true whether or not this worker is — and between two of its steps,
          or before its first, its rail would otherwise just stop. */}
      {active && !filling && (
        <div
          aria-label="Subagent working"
          style={railSlot("working")}
          className={cn("flex items-center gap-2 py-0.5 text-sm leading-6 text-primary", RAIL_ELBOW)}
        >
          {/* The steps' mark slot, so the Logo stands in their mark column. */}
          <span className="flex h-6 w-5 shrink-0 items-center justify-center">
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
          <Message align="end" className="flex-col items-end gap-1 py-2 data-[align=end]:flex-col">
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
          <Message className="flex-col items-start gap-1 py-2">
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
        <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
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
      if (view.thoughtStep) {
        return (
          <StepRow
            dir={dominantTextDir(reasoning)}
            status={streaming ? "in_progress" : null}
            icon={BrainIcon}
            iconAccent={KIND_COLORS.think}
            iconChip={KIND_CHIPS.think}
            toolLayout={view.toolLayout}
            toolVariant={view.toolVariant}
            mono={false}
            target={durationLabel ?? "Thinking"}
            /* Open for exactly as long as the thought streams: a live view you
               watch, not a block left standing in the transcript. "Show
               thinking" arms it: off, the row stays on its title line. */
            autoOpen={view.showThinking && streaming}
            openSetting={view.showThinking}
            persistKey={item.id}
            metric={[tokens || calls ? <StepTokens usage={tokens} calls={calls} itemId={item.id} /> : null]}
            detail={
              <div className="thought-surface">
                <ThoughtLabel />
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
    case "voice":
      return <VoiceStep item={item} showTimestamp={showTimestamps} />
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
  return (
    <div className="mb-1 text-xs font-medium text-muted-foreground">
      {label ?? "Thinking"}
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
  return (
    <div
      ref={(el) => {
        if (scrollerRef) scrollerRef.current = el
        follow.viewportRef(el)
      }}
      className={cn(!full && THOUGHT_MAX_H, open && !full && "overflow-y-auto overscroll-contain pr-1")}
    >
      <div ref={follow.contentRef}>
        <div
          ref={(el) => {
            if (proseRef) proseRef.current = el
          }}
        >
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
      const line = Number.parseFloat(window.getComputedStyle(prose).lineHeight)
      const content = prose.getBoundingClientRect().height
      /* Three line boxes of the prose's own type — but never more than it has,
         or a one-line thought folded would leave two blank lines under it. */
      setFolded(Number.isFinite(line) && line > 0 ? Math.min(line * 3, content) : content)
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
  const glide = toggled && !reduceMotion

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
    if (glide) glideRef.current = animate(clip, { height: target }, { duration: 0.26, ease: [0.22, 1, 0.36, 1] })
    else clip.style.height = `${target}px`
  }, [target, glide])
  React.useEffect(() => () => glideRef.current?.stop(), [])

  return (
    <div className="thought-surface">
      <ThoughtLabel label={label} />
      <div
        ref={clipRef}
        /* `thought-fold` fades the third line the way the old clamp did; the
           clip is what cuts it, so the prose itself is never clamped and the
           same nodes serve both states. */
        className={cn("overflow-hidden", !open && "thought-fold")}
      >
        <ThoughtReading
          text={text}
          streaming={streaming && open}
          open={open}
          scrollerRef={scrollerRef}
          proseRef={proseRef}
        />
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

const ToolStep = React.memo(function ToolStep({
  item,
  showTimestamp,
}: {
  item: ToolItem;
  showTimestamp?: boolean;
}) {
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
      iconChip={mark.chip}
      toolLayout={view.toolLayout}
      toolVariant={view.toolVariant}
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
        showTimestamp ? <Timestamp at={item.at} compact /> : null,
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
