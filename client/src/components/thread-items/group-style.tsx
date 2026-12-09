/* ── How a group of calls is bracketed ──
   A parallel batch is one set of calls, and this module is the one answer for
   how a set is drawn, so `ToolRun` reads a treatment rather than spelling
   `bg-… divide-…` inline.

   The treatment is a **lane wash**: one tinted ground, no border, holding the
   header, a strip of lanes that draws each call's
   span against the batch's own clock, and the calls on the run's rail with a
   hairline between them. The ledger before it (rules above, below and between)
   said "these belong together" but not the one thing a batch is — calls that
   ran *at the same time*. The lanes say it without a word: overlapping bars
   are the overlap, a long bar is the slow call holding the batch up.

   ── One column ──
   The frame sits **exactly on the transcript's column** — both edges on the
   same lines as the thinking card, a todo card and the prose. It used to bleed
   4px past them to keep its inner rows on the step rows' lines, and that read
   as a box out of line with everything beside it; a card holds its contents
   inset, like the thinking card does.

   ── Two shapes ──
   A parallel batch is calls *at the same time*, so its strip is lanes on the
   batch's clock. A `repl` script's calls are a *sequence* the code made, so its
   strip is a ribbon: one segment per call, in order. Both colour each call by
   its kind (`KIND_BARS`), the hue its step row's mark wears — grey bars read
   as a loading skeleton, not as a reading. */
import * as React from "react"
import { formatElapsed } from "@/components/step-row"
import { KIND_BARS } from "@/components/tool-parts"
import type { ToolItem } from "@/lib/store"
import { toolKindOf, webInput } from "@/lib/tools"
import { cn } from "@/lib/utils"

export interface GroupTreatment {
  /** The box holding the header, the lanes and the calls — their ground,
   *  because the calls sit inside it. */
  frame: string
}

/* A card on the column: the app's edge tone over a faint ground, `px-2` so the
   rows inside — which carry StepRow's `-mx-1 px-1` hover bleed — have the room
   to bleed into and still clear the edge. A live group takes the accent on the
   same weight, so "still coming back" is said by hue rather than by a heavier
   box.

   **The edge is a `border`, not the card's `ring-1`.** A ring is a box-shadow
   painted *outside* the border box, and every ancestor this group is drawn
   through clips — the run's fold, `MessageScrollerItem`, the turn's own frame —
   so the ring was cut at the top and bottom, and a clip that is `overflow:
   hidden` only while its opening animation runs cut it on the sides too: a
   group that was already open on mount rendered through a permanently clipped
   ancestor. Padding the clips (`-mb-1 pb-1`) treated one clip as the only one
   and paid for it in the layout; a border is painted inside its own box and
   needs no room. `kit.tsx`'s `PAGE_FRAME` states the same rule for the drawn
   answers' frames, for the same reason. The transition names the border colour
   for the live flip, and the wash — an inset shadow — comes with it. */
export function groupTreatment(live: boolean, nested = false): GroupTreatment {
  return {
    frame: cn(
      /* One inset on every side, measured to what the frame holds: `py-1`
         against `px-2`, because the header and every step row carry a `-mx-1
         px-1` hover bleed sideways and only `py-0.5` vertically. Their grounds
         therefore land 4px inside the border on all four sides, and their text
         8px. `pt-2` used to put the header 8px down but 4px in. */
      "rounded-xl border px-2 py-1 transition-[border-color,background-color] duration-300",
      /* A group inside another group's frame keeps the edge but not the wash:
         two tinted grounds stacked read as two different surfaces, when it is
         one kind of thing one level down. It also reaches 4px past the
         parent's content box at the end, the same bleed a step row's hover
         ground takes, so a nested card that ends its parent sits 4px from the
         parent's edge at both the side and the bottom (it was 8 and 4). The
         start edge is the rail's indent and stays put. */
      nested ? "-me-1 w-[calc(100%+0.25rem)] border-foreground/[0.08] bg-transparent" : "w-full border-foreground/10 bg-muted/30",
      live && (nested ? "border-primary/25" : "border-primary/30 bg-primary/[0.04]")
    ),
  }
}

/** The strip's box under a group header — lanes and ribbon share it, so both
    start on the rail's indent (`ps-7`, `RUN_RAIL_CLASS`) and end before the
    header's chevron column. */
const STRIP = "pe-6 ps-7 pb-1.5 pt-1"

/** The bar colour for one call: its kind's hue, a web search filed with the
    searches it is. */
function barOf(tool: ToolItem, failed: boolean, running: boolean): string {
  if (failed) return "bg-destructive/70"
  const kind = toolKindOf(tool)
  const hue = KIND_BARS[webInput(tool)?.query ? "search" : kind] ?? KIND_BARS.other
  return cn(hue, running && "harness-lane-live")
}

/* More lanes than this and the strip stops being a reading and becomes a
   texture; past it the bars are drawn thinner so the strip keeps its height. */
const LANES_FULL = 6
const LANES_MAX = 12

/** Each call of a batch as a bar on the batch's own clock: where it started,
 *  how long it ran, whether it is still out or failed. Drawn under the header
 *  folded or open, because it is the summary of the batch's shape — a folded
 *  batch of four reads at a glance as "three quick, one slow". Calls with no
 *  start (a replayed `session/load`) are not drawn, and fewer than two drawable
 *  calls draws nothing: one bar is not a comparison. */
export function BatchLanes({ tools, now }: { tools: ToolItem[]; now: number | null }) {
  const lanes = React.useMemo(() => {
    const timed = tools.filter((tool) => tool.startedAt !== undefined).slice(0, LANES_MAX)
    if (timed.length < 2) return null
    const at = now ?? Date.now()
    const spans = timed.map((tool) => {
      const running = tool.status === "in_progress" || tool.status === "pending"
      const start = tool.startedAt as number
      const end = tool.endedAt ?? (running ? Math.max(at, start) : start)
      return { tool, start, end, running, failed: tool.status === "failed" }
    })
    const first = Math.min(...spans.map((span) => span.start))
    const last = Math.max(...spans.map((span) => span.end))
    const total = Math.max(1, last - first)
    return spans.map((span, index) => ({
      ...span,
      index,
      left: ((span.start - first) / total) * 100,
      width: ((span.end - span.start) / total) * 100,
    }))
  }, [tools, now])
  if (!lanes) return null
  const thin = lanes.length > LANES_FULL
  return (
    /* `ps-7` is the rail's indent (`RUN_RAIL_CLASS`), so the strip starts on
       the same edge as the call titles it summarises and ends before the
       header's chevron column. Decorative to a screen reader: the header
       already says how many ran and how long, and each row says its own. */
    <div aria-hidden className={STRIP}>
      <div className={cn("flex flex-col", thin ? "gap-[3px]" : "gap-1")}>
        {lanes.map((lane) => (
          <div
            key={lane.tool.id}
            title={`${lane.index + 1}/${lanes.length} · ${lane.tool.title}${lane.running ? " · running" : ` · ${formatElapsed(lane.end - lane.start)}`}`}
            className={cn("relative w-full rounded-full bg-foreground/[0.05]", thin ? "h-[3px]" : "h-1")}
          >
            <span
              className={cn("harness-lane absolute inset-y-0 rounded-full", barOf(lane.tool, lane.failed, lane.running))}
              style={{
                insetInlineStart: `${lane.left}%`,
                /* A call that took no measurable time still draws a dot. */
                width: `max(${thin ? 3 : 4}px, ${lane.width}%)`,
                "--lane-i": lane.index,
              } as React.CSSProperties}
            />
          </div>
        ))}
      </div>
    </div>
  )
}

/* Past this many calls a segment is too narrow to tell apart, so the gaps
   thin to a hairline and the ribbon keeps its width. */
const RIBBON_WIDE = 24

/** A script's calls as one ribbon, a segment each in the order the code made
 *  them, coloured by kind: "read, read, grep, read" at a glance, the one still
 *  out sweeping and a failed one destructive. Untimed calls draw too — order is
 *  all a sequence needs, so a replayed script keeps its ribbon. One call draws
 *  nothing: the header already names it. */
export function ScriptRibbon({ tools }: { tools: ToolItem[] }) {
  if (tools.length < 2) return null
  const dense = tools.length > RIBBON_WIDE
  return (
    <div aria-hidden className={STRIP}>
      {/* The lanes' bar height, so a ribbon and a batch read as one family. */}
      <div className={cn("flex h-1 w-full", dense ? "gap-px" : "gap-[3px]")}>
        {tools.map((tool, index) => {
          const running = tool.status === "in_progress" || tool.status === "pending"
          return (
            <span
              key={tool.id}
              title={`${index + 1}/${tools.length} · ${tool.title}${running ? " · running" : ""}`}
              style={{ "--lane-i": index } as React.CSSProperties}
              className={cn(
                "harness-lane min-w-px flex-1 rounded-xs first:rounded-s-full last:rounded-e-full",
                barOf(tool, tool.status === "failed", running)
              )}
            />
          )
        })}
      </div>
    </div>
  )
}
