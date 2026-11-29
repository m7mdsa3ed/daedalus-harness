/* -- The footer's icons --
   The things the panel itself needs: the space, the server it is talking to,
   what has arrived while you were away, and the way into every setting. Each is
   a control that opens something and says its own name in a tooltip. Plan usage
   is not here: the plans are listed on Settings > Usage and nowhere else.

   `horizontal` is Classic's row (and folds to a column in an icon-collapsed
   sidebar); `vertical` is a column for a rail. The menus open upward on a
   desktop and downward on the phone sheet unless the frame says `menuSide`. */
import { Settings } from "lucide-react"
import { Button } from "@/components/ui/button"
import { NotificationIconButton } from "@/components/notifications/bell"
import { FooterMenuSideContext, type FooterMenuSide } from "@/components/sidebar/footer-menu"
import { ServerIconButton } from "@/components/sidebar/server-menu"
import { SpaceIconButton } from "@/components/sidebar/space-menu"
import { FOOTER_ICON } from "@/components/thread-sidebar"
import type { ServerSettings } from "@/lib/settings"
import { cn } from "@/lib/utils"

export type FooterOrientation = "horizontal" | "vertical"

/** The gear: toggles the navigation column between threads and settings. */
export function SettingsGearButton({
  active,
  onToggle,
  className,
}: {
  active: boolean
  onToggle: () => void
  className?: string
}) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      title="Settings"
      aria-label="Settings"
      aria-pressed={active}
      onClick={onToggle}
      className={cn(FOOTER_ICON, active && "bg-muted text-foreground", className)}
    >
      {/* A bare gear, not the "cog with sliders": the two-tone glyph reads as
          noise at 16px. */}
      <Settings />
    </Button>
  )
}

export function FooterIcons({
  settings,
  onAddServer,
  settingsNav,
  onToggleSettingsNav,
  orientation = "horizontal",
  menuSide,
  className,
}: {
  settings: ServerSettings
  onAddServer: () => void
  settingsNav: boolean
  onToggleSettingsNav: () => void
  orientation?: FooterOrientation
  /** Which way the space, server and bell menus open. Omitted: upward on a
      desktop, downward on the phone sheet. A bar at the bottom of a phone
      says `top`; one at the top of a window says `bottom`. */
  menuSide?: FooterMenuSide
  className?: string
}) {
  const vertical = orientation === "vertical"
  return (
    <FooterMenuSideContext.Provider value={menuSide}>
    <div
      className={cn(
        vertical
          ? "flex flex-col items-center gap-1"
          : "flex items-center gap-0.5 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:gap-1",
        className
      )}
    >
      <SpaceIconButton />
      <ServerIconButton settings={settings} onAddServer={onAddServer} />
      <NotificationIconButton />
      <SettingsGearButton
        active={settingsNav}
        onToggle={onToggleSettingsNav}
        className={vertical ? undefined : "ml-auto group-data-[collapsible=icon]:ml-0"}
      />
    </div>
    </FooterMenuSideContext.Provider>
  )
}
