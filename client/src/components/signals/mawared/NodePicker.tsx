import * as React from "react"
import { Popover, PopoverContent, pointAnchor } from "./ui-compat"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { CATEGORY_LABEL, CATEGORY_ORDER, TRIGGER_ICON, TRIGGER_KINDS } from "./node-meta"
import { StepIcon } from "./StepIcon"
import type { NodeTypeInfo, WorkflowTrigger } from "./workflows-api"

const RECENT_KEY = "wf_recent_steps"
const RECENT_MAX = 5

function readRecent(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]")
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []
  } catch {
    return []
  }
}

/** Most recent first, no repeats, at most RECENT_MAX. */
function rememberRecent(type: string) {
  const next = [type, ...readRecent().filter((t) => t !== type)].slice(0, RECENT_MAX)
  localStorage.setItem(RECENT_KEY, JSON.stringify(next))
}

function StepItem({ t, value, onSelect }: { t: NodeTypeInfo; value: string; onSelect: () => void }) {
  return (
    <CommandItem value={value} onSelect={onSelect} className="items-start gap-2.5">
      <span data-cat={t.category} className="wf-tile mt-0.5 size-6 shrink-0">
        <StepIcon info={t} className="!size-3.5" strokeWidth={2.2} />
      </span>
      <span className="min-w-0">
        <span className="block text-[13px] font-medium">{t.label}</span>
        <span className="line-clamp-2 text-[11.5px] leading-snug text-[var(--wf-ink-3)]">{t.description}</span>
      </span>
    </CommandItem>
  )
}

function TriggerItem({ k, onSelect }: { k: (typeof TRIGGER_KINDS)[number]; onSelect: () => void }) {
  const Icon = TRIGGER_ICON[k.type]
  return (
    <CommandItem value={`trigger ${k.label} ${k.description}`} onSelect={onSelect} className="items-start gap-2.5">
      <span data-cat="trigger" className="wf-tile mt-0.5 size-6 shrink-0 rounded-full">
        <Icon className="!size-3.5" strokeWidth={2.2} />
      </span>
      <span className="min-w-0">
        <span className="block text-[13px] font-medium">{k.label}</span>
        <span className="line-clamp-2 text-[11.5px] leading-snug text-[var(--wf-ink-3)]">{k.description}</span>
      </span>
    </CommandItem>
  )
}

/**
 * The step picker: a searchable popover opened where the step goes, by
 * double-clicking the canvas, dropping a connection on empty canvas, the Add
 * step button or ⌘K. `at` is the screen point it opens from. The steps
 * picked last (this browser) are listed first while the search is empty.
 *
 * With `onPickTrigger`, the trigger kinds come first as their own group; with
 * `triggersOnly` they are the only choices (a workflow starts with a trigger).
 */
export function NodePickerPopover({
  at,
  onClose,
  nodeTypes,
  onPick,
  onPickTrigger,
  triggersOnly,
  title = "Add a step",
}: {
  at: { x: number; y: number } | null
  onClose: () => void
  nodeTypes: NodeTypeInfo[]
  onPick: (type: string) => void
  onPickTrigger?: (type: WorkflowTrigger["type"]) => void
  triggersOnly?: boolean
  title?: string
}) {
  const open = at !== null
  const [query, setQuery] = React.useState("")
  // Read when the picker opens, so the list does not move under the cursor while it is open.
  const [recent, setRecent] = React.useState<NodeTypeInfo[]>([])
  const [wasOpen, setWasOpen] = React.useState(false)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setQuery("")
      setRecent(readRecent().map((type) => nodeTypes.find((t) => t.type === type)).filter((t): t is NodeTypeInfo => !!t))
    }
  }
  const pick = (type: string) => {
    rememberRecent(type)
    onPick(type)
    onClose()
  }
  const pickTrigger = (type: WorkflowTrigger["type"]) => {
    onPickTrigger?.(type)
    onClose()
  }
  const showSteps = !triggersOnly
  // Opens where it was asked: a point anchor, not a fixed span (see pointAnchor).
  const anchor = React.useMemo(() => pointAnchor(at ?? { x: 0, y: 0 }), [at?.x, at?.y])
  return (
    <Popover open={open} onOpenChange={(v) => !v && onClose()}>
      <PopoverContent
        anchor={anchor}
        className="wf-scope w-[min(360px,calc(100vw-24px))] overflow-hidden p-0"
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={12}
        // Keep the canvas from treating the click inside as a pane click.
        onPointerDown={(e) => e.stopPropagation()}
      >
        <Command loop>
          <div className="border-b border-[var(--wf-line)] px-3 pt-2.5 pb-1 text-[11px] font-medium text-[var(--wf-ink-3)]">{title}</div>
          <CommandInput autoFocus placeholder={triggersOnly ? "An event, a schedule, a poll…" : "Call a lead, wait, branch, write to the CRM…"} value={query} onValueChange={setQuery} />
          <CommandList className="max-h-[min(420px,55vh)]">
            <CommandEmpty>{triggersOnly ? "No triggers match." : "No steps match."}</CommandEmpty>
            {onPickTrigger ? (
              <CommandGroup heading={triggersOnly ? "What starts this workflow?" : "Triggers"}>
                {TRIGGER_KINDS.map((k) => (
                  <TriggerItem key={k.type} k={k} onSelect={() => pickTrigger(k.type)} />
                ))}
              </CommandGroup>
            ) : null}
            {showSteps && !query && recent.length ? (
              <CommandGroup heading="Recent">
                {recent.map((t) => (
                  <StepItem key={t.type} t={t} value={`recent:${t.type}`} onSelect={() => pick(t.type)} />
                ))}
              </CommandGroup>
            ) : null}
            {(showSteps ? CATEGORY_ORDER : []).map((cat) => {
              const items = nodeTypes.filter((t) => t.category === cat)
              if (!items.length) return null
              return (
                <CommandGroup key={cat} heading={CATEGORY_LABEL[cat]}>
                  {items.map((t) => (
                    <StepItem key={t.type} t={t} value={`${t.label} ${t.type} ${t.description}`} onSelect={() => pick(t.type)} />
                  ))}
                </CommandGroup>
              )
            })}
          </CommandList>
          <div className="border-t border-[var(--wf-line)] px-3 py-1.5 text-[11px] text-[var(--wf-ink-3)]">
            {triggersOnly ? "Add the trigger first; its first step links from it." : "Tip: double-click the canvas to add a step there."}
          </div>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
