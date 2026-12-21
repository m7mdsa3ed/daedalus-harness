/* ── Composer preferences ──
   How the box *behaves* for the person typing into it — not how a transcript
   is drawn (that is `layout-options.ts`) and not a key binding (`keybindings.ts`
   stores chords, and Enter is deliberately not one: rebinding it is a broken
   composer, but choosing what a bare Enter *means* is a preference every chat
   app offers). Device-local and global, like the reading options: the hand
   that types is the same in every thread. */
import { createLocalStore } from "./local-store"
import {
  SCREEN_FPS,
  SCREEN_QUALITIES,
  SCREEN_RECORD_DEFAULTS,
  type ScreenFps,
  type ScreenQuality,
  type ScreenRecordPrefs,
} from "./screen-record-options"

export interface ComposerPrefs extends ScreenRecordPrefs {
  /** Bare Enter sends and Shift+Enter breaks the line. Off, Enter breaks the
      line and sending is the button or the steer chord (⌘/Ctrl+Enter), which is
      an ordinary send while nothing is running. Touch ignores this: Return is
      the only newline key a soft keyboard has, so it is always a newline. */
  enterSends: boolean
  /** Which of the two modes the row's one voice key was last used for — a
      dictated note or a screen recording (`composer/voice-button.tsx`). The
      key opens the menu rather than acting on this; the pick only names the
      key's face. A note by default: it is the one that ends with words in the
      box, and the one that needs nothing set up. */
  voiceMode: "note" | "screen"
  /** Which recogniser a voice note runs on, on this device: `auto` is the
      install's transcription model when one is chosen (Settings › AI › Voice
      note), else the browser's; `browser` keeps the browser's own even when a
      model exists — for a machine where Web Speech is good enough, or a clip
      should not leave the browser for the server. Device-local because it is
      about this browser, not the install (`hooks/use-dictation.tsx`). */
  dictationEngine: "auto" | "browser"
  /** What a plain send does while a turn is running: wait in the queue for the
      turn to end, or steer into it. The steer chord always does the other one. */
  busySend: "queue" | "steer"
  /** How long a steer waits as an editable queue row before it reaches the
      running turn (the undo window). 0 steers at once. Sent with the steer; the
      server clamps it to `STEER_GRACE_MAX_MS`. */
  steerGraceMs: number
  /** How long a settings change picked mid-turn waits on its card before the
      server steers it into the running turn by itself — only the part that
      turn can take (the agent's own selectors, a live model/effort move); the
      rest still waits for the next send. null = never by itself, only Steer now.
      Sent with every pick as `steerDelayMs` (feature `stagedSteer`). */
  configSteerMs: number | null
  /** Correct a misspelled word when a space ends it. In the desktop app the
      composer does it with the OS spellchecker (Backspace takes it back); on a
      phone it is the keyboard's own autocorrect, which this turns on or off. A
      desktop browser has no spellchecker a page can ask, so there it is the
      browser's right-click suggestions and nothing more. */
  autocorrect: boolean
}

/** The grace windows offered in settings, in ms. 5s is the server's own default. */
export const STEER_GRACE_CHOICES = [0, 2_000, 5_000, 10_000, 15_000, 30_000] as const

/** The auto-steer windows offered for a settings change; null is off. */
export const CONFIG_STEER_CHOICES = [null, 0, 2_000, 5_000, 10_000, 15_000, 30_000] as const

export const COMPOSER_DEFAULTS: ComposerPrefs = {
  enterSends: true,
  voiceMode: "note",
  dictationEngine: "auto",
  busySend: "queue",
  steerGraceMs: 5_000,
  configSteerMs: 5_000,
  autocorrect: true,
  ...SCREEN_RECORD_DEFAULTS,
}

const store = createLocalStore<ComposerPrefs>(
  "ui.composerPrefs",
  (raw) => {
    const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
    return {
      enterSends: typeof obj.enterSends === "boolean" ? obj.enterSends : COMPOSER_DEFAULTS.enterSends,
      voiceMode: obj.voiceMode === "screen" ? "screen" : "note",
      dictationEngine: obj.dictationEngine === "browser" ? "browser" : "auto",
      busySend: obj.busySend === "steer" ? "steer" : "queue",
      steerGraceMs: STEER_GRACE_CHOICES.includes(obj.steerGraceMs as (typeof STEER_GRACE_CHOICES)[number])
        ? (obj.steerGraceMs as number)
        : COMPOSER_DEFAULTS.steerGraceMs,
      configSteerMs: CONFIG_STEER_CHOICES.includes(obj.configSteerMs as (typeof CONFIG_STEER_CHOICES)[number])
        ? (obj.configSteerMs as number | null)
        : COMPOSER_DEFAULTS.configSteerMs,
      autocorrect: typeof obj.autocorrect === "boolean" ? obj.autocorrect : COMPOSER_DEFAULTS.autocorrect,
      screenQuality: SCREEN_QUALITIES.some((q) => q.id === obj.screenQuality)
        ? (obj.screenQuality as ScreenQuality)
        : COMPOSER_DEFAULTS.screenQuality,
      screenFps: SCREEN_FPS.includes(obj.screenFps as ScreenFps) ? (obj.screenFps as ScreenFps) : COMPOSER_DEFAULTS.screenFps,
      screenAudio: typeof obj.screenAudio === "boolean" ? obj.screenAudio : COMPOSER_DEFAULTS.screenAudio,
    }
  },
  COMPOSER_DEFAULTS
)

export const useComposerPrefs = store.use

/** The prefs outside React — what an action reads at the moment it sends. */
export const getComposerPrefs = store.get

export function setComposerPrefs(patch: Partial<ComposerPrefs>): void {
  store.set({ ...store.get(), ...patch })
}
