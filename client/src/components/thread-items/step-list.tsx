import * as React from "react"
import { AnimatePresence, m } from "motion/react"
import { ChevronRightIcon } from "lucide-react"

import { DISCLOSE_EXIT, finishedOpening, foldTiming } from "@/components/step-row"
import { cn } from "@/lib/utils"

/* ── A group's list ── the pieces a group of steps is built from (index.css,
   "Steps are a timeline"): the header's band and chevron, the clip its rows
   are uncovered through, and the "N earlier steps" line that heads a peeking
   one. Constants and leaves: nothing here recurses back into the row tree, so
   it lives apart from the mutually recursive cluster in `rows.tsx`, which
   imports from here. */

/** How much of a running group stays on screen without being expanded. */
export const PEEK = 3

/* One clock for a group opening: the height its rows are uncovered on, and the
   same two timings told to the flight that carries the header's glyphs to
   their rows (lib/morph.ts), so a glyph is never ahead of the edge uncovering
   its row or behind it. */
export const LIST_OPEN = { duration: 0.4, ease: [0.16, 1, 0.3, 1] as const }
export const LIST_FOLD = { open: foldTiming(LIST_OPEN), close: foldTiming(DISCLOSE_EXIT) }

/** A group's header: a step's line, the whole of it the disclosure. The
    pointer's ground is the band's own (`index.css`, "A group is a card"
    of its tone"), so no `hover:bg-muted` here — that would paint over the tone
    the band is there to say. */
export const GROUP_HEAD =
  "group/fold step-line outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"

/* A note in a list keeps the steps' rhythm: a step's line stands 2px inside
   its row, so a note's first line does too. A message's `py-2` is the
   transcript's, where it parts two turns' worth of prose; between two steps it
   was 12px more than any step keeps from its neighbours. Matched on
   `data-align`, the message's own attribute — its `data-slot` is the context
   menu trigger's here. */
export const NOTE_RHYTHM = "[&>[data-align]]:py-0.5"

const WORDS = new Set(["agent", "user", "notice", "error"])

/** Whether a row in a list is words rather than a line of its own (prose, a
    message, a rule): the wrapper's `data-words`, which starts it on the title
    column with the steps' titles instead of on the glyphs' edge. */
export function listWords(kind: string): "" | undefined {
  return WORDS.has(kind) ? "" : undefined
}

/** The header's mark: the chevron, in the slot a step's glyph stands in, so a
    group's head and the rows under it share one column. It is a status node
    (`.step-node`): folded while the group works, its ring orbits it, and it
    brightens with the group's state rather than wearing a chip (index.css,
    "Steps are a timeline"). */
export function GroupChevron({ open, live, dir }: { open: boolean; live?: boolean; dir?: "rtl" | "ltr" | null }) {
  return (
    <span aria-hidden className="step-node">
      <ChevronRightIcon
        className={cn(
          "size-4 transition-[transform,color] duration-200",
          live ? "text-primary" : "text-muted-foreground",
          dir === "rtl" && "-scale-x-100",
          open && (dir === "rtl" ? "-rotate-90" : "rotate-90")
        )}
      />
    </span>
  )
}

/**
 * The clip a group's rows are uncovered through: its height opens and folds,
 * and the rows inside do nothing of their own — they stand where they will
 * stand and the edge passes over them. That is the whole of a group's motion
 * besides its glyphs' flight, and both are on `LIST_OPEN`'s clock: a row's
 * worth of separate entrances, each with its own delay, is what made a group
 * open as a dozen small movements instead of one.
 */
export function StepListClip({
  show,
  reduceMotion,
  children,
}: {
  show: boolean
  reduceMotion: boolean
  children: React.ReactNode
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  return (
    <AnimatePresence initial={false}>
      {show && (
        <m.div
          key="step-list-clip"
          ref={ref}
          initial={reduceMotion ? false : { height: 0 }}
          animate={{ height: "auto" }}
          exit={{ height: 0, transition: reduceMotion ? { duration: 0 } : DISCLOSE_EXIT }}
          transition={reduceMotion ? { duration: 0 } : LIST_OPEN}
          onAnimationStart={() => {
            /* Clipped below, open above: a row's glyph flies in from the
               header's ribbon, which stands over this box's top edge, and
               `overflow: hidden` would cut it. */
            if (ref.current) Object.assign(ref.current.style, { overflow: "visible", clipPath: "inset(-56px 0px 0px 0px)" })
          }}
          onAnimationComplete={(definition) => {
            if (finishedOpening(definition) && ref.current) ref.current.style.clipPath = ""
          }}
          className="overflow-hidden"
        >
          {children}
        </m.div>
      )}
    </AnimatePresence>
  )
}

/** "N earlier steps" — the top of a peeking list, a line like the steps under
    it with its words on the title column. */
export function EarlierSteps({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="step-line text-xs leading-6 text-muted-foreground outline-none hover:bg-(--step-hover) hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
    >
      <span aria-hidden className="h-6 w-4 shrink-0" />
      {count} earlier {count === 1 ? "step" : "steps"}
    </button>
  )
}

/* ── A group inside a group ──
   A group is not a tree. A group nested in a group's list is one row of it,
   drawn as a step row is (`StepRow` with `disclosure="end"` and a flush
   detail): it expands in place into a card whose rows stand edge to edge, on
   the same fold clock a tool call opens on, and nothing is ever indented under
   the row above it. This says whether a group is being drawn inside another;
   a worker's body says false again, because a worker is a surface of its own. */
export const StepNestContext = React.createContext(false)
