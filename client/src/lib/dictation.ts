/* The voice note's pure half (`hooks/use-dictation.ts`,
   docs/plans/dictation-providers.md): which engine a note runs on, what the
   recorder is asked to write, and what a kept recording is called. Kept free of
   React and the DOM so `dictation.check.mjs` can prove it under Node. */

/** Which recogniser a note runs on. `server` is the transcription side lane —
    a recording posted to `/api/transcribe`; `browser` is Web Speech; `none` is
    a browser that can do neither. */
export type DictationEngine = "server" | "browser" | "none"

/** The lane wins whenever it can run: a model somebody configured is a better
    answer than the browser vendor's, and it is the only one in Firefox. The
    lane counts only when the server has the feature, the lane resolves to a
    pair, and this browser can record audio at all.

    `browserOnly` is this device's pick (`ComposerPrefs.dictationEngine`): it
    keeps Web Speech even with a model chosen — but only where Web Speech
    exists. A pick that would leave Firefox with no note at all is not honoured
    over a server that can answer; the pick is a preference, not an off switch. */
export function dictationEngine(opts: {
  serverFeature: boolean
  laneDefault: boolean
  canRecord: boolean
  webSpeech: boolean
  browserOnly?: boolean
}): DictationEngine {
  const server = opts.serverFeature && opts.laneDefault && opts.canRecord
  if (opts.browserOnly && opts.webSpeech) return "browser"
  if (server) return "server"
  if (opts.webSpeech) return "browser"
  return "none"
}

/** What the recorder is asked to write, in preference order: opus in webm
    (Chrome, Firefox — the server remuxes it to ogg for hosts that want that),
    opus in ogg (Firefox), then mp4/aac (Safari). `undefined` lets the browser
    pick, which still records something rather than nothing. */
const MIME_PREFERENCE = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]

export function recordingMime(isTypeSupported: (type: string) => boolean): string | undefined {
  return MIME_PREFERENCE.find((type) => {
    try {
      return isTypeSupported(type)
    } catch {
      return false
    }
  })
}

const EXTENSIONS: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
}

/** The name a recording keeps when it is attached instead of transcribed:
    dated, so two notes in one message do not collide, with the extension its
    container actually is. */
export function voiceNoteName(type: string, at: Date = new Date()): string {
  const base = type.split(";")[0].trim().toLowerCase()
  const stamp = at.toISOString().slice(0, 19).replace(/[T:]/g, "-")
  return `voice-note-${stamp}.${EXTENSIONS[base] ?? "webm"}`
}

/** The server's cap (`MAX_TRANSCRIBE_BYTES`), less a margin so the chunk that
    crosses the line still fits. Opus at the browser's default is ~4 KB/s, so
    this is well over an hour; the cap is for a recorder somebody forgot. */
export const DICTATION_BYTE_BUDGET = 25 * 1024 * 1024 - 256 * 1024
