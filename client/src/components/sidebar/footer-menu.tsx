/* The footer's icon button + dropdown, shared by the servers and spaces menus:
   same trigger, same placement (upward on the rail, downward on a phone). */
import type * as React from "react"
import { Button } from "@/components/ui/button"
import { Panel, PanelContent, PanelTrigger } from "@/components/ui/panel"
import { useSidebar } from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"
import { FOOTER_ICON } from "./scale"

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
        side={isMobile ? "bottom" : "top"}
        className={cn(contentClassName)}
      >
        {children({ isMobile, setOpenMobile })}
      </PanelContent>
    </Panel>
  )
}
