/* -- Stage's title bar --
   The one bar the layout keeps: the navigator's toggle and the brand, the
   trail of the panel in front, the palette as a search field you can see, and
   the two things that are the app's rather than any panel's (what arrived,
   and the settings). Three columns on a desktop, so the field stands at the
   window's centre whatever the trail is doing; one row on a phone, where the
   trail is dropped (the tab under it already names the one panel there is)
   and the field takes the room.

   Every control is the same ghost shape as the bell (`FOOTER_ICON`), so four
   controls read as one kind of thing. The bell opens downward from the bar's
   right end (`side`/`align`), not upward as it does from a sidebar footer. */
import { PanelLeft, SearchIcon, XIcon } from "lucide-react"

import { NotificationIconButton } from "@/components/notifications/bell"
import { BrandMark, PaletteButton } from "@/components/shell/brand"
import { SettingsGearButton } from "@/components/shell/footer-icons"
import { ActiveCrumbs } from "@/components/shell/stage/active-crumbs"
import { FOOTER_ICON } from "@/components/thread-sidebar"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import type { PresetId } from "@/components/workspace/dock-context"
import { LayoutMenu } from "@/components/workspace/tab-actions"
import { IS_POPOUT } from "@/lib/popout"
import type { SessionMeta } from "@/lib/settings"
import { formatChord } from "@/lib/shortcuts"
import { cn } from "@/lib/utils"

/** The palette, as a field. A button and not an input: typing happens in the
    palette, which is the app's one search, so this only has to look like
    where you would type and say the key that gets you there. */
function SearchPill({ chord, onOpen, compact }: { chord: string; onOpen: () => void; compact: boolean }) {
  const keys = chord ? formatChord(chord) : ""
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label="Search threads and commands"
      title={keys ? `Search threads and commands (${keys})` : "Search threads and commands"}
      className={cn(
        "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-pill bg-background px-3 text-sm text-muted-foreground shadow-glass ring-1 ring-edge outline-none",
        "transition-[color,background-color,box-shadow] hover:bg-muted/50 hover:text-foreground",
        "focus-visible:ring-[3px] focus-visible:ring-ring/50",
        "active:scale-[0.99] motion-reduce:active:scale-100 md:w-full md:flex-none"
      )}
    >
      <SearchIcon className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-start">
        {compact ? "Search" : "Search threads and commands"}
      </span>
      {keys && !compact && (
        <Kbd aria-hidden className="shrink-0">
          {keys}
        </Kbd>
      )}
    </button>
  )
}

export function StageTitleBar({
  isMobile,
  onHome,
  onOpenPalette,
  paletteChord,
  navigatorOpen,
  navigatorChord,
  onOpenNavigator,
  settingsActive,
  onOpenSettings,
  onLayoutPick,
  forkedFrom,
  search,
  crumbs,
}: {
  isMobile: boolean
  onHome: () => void
  onOpenPalette: () => void
  paletteChord: string
  navigatorOpen: boolean
  /** The sidebar toggle's chord, for the toggle's tooltip. */
  navigatorChord: string
  onOpenNavigator: () => void
  /** The navigator is open on the settings sections. */
  settingsActive: boolean
  /** Open the navigator on the settings sections. */
  onOpenSettings: () => void
  onLayoutPick: (preset: PresetId) => void
  forkedFrom: SessionMeta | undefined
  /** The palette as a field across the bar (`stageSearch`); off, an icon
      among the right-hand controls and the trail takes the room. */
  search: boolean
  /** The trail of the panel in front (`stageCrumbs`). */
  crumbs: boolean
}) {
  return (
    <div
      className={cn(
        "flex w-full min-w-0 items-center gap-1 duration-(--dur-slow) animate-in fade-in-0 motion-reduce:animate-none",
        search && "md:grid md:grid-cols-[minmax(0,1fr)_minmax(14rem,30rem)_minmax(0,1fr)] md:gap-3"
      )}
    >
      <div className={cn("flex min-w-0 items-center gap-1", !search && "flex-1")}>
        <Button
          variant="ghost"
          size="icon-sm"
          className={FOOTER_ICON}
          aria-label="Open navigator"
          aria-haspopup="dialog"
          aria-expanded={navigatorOpen}
          title={`Navigator (${formatChord(navigatorChord)})`}
          onClick={onOpenNavigator}
        >
          <PanelLeft />
        </Button>
        <BrandMark onHome={onHome} compact={isMobile} className="pr-1" />
        {!isMobile && crumbs && (
          <>
            <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-border" />
            <ActiveCrumbs forkedFrom={forkedFrom} />
          </>
        )}
      </div>
      {search && <SearchPill chord={paletteChord} onOpen={onOpenPalette} compact={isMobile} />}
      <div className="flex shrink-0 items-center justify-end gap-0.5">
        {!search && <PaletteButton chord={paletteChord} onOpen={onOpenPalette} className={cn(FOOTER_ICON, "size-8")} />}
        {/* The dock's arrangements; a phone has no splits to arrange. */}
        {!isMobile && <LayoutMenu onPick={onLayoutPick} className={cn(FOOTER_ICON, "size-8 [&_svg:not([class*='size-'])]:size-4")} />}
        <NotificationIconButton side="bottom" align="end" />
        <SettingsGearButton active={settingsActive} onToggle={onOpenSettings} />
        {IS_POPOUT && window.desktop?.closeWindow && (
          <Button
            variant="ghost"
            size="icon-sm"
            className={FOOTER_ICON}
            onClick={() => void window.desktop?.closeWindow?.()}
            title="Close window"
            aria-label="Close window"
          >
            <XIcon />
          </Button>
        )}
      </div>
    </div>
  )
}
