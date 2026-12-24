/* ── The transcript surface ── the scroller and its autoscroll pin, the
   turn rail, the row footers, the
   approval / question / held-turn cards, the docked composer and the rewind
   dialog. The parts that are not the surface live beside it and are imported
   one way, from here: `turn-footers.ts` (the per-turn derivations),
   `thread-keys.ts` (Escape and the digits), `starting-line.tsx` (the
   connection wait) and `welcome.tsx` (the empty state the landing console
   shares). `thread-view.tsx` above is the barrel that keeps `ThreadView` and
   `ThreadWelcome` at the path every caller already spells. */
import type { RequestFrom, TurnGeneration } from "@daedalus/protocol"
import { ScrollToEnd } from "@/components/thread-view/scroll-to-end"
import * as React from "react"
import type * as acp from "@daedalus/acp"
import { ArrowUpRightIcon } from "lucide-react"
import { ComposerQueue } from "@/components/composer-queue"
import { useAttachmentDelivery, wentInline } from "@/components/composer-attachments"
import {
  MessageScroller,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"
import { TranscriptContent } from "@/components/thread-view/transcript-content"
import type { Actions } from "@/lib/actions"
import { KEYBOARD_CENTER_FLOW, KEYBOARD_LIFT, KEYBOARD_LIFT_FOCUSED } from "@/lib/keyboard-inset"
import { handedFrom, handOver, takeOver } from "@/lib/thread/handover"
import { holdOf } from "@/lib/thread/hold"
import { endGlide, glide, arrivesIn, growFromMark, HEIGHT_ANIMATION_ID, useRegroupTravel } from "@/lib/morph"
import { isOpening } from "@/lib/thread/phase"
import { currentThreadId, navigateTo, threadPath } from "@/lib/router"
import { openInNewTab } from "@/lib/workspace/open-threads"
import {
  composerThreadOf,
  hasEarlier,
  sameComposerThread,
  threadIsEmpty,
  useDispatch,
  useSessionMeta,
  useThread,
  useThreadSelect,
  workLive,
  type PendingPermission,
  type ThreadItem,
  type ToolItem,
} from "@/lib/store"
import { FilePreviewContext, type FilePreviewValue } from "@/lib/file-preview"
import { DockContext, useIsFrontPanel } from "@/components/workspace/dock-context"
import { useProfiles, useAllProjects } from "@/lib/queries/catalog"
import { useFeature, useProjectScripts } from "@/lib/queries"
import { useThreadPlan } from "@/lib/queries/plan"
import { planAlreadyShown } from "@/lib/tools"
import type { AskLaunch } from "@/components/suggestion-ask"
import { DEFAULT_SUGGEST_KINDS, type SuggestGroup } from "@/lib/suggestions"
import { HOME_PROJECT_ID } from "@/lib/workspace/panels"
import { Link, useLocation } from "react-router"
import { thoughtsGroup, useLayoutOptions, LayoutOptionsContext } from "@/lib/layout-options"
import { useArrivalQueue } from "@/hooks/use-arrival-queue"
import { useFollowStream } from "@/hooks/use-follow-stream"
import { cn, stagger } from "@/lib/utils"
import { burstMs } from "@/lib/tool-batches"
import { readPast } from "@/lib/thread/earlier"
import { ThreadIdContext } from "@/lib/thread-id-context"
import { OpenuiActionsContext } from "@/lib/openui/actions"
import { BackgroundCommandContext } from "@/components/thread-items/background-command"
import { StepTokensProvider, createStepTokensStore } from "@/components/token-usage"
import { TurnFooter } from "@/components/thread-view/turn-footer"
import { InlineElicitation } from "@/components/elicitation-form"
import { InlineApproval, InlinePermissionGroup, isPlanPermission } from "@/components/tool-approval"
import { InlineHeldTurn } from "@/components/held-turn"
import { ThreadStatus } from "@/components/thread-view/thread-status"
import { PendingSettings } from "@/components/thread-view/pending-settings"
import { useThreadStatusLine } from "@/lib/thread/status"
import { RowView, RunDock } from "@/components/thread-items/rows"
import { BoardPlanStep } from "@/components/thread-cards"
import { RunDockContext } from "@/components/workflow-run"
import { ShellDock } from "@/components/thread-view/shell-dock"
import type { TurnSources } from "@/lib/sources"
import { buildRows, rowTailId, separatorAfterRun, shareRows, streamingRowIds, tailShape, type Row, type WorkflowGroup } from "@/lib/transcript-rows"
import { Composer, type ComposerHandle } from "@/components/composer/composer"
import { ScreenRunEffect, effectOnScreen } from "@/components/composer/run-effect"
import { ThreadRail } from "@/components/thread-rail"
import { RewindDialog, type RewindScope } from "@/components/rewind-dialog"
import { useAgents } from "@/lib/queries/catalog"
import {
  useStepCalls,
  useStepTurnUsage,
  useTurnCalls,
  withTurnDuration,
  withTurnToolDuration,
  withTurnGeneration,
  withTurnSources,
  withTurnSuggestions,
  withTurnChanges,
  withTurnUsage,
} from "@/components/thread-view/turn-footers"
import { useShortcut } from "@/hooks/use-hotkey"
import {
  InspectorContext,
  ThreadJumpContext,
  inspectorPrefs,
  setInspectorPref,
  type InspectorTab,
} from "@/lib/inspector"
import { useServer } from "@/lib/server-context"

import { sessionChanges } from "@/lib/workspace/git-api"
import { useThreadKeys } from "@/components/thread-view/thread-keys"
import { useWaitShown } from "@/components/thread-view/starting-line"
import { ThreadSkeleton } from "@/components/thread-view/skeleton"
import { ThreadWelcome } from "@/components/thread-view/welcome"
import { EarlierRow } from "@/components/thread-view/earlier"
import { LandingConsoleContext } from "@/components/landing/landing-console"
import { ThreadInspector } from "@/components/thread-view/thread-inspector"
import { QuoteSelection } from "@/components/thread-view/quote-selection"
import { PullToRefresh } from "@/components/pull-to-refresh"
import { AsideWindow, type AsideAt } from "@/components/thread-view/aside-window"
import { useAsideHighlights } from "@/components/thread-view/aside-highlights"
import {
  Dormant,
  DormancyProvider,
  JumpPrepProvider,
  useDormancyRoot,
  useTranscriptJump,
} from "@/components/thread-view/dormant"
import { RowMemoryContext, clearSettled, type RowMemory } from "@/lib/row-open"
import type { ThreadCall } from "@/lib/trace"

/** How wide the *panel* must be for the inspector to dock beside the
    transcript (`--container-panel-lg`, 64rem); below it the column is a sheet. */
const INSPECTOR_WIDE = 1024
/** What the transcript keeps when the inspector is dragged wider. */
const INSPECTOR_TRANSCRIPT_MIN = 480
/* Dormancy (`dormant.tsx`) starts past this many rows — a thread shorter than
   it costs little enough mounted whole, and keeps find-in-page over all of it
   — and never reaches the newest `DORMANT_KEEP_TURNS` turns, which hold the
   live tail and everything a reply is read against — nor, inside those, the
   newest `DORMANT_KEEP_ROWS` rows. The row floor is what lets a long turn sleep
   at all: an agent session is often one message and 500 steps, which the turn
   rule alone kept whole (8-10k nodes per open thread, measured). */
const DORMANT_MIN_ROWS = 120
const DORMANT_KEEP_TURNS = 2
const DORMANT_KEEP_ROWS = 40
/* One empty list, so a thread with no scripts does not hand `definedCommands`
   — and the suggestion cache keyed on it — a new map every render. */
const NO_SCRIPTS: readonly never[] = []
/* The same, for the rows a closed turn is still writing: none. Kept at one
   identity so the memo below does not hand every row a new set per render. */
const EMPTY_ROWS: ReadonlySet<string> = new Set()
const NO_RUNS: WorkflowGroup[] = []
/** As many runs as the composer carries at once: the newest. */
const DOCK_MAX = 3

/**
 * The workflow runs that are past the turn that launched them: every one in
 * the transcript (a fold's included) above the turn still open, newest last.
 * Whether one of them is still *going* is the run's own to say (its card reads
 * the run) — this only says whose turn is over.
 */
function runsPastTheirTurn(rows: Row[], turnActive: boolean): WorkflowGroup[] {
  let end = rows.length
  if (turnActive) {
    /* The open turn starts at its first user row; a message steered into it
       is a later row of the same turn. */
    let at = rows.length - 1
    while (at >= 0 && rows[at].kind !== "user") at--
    const last = at >= 0 ? rows[at] : null
    const turn = last?.kind === "user" ? last.turnId : undefined
    if (turn) for (let i = at - 1; i >= 0; i--) {
      const row = rows[i]
      if (row.kind === "user" && row.turnId === turn) at = i
    }
    end = Math.max(0, at)
  }
  const found: WorkflowGroup[] = []
  const walk = (list: Row[], until: number) => {
    for (let i = 0; i < until; i++) {
      const row = list[i]
      if (row.kind === "workflow-group") found.push(row)
      else if (row.kind === "work-fold") walk(row.rows, row.rows.length)
    }
  }
  walk(rows, end)
  return found.length > DOCK_MAX ? found.slice(-DOCK_MAX) : found
}

/** Whether an item is drawn inside this row — the row itself, or a group any
    level down (a subagent, tool group, workflow, or batch). */
function rowContains(row: Row, id: string): boolean {
  if (row.id === id) return true
  if (row.kind === "work-fold") return row.rows.some((child) => rowContains(child, id))
  if (row.kind === "subagent-group")
    return row.launch?.id === id || row.children.some((child) => rowContains(child, id))
  if (row.kind === "tool-group")
    return row.items.some((item) => item.id === id) || row.children.some((child) => rowContains(child, id))
  if (row.kind === "workflow-group" || row.kind === "subagent-batch")
    return row.steps.some((step) => rowContains(step, id))
  if (row.kind === "run") return row.items.some((item) => item.id === id)
  if (row.kind === "script") return row.children.some((child) => rowContains(child, id))
  return false
}

type RowHandlers = {
  resume: () => void
  rewind: () => void
  fork: () => void
  retry: () => void
  retryAsPaths: () => void
  dismiss: () => void
}

/** The transcript's newest row and every item at its foot are laid out
    whatever the scroll position. `MessageScrollerItem` skips an off-screen
    item (`content-visibility: auto`) and stands it as a 10rem placeholder until
    it has been rendered once - and an item mounting at the tail is off screen
    for the frame before the follow scroll reaches it. So every arrival was
    drawn 160px tall and collapsed to its real height a frame later: a sent
    message's row and its "Sending" line together dropped ~200px under the
    flight landing on them, and each new call at the tail snapped the same way.
    Only these few items opt out; history keeps skipping layout. */
const AT_TAIL = "[content-visibility:visible]"

/** A row's entrance, decided once, when it mounts. Toggling the class on a
    mounted row would start the animation there and then, so a thread that
    finished replaying would rise in whole a second time. */
export function Entrance({
  animate,
  place,
  step = false,
  fade = false,
  children,
}: {
  animate: boolean
  /** Fade in where it stands rather than rising: for a row something lands
      on (a morph's ghost), which must not move under it. */
  fade?: boolean
  /** Arrive as a step, taking the newest-row wash (`harness-row-arrive`). For
      work rows only: a user message lands through its own morph, and the
      answer grows as it streams. */
  step?: boolean
  /** The item this row IS, when it is one item and not a group of them: where
      the regroup travel finds it (`useRegroupTravel`, lib/morph.ts). */
  place?: string
  children: React.ReactNode
}) {
  const [on] = React.useState(animate)
  const ref = React.useRef<HTMLDivElement>(null)
  /* A step arriving opens out of its own mark (`growFromMark`): clipped to the
     glyph node and grown to its full line or card, with the layout height
     playing on the same clock. The wash still marks it as the newest row; the
     generic rise is left to messages and notices, whose text has no mark to
     open from. Read once, at mount. */
  const [opens] = React.useState(animate && !fade && step)
  React.useLayoutEffect(() => {
    if (opens) growFromMark(ref.current)
  }, [opens])
  return (
    <div
      ref={ref}
      data-place={place}
      className={
        on
          ? fade
            ? "harness-fade-in"
            : opens
              ? "harness-row-arrive"
              : cn("harness-item-in", step && "harness-row-arrive")
          : undefined
      }
      style={on ? stagger(0) : undefined}
    >
      {children}
    </div>
  )
}

type TranscriptRowProps = React.ComponentProps<typeof RowView> &
  React.ComponentProps<typeof TurnFooter> & {
    /** The transcript's last row, which opts out of `content-visibility`. */
    tail: boolean
    /** May go dormant (`Dormant`'s `eligible`). */
    eligible: boolean
    /** Read once, at mount (`Dormant`). */
    asleepAtMount: boolean
    /** Stands here for a row not loaded yet (lib/store/part.ts). */
    borrowed: boolean
    divider: boolean
    /** Read once, at mount (`Entrance`). */
    animate: boolean
  }

/* Props a row reads only when it mounts. They move under rows already on screen
   — the first fill ending flips `asleepAtMount` on every row at once — and
   letting that count as a change re-rendered the whole transcript for nothing. */
const MOUNT_ONLY = new Set<string>(["animate", "asleepAtMount"])

function sameRowProps(a: TranscriptRowProps, b: TranscriptRowProps): boolean {
  for (const key in b) {
    if (MOUNT_ONLY.has(key)) continue
    if (!Object.is(a[key as keyof TranscriptRowProps], b[key as keyof TranscriptRowProps])) return false
  }
  for (const key in a) if (!(key in b)) return false
  return true
}

/**
 * One row of the transcript: its scroller item, dormancy box, divider, entrance,
 * the row itself and its turn footer. Memoized as a whole because the
 * transcript re-renders on every streamed chunk, and the wrappers here were
 * not — `RowView` and `TurnFooter` skipped, but every row's
 * `MessageScrollerItem`, `Dormant` and `Entrance` rendered again: four
 * components per row per chunk, ~1,800 renders a chunk on a 460-row thread.
 * Every prop is a primitive or an identity the view already keeps stable
 * (`handlersFor`, the footer lookups `TurnFooter`'s own memo relies on).
 */
const TranscriptRow = React.memo(function TranscriptRow({
  tail,
  eligible,
  asleepAtMount,
  borrowed,
  divider,
  animate,
  sources,
  usage,
  durationMs,
  toolDurationMs,
  generation,
  calls,
  suggestions,
  forkTurnId,
  onPick,
  onForkSend,
  onAsk,
  askProfiles,
  ...rowView
}: TranscriptRowProps) {
  const { row } = rowView
  return (
    /* ponytail: no scrollAnchor. Anchoring the user's message to
        the top of the viewport meant sending scrolled the whole
        transcript up and left a blank screen until the agent
        produced enough output to fill it back in. Autoscroll alone
        keeps the newest content in view without the jump. */
    /* Off-screen rows skip layout through `MessageScrollerItem`'s
        own `content-visibility: auto`, streaming or not. It used to
        be toggled per row on turn start/end (`data-settled`), which
        restyled every row of the thread at the moment of Send —
        and the primitive's class had it on all along anyway.
        `contain-intrinsic-size: auto` remembers each row's last
        real height, and only the on-screen tail grows, so the
        autoscroll target does not drift. */
    /* `-mx-2 px-2`: `content-visibility: auto` is paint
        containment, which clips to the item's box — and step rows
        hang their hover ground 4px past it on both sides, while a
        parallel group's wash hangs 8px past. The room is the widest
        bleed, not the usual one: at 4px the wash's own ring survived
        on the top and bottom edges only, so a batch read as a box
        sliced off at the sides. `-my-1 py-1` is the same bargain
        vertically: a group frame fills its row's full height, so
        its outset ring (and a focus ring) was cut off top and
        bottom. Net zero, so the transcript's spacing is unchanged.

        The vertical air a row sits in is its own (`--transcript-air`,
        paid by the message, the notice and the working line alike) and
        not this wrapper's: `py-1` here is the bleed's room, cancelled
        by `-my-1`, and reading it as the rhythm is what let two rows of
        one kind sit a different distance apart than two of another. */
    <MessageScrollerItem messageId={row.id} data-unanchored={borrowed ? "" : undefined} className={cn("-mx-2 -my-1 px-2 py-1", tail && AT_TAIL)}>
      {/* Everything the row draws sits in one box that can go
          dormant once the row is settled history — see dormant.tsx.
          The item itself stays, in flow, at its height. */}
      <Dormant eligible={eligible} asleepAtMount={asleepAtMount}>
        {/* No `first:hidden`: the divider is always its item's first
            child, so that hid every one. `firstUserIndex` already
            skips the first turn. */}
        {divider && <div aria-hidden className="my-2 h-px bg-border" />}
        {/* The entrance wrapper (index.css): one per row, so the
            divider and the Sources strip sit beside it — each mounts
            at its own moment and rises in on its own.

            The `stagger` numbers below are this row's footer read top
            to bottom, and they are hand-written because that is what
            they are: five fixed slots, not a list. They cost nothing
            in the case they mostly run in — the answer mounts alone,
            long before the turn ends, so its 0 is the only one asked
            for. They earn themselves at the two moments the footer
            arrives *together*: the end of a turn, when sources, the
            token figure, the changes chip and the follow-ups all
            resolve on one frame, and a replay, where the whole row is
            one mount. Both used to land as a single block. */}
        <Entrance
          animate={animate}
          /* The user's message is landed by the composer's flight
             (`SentBubble`): a wrapper that also rose would move the
             target under the ghost landing on it. */
          fade={row.kind === "user"}
          place={row.kind === "tool" || row.kind === "thought" || row.kind === "agent" ? row.id : undefined}
          step={arrivesIn(row.kind)}
        >
          <RowView {...rowView} />
        </Entrance>
        <TurnFooter
          sources={sources}
          usage={usage}
          durationMs={durationMs}
          toolDurationMs={toolDurationMs}
          generation={generation}
          calls={calls}
          suggestions={suggestions}
          forkTurnId={forkTurnId}
          onPick={onPick}
          onForkSend={onForkSend}
          onAsk={onAsk}
          askProfiles={askProfiles}
        />
      </Dormant>
    </MessageScrollerItem>
  )
}, sameRowProps)

/* ── The board plan, at the tail of a transcript that does not show it ──
   The plan lives on the board (a task card), and the transcript only draws the
   plan calls that touched it. A thread that was restarted, rewound, replayed
   from a journal older than its plan, or whose plan a person edited in the detail
   panel would otherwise show none at all — its work continuing with no visible
   plan. A memo of its own, so the plan arriving (a query) re-renders this row and
   nothing above it. */
function BoardPlanTail({ sessionId, items, hasRows }: { sessionId: string; items: readonly ThreadItem[]; hasRows: boolean }) {
  const { plan } = useThreadPlan(sessionId, hasRows)
  if (!plan || !plan.task || plan.todos.length === 0) return null
  /* Already on screen: the newest plan answer carries this rev, or an ACP plan
     holds the same list. Then the board has nothing the transcript does not. */
  if (planAlreadyShown(items, { rev: plan.rev, todos: plan.todos })) return null
  return (
    <MessageScrollerItem messageId="board-plan" className={AT_TAIL}>
      <BoardPlanStep plan={plan} />
    </MessageScrollerItem>
  )
}

/** A transcript, addressed by the pair that names it. The panel above hands
    the key down (see workspace/chat-panel): every store read, every action and
    every device-local draft below is keyed by it, because a bare session id is
    unique only on the server that minted it. */
/** Over a card a child thread is blocked on (an ask, a workflow step): whose
    question it is, and the way into that thread. The answer goes back to the
    child — the server routes it by the request's id. */
function AskedBy({ from }: { from: RequestFrom }) {
  return (
    <p className="mb-1 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <span className="truncate">
        Asked by <span className="font-medium text-foreground">{from.title}</span>
      </span>
      <Link
        to={threadPath(from.sessionId)}
        className="inline-flex shrink-0 items-center gap-1 hover:text-foreground"
      >
        Open thread <ArrowUpRightIcon className="size-3" />
      </Link>
    </p>
  )
}

type PermissionCard =
  | { kind: "single"; permission: PendingPermission; index: number }
  | { kind: "group"; key: string; permissions: PendingPermission[]; index: number }

/** The transcript's permission cards: plans one each, everything else folded
    into a single group at the first one's place once there are two. */
function groupPermissions(
  permissions: PendingPermission[],
  itemFor: (permission: PendingPermission) => ToolItem | undefined
): PermissionCard[] {
  const plain = permissions.filter((p) => !isPlanPermission(p, itemFor(p)))
  const grouped = plain.length > 1
  const cards: PermissionCard[] = []
  permissions.forEach((permission, index) => {
    if (grouped && plain.includes(permission)) {
      if (plain[0] === permission) {
        cards.push({ kind: "group", key: "group", permissions: plain, index })
      }
      return
    }
    cards.push({ kind: "single", permission, index })
  })
  return cards
}

export function ThreadView({
  sessionId,
  actions,
  docked = false,
  pinComposer = false,
}: {
  sessionId: string
  actions: Actions
  /** The transcript panel of a thread dock (`workspace/thread-dock.tsx`): the
      readings are panels beside it there, so this view draws no inspector of
      its own and answers "Open in inspector" with the dock's door. */
  docked?: boolean
  /** Keep the composer at the bottom even while the thread is empty, with no
      welcome over it — the aside window (`aside-window.tsx`). */
  pinComposer?: boolean
}) {
  /* Narrow subscriptions, not the wide hook: the dock keeps every opened
     transcript mounted, and on `useStore()` a streamed token in ANY thread
     re-rendered every one of them and re-ran the derivations below. These two
     re-render exactly when this thread's own objects are replaced. */
  const dispatch = useDispatch()
  const thread = useThread(sessionId)
  /* What the inspector draws, and the readings below that are only the
     composer's and the inspector's. It takes the whole thread, so on the urgent
     value it re-rendered with the transcript on every streamed token. Deferred,
     React renders it at low priority and drops the frames a newer token has
     already replaced. */
  const lazyThread = React.useDeferredValue(thread)
  /* The composer's own view (`composerThreadOf`): the thread's settings and
     state without the transcript, the same object while none of them moved, so
     a streamed chunk does not render the box or its controls at all. The
     readings that need the items select their own. Deferred like the rest. */
  const composerThread = React.useDeferredValue(
    useThreadSelect(sessionId, composerThreadOf, sameComposerThread)
  )
  const hold = holdOf(thread)
  /* Parked permissions: two or more ordinary asks are one card (a row per
     call, the batch answerable from its foot); a plan is a document and keeps
     its own card, drawn in arrival order beside the group. */
  const toolItemFor = (pending: (typeof thread.permissions)[number]) =>
    thread.items.find(
      (i): i is ToolItem => i.kind === "tool" && i.id === pending.request.toolCall.toolCallId
    )
  const permissionCards = groupPermissions(thread.permissions, toolItemFor)
  /* Rows animate in only once the view is up and the thread is live: a replay,
     or a thread opened with its transcript already in the store, mounts every
     row on one frame, and 480ms of every row rising together is lag, not news. */
  const mounted = React.useRef(false)
  React.useEffect(() => {
    mounted.current = true
  }, [])
  const animateEntrance = mounted.current && !isOpening(thread.phase)
  /* Whether the connection's own wait is on screen — read by the two rows at
     the foot of the transcript that trade places with it. */
  const waitShown = useWaitShown(thread.phase)
  /* The connection's own answer, if it has one: a reconnecting, parked, failed,
     trashed or archive-only thread. It is the card at the head of the tail, and
     it *suppresses* the wait below — `reconnecting` is the one phase both would
     speak to, and saying it twice on one screen is the bug this gate closes. */
  const status = useThreadStatusLine(sessionId, waitShown)
  /* An interrupt is resumable only while it is the last thing that happened:
     the turn is over, the agent is still there, and nothing has been said
     since. Anything older is history, and history does not get a button. */
  /* Deferred, and this is the *only* place it is: a view option is read through
     `LayoutOptionsContext` by every row, tool pane and diff below, and a context
     value change punches straight through every `React.memo` on the way down —
     the same thing the `stepTokens` note further down guards against. With no
     virtualization, one flipped switch is a synchronous re-render of every row
     in the thread, so the click that flipped it waited for the whole transcript
     before the switch itself moved.

     `useDeferredValue` splits that in two: the dialog reads the store directly
     (`layout-settings.tsx`), so its switch is still instant, and the
     transcript re-renders at low priority a frame behind. Nothing here is
     time-critical enough to notice the frame — `autoScroll` included.

     Not `startTransition` at the write: `useLayoutOptions` is a
     `useSyncExternalStore`, and an external store's update is always urgent.
     Deferring the value is the only side of this that works. */
  const options = React.useDeferredValue(useLayoutOptions())
  const follow = useFollowStream(options.autoScroll, thread.turnActive && !options.calmMotion)
  const dormancy = useDormancyRoot(follow.viewport)
  const jumpPrep = React.useMemo(
    () => ({ release: follow.release, hold: follow.hold, settle: follow.settle, glide: follow.glide, placed: follow.placed, wake: dormancy?.wake }),
    [follow.release, follow.hold, follow.settle, follow.glide, follow.placed, dormancy]
  )
  /* The reader's open/closed answers for rows that went dormant — this view's,
     not the thread's (`lib/row-open`). */
  const [rowMemory] = React.useState<RowMemory>(() => new Map())
  /* Every option a row's `openSetting` is built from: when one moves, a
     mounted row resets itself, and a dormant one would come back holding an
     answer given under the old value — even once the option is flipped back. */
  const openSettings = `${options.showToolDetails}:${options.expandEdits}:${options.showThinking}`
  React.useEffect(() => clearSettled(rowMemory), [openSettings, rowMemory])
  /* Memoised separately: `.filter` would hand `rows` a fresh array every render
     even when nothing changed, and `rows`' memo depends on it. Two stable layers
     (items → visible → rows) is what lets a streaming update — which mutates one
     item in place via the reducer's new-array-of-old-refs — leave every unchanged
     row's identity alone so the memo below actually skips them. */
  /* Nothing is filtered out: a plan is drawn here, in the flow, at the point in
     the conversation where the agent wrote it — like every other thing it did.
     It used to be lifted onto the composer shelf, which cost more than it
     bought: the shelf could only draw the checklist variant, so `plan_update`'s
     markdown and file plans were rendered in neither place, and a plan lifted
     out of the flow loses the one thing the flow says about it — when, and
     after what, the agent decided on it. It still updates in place, since the
     reducer replaces the item it already holds.

     `answersOnly` is not one of these filters: it folds the work rather than
     dropping it (`foldWork`, the last pass in `buildRows`), so every item is
     still here and a turn's footer still has the steps to read from. What is
     filtered is only what is never drawn at all. Identity-stable, since
     `filter` preserves the item objects the reducer hands back. */
  const visible = React.useMemo(
    () =>
      thread.items.filter(
        (item) =>
          !(item.kind === "error" && item.transient) &&
          /* The message this part of the thread answers, sent before it began: known
             so that the turn is, and drawn once its page is here. */
          !(item.kind === "user" && item.borrowed) &&
          (options.showShellCommands || item.kind !== "shell") &&
          (options.showConfigNotices || item.kind !== "notice" || item.config !== true)
      ),
    [thread.items, options.showShellCommands, options.showConfigNotices]
  )
  /* Calls that land together in a live turn are let in a beat apart, so each
     row gets its own entrance (`lib/arrival-queue.ts`); history, calm and
     reduced motion get them all at once. Queued here, on the flat items, so a
     call joining a group regroups as it is let in. */
  const arrived = useArrivalQueue(visible, thread.turnActive, options.calmMotion, sessionId)
  /* Nesting folds a subagent's work under its step; grouping folds a *run*
     of steps into one row; `answersOnly` folds the work between the answers
     into one expandable line. All are computed here, not in the reducer: they
     are ways of looking at the transcript, not changes to it, and toggling the
     option must not touch a single item. See lib/transcript-rows. */
  /* Shared against the last build (`shareRows`): every group `buildRows`
     forms is a new object per call, and without this each subagent, workflow,
     run and fold re-rendered on every streamed token. The ref is written in
     render, which is safe because what it holds is always equal to the build. */
  const prevRows = React.useRef<Row[]>([])
  /* A subagent row reads as working while a turn is open OR while an ask or
     workflow run it launched is still going after the turn ended. */
  const working = workLive(thread)
  const rows = React.useMemo(
    () =>
      (prevRows.current = shareRows(
        prevRows.current,
        buildRows(
          arrived,
          options.groupTools,
          working,
          options.groupShellCommands,
          !options.expandEdits,
          options.answersOnly,
          options.parallelGroups ? burstMs(options.batchBurst) : undefined,
          options.groupNotes,
          thoughtsGroup(options),
          options.groupSimilar
        )
      )),
    [
      options.answersOnly,
      options.groupSimilar,
      options.batchBurst,
      options.expandEdits,
      options.groupNotes,
      options.thoughtStep,
      options.groupTools,
      options.groupShellCommands,
      options.parallelGroups,
      arrived,
      working,
    ]
  )
  /* Where a Sources strip goes: after the item that ends each finished turn.
     Keyed by that item's id so the lookup below is one map hit per row, and
     a grouped run — whose last step may be the item — is checked by its tail. */
  const sourcesAfter = React.useMemo(
    () =>
      withTurnSources(thread.items, thread.turnActive, options.showConfigNotices),
    [thread.items, thread.turnActive, options.showConfigNotices]
  )
  const sourcesFor = (row: Row): TurnSources | undefined => sourcesAfter.get(rowTailId(row))
  /* What the turn cost, in the same slot the sources sit in — the two are the
     turn's footer, and a reader looking for either looks in one place. */
  const usageAfter = React.useMemo(
    () =>
      withTurnUsage(thread.items, thread.turnActive, thread.turnUsage, options.showConfigNotices),
    [thread.items, thread.turnActive, thread.turnUsage, options.showConfigNotices]
  )
  const usageFor = (row: Row): acp.Usage | undefined => usageAfter.get(rowTailId(row))
  const durationAfter = React.useMemo(
    () =>
      withTurnDuration(thread.items, thread.turnActive, thread.turnDuration, options.showConfigNotices),
    [thread.items, thread.turnActive, thread.turnDuration, options.showConfigNotices]
  )
  const durationFor = (row: Row): number | undefined => durationAfter.get(rowTailId(row))
  const toolDurationAfter = React.useMemo(
    () =>
      withTurnToolDuration(thread.items, thread.turnActive, thread.turnToolDuration, options.showConfigNotices),
    [thread.items, thread.turnActive, thread.turnToolDuration, options.showConfigNotices]
  )
  const toolDurationFor = (row: Row): number | undefined => toolDurationAfter.get(rowTailId(row))
  const generationAfter = React.useMemo(
    () =>
      withTurnGeneration(thread.items, thread.turnActive, thread.turnGeneration, options.showConfigNotices),
    [thread.items, thread.turnActive, thread.turnGeneration, options.showConfigNotices]
  )
  const generationFor = (row: Row): TurnGeneration | undefined => generationAfter.get(rowTailId(row))
  const callsAfter = useTurnCalls(thread.items, thread.turnActive, thread.calls, options.showConfigNotices)
  const callsFor = (row: Row): ThreadCall[] | undefined => callsAfter.get(rowTailId(row))
  /* What each finished turn wrote, gated on the transcript (`withTurnChanges`
     — git measures a window, not an author). The newest gated turn is the
     reading the composer's `ChangesIndicator` and the inspector's Changes tab
     both draw; it stays put when the next turn only reads, because the
     question is "what has this thread done to the worktree". */
  const changesAfter = React.useMemo(
    () =>
      withTurnChanges(
        lazyThread.items,
        lazyThread.turnActive,
        lazyThread.turnChanges,
        options.showConfigNotices
      ),
    // Read only by the composer and the inspector, so it follows their value.
    [lazyThread.items, lazyThread.turnActive, lazyThread.turnChanges, options.showConfigNotices]
  )
  const latestChanges = React.useMemo(() => [...changesAfter.values()].at(-1), [changesAfter])
  /* The per-turn rows are the server's and live-only on the socket, so a
     transcript opened cold seeds them once here. Failure is silence: the
     reading is ambient, and a thread with no project has nothing to read. */
  const server = useServer()
  React.useEffect(() => {
    const controller = new AbortController()
    sessionChanges(server, sessionId, controller.signal)
      .then(({ turns }) => dispatch({ type: "turn-changes-all", id: sessionId, turns }))
      .catch(() => {})
    return () => controller.abort()
  }, [server, sessionId, dispatch])
  /* Held at one identity until a figure actually moves — see `useStepTurnUsage`.
     The raw walk returns a fresh object per token, and this is half of a
     *context* value, which no `React.memo` below it can absorb. */
  const stepTurnAfter = useStepTurnUsage(thread.items, thread.turnUsage)
  /* The other half is `thread.stepUsage`, which the reducer only replaces when
     a `usage_update` really marks a new step (`markStepUsage`) — so both inputs
     are stable between chunks and the transcript's memo boundaries hold. An
     object literal here is what made all five of them ornamental. */
  /* And even a stable value was one transcript-wide re-render per model step,
     because a context value change reaches every reader through every memo:
     the provider holds a store for the view's life instead, published after
     each commit, and a row re-renders only when its own entry moves. */
  /* The model call records drawn on each row — the step's own split, cache and
     timing for a runtime whose `usage_update` carries one undivided number. */
  const stepCalls = useStepCalls(thread.items, thread.calls)
  const [stepTokens] = React.useState(createStepTokensStore)
  stepTokens.prime({ step: thread.stepUsage, turn: stepTurnAfter, calls: stepCalls })
  React.useLayoutEffect(() => stepTokens.publish(), [stepTokens, thread.stepUsage, stepTurnAfter, stepCalls])
  /* Hoisted out of the map below: `findIndex` inside `rows.map` was O(n²) per
     render, re-scanned on every streamed token. */
  const firstUserIndex = React.useMemo(() => rows.findIndex((r) => r.kind === "user"), [rows])
  /* Rows before this index may sleep: the user row that opens the newest
     `DORMANT_KEEP_TURNS` turns, or the newest `DORMANT_KEEP_ROWS` rows when
     those turns are longer than that — or 0, none, in a thread too short to
     bother and whole. The rows still being written (`streamingRows`) are the tail, so
     the row floor already keeps them awake. */
  const partly = hasEarlier(thread)
  const settledBefore = React.useMemo(() => {
    if (rows.length <= DORMANT_MIN_ROWS && !partly) return 0
    const floor = rows.length - DORMANT_KEEP_ROWS
    let turns = 0
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].kind === "user" && ++turns === DORMANT_KEEP_TURNS) return Math.max(0, i, floor)
    }
    return Math.max(0, floor)
  }, [rows, partly])
  /* Which rows are news: those after the last row of the previous commit. A
     row that mounts anywhere else is not arriving — a replaced transcript
     mints new keys for rows the reader has already seen (the old last row is
     gone, so nothing counts) — and rising in would be a replay of history. */
  const prevLast = React.useRef<string | undefined>(undefined)
  const freshFrom = React.useMemo(() => {
    if (prevLast.current === undefined) return 0
    const at = rows.findIndex((row) => row.id === prevLast.current)
    return at === -1 ? rows.length : at + 1
    // Read against the last *commit*, which the effect below records.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows])
  React.useEffect(() => {
    prevLast.current = rows[rows.length - 1]?.id
  }, [rows])
  /* The commit before this one drew no rows: this render is the transcript's
     first fill (an open, a reload), where every row mounts at once. */
  const firstFill = prevLast.current === undefined
  /* Turn ordinals for the rewind dialog ("Turn 4"): the journal's list when
     present — it names withheld turns too — else the order on screen. The
     same numbering the rail shows. */
  const turnNumber = React.useMemo(() => {
    const byId = new Map<string, number>()
    if (thread.turns.length > 0) {
      thread.turns.forEach((t, i) => byId.set(t.turnId, i + 1))
    } else {
      let n = 0
      for (const item of thread.items) {
        if (item.kind === "user" && item.turnId && !byId.has(item.turnId)) byId.set(item.turnId, ++n)
      }
    }
    return byId
  }, [thread.turns, thread.items])
  /* Rows standing at the top for ones not loaded yet: they go to their place with
     the page that has it, and must not take the reader along (lib/scroll-anchor). */
  const borrowed = React.useMemo(
    () => new Set(thread.items.flatMap((item) => (item.borrowed ? [item.id] : []))),
    [thread.items]
  )
  /* The thread's true tail, read off `thread.items` rather than the rows: it is
     what "is this row the one still being written" is asked against. Every item
     is drawn — under `answersOnly` the newest is the tail of the fold that holds
     it — and `rowTailId` recurses through a fold, so exactly one row answers. */
  const last = thread.items[thread.items.length - 1]
  /* The rows still being written, by this reading — the newest one, and the
     group above a thought or a short note standing at the tail
     (`streamingRowIds`): either may be about to join it, and a group that
     folded shut for the length of one sentence rewrote the transcript twice. */
  /* Asked of the newest item the rows were built from, not the thread's: a
     call waiting its beat in the arrival queue is not drawn yet, and asking
     against it found no row ending in it, so the live group folded shut for
     the length of the beat and opened again when the call was let in. */
  const drawnTail = arrived[arrived.length - 1]?.id
  const streamingRows = React.useMemo(
    () =>
      thread.turnActive
        ? streamingRowIds(rows, drawnTail, options.groupNotes, thoughtsGroup(options))
        : EMPTY_ROWS,
    [rows, drawnTail, thread.turnActive, options.groupNotes, options.thoughtStep]
  )
  /* A row that changes wrappers while the turn is written — a note joining the
     group above it, a lone call becoming a run's first step — travels to where
     it now stands instead of being cut there (lib/morph.ts, "the travel").
     Keyed on the tail's shape and on which rows are live, since a group
     folding moves what is under it; never on a token. */
  const travelShape = React.useMemo(
    () => (thread.turnActive ? `${tailShape(rows)}/${[...streamingRows].join(",")}` : ""),
    [rows, streamingRows, thread.turnActive]
  )
  /* The options that decide what is grouped: changing one carries the rows on
     screen into (or out of) their groups instead of re-laying them out in a cut. */
  const groupingLayout = [
    options.groupTools,
    options.groupShellCommands,
    options.expandEdits,
    options.answersOnly,
    options.parallelGroups,
    options.batchBurst,
    options.groupNotes,
    options.thoughtStep,
    options.groupSimilar,
  ].join("/")
  useRegroupTravel(follow.viewport, travelShape, groupingLayout)
  /* A turn the agent's process ended under is resumable the same way: its row
     is the last thing that happened, and sending "Continue." revives the agent
     first (`ready`). Unlike an interrupt it stays offered beside a `failed`
     phase, because that phase is the same crash and its Revive is the other
     door to the same place. */
  const resumable =
    (last?.kind === "notice" && !thread.turnActive && thread.phase.kind !== "failed") ||
    (last?.kind === "error" && last.stopped && !thread.turnActive)
      ? last.id
      : null
  /* actions.send records its own failure in the transcript (with the text, so
     the row it leaves behind can offer Retry) — a toast on top would say the
     same thing twice. */
  const loadEarlier = React.useCallback(() => void actions.loadEarlier(sessionId), [actions, sessionId])
  const loadTurn = React.useCallback((seq: number) => actions.loadEarlier(sessionId, seq), [actions, sessionId])
  /* Away from the end somebody is reading what is above, and a long thread may not
     let go of it; back there, it may (lib/store/part.ts). */
  const atEnd = follow.pinned
  React.useEffect(() => {
    if (!atEnd) return readPast(sessionId)
    actions.leavePast(sessionId)
  }, [atEnd, actions, sessionId])
  const refreshThread = React.useCallback(() => actions.refreshThread(sessionId), [actions, sessionId])
  const resume = () => void actions.send(sessionId, "Continue.").catch(() => {})
  const retry = (text: string) => void actions.send(sessionId, text).catch(() => {})
  /* The one exception to "attachments do not survive Retry", and it exists for
     the one failure `resolveDelivery` cannot prevent: a model whose catalog
     claims `image` and whose provider refuses it anyway. Same bytes, same text,
     pinned to the materialise-and-link branch. */
  const retryAsPaths = (item: Extract<ThreadItem, { kind: "error" }>) =>
    void actions
      .send(sessionId, item.retryText ?? "", {
        attachments: item.retryAttachments,
        forceLink: true,
      })
      .catch(() => {})

  /* ── Rewind ──
     Which finished turn the dialog is open for. The dialog confirms the scope
     and the action rebuilds from 0 after the server clears the journal. */
  const [rewindTarget, setRewindTarget] = React.useState<{
    turnId: string
    n: number
    text: string
  } | null>(null)
  const [rewindBusy, setRewindBusy] = React.useState(false)
  const agents = useAgents()
  const meta = useSessionMeta(sessionId)
  /* A mention or file link opens in the project's Preview — inside this
     thread's dock when it has one (its `openPanel` keeps a preview there), the
     outer dock's otherwise. Null in a popout, which has no dock. */
  const dock = React.useContext(DockContext)
  const projectId = meta?.projectId ?? HOME_PROJECT_ID
  const projectRoot = useAllProjects().find((project) => project.id === projectId)?.cwd
  const worktree = meta?.worktree?.path
  /* Whether the server can read a file outside the project (`previewOutside`);
     an older one cannot, so a path outside the cwd stays plain text. */
  const allowOutside = useFeature("previewOutside")
  const filePreview = React.useMemo<FilePreviewValue | null>(
    () =>
      dock
        ? {
            scope: { projectId, root: projectRoot, worktree, allowOutside },
            open: (file) =>
              dock.openPanel({ kind: "web", viewId: "default", projectId, file, diff: undefined }),
          }
        : null,
    [dock, projectId, projectRoot, worktree, allowOutside]
  )
  /* The agent's rewind door: absent/false = the conversation half is not
     offered on this thread, and files are restored on their own. Read off the
     catalog like every other agent capability — the server still refuses what
     it cannot do. */
  const canRewindConversation =
    agents.find((a) => a.id === meta?.agentId)?.rewindVia === "acp-fork-point"
  const confirmRewind = (scope: RewindScope) => {
    const target = rewindTarget
    if (!target) return
    setRewindBusy(true)
    actions
      .rewindThread(sessionId, target.turnId, scope)
      .then(() => setRewindTarget(null))
      .catch(() => {})
      .finally(() => setRewindBusy(false))
  }
  /* Fork needs the same door rewind's conversation half needs — a runtime
     that can cut at a message id — and costs this thread nothing: the branch
     is born loaded elsewhere, and this transcript does not move. Failures are
     recorded into this thread by the action, so the catch is a closed door. */
  const forkAt = (turnId: string) => {
    actions
      .forkThread(sessionId, turnId)
      .then((id) => navigateTo(threadPath(id)))
      .catch(() => {})
  }
  /* What an attachment on this thread would actually do — read once here
     because two surfaces need the same answer: the composer's chips forecast
     it, and an error row uses it to decide whether "Retry as file paths" would
     change anything. */
  const delivery = useAttachmentDelivery(meta, thread)
  /* Each row's handlers at one identity per row id, for the life of the view:
     fresh arrows per render were what made `RowView`'s memo ornamental, so every
     finished row re-rendered on every streamed token. They read the latest
     render's closures through `live` at click time. Which handlers a row is
     *offered* is still decided per render below — that only changes at turn
     boundaries. */
  const live = React.useRef({ rows, resume, retry, retryAsPaths, forkAt, turnNumber, sessionId })
  live.current = { rows, resume, retry, retryAsPaths, forkAt, turnNumber, sessionId }
  const handlerCache = React.useRef(new Map<string, RowHandlers>())
  const handlersFor = (id: string): RowHandlers => {
    let handlers = handlerCache.current.get(id)
    if (handlers) return handlers
    const row = () => live.current.rows.find((r) => r.id === id)
    handlers = {
      resume: () => live.current.resume(),
      rewind: () => {
        const r = row()
        if (r?.kind !== "user" || !r.turnId) return
        setRewindTarget({ turnId: r.turnId, n: live.current.turnNumber.get(r.turnId) ?? 0, text: r.text })
      },
      fork: () => {
        const r = row()
        if (r?.kind === "user" && r.turnId) live.current.forkAt(r.turnId)
      },
      retry: () => {
        const r = row()
        if (r?.kind === "error" && r.retryText) live.current.retry(r.retryText)
      },
      retryAsPaths: () => {
        const r = row()
        if (r?.kind === "error") live.current.retryAsPaths(r)
      },
      dismiss: () => dispatch({ type: "dismiss-error", id: live.current.sessionId, itemId: id }),
    }
    handlerCache.current.set(id, handlers)
    return handlers
  }
  /* The newest failure's doors, when the foot is standing in for its row: the
     same handlers `ErrorRow` is given, so the two cannot disagree. */
  const failedRow =
    status?.kind === "turn-failed"
      ? (thread.items.find((i) => i.id === status.itemId && i.kind === "error") as
          | Extract<ThreadItem, { kind: "error" }>
          | undefined)
      : undefined
  /* One identity for the view's life, so the status line (memoized) does not
     render on every streamed chunk for a handler it is handed anew. The
     handlers themselves are already per row id (`handlersFor`). */
  const handlersForRef = React.useRef(handlersFor)
  handlersForRef.current = handlersFor
  const onStatusAction = React.useCallback((kind: string, itemId?: string) => {
    if (!itemId) return
    const h = handlersForRef.current(itemId)
    if (kind === "continue") h.resume()
    else if (kind === "retry") h.retry()
    else if (kind === "retryAsPaths") h.retryAsPaths()
    else if (kind === "dismiss") h.dismiss()
  }, [])
  /* Stop one of the agent's background shell jobs. Only where the runtime
     takes a per-job stop (`canKillShell`), so a runtime with no control over a
     running job draws no button. Stable for the view's life like the handler
     above, so the memoized status line does not re-render per streamed chunk. */
  const onCancelJob = React.useMemo(() => {
    if (!thread.canKillShell) return undefined
    return (jobId: string) => actions.killShell(sessionId, jobId).then(() => {})
  }, [thread.canKillShell, actions, sessionId])
  const onBackgroundCommand = React.useCallback(
    (toolCallId: string) => actions.backgroundCommand(sessionId, toolCallId),
    [actions, sessionId]
  )
  /* A picked suggestion fills the box with the kind's own words (`fill`: a
     follow-up as written, a command as its `!` line, a file as its `@` mention)
     — the same act the matching completer's pick is, and for the same reason:
     the line is read and edited before it goes anywhere, so nothing happens on
     the click. */
  const pickSuggestion = React.useCallback((text: string) => composerApiRef.current?.fill(text), [])
  /* The same door for a drawn answer: a generated view's button asks for words
     and they land in the box unsent, so it is the suggestion pick's contract
     rather than a second one. Memoised because the transcript re-renders per
     streamed token and a view should not be handed a new object each time. */
  const openuiActions = React.useMemo(() => ({ fill: pickSuggestion }), [pickSuggestion])
  /* Which transcript the keys belong to. The dock keeps every opened thread
     mounted and navigates the URL as tabs are activated (see workspace/dock), so
     the route is the app's own answer to "which one is in front". */
  const location = useLocation()
  /* The composer is a sibling of the transcript, so everything that puts words
     back in the box — the suggestion card, a queued message's Edit, Escape's
     take-back — goes through this handle rather than shared state. Declared
     above the keys because Escape is one of them. */
  const composerApiRef = React.useRef<ComposerHandle>(null)
  const inFront = useIsFrontPanel()
  const routed = inFront && currentThreadId(location.pathname, location.search) === sessionId
  const stopArmed = useThreadKeys({
    sessionId,
    thread,
    actions,
    composer: composerApiRef,
    enabled: routed,
  })
  /* ── Runs working past their turn ride the composer ──
     Asked only while the server says the thread has work in the background
     (`thread.background`): which runs are past the turn that launched them.
     The transcript's rows read the set to leave an anchor where a docked run
     was, and `RunDock` mounts those runs over the composer; each decides for
     itself whether it is still live (workflow-run.tsx). */
  const dockRuns = React.useMemo(
    () => (thread.background ? runsPastTheirTurn(rows, thread.turnActive) : NO_RUNS),
    [rows, thread.background, thread.turnActive]
  )
  const dockIds = React.useMemo(() => new Set(dockRuns.map((run) => run.id)), [dockRuns])
  /* The background shell commands ride the composer too (`ShellDock`), so the
     foot's line keeps its sentence and leaves the job list to the dock. */
  const footStatus = React.useMemo(
    () => (status?.jobs && thread.shells.length > 0 ? { ...status, jobs: undefined } : null),
    [status, thread.shells.length]
  )
  // Shared with the hero behind the whole inset, which the shell paints — the
  // two must agree about when this thread counts as empty. See lib/store.
  const empty = threadIsEmpty(thread, meta?.draft)
  /* Whether the composer sits centred under the welcome — an empty thread's
     layout — or docked at the foot, which a mini window always wants. */
  const centred = empty && !pinComposer
  /* Set only by the New tab page, whose draft this is (`landing-console.ts`). */
  const landing = React.useContext(LandingConsoleContext)
  /* The New tab page this view is replacing, when it is: until the message that
     brought the reader here lands, it wears that page's dress. */
  const [handed] = React.useState(() => (landing ? null : handedFrom(sessionId)))
  const dress = landing ?? handed
  /* The stand-in for a transcript that is on its way: opening, nothing folded
     yet, and not a draft (which has no transcript to wait for). Gated out here
     rather than inside the component because a `MessageScrollerItem` that
     renders nothing still reserves its intrinsic size. */
  const skeletonShown = !meta?.draft && thread.items.length === 0 && isOpening(thread.phase)

  /* The commands a thread may recommend are its project's own — the same union
     the `!` completer offers (saved helpers + package.json scripts, folded into
     `useProjects` and one query). A recommendation is filtered against this set
     before it is drawn (`SuggestKindDef.keep`), so a line that names nothing
     defined never becomes a command the user could click and watch fail. */
  const suggestionProject = useAllProjects().find((candidate) => candidate.id === meta?.projectId)
  const suggestionScripts =
    useProjectScripts(meta?.projectId ?? "", Boolean(meta?.projectId)).data ?? NO_SCRIPTS
  /* Command line -> the name a person knows it by, which titles the row.
     Helpers go last so a person's own name for a line wins over a script's. */
  const definedCommands = React.useMemo(
    () =>
      new Map<string, string>([
        ...suggestionScripts.map((script) => [script.command.trim(), script.name] as const),
        ...(suggestionProject?.helpers ?? []).map((helper) => [helper.command.trim(), helper.name] as const),
      ]),
    [suggestionProject?.helpers, suggestionScripts]
  )
  /* Which finished answers get a suggestion card, keyed by the answer's own id
     — the same per-turn slot the sources and token footers occupy. The thread's
     set of kinds (a spawn bargain with the model, see lib/actions) is read here,
     so turning a kind off takes its cards away at once. A server that predates
     the set sends none, which reads as the default two. */
  const suggestKinds = meta?.suggestKinds ?? DEFAULT_SUGGEST_KINDS
  const suggestionsAfter = React.useMemo(
    () => withTurnSuggestions(thread.items, thread.turnActive, suggestKinds, { definedCommands }),
    [thread.items, thread.turnActive, suggestKinds, definedCommands]
  )
  const suggestionsFor = (row: Row): SuggestGroup[] | undefined =>
    suggestionsAfter.get(rowTailId(row))?.groups
  const forkTurnFor = (row: Row): string | undefined => suggestionsAfter.get(rowTailId(row))?.turnId
  /* A suggestion's Fork & send: branch at the answer's turn, open the branch
     and send the words as its first message — this thread stays as it is. The
     same door the user row's "Fork from here" is, so it is offered only where
     that one is (`canRewindConversation`). Failures are recorded by the
     actions into whichever thread they happened in. */
  const forkSendLive = React.useRef({ actions, sessionId })
  forkSendLive.current = { actions, sessionId }
  const forkAndSend = React.useCallback(async (turnId: string, text: string) => {
    const { actions, sessionId } = forkSendLive.current
    const id = await actions.forkThread(sessionId, turnId)
    navigateTo(threadPath(id))
    await actions.send(id, text)
  }, [])
  /* A suggested ask's Ask now: the `agent` tool's run launched by the person
     (`directAsk`). Not offered on a child thread, which the engine refuses an
     ask from (one level, never a tree). */
  const directAsk = useFeature("directAsk")
  const askNow = React.useCallback(
    (launch: AskLaunch) => forkSendLive.current.actions.askAgent(forkSendLive.current.sessionId, launch),
    []
  )

  const rootRef = React.useRef<HTMLDivElement>(null)
  /* The aside open over this thread, if any — one at a time. */
  const [aside, setAside] = React.useState<AsideAt | null>(null)
  const closeAside = React.useCallback(() => setAside(null), [])
  /* ⌘/Ctrl on either door opens the aside as a tab, like any thread. */
  const openAside = React.useCallback((at: AsideAt, asTab: boolean) => {
    if (asTab) openInNewTab(threadPath(at.id)) || navigateTo(threadPath(at.id))
    else setAside(at)
  }, [])
  useAsideHighlights(rootRef, sessionId, openAside)
  const composerRef = React.useRef<HTMLDivElement>(null)
  const composerCard = () => composerRef.current?.querySelector('[data-slot="composer-card"]') ?? null
  /* The page's first send waits for the thread's own view, and that view is this
     same component in the other panel (`lib/thread/handover.ts`). */
  const beforeSend = React.useMemo(
    () => landing && ((text: string) => handOver(sessionId, rootRef.current, landing, text)),
    [landing, sessionId]
  )
  React.useLayoutEffect(() => {
    if (handed) return takeOver(sessionId, rootRef.current, composerRef.current)
  }, [handed, sessionId])

  /* ── The inspector ──
     A column of this panel, never a dock split (see thread-inspector). Where
     the *panel* is wide it is docked beside the transcript and whether it is
     open is the device's (`lib/inspector.ts`); where it is not, it is a sheet
     over the transcript and its open state is this view's alone — a stored
     overlay would cover every narrow transcript on the device. The width is
     measured on the panel, not the window: a chat beside a terminal is narrow
     on a wide screen. A hidden tab measures 0, which is "not on screen", not
     "narrow". */
  const inspector = inspectorPrefs.use()
  const [panelWidth, setPanelWidth] = React.useState(0)
  React.useLayoutEffect(() => {
    const root = rootRef.current
    /* In the thread's own dock there is no inspector to make room for, and a
       width held in state renders the whole view for every one the edge passes. */
    if (!root || docked) return
    const measure = (width: number) => {
      if (width > 0) setPanelWidth(width)
    }
    measure(root.getBoundingClientRect().width)
    const observer = new ResizeObserver(([entry]) => measure(entry?.contentRect.width ?? 0))
    observer.observe(root)
    return () => observer.disconnect()
  }, [docked])
  const wide = panelWidth >= INSPECTOR_WIDE
  const [sheetOpen, setSheetOpen] = React.useState(false)
  const dockOpen = React.useContext(InspectorContext)
  const inspectorDocked = !docked && wide && inspector.open && !!meta
  const sheet = !docked && !wide && sheetOpen && !!meta
  const openInspector = React.useCallback(
    (tab?: InspectorTab) => {
      if (tab) setInspectorPref("tab", tab)
      if (wide) setInspectorPref("open", true)
      else setSheetOpen(true)
    },
    [wide]
  )
  /* The row a subagent is drawn in, for the Agents tab's jump: a nested group
     lives inside a run, a batch or a workflow, and only top-level rows are
     scroller items. */
  /* Through a ref, so its identity does not move per token: `PublishJump`'s
     effect and the inspector both depend on it. */
  const rowsRef = React.useRef(rows)
  rowsRef.current = rows
  const locate = React.useCallback(
    (id: string) => rowsRef.current.find((row) => rowContains(row, id))?.id,
    []
  )
  const closeInspector = React.useCallback(
    () => (inspectorDocked ? setInspectorPref("open", false) : setSheetOpen(false)),
    [inspectorDocked]
  )
  /* The rail's ticks are turn boundaries, which a streamed token never moves. */
  const railItems = React.useDeferredValue(visible)
  /* The user bubble that opened a turn, for a jump that names the turn rather
     than a row. Read through a ref so the callback stays stable. */
  const itemsRef = React.useRef(thread.items)
  itemsRef.current = thread.items
  const turnRow = React.useCallback(
    (turnId: string) =>
      itemsRef.current.find((entry) => entry.kind === "user" && !entry.borrowed && entry.turnId === turnId)?.id,
    []
  )
  /* The docked composer is an overlay of unknown height — shelf rows, the
     queue, attachments and textarea growth all move it — so its pixel height
     is measured and published as `--composer-dock-h` on the grid root for the
     transcript to respect (content reserve, scroll-padding, button lift).
     Cleared while empty, where the composer is back in flow and no reserve
     is needed. */
  React.useLayoutEffect(() => {
    const root = rootRef.current
    const composer = composerRef.current
    if (!root || !composer || centred) {
      root?.style.removeProperty("--composer-dock-h")
      return
    }
    /* Once per settled height, not per frame of a shelf or checklist height
       transition: the variable is the transcript's padding and scroll-padding,
       so each frame of a 280ms slide used to re-lay out the scroller. The
       reserve lands when the slide does. */
    const publish = () => {
      const sliding = composer
        .getAnimations({ subtree: true })
        /* The editor's height settle after a send (lib/morph.ts) is the same
           slide by another door, and is waited out the same way. */
        .filter(
          (a) => (a instanceof CSSTransition && a.transitionProperty === "height") || a.id === HEIGHT_ANIMATION_ID
        )
      if (sliding.length > 0) {
        void Promise.allSettled(sliding.map((a) => a.finished)).then(publish)
        return
      }
      root.style.setProperty("--composer-dock-h", `${composer.offsetHeight}px`)
    }
    publish()
    const observer = new ResizeObserver(publish)
    observer.observe(composer)
    return () => observer.disconnect()
    /* `skeletonShown` too: the stand-in replaces the whole view on an opening
       thread, so the first run finds no root and no composer to measure and
       returns; without the flag it never re-runs once the real view lands. */
  }, [centred, skeletonShown])

  /* ── The composer travels to its dock ──
     The first message turns the centred composer into the docked one: the same
     card, in flow one frame and an overlay at the foot the next. Where the card
     was is read in the render that flips `centred` (the DOM is still the old
     layout there) and the wrapper glides from it once the new one is laid out,
     so the box the words were typed in is seen going to where it now lives.
     Only for a thread somebody is in front of: a transcript that is merely
     being read in lands docked, without the journey. */
  const dockedFrom = React.useRef<DOMRect | null>(null)
  const wasCentred = React.useRef(centred)
  if (wasCentred.current !== centred) {
    wasCentred.current = centred
    /* A create in flight is this device's own first message, whose phase lands
       in the same render as its bubble. */
    dockedFrom.current =
      animateEntrance || (mounted.current && thread.phase.kind === "starting")
        ? (composerCard()?.getBoundingClientRect() ?? null)
        : null
  }
  React.useLayoutEffect(() => {
    const from = dockedFrom.current
    dockedFrom.current = null
    if (from) endGlide(composerRef.current)
    const to = composerCard()?.getBoundingClientRect()
    if (from && to) glide(composerRef.current, from.left - to.left, from.top - to.top)
  }, [centred])

  /* While the thread is opening and nothing has landed, the whole view is the
     stand-in — the transcript column from the top and the composer docked at
     the foot — rather than a short block hanging in the middle of an empty
     transcript. Every hook above has run by here, so the early return keeps
     the hook order stable across the swap. */
  if (skeletonShown) return <ThreadSkeleton />

  return (
    /* Rows: transcript | composer | spacer. The spacer is 1fr while the thread
       is empty and 0fr once it is not, which centres the composer and then
       docks it. Not transitioned: the composer leaves the flow (absolute) on
       the same render, so it jumped anyway and the 500ms `grid-template-rows`
       tween only re-laid out the transcript every frame under it.
       minmax(0,…) on both flexible tracks, never a bare `1fr`: that is shorthand
       for minmax(auto,1fr), whose auto minimum lets a long transcript push the
       row taller than the thread and scroll the whole pane. */
    <OpenuiActionsContext.Provider value={openuiActions}>
    <BackgroundCommandContext.Provider value={onBackgroundCommand}>
    <MessageScrollerProvider>
    {/* The Provider sits at the grid root rather than around the transcript:
        the turn rail needs the scroller's `scrollToMessage`/`currentAnchorId`
        as much as the transcript does. The provider renders no DOM of its own
        — context only — so this changes nothing about the layout. */}
    <ThreadIdContext.Provider value={sessionId}>
    <JumpPrepProvider value={jumpPrep}>
    <FilePreviewContext.Provider value={filePreview}>
    <InspectorContext.Provider value={docked ? dockOpen : meta ? openInspector : null}>
    {docked && <PublishJump locate={locate} turnRow={turnRow} loadTurn={loadTurn} />}
    <div
      ref={rootRef}
      /* Where this thread's morphs are matched and drawn (lib/morph.ts): a
         flight never leaves the view it took off in. */
      data-morph-scope=""
      data-empty={centred || undefined}
      className={cn(
        "group/thread relative grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_auto_minmax(0,0fr)] data-empty:grid-rows-[minmax(0,1fr)_auto_minmax(0,1fr)]",
        inspectorDocked && "grid-cols-[minmax(0,1fr)_auto]"
      )}
    >
      {(inspectorDocked || sheet) && meta && (
        <>
          {sheet && (
            <button
              type="button"
              aria-label="Close the inspector"
              tabIndex={-1}
              /* A dim, not a blur: a backdrop filter over the whole scroller
                 re-blurs it every frame the transcript streams or scrolls. */
              className="harness-fade-in absolute inset-0 z-30 bg-background"
              onClick={() => setSheetOpen(false)}
            />
          )}
          <ThreadInspector
            thread={lazyThread}
            meta={meta}
            changes={latestChanges}
            mode={inspectorDocked ? "docked" : "sheet"}
            onClose={closeInspector}
            locate={locate}
            actions={actions}
            maxWidth={panelWidth - INSPECTOR_TRANSCRIPT_MIN}
          />
        </>
      )}
      {/* Following the stream is entirely `useFollowStream`'s: the primitive's
           `autoScroll` is deliberately off here because its own follow mode
           re-engages on any non-bottom scroll and calls `scrollToEnd` on every
           streamed token — the two pins fought and the transcript snapped back
           down while the reader scrolled up. See hooks/use-follow-stream.
           Every direct child of Content must be an Item with a `messageId`: the
           visibility/preservation scanner skips elements without one, so unkeyed
           items are invisible to the scroller. */}
        {/* Two fingers, anywhere in the transcript: a long thread has no top to
            pull from. One finger at the top is still the shell's refresh. */}
        <PullToRefresh
          scope={follow.viewport}
          fingers={2}
          onRefresh={refreshThread}
          label="Refreshing this thread"
        />
        <MessageScroller className="col-start-1 row-start-1 min-h-0 flex-1">
          <MessageScrollerViewport
            ref={follow.viewportRef}
            /* The follow hook's anchor does this, for rows taken away as well. */
            preserveScrollOnPrepend={false}
            /* Measured dock height: the follow/scroll-into-view offset keeps
               the live tail landing above the glass. Falls back while the
               first measurement lands. The top padding is the floating app
               header: it scrolls away with the transcript (padding inside a
               scroller does), so the first message starts below the header
               and everything after it passes beneath the header's blur; the
               scroll-padding keeps a jump-to-message landing there too rather
               than hidden under it. */
            /* `--dock-content-overlap` is how much of *this panel* the floating
               header actually covers, measured per group by workspace/dock-header.ts
               — zero for a thread in a group that is not at the top. The
               constant is the fallback: outside the dock (and for the frame
               before the first measurement) it is the whole header. */
            /* The gutter that keeps this column centred on the *panel* — and so
               on the composer, which is centred outside the scroller — is the
               viewport's own (`MessageScrollerViewport`, which is why it is not
               spelled here: two declarations of it raced, and the caller's
               lost). */
            className={cn(
              "pt-[var(--dock-content-overlap,var(--app-header-h))] [scroll-padding-top:var(--dock-content-overlap,var(--app-header-h))]",
              !centred && "[scroll-padding-bottom:var(--composer-dock-h,var(--composer-reserve))]"
            )}
          >
            {/* The column's geometry, its density and the docked composer's
                reserve are `TranscriptContent`'s — the same component the helper
                panel and the assistant's surface draw their transcripts in. The
                reserve is the measured dock height and no more
                (`--composer-reserve` only until the first measurement lands), so
                the foot of a live thread sits exactly on the shelf; the last
                tail row is already `py-(--transcript-air)`, and that is the gap. */}
            <LayoutOptionsContext.Provider value={options}>
            <StepTokensProvider value={stepTokens}>
            <DormancyProvider value={dormancy}>
            <RowMemoryContext.Provider value={rowMemory}>
            <RunDockContext.Provider value={dockIds}>
            <TranscriptContent ref={follow.contentRef} reserve={!centred}>
              {thread.part && thread.part.from > 0 && (
                <EarlierRow part={thread.part} viewport={follow.viewport} onLoad={loadEarlier} />
              )}
              {rows.map((row, i) => {
                /* A hairline above each of your messages (except the first)
                    separates one turn from the next when Turn dividers is on —
                    and above whatever first follows a workflow run that has
                    ended, so the run is closed off from what the thread did
                    next. One line either way: a run's rule is not doubled by a
                    turn divider. */
                const isUser = row.kind === "user"
                const divider =
                  separatorAfterRun(rows, i) || (options.stepDividers && isUser && i !== firstUserIndex)
                /* Messages sent back to back (steers, a queue draining) read as
                   one run: only its last says the time, like a chat's grouped
                   bubbles — a clock under each said the same minute four times. */
                const runContinues = isUser && rows[i + 1]?.kind === "user"
                const handlers = handlersFor(row.id)
                const finishedUserTurn =
                  row.kind === "user" && !!row.turnId && !row.local && !thread.turnActive
                return (
                  <TranscriptRow
                    key={row.id}
                    tail={i === rows.length - 1}
                    eligible={i < settledBefore}
                    /* The first fill (an open, a reload) and a page put above:
                       the history mounts asleep and only the screens around the
                       reader render. */
                    asleepAtMount={(firstFill || i < freshFrom) && i < rows.length - DORMANT_KEEP_ROWS}
                    borrowed={borrowed.has(row.id)}
                    divider={divider}
                    animate={animateEntrance && i >= freshFrom}
                    row={row}
                    onContinue={resumable === row.id ? handlers.resume : undefined}
                    onRewind={finishedUserTurn && !meta?.parentSessionId ? handlers.rewind : undefined}
                    /* No dialog: there is no scope to pick — a fork never
                       touches this thread. Gated on the agent's door rather
                       than the parent check rewind carries, because a
                       branch of a workflow step is allowed to be its own
                       thread where a rewind of one is not allowed at all. */
                    onFork={finishedUserTurn && canRewindConversation ? handlers.fork : undefined}
                    onRetry={row.kind === "error" && row.retryText ? handlers.retry : undefined}
                    /* Offered only when something on that turn would actually
                       have been inlined — a turn whose files all went as paths
                       already failed for some other reason, and a button that
                       changes nothing is worse than no button. Read through
                       the same `resolveDelivery` the chip's note and the
                       bridge's branch use. */
                    onRetryAsPaths={
                      row.kind === "error" && wentInline(row, delivery) ? handlers.retryAsPaths : undefined
                    }
                    onDismiss={row.kind === "error" ? handlers.dismiss : undefined}
                    /* The newest failure is the foot's own while it is live;
                       older ones are history and stay whole rows. */
                    compactError={status?.kind === "turn-failed" && status.itemId === row.id}
                    showTimestamps={options.showTimestamps && !runContinues}
                    streaming={streamingRows.has(row.id)}
                    sources={options.showSources ? sourcesFor(row) : undefined}
                    usage={options.showTokens ? usageFor(row) : undefined}
                    durationMs={durationFor(row)}
                    toolDurationMs={toolDurationFor(row)}
                    generation={generationFor(row)}
                    calls={callsFor(row)}
                    suggestions={suggestionsFor(row)}
                    forkTurnId={forkTurnFor(row)}
                    onPick={pickSuggestion}
                    onForkSend={canRewindConversation ? forkAndSend : undefined}
                    onAsk={directAsk && !meta?.parentSessionId ? askNow : undefined}
                    askProfiles={meta?.askProfiles}
                  />
                )
              })}
              {/* The thread's plan as the board holds it, when the transcript
                  does not already end on it — after the rows, where the work is
                  being continued, and above the working line. */}
              {meta && !meta.parentSessionId && (
                <BoardPlanTail sessionId={sessionId} items={thread.items} hasRows={rows.length > 0} />
              )}
              {/* One slot for what the thread says about itself — the
                  connection, an archived stop, the opening wait, the working
                  line (`statusFor` is the ladder, in the order the four rows
                  here used to gate each other). It sits at the FOOT, where the
                  next thing happens: a replay arrives oldest-first and the
                  scroller is pinned to the bottom. The failure-held card, the
                  approvals and the queue below keep their own rows. */}
              {/* No `mt-auto`: the line is the
                  newest of the thread's events and follows them, rather than
                  resting on the composer with blank paper above it. */}
              {status && (
                <MessageScrollerItem messageId="status" className={AT_TAIL}>
                  <div
                    className={status.tone === "progress" && status.opening ? undefined : "harness-item-in"}
                    style={stagger(0)}
                  >
                    {/* The same `--transcript-air` every other row of the column
                        pays: it was `py-0.5` against the tail's `py-1`, so a
                        thread's working line sat closer to the answer above it
                        than the approval under it did to both. */}
                    <div className="py-(--transcript-air)">
                      <ThreadStatus
                        status={footStatus ?? status}
                        sessionId={sessionId}
                        actions={actions}
                        onAction={onStatusAction}
                        canRetryAsPaths={failedRow ? wentInline(failedRow, delivery) : false}
                        locate={locate}
                        onCancelJob={onCancelJob}
                      />
                    </div>
                  </div>
                </MessageScrollerItem>
              )}
              {/* The three things that stop a turn dead, at the tail of the
                  flow where the turn is: an approval, a question and a turn
                  held on a failure are the same event to a reader — the agent
                  has got as far as it can and is waiting on you — so they are
                  drawn on the same card. All come after the working line:
                  whatever the agent got as far as saying is above the thing it
                  stopped on. */}
              {hold.byError && (
                <MessageScrollerItem messageId="held" className={AT_TAIL}>
                  <div className="harness-item-in" style={stagger(3)}>
                    <div className="py-(--transcript-air)">
                      <InlineHeldTurn sessionId={sessionId} actions={actions} thread={thread} />
                    </div>
                  </div>
                </MessageScrollerItem>
              )}
              {permissionCards.map((card) =>
                card.kind === "group" ? (
                  <MessageScrollerItem
                    key={card.key}
                    messageId={`permission:${card.key}`}
                    className={AT_TAIL}
                  >
                    <div className="harness-item-in" style={stagger(4 + card.index)}>
                      <div className="py-(--transcript-air)">
                        <InlinePermissionGroup
                          permissions={card.permissions}
                          headId={thread.permissions[0]?.requestId}
                          items={toolItemFor}
                          askedBy={(pending) => pending.from && <AskedBy from={pending.from} />}
                        />
                      </div>
                    </div>
                  </MessageScrollerItem>
                ) : (
                  <MessageScrollerItem
                    key={card.permission.requestId}
                    messageId={`permission:${card.permission.requestId}`}
                    className={AT_TAIL}
                  >
                    {/* Continuing the foot's count rather than restarting it:
                        a plan beside other asks is its own row, so they
                        cascade past each other the way a run's steps do. */}
                    <div className="harness-item-in" style={stagger(4 + card.index)}>
                      <div className="py-(--transcript-air)">
                        {card.permission.from && <AskedBy from={card.permission.from} />}
                        <InlineApproval
                          permission={card.permission}
                          item={toolItemFor(card.permission)}
                          autofocus={card.permission === thread.permissions[0]}
                        />
                      </div>
                    </div>
                  </MessageScrollerItem>
                )
              )}
              {/* The card rides the soft keyboard while a field within it is
                  being answered. It is the transcript's live tail, resting on
                  the margin above the docked composer — so when the composer
                  lifts for the keyboard, its glass would slide up over the
                  very input being typed into. `KEYBOARD_LIFT_FOCUSED` lifts
                  the card by the same inset while it has focus, so it clears
                  the lifted glass and the keys together, and settles back the
                  moment it does not. A transform, so the transcript itself
                  never moves with it. */}
              {thread.elicitations.map((pending) => (
                <MessageScrollerItem
                  key={pending.requestId}
                  messageId={`elicitation:${pending.requestId}`}
                  className={cn(KEYBOARD_LIFT_FOCUSED, AT_TAIL)}
                >
                  <div className="harness-item-in">
                    <div className="py-(--transcript-air)">
                      {pending.from && <AskedBy from={pending.from} />}
                      <InlineElicitation elicitation={pending} />
                    </div>
                  </div>
                </MessageScrollerItem>
              ))}
              {/* Last, and last on purpose: a queued message is the *future* of
                  this conversation. Everything above it has happened or is
                  happening — the working line, the approval, the question the
                  turn stopped on — and these are the sentences that go next, so
                  they sit where they will land, at the end, until they are
                  sent. Editing one takes it back to the composer, which is why
                  there is no editor here.

                  Gated outside the component: a `MessageScrollerItem` that
                  renders nothing still reserves `contain-intrinsic-size`. */}
              {/* The settings change the thread is carrying rides with the
                  queue: both are what the conversation is *about to be* on,
                  and the transcript is where that is read. Above the queue,
                  because the queue is the sentences and this is the context
                  they will be sent in. Gated outside the item, which renders
                  nothing yet still reserves `contain-intrinsic-size`. */}
              {(thread.pendingConfig || thread.stagedConfig) && (
                <MessageScrollerItem messageId="pending-settings" className={AT_TAIL}>
                  <div className="py-(--transcript-air)">
                    <PendingSettings thread={thread} sessionId={sessionId} actions={actions} animate={animateEntrance} />
                  </div>
                </MessageScrollerItem>
              )}
              {thread.queue.length > 0 && (
                <MessageScrollerItem messageId="queue" className={cn("-mx-1 px-1", AT_TAIL)}>
                  {/* Faded, not risen: a row lands here by morph, and a wrapper
                      that also travelled would move its target under it. */}
                  <div className="harness-fade-in py-(--transcript-air)">
                    <ComposerQueue
                      sessionId={sessionId}
                      thread={thread}
                      actions={actions}
                      onEdit={(text) => composerApiRef.current?.fill(text)}
                    />
                  </div>
                </MessageScrollerItem>
              )}
            </TranscriptContent>
            </RunDockContext.Provider>
            </RowMemoryContext.Provider>
            </DormancyProvider>
            </StepTokensProvider>
            </LayoutOptionsContext.Provider>
          </MessageScrollerViewport>
          {/* The primitive's own scroll-to-end runs on click; re-pinning here as
              well is what makes the button mean "and keep up from now on"
              instead of "put me at the bottom once". */}
          {!centred && <ScrollToEnd pinned={follow.pinned} onClick={follow.follow} />}
          {/* The turn rail: one tick per turn, riding the transcript's left
              edge as an absolute overlay, centred in the view — a sibling of
              the viewport, so it does not scroll with the content. Under the
              reader's Turn rail toggle, and the rail draws nothing under two
              turns, so a short thread pays for it only in a hook call. */}
          {options.turnRail && railItems.length > 0 && (
            <ThreadRail items={railItems} turns={thread.turns} from={thread.part?.from ?? 0} onLoadTurn={loadTurn} />
          )}
        </MessageScroller>
      {/* min-w-0, and it is load-bearing: a grid item's automatic minimum is
          `min-content`, so the composer's row was as wide as the widest
          unbreakable thing on the shelf — a queued message holding a URL or a
          long path made the whole column wider than the panel and pushed the
          composer off the side of the screen. (The strip's own
          `max-w-[calc(min(100%,…))]` cannot prevent that: a percentage max-width
          is ignored while intrinsic contributions are being measured.) With the
          minimum at 0 the track is the panel's width, the strip fills it, and
          the rows inside truncate and wrap as they were written to. The same
          reasoning as every `min-h-0` on the rows above — the axis is the only
          difference. */}
      {/* Docked once the thread is live: the composer leaves the grid flow and
          overlays the transcript's foot (absolute against the grid root above,
          which is `relative`), so thread content scrolls under the frosted
          card. The row it vacated collapses and the viewport takes the full
          height. `pointer-events-none` keeps the full-width band from eating
          transcript clicks — the composer's own root re-enables them. While
          empty the composer stays in flow, centred by the grid rows above. */}
      {/* Docked, it rides the soft keyboard: nothing else on the screen moves
          when one opens (index.html asks for `overlays-content`), and this is
          the surface that would otherwise be under it — absolute against a
          panel that does not scroll, so the browser has nothing to scroll
          into view either. A transform rather than a `bottom`, so the height
          the transcript reserves (`--composer-dock-h`, measured from
          offsetHeight) does not move with it and the transcript stays exactly
          where the reader left it. An empty thread rides the same way: the
          composer is back in flow and centred, but nothing around it scrolls
          either, so the browser's own scroll-into-view has nothing to move
          and the keyboard would cover it just the same. By half, though:
          the grid rows centre the box, so its middle already sits at
          mid-pane — the keyboard covers the bottom `k`, and staying centred
          in what is left above it means rising by `k/2`, not `k`
          (`KEYBOARD_CENTER_FLOW`). A full `KEYBOARD_LIFT` here would push
          the welcome past centre and, on a short pane, out the top.

          The transition is the platform's own animation, copied: 285ms on
          `cubic-bezier(0.2, 0, 0, 1)` are Android's ANIMATION_DURATION_SYNC_IME_MS
          and SYNC_IME_INTERPOLATOR (AOSP `InsetsController`). It has to be
          copied because it cannot be followed — the per-frame keyboard
          position lives in `WindowInsetsAnimation.Callback.onProgress`, which
          Chromium consumes for its own Java UI and never plumbs into the
          renderer, so `--keyboard-inset` arrives once, whole, as the keyboard
          starts moving (Android dispatches the final insets at animation
          start once a callback is registered). Animating from that one value
          on the same curve is as close to in step as a page can get; the
          slower dismiss (340ms) is not matched, which would take script to
          tell an open from a close. `translate` so it stays on the
          compositor. */}
      {/* The same running-turn effect at the foot of the screen, when the
          reader's scope asks for it (View options > Composer): a fixed band
          behind the work, fading upward. Decorative, like the card's. */}
      {(thread.turnActive || (thread.canPause && thread.paused)) &&
        effectOnScreen(options.composerRunEffect, options.runScope) && (
          <ScreenRunEffect effect={options.composerRunEffect} paused={thread.paused} calm={options.calmMotion} />
        )}
      <div
        ref={composerRef}
        className={cn(
          "col-start-1 row-start-2 min-w-0",
          centred ? KEYBOARD_CENTER_FLOW : KEYBOARD_LIFT,
          centred
            ? "relative"
            : cn(
                "pointer-events-none absolute bottom-0 z-20",
                /* Docked beside the inspector, the overlay stops at its edge —
                   the column publishes its live width (drag included) as
                   `--inspector-w` on this grid root. */
                inspectorDocked ? "left-0 right-[var(--inspector-w,20rem)]" : "inset-x-0"
              ),
        )}
      >
        {centred && <ThreadWelcome draft={meta?.draft} landing={!!dress} />}
        {/* Above the card and inside the measured wrapper, so the transcript
            reserves its line (`--composer-dock-h`). */}
        {!centred && (dockRuns.length > 0 || thread.shells.length > 0) && (
          <LayoutOptionsContext.Provider value={options}>
            <StepTokensProvider value={stepTokens}>
              <RunDock runs={dockRuns} showTimestamps={options.showTimestamps}>
                {thread.shells.length > 0 && (
                  <ShellDock jobs={thread.shells} locate={locate} onCancel={onCancelJob} />
                )}
              </RunDock>
            </StepTokensProvider>
          </LayoutOptionsContext.Provider>
        )}
        <Composer
          ref={composerApiRef}
          sessionId={sessionId}
          actions={actions}
          thread={composerThread}
          meta={meta}
          delivery={delivery}
          changes={latestChanges}
          stopArmed={stopArmed}
          autoFocus={landing ? true : undefined}
          beforeSend={beforeSend ?? undefined}
          onSend={options.autoScroll ? follow.follow : undefined}
        />
      </div>
      <QuoteSelection
        rootRef={rootRef}
        onQuote={(text) => composerApiRef.current?.quote(text)}
        /* A draft has no row to link an aside to. */
        onAside={
          meta && !meta.draft
            ? (text, x, y, asTab) => {
                const id = actions.startAside(sessionId, text)
                if (id) openAside({ id, x, y }, asTab)
              }
            : undefined
        }
      />
      {aside && <AsideWindow at={aside} actions={actions} onClose={closeAside} />}
      {/* The spacer that collapses. Nothing renders in it — its whole job is to
          be the bottom half of the centring while the thread is empty. */}
      <div className="col-start-1 row-start-3 min-w-0">{centred && dress?.strip}</div>
      {/* The morph layer: ghosts in flight are drawn here, over the docked
          composer and under the inspector's sheet. Empty at rest; its children
          are the engine's, never React's. `data-read-surface` gives a copied
          bubble the transcript's reading size. */}
      <div data-morph-layer="" data-read-surface="" aria-hidden className="morph-layer" />
    </div>
    </InspectorContext.Provider>
    </FilePreviewContext.Provider>
    </JumpPrepProvider>
    </ThreadIdContext.Provider>
    {rewindTarget && (
      <RewindDialog
        open={rewindTarget !== null}
        onOpenChange={(open) => {
          if (!open && !rewindBusy) setRewindTarget(null)
        }}
        turnLabel={rewindTarget.n > 0 ? `Turn ${rewindTarget.n}` : "this turn"}
        turnPreview={rewindTarget.text}
        canRewindConversation={canRewindConversation}
        /* A files restore needs a start snapshot: the chip the transcript
           draws for reviewed changes reads the same store slice
           (`turnChanges`). Measured files prove a snapshot exists; an unknown
           turn reads as available, with the server's 404 as the honest
           fallback — a wrongly-disabled row blocks a rewind that works, while
           a wrongly-enabled one just surfaces the refusal in-thread. */
        hasFiles={(() => {
          const changes = thread.turnChanges[rewindTarget.turnId]
          if (!changes) return true
          if (changes.files.length > 0) return true
          return !changes.unavailable
        })()}
        defaultScope={canRewindConversation ? "both" : "files"}
        busy={rewindBusy}
        onConfirm={confirmRewind}
      />
    )}
    </MessageScrollerProvider>
    </BackgroundCommandContext.Provider>
    </OpenuiActionsContext.Provider>
  )
}

/** Hands the thread dock this transcript's scroll-to-row, so the Agents panel
    can jump a transcript it is not inside. A component because the scroller's
    hook only answers under `MessageScrollerProvider`, which `ThreadView`
    itself renders. */
function PublishJump({
  locate,
  turnRow,
  loadTurn,
}: {
  locate: (id: string) => string | undefined
  turnRow: (turnId: string) => string | undefined
  loadTurn: (seq: number) => Promise<void>
}) {
  const target = React.useContext(ThreadJumpContext)
  const scrollToMessage = useTranscriptJump()
  React.useEffect(() => {
    if (!target) return
    target.current = (id, turn) => {
      const jump = (targetId: string) => {
        const row = locate(targetId)
        if (row) scrollToMessage(row, { align: "start", behavior: "smooth" })
      }
      const turnId = turn ? turnRow(turn.turnId) : undefined
      if (turnId) jump(turnId)
      else if (id && locate(id)) jump(id)
      /* Not loaded: its page, and then there. */
      else if (turn)
        void loadTurn(turn.seq).then(() => requestAnimationFrame(() => {
          const row = turnRow(turn.turnId)
          if (row) jump(row)
        }))
    }
    return () => {
      target.current = null
    }
  }, [target, locate, turnRow, loadTurn, scrollToMessage])
  return null
}
