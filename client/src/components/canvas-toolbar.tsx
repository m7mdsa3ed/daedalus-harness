/* ── Floating controls over a full-bleed canvas ──
   The workflow builder's header language, shared: a top bar that takes no
   pointer events itself, holding "islands" -- small cards of controls drawn
   like a canvas zoom bar, their sections split by a short vertical rule.
   Compact on purpose: a 32px island of 24px buttons with 14px icons, so the
   controls cover as little of the canvas as they can. The
   thread graph and the workflow builder both draw their headers from these, so
   the two canvases read as one family. Colours are the app's own tokens (the
   builder's `--wf-*` tokens map onto the same ones). */
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

/** The bar across the top of the canvas; only its islands take the pointer. */
export function CanvasTopBar({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <header className={cn("pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between gap-1.5 p-2", className)}>
      {children}
    </header>
  )
}

/** Class for one floating group of controls. */
export const CANVAS_ISLAND =
  "pointer-events-auto flex h-8 min-w-0 items-center gap-px rounded-lg border border-border bg-card p-0.5 shadow-[0_1px_2px_oklch(0_0_0/6%)]"

export function CanvasIsland({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn(CANVAS_ISLAND, className)} {...props} />
}

/** The rule between two sections of an island. */
export function CanvasIslandSeparator({ className }: { className?: string }) {
  return <Separator orientation="vertical" className={cn("mx-0.5 bg-border data-[orientation=vertical]:h-4", className)} />
}

/** A ghost header button that opens or toggles something; `active` while it is on. */
export function canvasHeaderButtonClass(active: boolean) {
  return cn(
    "h-6 gap-1 rounded-md border px-1.5 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3.5",
    active
      ? "border-[color-mix(in_oklch,var(--foreground)_22%,transparent)] bg-muted text-foreground hover:bg-muted dark:hover:bg-muted"
      : "border-transparent text-[color-mix(in_oklch,var(--muted-foreground)_70%,var(--foreground))] hover:bg-muted hover:text-foreground dark:hover:bg-muted"
  )
}

/** An icon-only island button with its label (and shortcut) as a tooltip. */
export function CanvasIconButton({
  label,
  onClick,
  disabled,
  active,
  shortcut,
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  active?: boolean
  shortcut?: string
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            aria-pressed={active}
            onClick={onClick}
            disabled={disabled}
            className={cn(
              "size-6 rounded-md [&_svg]:size-3.5 text-[color-mix(in_oklch,var(--muted-foreground)_70%,var(--foreground))] hover:bg-muted hover:text-foreground disabled:opacity-40 dark:hover:bg-muted",
              active &&
                "bg-[color-mix(in_oklch,var(--ring)_30%,transparent)] text-primary hover:bg-[color-mix(in_oklch,var(--ring)_30%,transparent)] hover:text-primary dark:hover:bg-[color-mix(in_oklch,var(--ring)_30%,transparent)]"
            )}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {shortcut ? <span className="ml-2 font-mono opacity-70">{shortcut}</span> : null}
      </TooltipContent>
    </Tooltip>
  )
}
