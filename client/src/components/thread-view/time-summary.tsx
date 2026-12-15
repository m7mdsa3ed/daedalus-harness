/* ── How long this thread has been at it ──
   The open turn's clock, and the thread's total behind it. Both were drawn for
   as long as the foot was one sentence with a `ran` reading beside it, which
   left two gaps: the total was recomputed by reading `turnDuration` in the card,
   and the whole summary vanished the moment a turn settled — so a thread that
   had just worked for four minutes said nothing at all about having done it.

   One component, one reading (`timingOf`), so the sentence and the number cannot
   disagree about which turn is being counted.

   The two figures are swapped by key rather than replaced: a turn's clock
   gaining its `total` half is a chip appearing beside it, and the pair
   cross-fades on the same clock the sentence uses (`harness-phase-swap`). The
   clock itself ticks every second and must NOT re-key anything — that is why it
   is a text node inside a keyed span, not a fresh key per second. */

import * as React from "react"

import { useNow } from "@/components/composer/agents-indicator"
import { formatDuration } from "@/lib/tokens"
import { ticking, type Timing } from "@/lib/thread/state"
import { cn } from "@/lib/utils"

/** The line's figures. `since` is the open turn's start; `settled` is what the
    thread's finished turns came to, as far as this device has read them. */
export function TimeSummary({ timing, className }: { timing: Timing; className?: string }) {
  /* Ticks only while a turn is open. A settled total does not move, and a clock
     re-rendering the foot once a second behind a fixed number is motion with
     nothing behind it. */
  const now = useNow(ticking(timing))
  const turnMs = timing.since !== null ? Math.max(0, now - timing.since) : null
  const total = timing.settled + (turnMs ?? 0)
  if (turnMs === null && timing.settled === 0) return null

  /* Keyed on which figures are shown, never on the values: the clock has to be
     allowed to change under the same element, or every second is a re-entrance. */
  const shape = turnMs === null ? "settled" : timing.settled > 0 ? "turn+total" : "turn"

  return (
    <span
      key={shape}
      className={cn("harness-phase-swap shrink-0 text-xs leading-6 text-muted-foreground tabular-nums", className)}
    >
      {turnMs !== null && <>{formatDuration(turnMs)}</>}
      {turnMs !== null && timing.settled > 0 && <span className="px-1 opacity-60">·</span>}
      {turnMs !== null && timing.settled > 0 ? (
        <span>{formatDuration(total)} total</span>
      ) : turnMs === null ? (
        <span>{formatDuration(timing.settled)}</span>
      ) : null}
    </span>
  )
}
