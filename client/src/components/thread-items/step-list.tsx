import * as React from "react"
import { ChevronRightIcon } from "lucide-react"

import { Spinner } from "@/components/ui/spinner"
import { DISCLOSE_EXIT, foldTiming } from "@/components/step-row"
import { cn } from "@/lib/utils"

/* ── A group's list ── the pieces a group of steps is built from (index.css,
   "Steps are a timeline"): the header's band and chevron, the list its rows
   are uncovered in, and the "N earlier steps" line that heads a peeking
   one. Constants and leaves: nothing here recurses back into the row tree, so
   it lives apart from the mutually recursive cluster in `rows.tsx`, which
   imports from here. */

/** How much of a running group stays on screen without being expanded. One,
    not three: a folded group that is still working is a line saying what it is
    doing, and three rows of it stood as tall as the answer the group was
    folded to make room for. The newest step is the one being written, so that
    is the one worth the room; anything earlier is a click away. */
export const PEEK = 1

/* One clock for a group opening. The list takes its height at once (no fold),
   so these two timings drive only the flight that carries the header's glyphs
   to their rows (lib/morph.ts). */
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
    (`.step-node`): folded while the group works, it wears the button's
    loading mark — a Spinner in the slot and the orbit arc round the disc
    (index.css, "Steps are a timeline") — and otherwise the chevron that turns
    as the group opens. */
export function GroupChevron({ open, live, dir }: { open: boolean; live?: boolean; dir?: "rtl" | "ltr" | null }) {
  const loading = live && !open
  return (
    <span
      aria-hidden
      data-state={loading ? "running" : undefined}
      className={cn("step-node", loading && "text-primary")}
    >
      {loading ? (
        <Spinner aria-hidden className="size-4" />
      ) : (
        <ChevronRightIcon
          className={cn(
            "size-4 transition-[transform,color] duration-200",
            live ? "text-primary" : "text-muted-foreground",
            dir === "rtl" && "-scale-x-100",
            open && (dir === "rtl" ? "-rotate-90" : "rotate-90")
          )}
        />
      )}
    </span>
  )
}

/**
 * A group's rows, uncovered at once: the list takes its height in the commit
 * that opens it, so the transcript below follows without waiting on a fold and
 * a row's glyph flying in from the header's ribbon is never cut by a clip.
 * Only the rows that are shown are drawn at all.
 */
export function StepListClip({
  show,
  children,
}: {
  show: boolean
  children: React.ReactNode
}) {
  if (!show) return null
  return <div className="overflow-visible">{children}</div>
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
