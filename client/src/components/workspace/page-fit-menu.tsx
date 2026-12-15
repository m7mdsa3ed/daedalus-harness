/* ── The Browser panel's page fit ──
   The toolbar control that says how the panel lays its page: the 16:9 fit, the
   whole panel, or — where the panel can hold it — whatever size the page
   already has. One component for both browsers a project can open with: the
   streamed canvas (`browser-panel.tsx`) and the desktop app's native view
   (`native-browser-panel.tsx`), because the question is the reader's and the
   answer has to read the same in both.

   A panel is whatever a sash left it, and the page's shape is the page's. Fit
   to ratio keeps a browser window's proportions and letterboxes the leftover;
   fill spends the whole panel and lets the page reflow to it. Which one is
   right is not something this can decide, so it is a pick (`browserPrefs`) and
   it follows the reader to every panel, on every device they read on.

   The trigger wears the current fit's glyph, so the toolbar answers "how is
   this laid?" without being opened, and the rows are `PanelRow`s like every
   other choice in the app: radio semantics, a check on the live one, the arrow
   keys walking them, Escape back to the trigger.

   `fits` is the panel's own answer to what it can offer. The desktop app's
   view *is* the page, so "keep the page's own size" is not one of its choices:
   a native view is laid at a rectangle by main, and there is no size for it to
   keep that is not the one it was given. */
import * as React from "react"
import { FrameIcon, Maximize2Icon, ScalingIcon } from "lucide-react"

import { MENU_WIDTH } from "@/components/menu-row"
import { Button } from "@/components/ui/button"
import { Panel, PanelContent, PanelGroup, PanelLabel, PanelRow, PanelTrigger } from "@/components/ui/panel"
import type { PageFit } from "@/lib/workspace/browser-input"
import { cn } from "@/lib/utils"

/** Every fit, in the order the menu lists them: the default first, the one that
    spends the whole panel second, the one that changes nothing last. */
export const PAGE_FIT_ROWS: {
  fit: PageFit
  label: string
  hint: string
  icon: React.ComponentType<{ className?: string }>
}[] = [
  {
    fit: "ratio",
    label: "Fit to 16:9",
    hint: "The page keeps a browser window's shape, with bars where the panel is a different one.",
    icon: FrameIcon,
  },
  {
    fit: "fill",
    label: "Fill the panel",
    hint: "The page takes the panel's whole box and reflows to it, whatever shape the split is.",
    icon: Maximize2Icon,
  },
  {
    fit: "free",
    label: "Keep the page's size",
    hint: "Declare no size at all: the page stays at the size it already has, scaled into the panel.",
    icon: ScalingIcon,
  },
]

/** The fits a panel can lay. A streamed canvas can always keep the page's own
    size, because the size is the server's and the canvas scales it into
    itself; a native view *is* the page, so it is always laid at a rectangle by
    main and has no other size to keep (`NATIVE_FITS`). */
export const STREAM_FITS: readonly PageFit[] = ["ratio", "fill", "free"]
export const NATIVE_FITS: readonly PageFit[] = ["ratio", "fill"]

export function PageFitMenu({
  value,
  onValueChange,
  fits = ["ratio", "fill"],
  className,
  disabled,
}: {
  value: PageFit
  onValueChange: (fit: PageFit) => void
  /** The fits this panel can lay, in menu order. */
  fits?: readonly PageFit[]
  className?: string
  disabled?: boolean
}) {
  const rows = PAGE_FIT_ROWS.filter((row) => fits.includes(row.fit))
  const current = rows.find((row) => row.fit === value) ?? rows[0]
  const Current = current.icon
  return (
    <Panel>
      <PanelTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            className={cn("shrink-0", className)}
            disabled={disabled}
            aria-label={`Page fit: ${current.label}`}
            title={`Page fit: ${current.label}`}
          >
            <Current />
          </Button>
        }
      />
      <PanelContent align="end" className={MENU_WIDTH} aria-label="Page fit">
        <PanelGroup>
          <PanelLabel>Page fit</PanelLabel>
          {rows.map((row) => (
            <PanelRow
              key={row.fit}
              icon={row.icon}
              label={row.label}
              description={row.hint}
              wrap
              selected={row.fit === value}
              closeOnSelect
              onSelect={() => onValueChange(row.fit)}
            />
          ))}
        </PanelGroup>
      </PanelContent>
    </Panel>
  )
}
