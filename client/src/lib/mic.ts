/* ── One microphone, one owner ──
   The composer's voice note, its voice call and the voice assistant can each
   want the mic. Whoever starts first holds it while it listens, and a second
   asker is refused with the holder's name instead of two captures fighting
   over one device (docs/plans/voice-assistant.md, decision 3). Device-local
   and in memory: a reload releases everything with the page. Nobody ends
   another owner's capture. */
import * as React from "react"

export type MicOwner = "voice note" | "voice call" | "assistant"

let holder: MicOwner | null = null
const listeners = new Set<() => void>()
const emit = () => {
  for (const listener of [...listeners]) listener()
}

/** Who holds the mic other than `me`, or null when `me` may use it. */
export function micBusyFor(me: MicOwner): MicOwner | null {
  return holder && holder !== me ? holder : null
}

/** Take the mic. False when another owner holds it. */
export function claimMic(me: MicOwner): boolean {
  if (micBusyFor(me)) return false
  if (holder !== me) {
    holder = me
    emit()
  }
  return true
}

/** Give it back; a no-op unless `me` holds it. */
export function releaseMic(me: MicOwner): void {
  if (holder !== me) return
  holder = null
  emit()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Who holds the mic now, or null. */
export const useMicHolder = (): MicOwner | null => React.useSyncExternalStore(subscribe, () => holder)
