/* -- Classic: the shell as it has always been --
   A shadcn Sidebar (brand row, the navigation column, the footer's icons, the
   resizer) beside a `SidebarInset` holding the header band and the dock. The
   other frames are free to arrange the same parts any way they like; this one
   is the reference and must stay pixel-identical to the pre-layout shell. */
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  useSidebar,
} from "@/components/ui/sidebar"
import { useMediaQuery } from "@/hooks/use-device"
import { BrandRow } from "@/components/shell/brand"
import { DockSlot } from "@/components/shell/dock-area"
import { FooterIcons } from "@/components/shell/footer-icons"
import { HeaderBand, HeaderControls } from "@/components/shell/header-band"
import { NavContent } from "@/components/shell/nav-content"
import * as React from "react"
import { useLayoutOptions } from "@/lib/layout-options"
import type { ShellFrameProps } from "@/lib/shell-layouts"

/** Below this the sidebar and a readable transcript no longer fit side by
    side (the phone's sheet takes over at 768px, `useIsMobile`). */
const ROOMY = "(min-width: 1024px)"

/** `classicAutoCollapse`: fold the column when the window narrows past
    `ROOMY`, and reopen it when it widens again -- but only a column this
    folded. One the reader closed stays closed, and one they open while
    narrow is theirs: the next widening has nothing to give back. */
function useAutoCollapse(enabled: boolean) {
  const { open, setOpen, isMobile } = useSidebar()
  const roomy = useMediaQuery(ROOMY)
  const folded = React.useRef(false)
  const openRef = React.useRef(open)
  openRef.current = open
  React.useEffect(() => {
    if (!enabled || isMobile) {
      folded.current = false
      return
    }
    if (!roomy && openRef.current) {
      folded.current = true
      setOpen(false)
    } else if (roomy && folded.current) {
      folded.current = false
      if (!openRef.current) setOpen(true)
    }
  }, [enabled, isMobile, roomy, setOpen])
  /* Opened by hand while narrow: no longer ours to reopen later. */
  React.useEffect(() => {
    if (open) folded.current = false
  }, [open])
}

export function ClassicFrame({ sidebarVariant, brand, nav, footer, header, sidebarResizer }: ShellFrameProps) {
  /* The edge that slides a collapsed sidebar back (index.css, "The collapsed
     rail comes back on a hover of the edge") is Classic's own setting. */
  const { classicPeek, classicAutoCollapse } = useLayoutOptions()
  useAutoCollapse(classicAutoCollapse)
  React.useEffect(() => {
    if (classicPeek) return
    document.documentElement.dataset.sidebarPeek = "off"
    return () => {
      delete document.documentElement.dataset.sidebarPeek
    }
  }, [classicPeek])
  return (
    <>
      {/* A flush rail: shadcn's stock `sidebar` variant, a panel with a 1px
          edge and the column beside it filling the rest. `offcanvas`, not
          `icon`: the toggle that brings it back lives in the app header. */}
      <Sidebar
        collapsible="offcanvas"
        variant={sidebarVariant}
        className={sidebarVariant === "inset" ? "p-0" : undefined}
      >
        {/* The brand row is the app header's own row: the same top offset and
            the same height (`--app-header-row-h`), so the brand and Search
            stand on one line with the tab strip's chips across the seam. */}
        <SidebarHeader className="gap-2 px-2 pt-[var(--app-inset-top)] pb-0 md:pt-[calc(var(--app-inset-top)+var(--app-frame-gap))]">
          <BrandRow {...brand} />
        </SidebarHeader>
        {/* One sidebar, two contents, chosen by the reader (`NavContent`). */}
        <SidebarContent className="gap-0">
          <NavContent {...nav} />
        </SidebarContent>
        <SidebarFooter>
          <FooterIcons {...footer} />
        </SidebarFooter>
        {sidebarResizer}
      </Sidebar>
      {/* The column the app is read in. `min-h-0` has to be here: the
          provider is pinned to `100dvh`, and it is what lets the scrolling
          column inside shrink to it. */}
      <SidebarInset className="flex min-h-0 flex-col overflow-hidden">
        <HeaderBand sidebarVariant={sidebarVariant}>
          <HeaderControls {...header} />
        </HeaderBand>
        {/* The main area is the dock, on every route -- the shell's one
            instance, moved here rather than rendered (`dock-area.tsx`). */}
        <DockSlot />
      </SidebarInset>
    </>
  )
}
