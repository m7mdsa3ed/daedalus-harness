/* ── Which server a thread or a project lives on ──

   The unified view lists several servers' threads and projects together, and
   every request about one of them has to go to the server that holds it. The
   ids that matter here are UUIDs — unique across installs — so the routes, the
   dock, pins and drafts keep keying on the bare id exactly as before, and this
   module is the one place that answers "and which server is that on?".

   Two registries, fed where rows arrive and read by everything that is not a
   React component (the thread connections, the action groups, the workspace
   modules that talk to a project's files):

   - **Sessions** are recorded by the actions layer the moment a row is read
     (`recordSessions`, `stampSessions`) and when a draft is minted.
   - **Projects** are recorded by the unified project list as each server's
     answer lands (`recordProjects`).

   An id nobody recorded reads as the primary — which, with one server stored
   or the unified view off, is the only server there is. That fallback is what
   keeps the single-server path byte-for-byte what it was. */
import { loadSettings, serverById, type ServerSettings, type SessionMeta } from "./settings"

const sessionServer = new Map<string, string>()
const projectServer = new Map<string, string>()

/** Tag each row with the server it was read from, and remember the pair. The
    one door every fetched session row goes through.

    The primary's rows are left untagged: absent *is* the primary (the only
    server there is with the unified view off), so a one-server page's rows are
    exactly what they were, and `serverId` present always means "another
    server's" to every reader that branches on it. */
export function stampSessions(serverId: string, rows: SessionMeta[]): SessionMeta[] {
  const primary = loadSettings()?.id
  return rows.map((row) => {
    sessionServer.set(row.id, serverId)
    const tag = serverId === primary ? undefined : serverId
    return row.serverId === tag ? row : { ...row, serverId: tag }
  })
}

/** A thread minted on this device (a draft) before any server has seen it. */
export function recordSession(sessionId: string, serverId: string): void {
  sessionServer.set(sessionId, serverId)
}

/** Replace one server's project entries with what it just answered. */
export function recordProjects(serverId: string, ids: Iterable<string>): void {
  for (const [id, owner] of projectServer) if (owner === serverId) projectServer.delete(id)
  for (const id of ids) projectServer.set(id, serverId)
}

/** Drop everything recorded against a server that is no longer connected. */
export function forgetServer(serverId: string): void {
  for (const [id, owner] of sessionServer) if (owner === serverId) sessionServer.delete(id)
  for (const [id, owner] of projectServer) if (owner === serverId) projectServer.delete(id)
}

export const sessionServerIdOf = (id: string): string | undefined => sessionServer.get(id)
export const projectServerIdOf = (id: string): string | undefined => projectServer.get(id)

/** Every thread this page has attributed, for the ownership-scoped sweep. */
export function sessionsOn(serverId: string): string[] {
  const out: string[] = []
  for (const [id, owner] of sessionServer) if (owner === serverId) out.push(id)
  return out
}

const resolve = (serverId: string | undefined): ServerSettings | null =>
  serverById(serverId) ?? loadSettings()

/** The connection a thread's requests go to: the server it was read from,
    else the primary. */
export function serverForSession(id: string): ServerSettings | null {
  return resolve(sessionServer.get(id))
}

/** The connection a project's requests (files, git, terminals, the watch
    stream) go to. */
export function serverForProject(id: string): ServerSettings | null {
  return resolve(projectServer.get(id))
}

/** A row's own server, read off its stamp first. */
export function serverOfRow(row: { id: string; serverId?: string }): ServerSettings | null {
  return resolve(row.serverId ?? sessionServer.get(row.id))
}
