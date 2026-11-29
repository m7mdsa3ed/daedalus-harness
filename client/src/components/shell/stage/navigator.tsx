/* -- The navigator --
   Classic's sidebar, summoned: the same `NavContent` (threads, or the settings
   sections) and the same `FooterIcons`, in the `Sheet` from the left. The
   Sheet is a modal Base UI dialog, so focus is trapped while it is open,
   Escape and the scrim close it, and focus goes back to wherever it was.

   Its top row stands exactly where the title bar's does -- the same inset, the
   same row height, the same 8px gutter -- so the close button lands on the
   pixel the toggle was pressed on, and the drawer reads as the bar's left end
   sliding open rather than as a second window.

   The slide is the whole width, with the Sheet's fade over it. Reduced motion
   keeps only the fade: `--stage-drawer-from` is the distance, and it is zero
   there. */
import type * as React from "react"
import { PanelLeftClose } from "lucide-react"

import { BrandMark } from "@/components/shell/brand"
import { FooterIcons } from "@/components/shell/footer-icons"
import { NavContent } from "@/components/shell/nav-content"
import { DARWIN_LIGHTS } from "@/components/shell/stage/chrome"
import { FOOTER_ICON } from "@/components/thread-sidebar"
import { Button } from "@/components/ui/button"
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { SidebarContent, SidebarFooter } from "@/components/ui/sidebar"
import type { StageNavWidth } from "@/lib/layout-options"
import type { ShellFrameProps } from "@/lib/shell-layouts"
import { formatChord } from "@/lib/shortcuts"
import { cn } from "@/lib/utils"

/** `stageNavWidth`, always 3rem short of a phone's screen so the scrim
    stays there to tap. */
const WIDTHS: Record<StageNavWidth, string> = { narrow: "16rem", default: "20rem", wide: "26rem" }

export function StageNavigator({
  open,
  onOpenChange,
  isMobile,
  chord,
  width,
  onHome,
  nav,
  footer,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  isMobile: boolean
  /** The sidebar toggle's chord, said on the close button. */
  chord: string
  width: StageNavWidth
  onHome: () => void
  nav: ShellFrameProps["nav"]
  footer: ShellFrameProps["footer"]
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="left"
        showCloseButton={false}
        /* On a phone this is the sidebar sheet Classic draws, and says so:
           pull-to-refresh lets a pull through only there. */
        data-slot={isMobile ? "sidebar" : "sheet-content"}
        data-mobile={isMobile ? "true" : undefined}
        style={{ "--stage-nav-w": WIDTHS[width] } as React.CSSProperties}
        className={cn(
          "gap-0 border-sidebar-border bg-composer p-0 pl-[var(--safe-left)] text-sidebar-foreground",
          "data-[side=left]:w-[min(var(--stage-nav-w),calc(100vw-3rem))]",
          "duration-(--dur-slow) ease-(--ease) [--stage-drawer-from:-100%] motion-reduce:[--stage-drawer-from:0px]",
          "data-[side=left]:data-starting-style:translate-x-(--stage-drawer-from) data-[side=left]:data-ending-style:translate-x-(--stage-drawer-from)"
        )}
      >
        <SheetHeader className="sr-only">
          <SheetTitle>Navigator</SheetTitle>
          <SheetDescription>{footer.settingsNav ? "Settings sections" : "Threads and places"}</SheetDescription>
        </SheetHeader>
        {/* A drag region of its own: the drawer is drawn over the title bar,
            and Chromium's drag regions are geometric, so without one the close
            button and the brand would move the window instead of clicking. */}
        <div
          data-drag-region
          className={cn(
            "flex h-[var(--app-header-h)] shrink-0 items-center gap-1 px-2 pt-[var(--app-inset-top)]",
            DARWIN_LIGHTS
          )}
        >
          <SheetClose
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                className={FOOTER_ICON}
                aria-label="Close navigator"
                title={`Close navigator (${formatChord(chord)})`}
              />
            }
          >
            <PanelLeftClose />
          </SheetClose>
          <BrandMark onHome={onHome} />
        </div>
        <SidebarContent className="gap-0">
          <NavContent {...nav} />
        </SidebarContent>
        <SidebarFooter className="pb-[calc(var(--safe-bottom)+0.5rem)]">
          <FooterIcons {...footer} />
        </SidebarFooter>
      </SheetContent>
    </Sheet>
  )
}
