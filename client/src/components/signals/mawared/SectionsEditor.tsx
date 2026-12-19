import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { SECTION_COLORS, newSectionId, removeSection, sectionsOf } from "./structure"
import { fieldClass, quietButtonClass } from "./styles"
import { Button, Popover, PopoverContent, PopoverTrigger } from "./ui-compat"
import type { WorkflowDefinition, WorkflowSection } from "./workflows-api"

/**
 * The signal's sections: add, rename, recolour, reorder and delete. Their
 * order is the order the tidy layout lays their bands out in. Deleting a
 * section keeps its steps, ungrouped. A step is put in a section from its inspector.
 */
export function SectionsEditor({ definition, onDefinition, readOnly }: { definition: WorkflowDefinition; onDefinition: (d: WorkflowDefinition) => void; readOnly?: boolean }) {
  const sections = sectionsOf(definition)
  const counts = new Map<string, number>()
  for (const n of definition.nodes) if (n.section) counts.set(n.section, (counts.get(n.section) ?? 0) + 1)
  const stored = definition.sections ?? []
  const write = (next: WorkflowSection[]) => onDefinition({ ...definition, sections: next.length ? next : undefined })
  const patch = (id: string, change: Partial<WorkflowSection>) => write(stored.map((s) => (s.id === id ? { ...s, ...change } : s)))
  const move = (index: number, by: number) => {
    const next = [...stored]
    const [s] = next.splice(index, 1)
    next.splice(index + by, 0, s)
    write(next)
  }
  const add = () => {
    const title = `Section ${stored.length + 1}`
    write([...stored, { id: newSectionId(definition, title), title, color: SECTION_COLORS[stored.length % SECTION_COLORS.length].id }])
  }
  return (
    <div className="grid min-w-0 gap-2">
      {sections.length === 0 ? <p className="text-xs leading-relaxed text-[var(--wf-ink-3)]">No sections yet. A section names a part of the signal (intake, review, what follows): its steps get a chip and a frame, and you can focus one at a time.</p> : null}
      <ol className="grid min-w-0 gap-1.5">
        {sections.map((s, i) => (
          <li key={s.id} className="flex min-w-0 items-center gap-1.5" data-section-row={s.id}>
            <Popover>
              <PopoverTrigger asChild>
                <button type="button" disabled={readOnly} aria-label={`Colour of ${s.title}`} className="grid size-7 shrink-0 place-items-center rounded-md border border-[var(--wf-line)] hover:border-[var(--wf-line-strong)]">
                  <span className="wf-section-dot size-3.5" style={{ "--wf-sec": s.css } as React.CSSProperties} />
                </button>
              </PopoverTrigger>
              <PopoverContent align="start" className="wf-scope w-auto p-2">
                <div className="grid grid-cols-4 gap-1.5">
                  {SECTION_COLORS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      aria-label={c.label}
                      aria-pressed={s.css === c.css}
                      title={c.label}
                      onClick={() => patch(s.id, { color: c.id })}
                      className="grid size-7 place-items-center rounded-md border border-transparent hover:border-[var(--wf-line-strong)] aria-pressed:border-[var(--wf-ink)]"
                    >
                      <span className="wf-section-dot size-4" style={{ "--wf-sec": c.css } as React.CSSProperties} />
                    </button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
            <Input aria-label="Section title" className={cn(fieldClass, "h-7 min-w-0 flex-1 text-[12.5px]")} value={s.title} disabled={readOnly} onChange={(e) => patch(s.id, { title: e.target.value })} />
            <span className="wf-mono w-7 shrink-0 text-right text-[10.5px] text-[var(--wf-ink-3)]" title={`${counts.get(s.id) ?? 0} steps`}>
              {counts.get(s.id) ?? 0}
            </span>
            {!readOnly ? (
              <>
                <Button type="button" variant="ghost" size="icon-xs" aria-label={`Move ${s.title} earlier`} disabled={i === 0} onClick={() => move(i, -1)} className={quietButtonClass}>
                  <ArrowUpIcon className="size-3.5" />
                </Button>
                <Button type="button" variant="ghost" size="icon-xs" aria-label={`Move ${s.title} later`} disabled={i === sections.length - 1} onClick={() => move(i, 1)} className={quietButtonClass}>
                  <ArrowDownIcon className="size-3.5" />
                </Button>
                <Button type="button" variant="ghost" size="icon-xs" aria-label={`Delete section ${s.title}`} onClick={() => onDefinition(removeSection(definition, s.id))} className={cn(quietButtonClass, "hover:text-[var(--wf-bad)]")}>
                  <Trash2Icon className="size-3.5" />
                </Button>
              </>
            ) : null}
          </li>
        ))}
      </ol>
      {!readOnly ? (
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={add}>
            <PlusIcon className="size-3.5" /> Add section
          </Button>
          {sections.length > 0 ? <span className="text-[11px] text-[var(--wf-ink-3)]">Tidy the layout (L) to draw them as bands, in this order.</span> : null}
        </div>
      ) : null}
    </div>
  )
}
