import * as React from "react"
import { ChevronsUpDownIcon } from "lucide-react"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "./ui-compat"
import { readSetup } from "./scenario"
import { fieldClass } from "./styles"
import type { SavedSimulation } from "./workflows-api"
import { cn } from "@/lib/utils"

/*
 * Picking a saved scenario: a button naming the one picked, opening a dialog
 * that lists them all with their full names and descriptions and a search over
 * both. Scenario names and descriptions are sentences; a list in a side panel
 * has no room for them. A scenario row records nothing about where it came
 * from, so the groups are what a Run of it does: check how the run ends
 * (setup.expect, which a saved walk or run usually carries) or only run.
 */

const NONE = "__none"

const hasChecks = (s: SavedSimulation) => {
  const expect = readSetup(s.setup).expect
  return !!expect && Object.keys(expect).length > 0
}

const GROUPS: Array<{ id: string; heading: string; test: (s: SavedSimulation) => boolean }> = [
  { id: "checks", heading: "Check how the run ends", test: hasChecks },
  { id: "plain", heading: "Run without checks", test: (s) => !hasChecks(s) },
]

export function ScenarioPicker({
  scenarios,
  value,
  onChange,
  none,
  disabled,
  title = "Choose a scenario",
  "aria-label": ariaLabel = "Scenario",
}: {
  scenarios: SavedSimulation[]
  /** The picked scenario's id; null for none. */
  value: string | null
  onChange: (scenario: SavedSimulation | null) => void
  /** Offer "none" first, with this label. */
  none?: string
  disabled?: boolean
  title?: string
  "aria-label"?: string
}) {
  const [open, setOpen] = React.useState(false)
  const picked = scenarios.find((s) => s.id === value) ?? null
  const pick = (s: SavedSimulation | null) => {
    onChange(s)
    setOpen(false)
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => setOpen(true)}
        className={cn(fieldClass, "h-auto min-h-8 w-full min-w-0 justify-between gap-2 px-2 py-1.5 text-left text-xs font-normal text-[var(--wf-ink)] md:text-xs")}
      >
        <span className={cn("min-w-0 truncate", !picked && "text-[var(--wf-ink-3)]")}>{picked ? picked.name || "Unnamed" : (none ?? "Choose a scenario")}</span>
        <ChevronsUpDownIcon className="size-3.5 shrink-0 text-[var(--wf-ink-3)]" />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="wf-scope gap-0 overflow-hidden p-0 sm:max-w-xl">
          <DialogHeader className="border-b border-[var(--wf-line)] px-5 pt-5 pb-3">
            <DialogTitle className="text-sm">{title}</DialogTitle>
            <DialogDescription className="text-xs">
              {scenarios.length} scenario{scenarios.length === 1 ? "" : "s"} of this signal. Search by name or description.
            </DialogDescription>
          </DialogHeader>
          <Command loop className="rounded-none bg-transparent">
            <CommandInput autoFocus placeholder="Search scenarios..." />
            <CommandList className="max-h-[min(480px,60vh)]">
              <CommandEmpty>No scenario matches.</CommandEmpty>
              {none ? (
                <CommandGroup>
                  <CommandItem value={`${NONE} ${none}`} data-checked={value === null} onSelect={() => pick(null)}>
                    <span className="flex-1 text-[13px]">{none}</span>
                  </CommandItem>
                </CommandGroup>
              ) : null}
              {GROUPS.map((g) => {
                const list = scenarios.filter(g.test)
                if (!list.length) return null
                return (
                  <CommandGroup key={g.id} heading={g.heading}>
                    {list.map((s) => (
                      <CommandItem key={s.id} value={`${s.id} ${s.name} ${s.description}`} data-checked={s.id === value} onSelect={() => pick(s)} className="items-start">
                        <span className="grid min-w-0 flex-1 gap-0.5">
                          <span className="text-[13px] leading-snug font-medium text-pretty">{s.name || "Unnamed"}</span>
                          {s.description ? <span className="line-clamp-3 text-[11.5px] leading-snug text-pretty text-[var(--wf-ink-3)]">{s.description}</span> : null}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )
              })}
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>
    </>
  )
}
