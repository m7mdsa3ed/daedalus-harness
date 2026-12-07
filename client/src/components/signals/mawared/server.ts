/* The vendored builder calls its API from plain functions, not hooks. The
   builder page publishes the active connection here when it mounts, so those
   calls reach the server the page is about. */
import type { ServerSettings } from "@/lib/settings"

let active: ServerSettings | null = null

export function setActiveServer(server: ServerSettings): void {
  active = server
}

export function getActiveServer(): ServerSettings {
  if (!active) throw new Error("The Signals builder has no server connection")
  return active
}
