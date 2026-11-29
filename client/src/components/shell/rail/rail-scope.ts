/* -- Which project the rail is scoped to --
   The rail's selection: "all" (every project in the space, the list exactly
   as Classic draws it) or one project id. Device-local and keyed per server
   like every other reading of how the list is drawn (`sidebar-server.ts`,
   view options): a project id means nothing on another server, and one
   person's scope must not move another device's list.

   An id that is no longer in the space reads as "all" at the use site
   (`useRailScope`), so deleting or re-filing a project never strands the
   list on nothing. */
import * as React from "react"
import { createLocalStore } from "@/lib/local-store"

export const ALL_PROJECTS = "all"

const store = createLocalStore<Record<string, string>>(
  "daedalus.rail.scope",
  (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "string" && value) out[key] = value
    }
    return out
  },
  {}
)

/** The picked scope for `serverId`, resolved against the projects the rail
    can draw: an id it cannot draw is "all". */
export function useRailScope(serverId: string, known: ReadonlySet<string>): [string, (next: string) => void] {
  const picks = store.use()
  const stored = picks[serverId] ?? ALL_PROJECTS
  const scope = stored === ALL_PROJECTS || known.has(stored) ? stored : ALL_PROJECTS
  const set = React.useCallback(
    (next: string) => store.set({ ...store.get(), [serverId]: next }),
    [serverId]
  )
  return [scope, set]
}
