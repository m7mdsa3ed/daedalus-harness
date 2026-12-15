/* ── A parallel batch's lanes ──
   A batch is calls that ran *at the same time*, and the one thing a list of
   rows cannot say is that. So an open batch draws a strip above its rows: each
   call as a bar on the batch's own clock. Overlapping bars are the overlap, a
   long bar is the slow call holding the batch up. Each bar wears its call's
   kind (`KIND_BARS`), the hue its row's glyph wears — grey bars read as a
   loading skeleton, not as a reading. */
import * as React from "react"
import { formatElapsed } from "@/components/step-row"
import { KIND_BARS } from "@/components/tool-parts"
import type { ToolItem } from "@/lib/store"
import { toolKindOf, webInput } from "@/lib/tools"
import { cn } from "@/lib/utils"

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
 *  how long it ran, whether it is still out or failed. Calls with no start (a
 *  replayed `session/load`) are not drawn, and fewer than two drawable calls
 *  draws nothing: one bar is not a comparison. */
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
    /* `.step-lanes` starts the strip under the titles of the calls it times
       and ends on their rows' end edge (index.css, "Steps are a timeline").
       Decorative to a screen reader: the header already says how many ran and
       how long, and each row says its own. */
    <div aria-hidden className="step-lanes">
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
