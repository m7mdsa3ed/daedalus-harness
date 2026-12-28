/* A tab's own controls (close, unpin, fill), shared by the outer strip
   (`panel-tab.tsx`) and the nested docks' title bars. */
import * as React from "react"

import { Button } from "@/components/ui/button"

/* `--dock-control-h` square and fully round, so the two of them read as
   controls *inside* the slab rather than as two more small slabs: a 20px box
   in a 28px chip is a button, and two rounded squares at the end of a rounded
   rectangle is a tab made of three rounded rectangles. */
export const TAB_CONTROL =
  "size-[var(--dock-control-h)] shrink-0 text-muted-foreground hover:bg-foreground/10 hover:text-foreground"

/**
 * A tab's close / unpin control.
 *
 * `tabIndex={-1}` is the load-bearing prop: a focusable descendant of
 * `role="tab"` breaks both the roving tabindex and dockview's arrow keys (see
 * the header comment). `useTabKeys` is what gives them back a keyboard.
 *
 * The press is stopped and not merely the click, because the press is what
 * starts dockview's drag — without it, aiming at the close and moving two
 * pixels tears the tab out of its group instead of closing it.
 */
export function TabControl({
  label,
  icon: Icon,
  onClick,
  ...props
}: {
  label: string
  icon: React.ComponentType<{ className?: string }>
  onClick: () => void
} & Omit<React.ComponentProps<typeof Button>, "onClick">) {
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      tabIndex={-1}
      aria-label={label}
      title={label}
      className={TAB_CONTROL}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
      {...props}
    >
      <Icon className="size-3.5" />
    </Button>
  )
}
