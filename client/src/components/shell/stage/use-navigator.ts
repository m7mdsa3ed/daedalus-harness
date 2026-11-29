/* -- The navigator's open state --
   Stage has no standing sidebar: the thread list and the settings sections are
   a drawer, summoned. What summons it is what summons the sidebar everywhere
   else -- the `sidebar` chord (the shell's `SidebarShortcut`), the palette's
   "Toggle sidebar" row, the desktop menu -- and all of them are the provider's
   `toggleSidebar`, so the drawer's state IS the provider's:

   - on a phone, `openMobile`: never persisted, and closed by the shell on every
     navigation. That already is a drawer's state, so it is used as it is.
   - on a desktop, `open` -- claimed (`useTransientSidebar`). While Stage is
     mounted the provider answers `open` from a transient value that starts
     closed and is never written to `lib/sidebar-layout`, so a drawer is never
     restored open over the app at boot and Classic's column comes back as the
     reader left it.

   The thread list's filter chord (`sidebarFilter`) is bound by the list, which
   only exists while the drawer is open. Closed, this hook answers it: open the
   drawer, then hand the chord on to the list once it has mounted
   (`runShortcut`). */
import * as React from "react"
import { useLocation } from "react-router"

import { useSidebar, useTransientSidebar } from "@/components/ui/sidebar"
import { runShortcut, useShortcut } from "@/hooks/use-hotkey"

export interface NavigatorState {
  open: boolean
  setOpen: (open: boolean) => void
}

export function useNavigator(): NavigatorState {
  const claimed = useTransientSidebar()
  const { isMobile, open: desktopOpen, setOpen: setDesktopOpen, openMobile, setOpenMobile } = useSidebar()
  /* Before the claim lands (one layout pass) `open` is still the persisted
     column's; it is never read as the drawer. */
  const open = isMobile ? openMobile : claimed && desktopOpen
  const setOpen = React.useCallback(
    (next: boolean) => (isMobile ? setOpenMobile(next) : setDesktopOpen(next)),
    [isMobile, setOpenMobile, setDesktopOpen]
  )

  /* Closed by any navigation -- a row, the palette, a push deep link. The key,
     not the path: picking the thread already in front is a navigation the
     reader made and should put the drawer away too. The shell closes the phone
     sheet on a path change; this covers the rest. */
  const { key } = useLocation()
  const close = React.useRef(setOpen)
  close.current = setOpen
  React.useEffect(() => {
    close.current(false)
  }, [key])

  const filterPending = React.useRef(false)
  useShortcut(
    "sidebarFilter",
    () => {
      filterPending.current = true
      setOpen(true)
    },
    { enabled: !open }
  )
  React.useEffect(() => {
    if (!open || !filterPending.current) return
    filterPending.current = false
    const frame = requestAnimationFrame(() => runShortcut("sidebarFilter"))
    return () => cancelAnimationFrame(frame)
  }, [open])

  return { open, setOpen }
}
