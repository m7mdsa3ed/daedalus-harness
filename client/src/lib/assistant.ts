/* ── Whether the voice assistant is open, and how it was summoned ──
   One surface per window (`components/assistant/`), so one tiny store: the
   header key, the chord, a motion gesture and the palette all open it through
   here, and the surface reads it. In memory — the conversation itself is a
   helper session on the server. */
import * as React from "react"

/** How it was opened, which decides how it listens: a hold sends on release, a
    gesture listens hands-free and ends on a pause, a tap opens it to type. */
export type AssistantVia = "hold" | "tap" | "gesture" | "button"

export interface AssistantState {
  open: boolean
  via: AssistantVia
  /** Start listening as it opens. */
  listen: boolean
  /** Bumped on every summon, so a second summon while open restarts listening. */
  nonce: number
  /** The chord is still held: release sends. */
  holding: boolean
  /** How long the last hold lasted, once it came up; null while held or never. */
  heldMs: number | null
}

let state: AssistantState = { open: false, via: "tap", listen: false, nonce: 0, holding: false, heldMs: null }
let heldAt = 0
const listeners = new Set<() => void>()
const set = (patch: Partial<AssistantState>) => {
  state = { ...state, ...patch }
  for (const listener of [...listeners]) listener()
}

export function openAssistant(via: AssistantVia, listen = via !== "tap"): void {
  if (via === "hold") heldAt = performance.now()
  set({ open: true, via, listen, nonce: state.nonce + 1, holding: via === "hold", heldMs: null })
}

/** The held chord came up. */
export function releaseAssistantHold(): void {
  if (state.holding) set({ holding: false, heldMs: performance.now() - heldAt })
}

export function closeAssistant(): void {
  if (state.open) set({ open: false, listen: false, holding: false })
}

export const getAssistantState = () => state

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export const useAssistantState = (): AssistantState => React.useSyncExternalStore(subscribe, () => state)
