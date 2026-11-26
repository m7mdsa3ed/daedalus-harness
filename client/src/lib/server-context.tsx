/* The server connection, as context.

   Today the settings pages receive `settings` through the outlet and everyone
   else reaches for `loadSettings()` — a module-level read that works only
   because there happens to be one active connection. Providing it here gives
   every query hook and every api() call site the same answer through one
   door, and a component under `Connected` can never ask for a server that is
   not connected.

   With the unified view the answer depends on *where* you ask. The shell's
   provider is the primary; a thread's subtree (`ThreadServerProvider`) and a
   project's page (`ProjectServerProvider`) are re-provided with the server
   that holds them, so every catalog read, every query key and every write
   below them reaches that server without a component learning there are
   several. */
import * as React from "react"

import { connectedServers, serverById, subscribeServers, type ServerSettings } from "@/lib/settings"
import { serverForProject, serverForSession } from "@/lib/server-map"
import { useStoreSelect } from "@/lib/store"

const ServerContext = React.createContext<ServerSettings | null>(null)

export function ServerProvider({
  settings,
  children,
}: {
  settings: ServerSettings
  children: React.ReactNode
}) {
  return <ServerContext.Provider value={settings}>{children}</ServerContext.Provider>
}

/** The connection this part of the tree talks to. Throws outside the provider
    — under `Connected` that is a wiring bug, not a state the UI should
    render. */
export function useServer(): ServerSettings {
  const settings = React.useContext(ServerContext)
  if (!settings) throw new Error("useServer outside <ServerProvider>")
  return settings
}

/** Every server this page lists — the primary first. One entry unless the
    unified view is on. Stable between changes to the stored list. */
export function useConnectedServers(): ServerSettings[] {
  const signature = React.useSyncExternalStore(subscribeServers, serversSignature, serversSignature)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the signature is the dependency
  return React.useMemo(() => connectedServers(), [signature])
}

/** What changes the set of connections: which servers, and how each is
    reached. A rename is not one. */
export function serversSignature(): string {
  return connectedServers()
    .map((s) => `${s.id}|${s.url}|${s.token}`)
    .join(",")
}

/** A thread's subtree, pointed at the server that holds the thread. The row's
    own stamp decides once it has loaded; before that, whatever the map has
    recorded; else the server above. */
export function ThreadServerProvider({ sessionId, children }: { sessionId: string; children: React.ReactNode }) {
  const outer = useServer()
  const stamped = useStoreSelect((state) => state.sessions.find((s) => s.id === sessionId)?.serverId)
  const server = React.useMemo(
    () => serverById(stamped) ?? (stamped ? null : serverForSession(sessionId)) ?? outer,
    [stamped, outer, sessionId]
  )
  return <ServerContext.Provider value={server}>{children}</ServerContext.Provider>
}

/** A project's page, pointed at the server that holds the project. */
export function ProjectServerProvider({
  serverId,
  projectId,
  children,
}: {
  serverId: string | undefined
  projectId: string
  children: React.ReactNode
}) {
  const outer = useServer()
  const server = React.useMemo(
    () => connectedServers().find((s) => s.id === serverId) ?? serverForProject(projectId) ?? outer,
    [serverId, projectId, outer]
  )
  return <ServerContext.Provider value={server}>{children}</ServerContext.Provider>
}
