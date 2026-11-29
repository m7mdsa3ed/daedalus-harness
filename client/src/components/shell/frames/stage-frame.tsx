/* -- Stage: the work, edge to edge --
   No standing sidebar. One title bar across the top, the dock filling
   everything under it with its own tab strips, and navigation summoned -- the
   palette from the search field, the navigator drawer from the toggle, the
   sidebar chord or the palette's "Toggle sidebar" row (`stage/use-navigator.ts`).

   The title bar is the `HeaderBand`, taken *into flow*: `relative` rather
   than the overlay it is in Classic, so the dock starts at its bottom edge.
   `syncHeaderOverlap` then measures what is true -- no group is under the
   band, so none joins its row, every strip stands at the top of its own group
   and every panel's `--dock-content-overlap` is zero. The band and the slot
   still share one positioned box, as the frame contract asks. Nothing scrolls
   under the bar, so its progressive blur is not drawn, and its left cluster
   is stretched to hold the whole bar.

   No `sidebarResizer`: it needs a shadcn `<Sidebar>` and the drawer is not
   one. */
import { DockSlot } from "@/components/shell/dock-area"
import { HeaderBand } from "@/components/shell/header-band"
import { DARWIN_LIGHTS } from "@/components/shell/stage/chrome"
import { StageNavigator } from "@/components/shell/stage/navigator"
import { StageTitleBar } from "@/components/shell/stage/title-bar"
import { useNavigator } from "@/components/shell/stage/use-navigator"
import { useChord } from "@/lib/keybindings"
import { useLayoutOptions } from "@/lib/layout-options"
import type { ShellFrameProps } from "@/lib/shell-layouts"
import { KEYS } from "@/lib/shortcuts"
import { cn } from "@/lib/utils"

const TITLE_BAR = cn(
  "pointer-events-auto relative shrink-0 px-2 md:px-2",
  // The blur (every child but the cluster) and a cluster the bar's width.
  "[&>:not([data-header-left])]:hidden [&>[data-header-left]]:flex-1",
  DARWIN_LIGHTS
)

export function StageFrame({ isMobile, sidebarVariant, brand, nav, footer, forkedFrom, applyDockPreset }: ShellFrameProps) {
  const navigator = useNavigator()
  const { stageSearch, stageCrumbs, stageNavWidth } = useLayoutOptions()
  const chord = useChord("sidebar") ?? KEYS.sidebar
  const openSettingsNav = () => {
    if (!footer.settingsNav) footer.onToggleSettingsNav()
    navigator.setOpen(true)
  }

  return (
    <div className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden">
      <HeaderBand sidebarVariant={sidebarVariant} className={TITLE_BAR}>
        <StageTitleBar
          isMobile={isMobile}
          onHome={brand.onHome}
          onOpenPalette={brand.onOpenPalette}
          paletteChord={brand.paletteChord}
          navigatorOpen={navigator.open}
          navigatorChord={chord}
          onOpenNavigator={() => navigator.setOpen(true)}
          settingsActive={navigator.open && footer.settingsNav}
          onOpenSettings={openSettingsNav}
          onLayoutPick={applyDockPreset}
          forkedFrom={forkedFrom}
          search={stageSearch}
          crumbs={stageCrumbs}
        />
      </HeaderBand>
      {/* The stage. Flush, it is the page's ground under a hairline, the bar
          standing on the shell's; inset, it is transparent and each group's
          card (`index.css`) is the surface. */}
      <main
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          sidebarVariant !== "inset" && "border-t border-sidebar-border bg-background"
        )}
      >
        <DockSlot />
      </main>
      <StageNavigator
        open={navigator.open}
        onOpenChange={navigator.setOpen}
        isMobile={isMobile}
        chord={chord}
        width={stageNavWidth}
        onHome={brand.onHome}
        nav={nav}
        footer={footer}
      />
    </div>
  )
}
