/* The footer's icon button + dropdown, shared by the servers and spaces menus:
   same trigger, same placement (upward on the rail, downward on a phone). A
   frame that stands the icons somewhere else -- a phone's bottom bar, a title
   bar -- says which way they open (`FooterMenuSide`, set by `FooterIcons`). */
import * as React from "react"
import { Button } from "@/components/ui/button"
import { Panel, PanelContent, PanelTrigger } from "@/components/ui/panel"
import { useSidebar } from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"
import { FOOTER_ICON } from "./scale"

export type FooterMenuSide = "top" | "bottom"

/** Which way the footer's menus open, when the frame knows better than the
    sidebar's default (`top` on a desktop, `bottom` in the phone sheet). */
export const FooterMenuSideContext = React.createContext<FooterMenuSide | undefined>(undefined)

/** The side a footer menu opens on: the frame's word, else the default. */
export function useFooterMenuSide(): FooterMenuSide {
  const { isMobile } = useSidebar()
  return React.useContext(FooterMenuSideContext) ?? (isMobile ? "bottom" : "top")
}

export function FooterMenuButton({
  title,
  icon,
  contentClassName,
  children,
}: {
  title: string
  icon: React.ReactNode
  contentClassName?: string
  children: (ctx: { isMobile: boolean; setOpenMobile: (open: boolean) => void }) => React.ReactNode
}) {
  const { isMobile, setOpenMobile } = useSidebar()
  const side = useFooterMenuSide()
  return (
    <Panel>
      <PanelTrigger
        render={
          <Button variant="ghost" size="icon-sm" title={title} aria-label={title} className={FOOTER_ICON}>
            {icon}
          </Button>
        }
      />
      <PanelContent
        align="start"
        side={side}
        className={cn(contentClassName)}
      >
        {children({ isMobile, setOpenMobile })}
      </PanelContent>
    </Panel>
  )
}
