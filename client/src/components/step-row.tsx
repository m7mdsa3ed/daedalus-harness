/* ── The step row ── the one expandable line every tool, thought, plan and
   compaction draws through, plus the small clipboard/selection helpers the
   transcript rows share. Split out of thread-items so the leaf layouts
   (thread-cards) and the recursive row cluster (thread-items) can both use it
   without importing each other. */
import * as React from "react"
import { AnimatePresence, m, useReducedMotion } from "motion/react"
import { ChevronRightIcon } from "lucide-react"
import { toast } from "@/lib/toast"
import { reportError } from "@/lib/errors"
import { writeClipboard } from "@/lib/clipboard"
import { SmokeGlow } from "@/components/ui/smoke-glow"
import { FileBadge, CHIP } from "@/components/tool-parts"
import type { FileRange } from "@/lib/tools"
import { useLayoutOptionsContext } from "@/lib/layout-options"
import { leavePlace, nudge, pulse, takePlace, titleSettles, type FoldTiming } from "@/lib/morph"
import { cn } from "@/lib/utils"
import { useRowState } from "@/lib/row-open"
import { dominantTextDir, textDir } from "@/lib/text-direction"

export { textDir } from "@/lib/text-direction"

/* Right-clicking text the user has selected keeps the browser's own menu —
   native Copy works there. Ours only claims clicks on unselected content.
   stopPropagation keeps Base UI's document-level listener from cancelling
   the native menu (`PanelContextTrigger` honours it the same way). */
export function yieldToTextSelection(event: React.MouseEvent & { preventBaseUIHandler?: () => void }) {
  const selection = window.getSelection()
  if (selection && !selection.isCollapsed && selection.toString().trim()) {
    event.preventBaseUIHandler?.()
    event.stopPropagation()
  }
}

export function copyText(text: string) {
  writeClipboard(text)
    .then(() => toast.success("Copied"))
    .catch((err) => reportError(err, "Couldn't copy"))
}

/* Steps are a timeline (index.css, "Steps are a timeline"): each is one line -
   its status node, its title, its readings. The node says what the step is
   doing (`data-state`): an arc orbits it while the call is out, it breathes
   amber while it waits on the reader, it turns red when it failed, and it takes
   the success colour for one beat as it lands. The thing acted on is the
   headline; only a failure claims the trailing column with a word. Everything
   a step produced is folded behind the line until it is clicked, and opening
   it lifts the line into a card of the theme's own, its detail rising in
   under the title. */

/* ── Direction ── a step reads in the direction of its own text: an Arabic
   title puts the mark on the right and the title flush beside it, as one unit,
   instead of a right-aligned title drifting away from a left-hand mark. A run
   gives every step inside it one direction (`StepDirContext`), so its rail
   stays on one side. The literal caption (a command, a path) keeps its own
   direction and only aligns with the row. */
export const StepDirContext = React.createContext<"rtl" | "ltr" | null>(null)

/** The batch's tint on the app's chip, worn by a parallel group's
    "n in parallel" chip. Calls inside a batch carry no place chip of their
    own: the wash and the lanes already say which rows went out together, and
    a "2/3" on every title cost the line the width the title needed. */
/** The box a glyph stands in, in its row and in a folded group's ribbon
    (thread-items/run-chips.tsx): one size at both ends, so a flight between
    them is a move and nothing else. It is bare: the ring a state draws is the
    node's round it (`.step-node`, index.css "Steps are a timeline"), never a
    box of the glyph's own. */
export const GLYPH = "step-mark shrink-0"

export const BATCH_CHIP = "shrink-0 bg-primary/10 font-medium tabular-nums text-primary"

/* ── The fold's one clock ──
   Opening a step is one morph: the line's ground becomes the card (its fill,
   its ring, its lift, the room it takes from its neighbours), the box grows to
   hold the detail, and the detail rises in - all on these two timings, which
   index.css repeats as `--step-fold-open` / `--step-fold-close` for the frame.
   On three clocks (a 200ms fill, a 260ms height, a 320ms margin) the frame was
   finished before the box was, and on close it vanished at once while the
   detail was still folding. Closing is quicker and symmetric: the opening
   ease-out run backwards dropped most of the height in the first frame. */
export const DISCLOSE_EXIT = { duration: 0.26, ease: [0.4, 0, 0.2, 1] as const }
/** The open half of the same fold. Exported because the thought drawn as prose
    (`ThoughtBlock`) is the same disclosure by another shape, and the two must
    open on one clock rather than two that nearly agree. */
export const DISCLOSE_OPEN = { duration: 0.34, ease: [0.16, 1, 0.3, 1] as const }
/** A disclosure's motion timing, as the morph's (WAAPI: ms and a CSS curve). */
export const foldTiming = (motion: { duration: number; ease: readonly number[] }): FoldTiming => ({
  duration: motion.duration * 1000,
  easing: `cubic-bezier(${motion.ease.join(", ")})`,
})

/** Whether a finished animation was the *open* one. `onAnimationComplete` also
    fires for the exit, and restoring `overflow: visible` there painted every
    row at full size for the frame between "height reached 0" and removal —
    the flash on close. framer passes the target object, never "animate". */
export const finishedOpening = (definition: unknown) =>
  typeof definition === "object" && definition !== null && (definition as { height?: unknown }).height === "auto"

/**
 * A step's disclosure: the reader's answer when they have given one, else the
 * row's own default. Shared by `StepRow` and the rows that draw their own
 * shape over the same rules (a worker's line, thread-items/rows.tsx).
 */
export function useStepOpen(
  persistKey: string | undefined,
  defaultOpen: boolean,
  openSetting?: boolean | string,
  autoOpen?: boolean
): [boolean, (value: boolean | ((previous: boolean) => boolean)) => void] {
  /* The reader's own answer, or `null` while they have not given one. Whatever
     they last clicked outranks everything below until the view option moves. */
  /* Through `useRowState`: a dormant row's revival starts from the answer the
     reader gave before it went (`lib/row-open`), every other mount from null. */
  const [chosen, setChosen] = useRowState<boolean | null>(persistKey, null, openSetting)

  /* "This row opens by itself" is a fact that becomes true and then stays true:
     a streamed call mounts before there is any input to read, so `toolViewOf`
     answers `generic` — and the disclosure it would draw is nothing — until the
     arguments land and it becomes an `edit`. Latched during render rather than
     synced in an effect, so the row is open on the very commit that learns it
     (an effect-driven open depended on this component re-rendering *after* the
     one that raised `defaultOpen`, which is exactly what memo boundaries and
     StrictMode make unreliable). Latched only *toward* opening: a view that
     stops opening by default never closes a row the reader is reading. */
  const [latched, setLatched] = useRowState(persistKey && `${persistKey}:latched`, defaultOpen, openSetting)
  if (defaultOpen && !latched) setLatched(true)
  /* `autoOpen` is a two-way switch where `defaultOpen` is one-way: a live row is
     open while it is being written and folds the moment it stops, and only a
     click by the reader holds it past that. */
  const open = autoOpen === undefined ? (chosen ?? latched) : (chosen ?? autoOpen)
  const setOpen = (value: boolean | ((previous: boolean) => boolean)) =>
    setChosen(typeof value === "function" ? value(open) : value)

  /* The view option is the one thing that takes a row back from the reader —
     which is why "Show thinking" and "Expand tool output" appeared to do
     nothing before there was any re-sync at all: the context update reached
     every row and every row ignored it.

     Keyed on the option, NOT on the whole `defaultOpen`: the other half of that
     expression settles on its own mid-stream, and re-applying it here would
     re-open, behind the reader's back, every row they had closed while it
     streamed. Turning the setting *off* re-latches from `defaultOpen` too, which
     lands on the natural default rather than closing everything: an edit goes
     back to showing its diff, a read goes back to folded. */
  const latestDefault = React.useRef(defaultOpen)
  latestDefault.current = defaultOpen
  /* Skipped on mount rather than relying on it being a no-op there: a revived
     row mounts holding the reader's remembered answer, which this would undo. */
  const appliedSetting = React.useRef(openSetting)
  React.useEffect(() => {
    if (Object.is(appliedSetting.current, openSetting)) return
    appliedSetting.current = openSetting
    setLatched(latestDefault.current)
    setChosen(null)
  }, [openSetting, setChosen, setLatched])
  return [open, setOpen]
}

/* ── A step's trailing columns ──
   The elapsed clock, whatever the row filed as its `metric` (tokens, a stamp,
   a count) and the outcome word are ONE group with one type scale, one line
   box and one separator — not three siblings each bringing its own size and
   its own padding. That is what made a column of steps wobble: a 10px stamp
   beside an 11px figure beside a 24px line box, each aligned by whatever its
   own box happened to be. `h-6` pins the group to the row's FIRST line box, so
   a row that grew a caption keeps its meta on the title's line rather than
   drifting to the middle of two, and `items-center` makes the parts agree
   whatever padding they carry. */
export function StepMeta({ parts, className }: { parts: React.ReactNode[]; className?: string }) {
  const shown = parts.filter((part) => part !== null && part !== undefined && part !== false && part !== "")
  if (shown.length === 0) return null
  return (
    <span className={cn("flex h-6 shrink-0 items-center gap-1 text-xs tabular-nums text-muted-foreground", className)}>
      {shown.map((part, i) => (
        <React.Fragment key={i}>
          {i > 0 && (
            <span aria-hidden className="text-muted-foreground">
              ·
            </span>
          )}
          {part}
        </React.Fragment>
      ))}
    </span>
  )
}

/* ── A step's state ──
   One word on the row and on its node (`data-state`), read by the design in
   index.css ("Steps are a timeline"): `running` while the call is out,
   `waiting` while it is held on the reader's approval, `failed`, and `done`.
   A row with no status (a plan, a compaction) has none, and draws no ring. */
export type StepState = "running" | "waiting" | "failed" | "done"

export function stepStateOf(status: string | null | undefined, waiting = false): StepState | undefined {
  if (status === "failed") return "failed"
  if (status === "in_progress" || status === "pending") return waiting ? "waiting" : "running"
  if (status === "completed") return "done"
  return undefined
}

/** How long a settled node wears the success colour before it rests in grey:
    the length of `pulse`'s beat and the colour's own fade back. */
const SETTLE_MS = 900

/** A node whose step just finished well: `data-settled` (index.css) tints it
    in the success colour for one beat, and the node's colour transition eases
    it back. Written on the element rather than held in state — it is a moment,
    not a fact about the step, and a re-render must not replay it. */
export function settleMark(el: HTMLElement | null) {
  if (!el) return
  el.dataset.settled = ""
  window.setTimeout(() => {
    delete el.dataset.settled
  }, SETTLE_MS)
}

/** What an opened step shows, under its title. A detail the reader opened
    rises into the card a beat behind the box growing round it, and on close
    leaves first and quickly, so the box folds empty rather than cutting
    through content; one the row mounted with stands still. `enter` is read
    once, when it mounts. */
function StepDetail({ enter, go, flush, children }: { enter: boolean; go: boolean; flush: boolean; children: React.ReactNode }) {
  const [rises] = React.useState(enter)
  const hidden = { opacity: 0, y: -8, scale: 0.985 }
  return (
    <m.div
      className={flush ? "step-detail step-detail-flush" : "step-detail"}
      initial={rises ? hidden : false}
      animate={go || !rises ? { opacity: 1, y: 0, scale: 1 } : hidden}
      exit={{ opacity: 0, y: -4, scale: 0.99, transition: { duration: 0.14, ease: [0.4, 0, 1, 1] } }}
      transition={{ duration: 0.3, delay: 0.06, ease: [0.16, 1, 0.3, 1] }}
      style={{ transformOrigin: "top" }}
    >
      {children}
    </m.div>
  )
}

export function useElapsed(startedAt: number, active: boolean): number | null {
  const [ms, setMs] = React.useState<number | null>(null)
  React.useEffect(() => {
    if (!active) {
      setMs(null)
      return
    }
    const tick = () => setMs(Date.now() - startedAt)
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [startedAt, active])
  return ms
}

export function formatElapsed(ms: number): string {
  /* A step that took under a second says how many milliseconds; "0s" read as
     no reading at all. */
  const whole = Math.max(0, Math.round(ms))
  if (whole < 1000) return `${whole}ms`
  if (whole < 60_000) return `${Math.floor(whole / 1000)}s ${whole % 1000}ms`
  return `${Math.floor(whole / 60_000)}m ${Math.floor((whole % 60_000) / 1000)}s`
}

/* A step's clock in the width it has: the millisecond figure on a wide panel,
   a tenth of a second on a narrow one ("3s 120ms" → "3.1s"), where the
   readings share one line with the title and every character comes out of it. */
export function ElapsedFigure({ ms }: { ms: number }) {
  const full = formatElapsed(ms)
  const whole = Math.max(0, Math.round(ms))
  const short =
    whole < 1000 || whole >= 60_000
      ? full
      : whole < 10_000
        ? `${(Math.floor(whole / 100) / 10).toFixed(1)}s`
        : `${Math.floor(whole / 1000)}s`
  if (short === full) return full
  return (
    <>
      <span className="@panel-sm:hidden">{short}</span>
      <span className="hidden @panel-sm:inline">{full}</span>
    </>
  )
}

/* Memoized: one per transcript row, and a streaming turn re-renders the whole
   list if nothing stops it. The reducer leaves untouched items referentially
   stable, so memo lets a chunk re-render only the tail. `target`, `label` and
   `metric` arrive as ReactNode from the caller and are rebuilt on every render
   of the kind components below — those wrap this in memo too, so the node props
   they pass are rebuilt once per kind render, not unusably often. */
export const StepRow = React.memo(function StepRow({
  target,
  openTarget,
  caption,
  file,
  filePath,
  fileRange,
  chip,
  label,
  status,
  metric,
  control,
  detail,
  plainBody,
  below,
  firstRow,
  stackMeta = false,
  belowFlush = false,
  startedAt,
  endedAt,
  waitedMs,
  waitingSince,
  mono = true,
  defaultOpen = false,
  openSetting,
  autoOpen,
  open: controlledOpen,
  onOpenChange,
  plain = false,
  muted = false,
  persistKey,
  icon: Icon,
  iconAccent,
  disclosure = "mark",
  detailFlush = false,
  framed = false,
  dir,
}: {
  /** A tool call standing on its own, outside any group: drawn in a group
      card's shell (`.step[data-framed]`), so a lone call and a group beside it
      read as the same object - one holding one row. */
  framed?: boolean
  /** Where the row says it opens: the chevron in the glyph's slot on hover
      (`mark`, a tool call), or a chevron at the line's end that turns as it
      opens (`end`, a group of steps inside a group - the row that holds rows). */
  disclosure?: "mark" | "end"
  /** The detail is a list of rows of its own: it fills the card edge to edge
      with no padding of its own, so the rows inside keep the line's geometry
      and nothing is indented. */
  detailFlush?: boolean
  /** Overrides the direction read from `target` — a node target (a live
      thought's shimmer) has none of its own. */
  dir?: "rtl" | "ltr"
  target: React.ReactNode
  /** Title content used while the row is expanded. */
  openTarget?: React.ReactNode
  /** A second, quieter line under the target — the literal thing invoked when
      the target is the agent's prose *about* it (see `toolHeading`). */
  caption?: string
  /** A file the row acted on, drawn as a badge chip next to the target — the
      path is elided to its basename so "Read /path/to/file" reads as "Read" +
      a `file` chip rather than an elided mono line. */
  file?: string
  /** The full path behind the badge, for its tooltip. */
  filePath?: string
  /** The lines the row was about, so opening the badge lands on them and tints
      them rather than opening the file at the top. */
  fileRange?: FileRange
  /** A chip after the target for what acted rather than what was acted on: the
      MCP integration that took the call (`McpServerChip`). Its own slot beside
      `file` because the two say the same kind of thing — the row, then the thing
      it happened to or through — and a row never has both. */
  chip?: React.ReactNode
  /** The trailing word. Optional: a row whose leading icon already says what
      kind of step it is (every tool, plan and compaction row does) prints
      nothing here, and only a failure claims the column. A node, so a live row
      can hang a dot off its word (see the thought row's `ThinkingLabel`). */
  label?: React.ReactNode
  status: string | null
  /** The trailing readings, in the order they are read — a count, a cost, a
      stamp. A LIST, not a node: the row joins them with the one separator and
      the one type scale (`StepMeta`), because a caller building its own
      `{" · "}` chain is a caller inventing its own spacing. Falsy entries are
      dropped, so a call site states what it has and never what it does not. */
  metric?: React.ReactNode[]
  /** A control at the very end of the row — a run's hold toggle. Its own slot
      rather than the tail of `metric`: it is a button, not a reading, so it
      takes the row's gap instead of a separator dot in front of it. */
  control?: React.ReactNode
  detail?: React.ReactNode
  /** The plain shape's body, as a function of disclosure state — so the SAME
      nodes are mounted on both sides of the fold. Rendering two different
      elements for the two states is a swap, and a swap is a remount: whatever
      animates a fold (a thought's block, say) never sees the transition at
      all. Supplying this makes the row expandable on its own. */
  plainBody?: (open: boolean) => React.ReactNode
  /** Content beside the title, on its first row rather than underneath. */
  firstRow?: React.ReactNode
  /** Below `@panel-sm` the readings (clock, tokens, outcome) take a line of
      their own under the title, indented to it, instead of sharing its line
      and leaving it two letters. For a row whose title is a name worth
      reading whole — a subagent or a workflow step. */
  stackMeta?: boolean
  /** A strip under the header that stays whether or not the row is open —
      the step's outcome in chips (the pages a web search returned, the page
      a fetch read). The detail is what you open to read; this is what you
      see without opening it. A render function can vary it with disclosure
      state when the detail contains the same content at greater depth. */
  below?: React.ReactNode | ((open: boolean, setOpen: (open: boolean) => void) => React.ReactNode)
  /** Start `below` at the row's own edge rather than under its title: a strip
      that hangs a rail off the mark (a subagent's latest steps) brings its own
      indent, and the title's on top of it cost a nested worker 22px a level. */
  belowFlush?: boolean
  /** When the step began. With `endedAt` it is a length: while the step is
      live the row ticks from it, and once it has stopped the two together are
      how long it took — the half a replay has to bring with it, since the
      ticking one does not survive a reload. */
  startedAt?: number
  /** When the step stopped. Absent on a step still running, and on one whose
      runtime never said. */
  endedAt?: number
  /** Time the step spent waiting on the reader's approval, taken out of its
      length: `waitedMs` for answered asks, `waitingSince` for one still open
      (the clock stands still until it is answered). */
  waitedMs?: number
  waitingSince?: number
  mono?: boolean
  /** Start expanded — edits show their diff without a click (see ToolStep). */
  defaultOpen?: boolean
  /** The view option behind `defaultOpen`, when one of them is. Changing it
      re-applies `defaultOpen` to a row that is already on screen; see below for
      why that is a separate prop rather than just watching `defaultOpen`. */
  openSetting?: boolean | string
  /** Open for exactly as long as this is true — the row is a *live view*, read
      while it is still being written. Unlike `defaultOpen`, whose latch only
      ever opens, this closes the row again the moment the value goes false; a
      click still outranks it, so a reader who opened the folded detail keeps it
      open. `undefined` leaves the row on the ordinary latch. */
  autoOpen?: boolean
  /** The disclosure state owned by the caller instead of this row — for a row
      whose glyph flight (`useMarkMorph`) has to see the fold flip in the same
      render. Paired with `onOpenChange`; the row still decides when it is
      expandable. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Draw the row like plain transcript prose, without step chrome or gutter. */
  plain?: boolean
  /** Keep the title's muted voice even while the row is open or at work. Every
      other step turns to ink when opened, because what it opened onto is the
      thing being read; a thought's title is its clock over prose that is
      already a step quieter than the answer, so it stays quiet (`muted`, the
      thought drawn as a step). A failure still claims the colour. */
  muted?: boolean
  /** The item this row draws, so the reader's open/closed answer survives the
      row going dormant and coming back (`lib/row-open`). */
  persistKey?: string
  /** Leading mark. On an expandable row it swaps for a chevron on hover, so
      the disclosure affordance appears where the eye already is instead of at
      the far end of the line. */
  icon?: React.ComponentType<{ className?: string }>
  /** The glyph's own colour — a kind accent ("a shell command is zinc, a
      thought is sky, a tool is violet"). When absent the glyph keeps the
      neutral voice, so the rows that are not work-bearing steps (a plan, a
      compaction) stay quiet; a failure still claims the colour. */
  iconAccent?: string
}) {
  /* Controlled, the caller owns the remembered answer too: a second reader of
     the same `persistKey` in row memory would write two copies of one click. */
  const [ownOpen, setOwnOpen] = useStepOpen(controlledOpen !== undefined ? undefined : persistKey, defaultOpen, openSetting, autoOpen)
  const open = controlledOpen ?? ownOpen
  const setOpen = React.useCallback(
    (value: boolean | ((previous: boolean) => boolean)) => {
      const next = typeof value === "function" ? value(open) : value
      if (controlledOpen !== undefined) onOpenChange?.(next)
      else setOwnOpen(next)
    },
    [controlledOpen, onOpenChange, open, setOwnOpen]
  )
  const expandable =
    plainBody !== undefined || (detail !== undefined && detail !== null && detail !== false)
  const { calmMotion } = useLayoutOptionsContext()
  const systemReducedMotion = useReducedMotion()
  const reduceMotion = calmMotion || systemReducedMotion
  const detailClipRef = React.useRef<HTMLDivElement>(null)
  /* The detail opens as a plain reveal — its height, then its content fading
     in a beat behind — not grown out of the mark: a box scaling out of a 20px
     glyph while its height also animated read as two effects fighting. */
  const markRef = React.useRef<HTMLSpanElement>(null)
  /* The same step, regrouped: it travels from where it stood rather than
     rising in again (lib/morph.ts, "The same row, somewhere else"). */
  const rootRef = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (!persistKey) return
    const el = rootRef.current
    takePlace(persistKey, el)
    return () => leavePlace(persistKey, el)
  }, [persistKey])
  /* Running, then not: the mark takes the result with one beat, or flinches
     at a failure. A step that finished well also wears the success colour for
     the length of that beat (`settleMark`), so the moment work lands is seen
     and not only the grey it rests in afterwards. */
  const wasActive = React.useRef(status === "in_progress" || status === "pending")
  React.useEffect(() => {
    const now = status === "in_progress" || status === "pending"
    if (wasActive.current && !now && !reduceMotion) {
      if (status === "failed") nudge(markRef.current)
      else {
        settleMark(markRef.current)
        pulse(markRef.current)
      }
    }
    wasActive.current = now
  }, [status, reduceMotion])
  /* Whether the row stood before its detail mounted: only a detail the reader
     opened slides in, never one a row mounted with (an edit's diff on replay). */
  const mounted = React.useRef(false)
  React.useEffect(() => {
    mounted.current = true
  }, [])
  /* While the detail folds away the card is still a card, shrinking with it
     (`data-closing`, index.css): its frame eases back to a line on the fold's
     clock rather than the pointer's. Cleared when the fold has finished. */
  const [closing, setClosing] = React.useState(false)
  /* Opening mounts the whole detail - a diff, a highlighted command output -
     and that commit is a long frame (measured at 130-580ms). Started in it,
     the morph's clock ran out before the first frame was painted: the box
     appeared at 90% of its height and the card's fill was already done. So
     the card and the box start together on the first frame *after* the detail
     has painted (`grown`); the detail is mounted, folded, in between. */
  const [grown, setGrown] = React.useState(open)
  React.useEffect(() => {
    if (!open || reduceMotion) return setGrown(open)
    const frame = requestAnimationFrame(() => setGrown(true))
    return () => cancelAnimationFrame(frame)
  }, [open, reduceMotion])
  const wasOpen = React.useRef(open)
  React.useLayoutEffect(() => {
    if (wasOpen.current === open) return
    wasOpen.current = open
    setClosing(!open && !reduceMotion)
  }, [open, reduceMotion])
  const belowContent = typeof below === "function" ? below(open, setOpen) : below
  const active = status === "in_progress" || status === "pending"
  /* The title is one element for as long as the step runs, so a command
     streaming in is rewritten in place; settling onto different words (the
     call's final title) is a new sentence, and mounts as one
     (`harness-phase-swap`, index.css). Read in render, like the morphs: the
     key has to change in the commit that changes the words. */
  const title = open && openTarget !== undefined ? openTarget : target
  const titleWas = React.useRef({ active, title })
  const titleSwaps = React.useRef(0)
  if (titleWas.current.active !== active || titleWas.current.title !== title) {
    if (!reduceMotion && titleSettles(titleWas.current, { active, title })) titleSwaps.current += 1
    titleWas.current = { active, title }
  }
  const failed = status === "failed"
  const runStart = (startedAt ?? 0) + (waitedMs ?? 0)
  const waiting = waitingSince !== undefined
  const ticking = useElapsed(runStart, active && startedAt !== undefined && !waiting)
  const elapsedMs = waiting && active && startedAt !== undefined ? Math.max(0, waitingSince - runStart) : ticking
  /* A step that has stopped, whose two ends both came with its updates: the
     figure is the step's own wall time and not this device's guess at it. A
     live counter cannot cover this — it stops ticking with the stream that fed
     it, and a reloaded transcript still has to say how long the step took. Same
     reading either way, so it takes the same gate and formatter below. */
  const settledMs =
    !active && startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt
      ? Math.max(0, endedAt - startedAt - (waitedMs ?? 0))
      : null
  const runDir = React.useContext(StepDirContext)
  const d = runDir ?? dir ?? dominantTextDir(typeof target === "string" ? target : caption)
  /* The glyph wears its kind's colour, on a soft disc of the same hue
     (`.step-node`, index.css "Steps are a timeline"), so a list reads by what
     kind of work each line was; state is drawn over it - the ring while the
     step is out, the negative colour when it failed, the success flash as it
     lands. A row with no kind (a plan, a compaction) stays grey. */
  const tone = failed ? "text-destructive" : (iconAccent ?? (active ? "text-primary" : "text-muted-foreground"))
  const state = stepStateOf(status, waiting)

  return (
    <div
      ref={rootRef}
      dir={d}
      data-open={!plain && expandable && open && grown ? "" : undefined}
      data-closing={!plain && closing ? "" : undefined}
      data-tone={failed ? "failed" : undefined}
      data-state={plain ? undefined : state}
      data-framed={!plain && framed ? "" : undefined}
      className={plain ? undefined : "step"}
    >
      {/* The row is the wrapper, not the button. The trailing columns — the
          metric and the label — sit OUTSIDE the disclosure control, because
          the metric is a popover trigger (a step's tokens carry the same
          breakdown a turn's do) and a button may not hold a button. The
          wrapper is the hover ground and the `group/step`, so the tint covers
          the whole line and the chevron swaps in when the pointer is anywhere
          on it. */}
      <div
        className={cn(
          // items-start, not items-baseline: the target span is `truncate`
          // (overflow: hidden), so its baseline is its bottom edge. Every
          // child is a leading-6 line box (the mark is given the same height),
          // so starting them lines them up exactly — and a row that grew a
          // caption keeps its readings pinned to the first line rather than
          // drifting to the middle of two.
          "group/step",
          plain ? "flex w-full min-w-0 items-start" : "step-line",
          /* The disclosure's focus is drawn on the whole rounded line, the
             readings included, not as a square outline round the button. */
          "has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-inset has-[>button:focus-visible]:ring-ring/50",
          stackMeta && "flex-wrap @panel-sm:flex-nowrap"
        )}
      >
        <button
          type="button"
          disabled={!expandable}
          onClick={() => setOpen((o) => !o)}
          aria-expanded={expandable ? open : undefined}
          className={cn("flex min-w-0 flex-1 items-start gap-2 text-start outline-none focus-visible:outline-none", plain && "gap-0", stackMeta && "basis-full @panel-sm:basis-0")}
        >
          {!plain && Icon && (
            <span
              ref={markRef}
              data-state={state}
              className={cn(
                // The slot occupies a whole line box (`h-6`), so the glyph is
                // centred on the title's line rather than hung off its top. It
                // is the step's status node (`.step-node`, index.css): the ring
                // round it says running, waiting or failed. The row assembles
                // mark → title → command (`harness-part-in`); the mark is part 0.
                "step-node harness-mark-in",
                tone
              )}
            >
              {/* Bare: the glyph in its kind's colour, with no tile behind it,
                  in a box named for the glyph that stands for this step in a
                  folded group's ribbon — the two are one mark, the same size,
                  so opening the group carries each to its row (lib/morph.ts).
                  Where the row opens, the chevron stands in for the glyph on
                  hover and while it is open, so the affordance appears where
                  the eye already is. */}
              <span data-step-mark={persistKey} className={GLYPH}>
                <Icon
                  className={cn(
                    "step-glyph size-4",
                    expandable && disclosure === "mark" && (open ? "opacity-0" : "group-hover/step:opacity-0")
                  )}
                />
              </span>
              {expandable && disclosure === "mark" && (
                <ChevronRightIcon
                  aria-hidden
                  className={cn(
                    "absolute size-4 text-muted-foreground transition-[opacity,transform] duration-(--step-fold-open) ease-surface",
                    d === "rtl" && "-scale-x-100",
                    open
                      ? d === "rtl" ? "-rotate-90 opacity-100" : "rotate-90 opacity-100"
                      : "opacity-0 group-hover/step:opacity-100"
                  )}
                />
              )}
            </span>
          )}
          {plain ? (
            <div className="min-w-0 flex-1 text-start text-sm leading-relaxed text-muted-foreground">
              {plainBody ? plainBody(open) : detail}
            </div>
          ) : (
            <span className="flex min-w-0 flex-1 flex-col">
              <div className="harness-part-in harness-wipe-in [--part-i:1] flex min-w-0 items-baseline gap-2">
                <span
                  key={titleSwaps.current}
                  className={cn(
                    "min-w-0 truncate text-sm leading-6 transition-colors duration-300",
                    mono && "font-mono",
                    /* A step is quieter than the answer it serves: muted at
                       rest, ink when pointed at, opened or at work (index.css,
                       "Steps are quieter than the answer"). */
                    failed
                      ? "text-destructive"
                      : open || active
                        ? muted
                          ? "text-muted-foreground"
                          : "text-foreground"
                        : "text-muted-foreground group-hover/step:text-foreground",
                    /* Only on a title that replaced another: the first one
                       arrives with its row (`harness-part-in`). */
                    titleSwaps.current > 0 && "harness-phase-swap"
                  )}
                >
                  {title}
                </span>
                {chip}
                {file && <FileBadge file={file} filePath={filePath} range={fileRange} />}
              </div>
              {caption && (
                <span
                  dir={dominantTextDir(caption)}
                  className={cn(
                    "harness-part-in [--part-i:2] -mt-1 min-w-0 truncate text-xs leading-5 text-muted-foreground/75",
                    dominantTextDir(caption) === "rtl" ? "text-right" : "text-left",
                    mono && "font-mono"
                  )}
                >
                  {caption}
                </span>
              )}
            </span>
          )}

        </button>
        {firstRow}
        {/* Every reading the row has, in one line box. The clock leads (it is
            the one that ticks), the caller's own readings follow, and the
            outcome word ends the line — a failure still claims the column, in
            its own colour, but at the group's size and not its own. */}
        <StepMeta
          className={stackMeta ? "ps-7 @panel-sm:ps-0" : undefined}
          parts={[
            /* A live clock waits two seconds before it ticks (a quick call
               should not flash a counter); a settled step always says how
               long it took, the quick ones included. */
            elapsedMs !== null ? (elapsedMs >= 2000 ? <ElapsedFigure ms={elapsedMs} /> : null) : settledMs !== null ? <ElapsedFigure ms={settledMs} /> : null,
            ...(metric ?? []),
            failed ? <span className="text-destructive">failed</span> : label,
          ]}
        />
        {control}
        {expandable && disclosure === "end" && (
          /* Pointer-only: the title's button is the control a keyboard and a
             screen reader get, and it already says expanded or not. */
          <span aria-hidden onClick={() => setOpen((o) => !o)} className="flex h-6 shrink-0 cursor-pointer items-center">
            <ChevronRightIcon
              className={cn(
                "step-chevron text-muted-foreground transition-transform duration-(--step-fold-open) ease-surface group-hover/step:text-foreground",
                d === "rtl" && "-scale-x-100",
                open ? (d === "rtl" ? "-rotate-90" : "rotate-90") : "group-hover/step:translate-x-0.5"
              )}
            />
          </span>
        )}
        {/* A step at work smokes, as the composer does while a turn runs:
            a haze in the kind's own colour breathing through the line
            (`SmokeGlow`, the composer's light). It replaced a ring orbiting
            the glyph and a light running along the foot - two motions on one
            row, both mechanical. */}
        {!plain && (state === "running" || state === "waiting") && (
          <SmokeGlow
            colors={["currentColor"]}
            paused={reduceMotion || state === "waiting"}
            className={cn("step-smoke inset-y-0", state === "waiting" ? "text-warning" : (iconAccent ?? "text-primary"))}
          />
        )}
      </div>

      {belowContent && (
        /* `empty:hidden`: `below` is often a component that renders nothing
           for this call, which React cannot see from here — and an empty box
           still kept its `mb-1`, 4px of blank under every such row. */
        <div className={cn("harness-fade-in mb-1 min-w-0 empty:hidden", !belowFlush && !plain && "step-below")}>{belowContent}</div>
      )}
      {/* The disclosure animates its own height so the surrounding transcript
          follows the content into place rather than jumping. Content is
          clipped only during this short transition; once open it returns to
          natural height and can stream or scroll normally. */}
      <AnimatePresence initial={false} onExitComplete={() => setClosing(false)}>
        {expandable && open && !plain && (
          <m.div
            key="step-detail-clip"
            ref={detailClipRef}
            /* The box only: the detail inside fades and rises on its own
               (`StepDetail`), so the height reads as the card growing. */
            initial={reduceMotion ? false : { height: 0 }}
            animate={{ height: grown ? "auto" : 0 }}
            exit={{ height: 0, transition: reduceMotion ? { duration: 0 } : DISCLOSE_EXIT }}
            transition={reduceMotion ? { duration: 0 } : DISCLOSE_OPEN}
            onAnimationStart={() => {
              const el = detailClipRef.current
              if (!el) return
              /* The glyphs an open group's row carries home fly in over this
                 box's top edge (`useMarkMorph`), which `overflow: hidden`
                 would clip — `StepListClip` solves the same thing the same
                 way (over the top by the flight's room, never below). */
              if (detailFlush) Object.assign(el.style, { overflow: "visible", clipPath: "inset(-56px 0px 0px 0px)" })
              else el.style.overflow = "hidden"
            }}
            onAnimationComplete={(definition) => {
              const el = detailClipRef.current
              if (!finishedOpening(definition) || !el) return
              el.style.overflow = "visible"
              if (detailFlush) el.style.clipPath = ""
            }}
            className="overflow-hidden"
          >
            {/* Spacing lives inside the clip (`.step-detail`'s padding): a
                margin on the animated box is outside its height and snapped
                away after every collapse. */}
            <StepDetail enter={mounted.current && !reduceMotion} go={grown} flush={detailFlush}>
              {detail}
            </StepDetail>
          </m.div>
        )}
      </AnimatePresence>
    </div>
  )
})
StepRow.displayName = "StepRow"
