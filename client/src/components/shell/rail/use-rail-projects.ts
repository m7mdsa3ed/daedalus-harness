/* -- The rail's projects, with what each one holds --
   The same reading ThreadSidebar makes, cut down to what a mark can say:
   every connected server's projects filed under the space in front, each with
   its live thread count and the rollups a 40px mark has room for -- something
   running, something asking for you, something finished you have not read.
   Statuses come from the events socket (`useThreadStatuses`, identity-stable
   per tick) and rows from `useLiveSessions`, so a mark moves when another
   device's turn does, not at the next refresh.

   "Needs you" is waiting *and* failed, the same words the sidebar's filter and
   its section headings use. Unread is the sidebar's own set
   (`useUnreadIds`), so a mark's dot and a row's dot cannot disagree. */
import * as React from "react"
import { useUnreadIds } from "@/components/sidebar/activity"
import { useAway } from "@/hooks/use-app-visible"
import { useActiveSpace, useAllProjects } from "@/lib/queries/catalog"
import { inSpace, isListed, type Project } from "@/lib/settings"
import { useLiveSessions, useThreadStatuses } from "@/lib/thread/statuses"
import { useActiveChat } from "@/lib/workspace/open-threads"

export interface RailCounts {
  /** Live, listed, unhidden threads. */
  threads: number
  running: number
  needsYou: number
  unread: number
}

export interface RailProject extends RailCounts {
  project: Project
}

const zero = (): RailCounts => ({ threads: 0, running: 0, needsYou: 0, unread: 0 })

export function useRailProjects(): { projects: RailProject[]; totals: RailCounts } {
  const allProjects = useAllProjects()
  const sessions = useLiveSessions()
  const statuses = useThreadStatuses()
  const { id: spaceId } = useActiveSpace()
  const activeId = useActiveChat()
  const away = useAway()
  const unread = useUnreadIds(sessions, statuses, away ? null : activeId)

  return React.useMemo(() => {
    /* Another server's project is filed under none of the primary's spaces,
       which reads as "everyone's": shown in every space, as the sidebar does. */
    const scoped = allProjects.filter((project) => !!project.serverId || inSpace(project, spaceId))
    const byId = new Map<string, RailProject>(scoped.map((project) => [project.id, { project, ...zero() }]))
    const totals = zero()
    for (const session of sessions) {
      if (!isListed(session) || session.deletedAt || session.hiddenAt) continue
      const entry = byId.get(session.projectId)
      if (!entry) continue
      const state = statuses.get(session.id)
      const running = state === "running" ? 1 : 0
      const needsYou = state === "waiting" || state === "failed" ? 1 : 0
      const fresh = unread.has(session.id) ? 1 : 0
      for (const counts of [entry, totals]) {
        counts.threads++
        counts.running += running
        counts.needsYou += needsYou
        counts.unread += fresh
      }
    }
    return { projects: [...byId.values()], totals }
  }, [allProjects, sessions, statuses, spaceId, unread])
}
