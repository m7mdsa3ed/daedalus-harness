import * as React from "react"

import { api, ApiError } from "@/lib/settings"
import { useServer } from "@/lib/server-context"
import { useFeature } from "@/lib/queries/surfaces"
import { useSideModel } from "@/lib/queries/side-models"
import { DICTATION_BYTE_BUDGET, dictationEngine, recordingMime, voiceNoteName } from "@/lib/dictation"
import { toast } from "@/lib/toast"
import { useComposerPrefs } from "@/lib/composer-prefs"
import { claimMic, micBusyFor, releaseMic, type MicOwner } from "@/lib/mic"

/* ── The voice note ──
   One hook, two recognisers, one shape (`{ supported, listening, busy, start,
   stop }`), so the composer never learns which one ran
   (docs/plans/dictation-providers.md):

   - **server**, when the install's transcription lane resolves to a model
     (Settings › AI › Voice note): the microphone is recorded with
     `MediaRecorder`, and on stop the clip is posted raw to `/api/transcribe`
     and its text appended. Nothing appears until then — that is the trade for
     the model somebody picked, in every browser.
   - **browser**, otherwise: Web Speech, phrase by phrase, exactly as the note
     always was.

   A failed transcription never loses the recording: its toast stays until it
   is dismissed, with Retry and "Attach audio instead". */

interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  start(): void
  stop(): void
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null
  onend: (() => void) | null
  onerror: (() => void) | null
}

const SpeechRecognitionCtor: (new () => SpeechRecognitionLike) | undefined =
  (globalThis as never as Record<string, new () => SpeechRecognitionLike>).SpeechRecognition ??
  (globalThis as never as Record<string, new () => SpeechRecognitionLike>).webkitSpeechRecognition

/** Whether this browser has Web Speech — read by the settings page too, to say
    what the device pick would do here. */
export const hasWebSpeech = SpeechRecognitionCtor !== undefined

const canRecord =
  typeof navigator !== "undefined" &&
  typeof navigator.mediaDevices?.getUserMedia === "function" &&
  typeof MediaRecorder !== "undefined"

/** One toast id for the note's failures: a second failure replaces the first
    rather than stacking, and a success clears it. */
const FAILURE_TOAST = "voice-note-failed"

export function useDictation(
  onText: (text: string) => void,
  onAttach: (file: File) => void,
  /** Who this capture is, for the one-mic claim (`lib/mic.ts`). The composer's
      note is the default. */
  owner: MicOwner = "voice note",
) {
  const settings = useServer()
  const serverFeature = useFeature("transcription")
  const lane = useSideModel("transcription", { enabled: serverFeature })
  const { dictationEngine: pick } = useComposerPrefs()
  const engine = dictationEngine({
    serverFeature,
    laneDefault: lane.default !== null,
    canRecord,
    webSpeech: hasWebSpeech,
    browserOnly: pick === "browser",
  })

  const [listening, setListening] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  /* The recording's stream while the server engine records — what a level
     meter or a silence detector reads. Null for Web Speech, which owns its own
     capture and never hands it out. */
  const [stream, setStream] = React.useState<MediaStream | null>(null)
  const onTextRef = React.useRef(onText)
  onTextRef.current = onText
  const onAttachRef = React.useRef(onAttach)
  onAttachRef.current = onAttach

  const recognitionRef = React.useRef<SpeechRecognitionLike | null>(null)
  const recorderRef = React.useRef<MediaRecorder | null>(null)
  /* `getUserMedia` is in flight, and whether a stop arrived during it — a stop
     before the recorder exists would otherwise be lost and the recording would
     start afterwards and never end. */
  const openingRef = React.useRef(false)
  const stopAskedRef = React.useRef(false)
  /* The in-flight upload, so leaving the composer cancels it instead of
     appending text to a composer that is gone. */
  const uploadRef = React.useRef<AbortController | null>(null)

  /* ── server: send one recording, and keep it if that fails ── */
  const transcribe = React.useCallback(
    async (clip: Blob) => {
      uploadRef.current?.abort()
      const controller = new AbortController()
      uploadRef.current = controller
      setBusy(true)
      try {
        const { text } = await api<{ text: string }>(settings, "/api/transcribe", {
          method: "POST",
          headers: { "content-type": clip.type || "application/octet-stream" },
          body: clip,
          signal: controller.signal,
        })
        toast.dismiss(FAILURE_TOAST)
        const trimmed = text.trim()
        if (trimmed) onTextRef.current(trimmed)
        else toast.info("Nothing was heard in that note")
      } catch (err) {
        if (controller.signal.aborted) return
        const attach = () => {
          toast.dismiss(FAILURE_TOAST)
          onAttachRef.current(new File([clip], voiceNoteName(clip.type), { type: clip.type || "audio/webm" }))
        }
        toast.error("Couldn't transcribe the voice note", {
          id: FAILURE_TOAST,
          duration: Infinity,
          description: (
            <span className="flex flex-col items-start gap-1">
              <span>{err instanceof ApiError ? (err.serverMessage ?? err.message) : String(err)}</span>
              <button type="button" className="underline underline-offset-2" onClick={attach}>
                Attach audio instead
              </button>
            </span>
          ),
          action: { label: "Retry", onClick: () => void transcribe(clip) },
        })
      } finally {
        if (uploadRef.current === controller) {
          uploadRef.current = null
          setBusy(false)
        }
      }
    },
    [settings]
  )

  const startRecording = React.useCallback(async () => {
    if (recorderRef.current || openingRef.current) return
    openingRef.current = true
    stopAskedRef.current = false
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (err) {
      openingRef.current = false
      /* Refused or no microphone. Said, because a key that pulses for nothing
         and then stops is a broken key. */
      const name = err instanceof DOMException ? err.name : ""
      toast.error(
        name === "NotAllowedError" ? "Microphone access was refused" : "Couldn't open the microphone",
        { description: err instanceof Error ? err.message : undefined }
      )
      return
    }
    openingRef.current = false
    /* Stopped while the microphone was still opening (a quick tap, a hold
       released early): nothing was said, so nothing is recorded or sent. */
    if (stopAskedRef.current) {
      stopAskedRef.current = false
      for (const track of stream.getTracks()) track.stop()
      return
    }
    const mimeType = recordingMime((type) => MediaRecorder.isTypeSupported(type))
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    const chunks: Blob[] = []
    let bytes = 0
    recorder.ondataavailable = (event) => {
      if (event.data.size === 0) return
      chunks.push(event.data)
      bytes += event.data.size
      if (bytes >= DICTATION_BYTE_BUDGET && recorder.state === "recording") {
        toast.info("Voice note stopped at the size limit")
        recorder.stop()
      }
    }
    recorder.onstop = () => {
      for (const track of stream.getTracks()) track.stop()
      recorderRef.current = null
      setStream(null)
      setListening(false)
      if (chunks.length === 0) return
      void transcribe(new Blob(chunks, { type: recorder.mimeType.split(";")[0] || "audio/webm" }))
    }
    recorder.start(1000)
    recorderRef.current = recorder
    setStream(stream)
    setListening(true)
  }, [transcribe])

  /* ── browser: Web Speech, as the note always ran (the old `useVoice`) ── */
  const startSpeech = React.useCallback(() => {
    if (!SpeechRecognitionCtor || recognitionRef.current) return
    const recognition = new SpeechRecognitionCtor()
    recognition.lang = navigator.language
    recognition.continuous = true
    recognition.interimResults = false
    recognition.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]
        if (result.isFinal) onTextRef.current(result[0].transcript)
      }
    }
    recognition.onend = () => {
      recognitionRef.current = null
      setListening(false)
    }
    recognition.onerror = recognition.onend
    recognition.start()
    recognitionRef.current = recognition
    setListening(true)
  }, [])

  const start = React.useCallback(() => {
    if (busy || listening) return
    const holder = micBusyFor(owner)
    if (holder) {
      toast.info(`The microphone is in use by the ${holder}`)
      return
    }
    if (engine === "server") void startRecording()
    else if (engine === "browser") startSpeech()
  }, [busy, listening, engine, startRecording, startSpeech, owner])

  /* Held while listening, and only then: an upload in flight no longer uses it. */
  React.useEffect(() => {
    if (!listening) return
    claimMic(owner)
    return () => releaseMic(owner)
  }, [listening, owner])

  /* Stops whichever is running. A recorder's stop is what sends the clip. */
  const stop = React.useCallback(() => {
    const recorder = recorderRef.current
    if (recorder && recorder.state !== "inactive") recorder.stop()
    if (!recorder && openingRef.current) stopAskedRef.current = true
    recognitionRef.current?.stop()
    recognitionRef.current = null
    if (!recorder) setListening(false)
  }, [])

  /* Leaving the composer: the microphone is released without sending (a clip
     nobody can receive is not worth an upload), and an upload in flight is
     cancelled. */
  React.useEffect(
    () => () => {
      if (openingRef.current) stopAskedRef.current = true
      const recorder = recorderRef.current
      if (recorder) {
        recorder.onstop = null
        if (recorder.state !== "inactive") recorder.stop()
        for (const track of recorder.stream.getTracks()) track.stop()
      }
      recognitionRef.current?.stop()
      uploadRef.current?.abort()
    },
    []
  )

  return { engine, supported: engine !== "none", listening, busy, start, stop, stream }
}
