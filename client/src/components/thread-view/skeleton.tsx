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

   ── It is drawn in the transcript's own shapes ──
   It used to be three grey blocks flush to the left edge, which looked like
   nothing the thread then became. Each placeholder here is the geometry of the
   row it stands for: your message is a bubble on the right, a step is a 20px
   mark with its title on the 28px column (`StepRow`), the answer is body-height
   lines. So the first real rows land roughly where the eye was already looking.
   The bars sweep (`skeleton-shimmer`, the sidebar's) rather than pulse, a beat
   apart down the column, and the rows rise in one after another. */
import * as React from "react"

import { Skeleton } from "@/components/ui/skeleton"
import { cn, stagger } from "@/lib/utils"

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
    motion about nothing. */
export function ThreadSkeleton() {
  const rows: React.ReactNode[] = [
    // Your message: the sent bubble, hugging the right edge.
    <div key="you" className="flex justify-end py-2">
      <Bar order={0} className="h-10 w-3/5 max-w-sm rounded-2xl" />
    </div>,
    // The work: two steps on the title column.
    <div key="steps" className="py-1">
      <StepLine order={1} width="w-44 max-w-[60%]" />
      <StepLine order={2} width="w-32 max-w-[45%]" />
    </div>,
    // The answer: body-height lines with the paragraph's ragged end.
    <div key="answer" className="space-y-2.5 py-2">
      <Bar order={3} className="h-3 w-full rounded-full" />
      <Bar order={4} className="h-3 w-11/12 rounded-full" />
      <Bar order={5} className="h-3 w-3/5 rounded-full" />
    </div>,
  ]
  return (
    <div aria-hidden className="flex flex-col gap-2 pt-2 opacity-70">
      {rows.map((row, i) => (
        <div key={i} className="harness-item-in" style={stagger(i)}>
          {row}
        </div>
      ))}
    </div>
  )
}
