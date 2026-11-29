/* -- What the navigation column holds --
   One column, two contents, chosen by the reader: the gear swaps the thread
   list for the settings sections and "Back to threads" swaps it back, neither
   navigating anywhere. A section row is what opens a page.

   No `SidebarContent` here -- the frame decides what box this stands in. The
   rows are the stock Sidebar groups and menus, which are plain styled elements
   and work outside a `<Sidebar>`; what they do need is the sidebar's context
   (`useSidebar`, for the phone sheet), and the shell's provider is above
   every frame. */
import { SidebarGroupsSkeleton } from "@/components/ui/skeletons"
import { SettingsNav, SidebarNav, ThreadSidebar } from "@/components/thread-sidebar"
import type { Actions } from "@/lib/actions"

/** The nav rows (New tab, Tasks, Automations) over the thread list, or the
    list's skeleton while the catalogs load. */
export function ThreadNavContent({
  actions,
  loading,
  onNewThread,
}: {
  actions: Actions
  loading: boolean
  onNewThread: () => void
}) {
  return (
    <>
      <SidebarNav onNewThread={onNewThread} />
      {loading ? <SidebarGroupsSkeleton /> : <ThreadSidebar actions={actions} />}
    </>
  )
}

/** The threads, or the settings sections while `settingsNav` is on. */
export function NavContent({
  settingsNav,
  onBackFromSettings,
  ...threads
}: {
  settingsNav: boolean
  onBackFromSettings: () => void
  actions: Actions
  loading: boolean
  onNewThread: () => void
}) {
  return settingsNav ? <SettingsNav onBack={onBackFromSettings} /> : <ThreadNavContent {...threads} />
}
