/* ── The stand-in while a thread is being read ── drawn only for a thread that
   is *opening and has nothing yet*, and taken away by the first item that
   lands.

   A skeleton used to live in the transcript unconditionally and was removed
   for a good reason: it claimed a shape for content nobody had seen yet, and on
   a thread that turned out to be empty it was a lie twice over. Both halves of
   that are gated here instead of argued away — it is never drawn for a draft
   (which has no transcript to load), and it never outlives the first real row,
   so the only thread it can lie about is one whose journal comes back empty.
   The wait at the foot (`ThreadStatus`) still owns the *words*; this owns the
   fact that the pane is not blank while they are said.

   ── It is the whole thread's layout, not a block in the middle ──
   It used to be a handful of bars sitting in the transcript flow, so while a
   thread opened the column hung in the middle of a blank pane — the same place
   the opening conversation would be, which is not where a transcript lives. It
   now takes the panel edge to edge the way a loaded thread does: the transcript
   column starts under the header and runs most of the height, and the composer
   card sits docked at the foot. So the first real rows land where the placeholders
   already stood.

   ── Drawn in the transcript's own shapes ──
   Each placeholder is the geometry of the row it stands for: your message is a
   bubble on the right, a step is a 20px mark with its title on the step column
   (`StepRow`), the answer is body-height lines. The bars sweep
   (`skeleton-shimmer`, the sidebar's) rather than pulse, a beat apart down the
   column. */
import * as React from "react"

import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

/** The sidebar's sweep in place of the stock pulse. */
const SHIMMER = "animate-none skeleton-shimmer"

/** A bar that sweeps a beat after the one above it: `order` is its place down
    the column, so the band reads as one wave rather than every bar at once. */
function Bar({ order, className }: { order: number; className?: string }) {
  return <Skeleton className={cn(SHIMMER, className)} style={{ animationDelay: `${order * 110}ms` }} />
}

/** One step: the mark's tile, then the title on the title column. */
function StepLine({ order, width }: { order: number; width: string }) {
  return (
    <div className="flex h-7 items-center gap-2 py-0.5">
      <Bar order={order} className="size-5 shrink-0 rounded-[6px]" />
      <Bar order={order} className={cn("h-3 rounded-full", width)} />
    </div>
  )
}

/** Fixed widths, not random: a skeleton that reshuffles on every render is
    motion about nothing. The rows fill the column top to bottom so the pane is
    the thread's own shape rather than a short block floating in it. */
function TranscriptRows() {
  const rows: React.ReactNode[] = [
    // Your message: the sent bubble, hugging the right edge.
    <div key="you-1" className="flex justify-end py-2">
      <Bar order={0} className="h-10 w-3/5 max-w-sm rounded-2xl" />
    </div>,
    // The work: steps on the title column.
    <div key="steps-1" className="py-1">
      <StepLine order={1} width="w-44 max-w-[60%]" />
      <StepLine order={2} width="w-32 max-w-[45%]" />
      <StepLine order={3} width="w-40 max-w-[55%]" />
    </div>,
    // The answer: body-height lines with the paragraph's ragged end.
    <div key="answer-1" className="space-y-2.5 py-2">
      <Bar order={4} className="h-3 w-full rounded-full" />
      <Bar order={5} className="h-3 w-11/12 rounded-full" />
      <Bar order={6} className="h-3 w-4/5 rounded-full" />
      <Bar order={7} className="h-3 w-3/5 rounded-full" />
    </div>,
    // A second turn, so the column reads as a conversation and not one row.
    <div key="you-2" className="flex justify-end py-2">
      <Bar order={8} className="h-10 w-2/5 max-w-xs rounded-2xl" />
    </div>,
    <div key="steps-2" className="py-1">
      <StepLine order={9} width="w-36 max-w-[50%]" />
      <StepLine order={10} width="w-48 max-w-[65%]" />
    </div>,
    <div key="answer-2" className="space-y-2.5 py-2">
      <Bar order={11} className="h-3 w-full rounded-full" />
      <Bar order={12} className="h-3 w-11/12 rounded-full" />
      <Bar order={13} className="h-3 w-2/3 rounded-full" />
    </div>,
  ]
  return (
    <div aria-hidden className="flex flex-col gap-2 opacity-70">
      {rows.map((row, i) => (
        <div key={i} className="harness-fade-in">
          {row}
        </div>
      ))}
    </div>
  )
}

/** The composer card docked at the thread's foot, in the composer's own width
    and round, so the box the reader is about to type into is where it stands. */
function ComposerPlaceholder() {
  return (
    <div aria-hidden className="pointer-events-none relative px-4 pt-1 pb-[max(0.75rem,var(--safe-bottom))] opacity-70">
      <div className="mx-auto w-full max-w-[var(--harness-composer-width)]">
        <div className="composer-grid rounded-composer p-composer-pad ring-1 ring-edge">
          <div className="mb-2 flex flex-col gap-2">
            <Bar order={14} className="h-3.5 w-2/3 rounded-full" />
            <Bar order={15} className="h-3.5 w-1/3 rounded-full" />
          </div>
          <div className="flex items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2">
              <Bar order={16} className="size-6 rounded-full" />
              <Bar order={17} className="h-4 w-20 rounded-full" />
            </div>
            <Bar order={18} className="size-7 rounded-full" />
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * The stand-in for a thread that is opening: the transcript column from the
 * top of the panel down, and the composer docked at the foot. Fills whatever
 * box it is given, so the panel never shows a short block hovering in its
 * middle while the journal is read.
 */
export function ThreadSkeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      aria-busy="true"
      className={cn("flex h-full min-h-0 w-full flex-1 flex-col", className)}
    >
      <div className="min-h-0 flex-1 overflow-hidden pt-[var(--dock-content-overlap,var(--app-header-h))]">
        <div className="mx-auto w-full max-w-[var(--harness-chat-width)] px-4 py-4">
          <TranscriptRows />
        </div>
      </div>
      <ComposerPlaceholder />
    </div>
  )
}
