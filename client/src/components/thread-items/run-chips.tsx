/* ── A group's ribbon, and the mark every step wears ──
   Folded, a group of steps says what it holds with one tile per step, in the
   order they ran. A tile in the ribbon is the step's own: the same icon, the
   same colour, the same tinted box as the one its row wears, so opening the
   group only has to carry each one to its row, and folding it carries them
   back (`useMarkMorph`, lib/morph.ts). Nothing is scaled, crossfaded or redrawn
   on the way.

   The choice of glyph and colour lives here once (`useToolMark`) and both
   ends draw from it. A leaf: nothing here recurses into a row. */
import * as React from "react"
import { BrainIcon, ListTodoIcon, SparklesIcon, WrenchIcon } from "lucide-react"

import { GLYPH } from "@/components/step-row"
import { KIND_COLORS, KIND_ICONS } from "@/components/tool-parts"
import { harnessMark as harnessMarkOf } from "@/components/tool-views/harness"
import { useMcpMark } from "@/components/tool-views/mcp"
import type { ToolItem } from "@/lib/store"
import { toolKindOf, toolViewOf } from "@/lib/tools"
import { cn } from "@/lib/utils"

export interface ToolMark {
  Icon: React.ComponentType<{ className?: string }>
  /** The glyph's colour. */
  accent: string
}

/** The mark a call wears wherever it is drawn: its server's logo for an MCP
    call the library knows, the act's own glyph for the harness's tools, a
    checklist, a sparkle for a skill, else its kind's. */
export function useToolMark(item: ToolItem): ToolMark {
  const mcpMark = useMcpMark(item)
  return React.useMemo(() => {
    const kind = toolKindOf(item)
    const view = toolViewOf(item)
    const harness = view === "harness" ? harnessMarkOf(item) : null
    const colour = view === "websearch" ? "search" : kind
    if (harness) return { Icon: harness.Icon, accent: harness.accent }
    const Icon = mcpMark ?? (view === "todos" ? ListTodoIcon : view === "skill" ? SparklesIcon : (KIND_ICONS[kind] ?? WrenchIcon))
    if (view === "todos") return { Icon, accent: "text-primary" }
    if (view === "skill") return { Icon, accent: "text-step-tool" }
    return { Icon, accent: KIND_COLORS[colour] ?? KIND_COLORS.other }
  }, [item, mcpMark])
}

/** Glyphs past this many fold into a count; past NARROW on a narrow panel.
    Five, not eight: a folded group's header shares its line with the group's
    own title, and eight chips left the title three words wide. */
const WIDE = 5
const NARROW = 3

/* Named at both ends of a flight: `data-mark-chip` is where this group's rows
   fly back to, and `data-step-mark` is where an enclosing group's glyphs land
   while this one is folded — an outer ribbon opening parts into the ribbons of
   the groups inside it. */
function ToolChip({ item, className }: { item: ToolItem; className: string }) {
  const mark = useToolMark(item)
  const live = item.status === "in_progress" || item.status === "pending"
  return (
    <span
      data-mark-chip={item.id}
      data-step-mark={item.id}
      title={item.title}
      /* The ribbon is the folded seat of the same glyphs the rows wear, in the
         same kind colours (index.css, "Steps are a timeline"); a failed call
         is red here too. */
      className={cn(
        className,
        item.status === "failed" ? "text-destructive" : mark.accent,
        live && "harness-chip-live"
      )}
    >
      {/* No `step-glyph`: that is a row's glyph being replaced. Here the
          ribbon mounts whole as the group folds, and a glyph growing in from
          nothing under the flight that carries it was a glyph missing. */}
      <mark.Icon className="size-4" />
    </span>
  )
}

export type ChipStep = ToolItem | { kind: "thought"; id: string }

/** One glyph per step, in order. Decorative to a screen reader: the sentence
    beside it counts the same steps in words. */
export function StepRibbon({ steps }: { steps: ChipStep[] }) {
  /* A step that joins a folded group is a tile that pops in beside the
     others, not one that was always there: the tiles this header mounted with
     are the group as it stood, and every later one is news. */
  const seen = React.useRef<Set<string> | null>(null)
  if (seen.current === null) seen.current = new Set(steps.map((step) => step.id))
  const known = seen.current
  React.useEffect(() => {
    for (const step of steps) known.add(step.id)
  })
  if (steps.length === 0) return null
  const shown = steps.slice(0, WIDE)
  const past = steps.length - shown.length
  const pastNarrow = steps.length - Math.min(NARROW, steps.length)
  /* The count stands for every chip past the first few, so it is drawn from
     the same `shown` the glyphs are: one list, one number, and the title keeps
     the rest of the line. */
  return (
    <span aria-hidden className="step-ribbon">
      {/* The first few chips carry the line on a phone, the rest wait for room
          - and the count that stands for them is the count of the ones the
          panel is not drawing, not of all the hidden ones. */}
      {shown.map((step, index) => {
        const className = cn(GLYPH, index >= NARROW && "hidden @panel-sm:grid", !known.has(step.id) && "harness-mark-in")
        return step.kind === "tool" ? (
          <ToolChip key={step.id} item={step} className={className} />
        ) : (
          <span
            key={step.id}
            data-mark-chip={step.id}
            data-step-mark={step.id}
            title="Thinking"
            className={cn(className, KIND_COLORS.think)}
          >
            <BrainIcon className="size-4" />
          </span>
        )
      })}
      {pastNarrow > 0 && (
        <span className={cn("ps-0.5 text-3xs font-medium tabular-nums text-muted-foreground", past > 0 ? "" : "@panel-sm:hidden")}>
          <span className="@panel-sm:hidden">+{pastNarrow}</span>
          {past > 0 && <span className="hidden @panel-sm:inline">+{past}</span>}
        </span>
      )}
    </span>
  )
}
