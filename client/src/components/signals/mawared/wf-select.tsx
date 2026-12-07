import * as React from "react"
import { ChevronsUpDownIcon } from "lucide-react"
import { Panel, PanelContent, PanelRadioGroup, PanelRadioItem, PanelTrigger } from "@/components/ui/panel"
import { fieldClass } from "./styles"
import { cn } from "@/lib/utils"

export type WfSelectOption = { value: string; label: React.ReactNode }

/** A choice in workflow field styling, drawn in the app's one floating surface (Panel); its content portals out, so it re-enters .wf-scope. */
export function WfSelect({
  value,
  onChange,
  options,
  placeholder,
  disabled,
  className,
  "aria-label": ariaLabel,
}: {
  value: string
  onChange: (value: string) => void
  options: WfSelectOption[]
  placeholder?: string
  disabled?: boolean
  className?: string
  "aria-label"?: string
}) {
  const [open, setOpen] = React.useState(false)
  const current = options.find((o) => o.value === value)
  return (
    <Panel open={open} onOpenChange={setOpen}>
      <PanelTrigger
        disabled={disabled}
        aria-label={ariaLabel}
        className={cn(fieldClass, "flex h-8 w-full rounded-md border outline-none focus-visible:ring-[3px] min-w-0 items-center justify-between gap-2 px-3 text-left text-sm disabled:opacity-50", className)}
      >
        <span className={cn("min-w-0 flex-1 truncate", !current && "text-[var(--wf-ink-3)]")}>{current?.label ?? placeholder ?? value}</span>
        <ChevronsUpDownIcon className="size-3.5 shrink-0 text-[var(--wf-ink-3)]" />
      </PanelTrigger>
      <PanelContent align="start" className={cn("wf-scope max-h-80 overflow-y-auto")}>
        <PanelRadioGroup
          value={value}
          onValueChange={(v) => {
            onChange(v)
            setOpen(false)
          }}
        >
          {options.map((o) => (
            <PanelRadioItem key={o.value} value={o.value}>
              <span className="min-w-0 flex-1 truncate">{o.label}</span>
            </PanelRadioItem>
          ))}
        </PanelRadioGroup>
      </PanelContent>
    </Panel>
  )
}
