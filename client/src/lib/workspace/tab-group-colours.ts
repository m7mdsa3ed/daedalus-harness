/* ── Custom tab group colours ──
   A tab group's colour is a string dockview resolves through the palette, and
   an id the palette does not know is used as the CSS colour itself. So a
   custom colour is simply a hex written as the group's colour: it persists with
   the layout like any palette id, and nothing else has to learn it.

   What this file keeps is the reader's recent picks, so a colour chosen once
   comes back as a swatch instead of being dialled in again. Device-local, like
   every other reader's-property store (`panel-pins.ts`): not keyed by server,
   because a favourite colour is the person's, not the server's. */
import * as React from "react"

const KEY = "daedalus.dock.tab-group-colours.v1"
/** How many custom colours the menu offers beside the palette. */
const MAX = 6

const HEX = /^#[0-9a-f]{6}$/i

/** Whether a group colour is a custom hex rather than a palette id. */
export function isCustomColour(colour: string | undefined): colour is string {
  return !!colour && HEX.test(colour)
}

let cache: readonly string[] | null = null
const listeners = new Set<() => void>()

function read(): readonly string[] {
  if (cache) return cache
  try {
    const raw = localStorage.getItem(KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    cache = Array.isArray(parsed) ? parsed.filter(isCustomColour).map((c) => c.toLowerCase()).slice(0, MAX) : []
  } catch {
    cache = []
  }
  return cache
}

/** Put a custom colour at the front of the recent list. */
export function rememberCustomColour(colour: string): void {
  if (!isCustomColour(colour)) return
  const value = colour.toLowerCase()
  const next = [value, ...read().filter((c) => c !== value)].slice(0, MAX)
  cache = next
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch (error) {
    // Quota, or private-mode storage. The pick still applies to the group.
    console.warn("Could not persist the custom tab group colours", error)
  }
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const EMPTY: readonly string[] = []

export function useCustomColours(): readonly string[] {
  return React.useSyncExternalStore(subscribe, read, () => EMPTY)
}
