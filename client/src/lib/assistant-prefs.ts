/* ── The voice assistant's device preferences ──
   How this device summons the assistant is a property of the device — a phone
   that shakes, a desk that does not — so it lives here beside `composer-prefs`
   and never on the server (docs/plans/voice-assistant.md). The model is the
   install's (`assistant` side lane) and is not here. */
import { createLocalStore } from "./local-store"

export type AssistantGesture = "off" | "shake" | "twist"
export type GestureSensitivity = "gentle" | "normal" | "firm"

export interface AssistantPrefs {
  /** The motion that opens the assistant listening. Off until chosen. */
  gesture: AssistantGesture
  sensitivity: GestureSensitivity
  /** A floating mic button on a phone, for when the header is out of reach. */
  floatingButton: boolean
  /** End listening on a pause and send, rather than waiting for a tap. */
  sendOnSilence: boolean
}

export const ASSISTANT_DEFAULTS: AssistantPrefs = {
  gesture: "off",
  sensitivity: "normal",
  floatingButton: false,
  sendOnSilence: true,
}

const store = createLocalStore<AssistantPrefs>("ui.assistantPrefs", (raw) => {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  return {
    gesture: obj.gesture === "shake" || obj.gesture === "twist" ? obj.gesture : "off",
    sensitivity: obj.sensitivity === "gentle" || obj.sensitivity === "firm" ? obj.sensitivity : "normal",
    floatingButton: typeof obj.floatingButton === "boolean" ? obj.floatingButton : ASSISTANT_DEFAULTS.floatingButton,
    sendOnSilence: typeof obj.sendOnSilence === "boolean" ? obj.sendOnSilence : ASSISTANT_DEFAULTS.sendOnSilence,
  }
}, ASSISTANT_DEFAULTS)

export const useAssistantPrefs = store.use
export const getAssistantPrefs = store.get

export function setAssistantPrefs(patch: Partial<AssistantPrefs>): void {
  store.set({ ...store.get(), ...patch })
}
