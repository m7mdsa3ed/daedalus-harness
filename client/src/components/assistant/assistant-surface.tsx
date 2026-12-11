/* ── The voice assistant's surface ──
   One conversation, two bodies (docs/plans/voice-assistant.md "Design"): a
   floating command bar on a desktop, a bottom sheet on a phone. Both read the
   same state off the same turn, in the same order: listening, transcribing,
   thinking, acting, waiting for an approval, done, or failed.

   The conversation is the `assistant` helper (`server/src/helpers/assistant.ts`):
   speech becomes text through the composer's own `useDictation`, the text is a
   helper message, and the turn's page tools (`page_help`/`page_run`) are run
   here, against the tools the app registered (`lib/model-context.ts`), with
   their answers posted back to the waiting turn. */
import * as React from "react"
import { useLocation } from "react-router"
import { AnimatePresence, m, useReducedMotion } from "motion/react"
import { ArrowUpIcon, CheckIcon, CircleSlashIcon, CircleStopIcon, CornerUpLeftIcon, Loader2Icon, Maximize2Icon, MicIcon, Minimize2Icon, SquareIcon, XIcon } from "lucide-react"

import { HelperRows, useHelperTranscript } from "@/components/helper-transcript"
import { ScrollToEnd } from "@/components/thread-view/scroll-to-end"
import { MessageScroller, MessageScrollerContent, MessageScrollerProvider, MessageScrollerViewport } from "@/components/ui/message-scroller"
import { useFollowStream } from "@/hooks/use-follow-stream"
import { LayoutOptionsContext } from "@/lib/layout-options"
import { Button } from "@/components/ui/button"
import { useDictation } from "@/hooks/use-dictation"
import { EMPHASIZED_EASE, STANDARD_EASE, SURFACE_SPRING } from "@/lib/surface-motion"
import { useIsMobile } from "@/hooks/use-device"
import { closeAssistant, getAssistantState, useAssistantState } from "@/lib/assistant"
import { useAssistantPrefs } from "@/lib/assistant-prefs"
import { answerOf, stepsOf, userTextOf, type AssistantStep } from "@/lib/assistant-steps"
import { describeTools, executeTool, getTool, useToolsVersion } from "@/lib/model-context"
import { answerHelperApproval, openHelperSession, respondHelperToolCall, useHelperChat } from "@/lib/helpers"
import { useServer } from "@/lib/server-context"
import { ApiError } from "@/lib/settings"
import { toast } from "@/lib/toast"
import { useActiveChat } from "@/lib/workspace/open-threads"
import { cn } from "@/lib/utils"

import { blip, ConfirmCard, haptic, LevelMeter, useMicLevel, useSilenceEnd, type PendingApproval } from "./assistant-parts"

type Phase = "idle" | "listening" | "transcribing" | "thinking" | "acting" | "confirm" | "done" | "error"

const PHASE_WORDS: Record<Phase, string> = {
  idle: "Ask the harness",
  listening: "Listening",
  transcribing: "Turning speech into text",
  thinking: "Thinking",
  acting: "Working",
  confirm: "Waiting for you",
  done: "Done",
  error: "Something went wrong",
}

/** A held chord shorter than this was a tap: open to type, send nothing. */
const TAP_MS = 350
/** Web Speech hands no stream out, so a pause is read off its results instead. */
const SPEECH_PAUSE_MS = 1800
/** How long a finished desktop bar stays open before folding into a pill. */
const COLLAPSE_MS = 8000

export default function AssistantSurface() {
  /* Clear starts a new conversation: a fresh key is a fresh `useChat`, and the
     next send opens a new helper session. */
  const [conversation, setConversation] = React.useState(0)
  return <Conversation key={conversation} onClear={() => setConversation((n) => n + 1)} />
}

function Conversation({ onClear }: { onClear: () => void }) {
  const server = useServer()
  const summon = useAssistantState()
  const prefs = useAssistantPrefs()
  const phone = useIsMobile()
  const location = useLocation()
  const activeChat = useActiveChat()
  useToolsVersion()
  const reduce = useReducedMotion()

  /* ── What the person is looking at, sent beside each message ── */
  const [withContext, setWithContext] = React.useState(true)
  const context = React.useMemo(
    () => ({ path: location.pathname, title: document.title, ...(activeChat ? { sessionId: activeChat } : {}) }),
    [location.pathname, activeChat],
  )
  const dataRef = React.useRef<Record<string, unknown>>({})
  dataRef.current = withContext ? context : {}

  /* ── Approvals: transient parts, so held here rather than in `messages`.
     A server operation's is answered on the server; a destructive page tool's
     is asked here, before the app runs it (`resolve`). ── */
  const [approvals, setApprovals] = React.useState<PendingApproval[]>([])
  const askHere = React.useCallback(
    (key: string, title: string) =>
      new Promise<boolean>((resolve) => {
        haptic([20, 60, 20])
        setApprovals((list) => [...list, { toolCallId: key, title, resolve }])
      }),
    [],
  )

  /* ── Page tools: run in this app, answered back to the waiting turn ── */
  const sessionIdRef = React.useRef<() => string | null>(() => null)
  const handledCalls = React.useRef(new Set<string>())
  const [opened, setOpened] = React.useState<Array<{ id: string; path: string }>>([])
  const runClientCall = React.useCallback(
    async (toolCallId: string, request: unknown) => {
      if (handledCalls.current.has(toolCallId)) return
      handledCalls.current.add(toolCallId)
      const req = (request ?? {}) as { kind?: string; tool?: string; search?: string; args?: Record<string, unknown> }
      let answer: { result: unknown } | { error: string }
      try {
        if (req.kind === "help") answer = { result: describeTools(req) }
        else if (req.kind === "run" && typeof req.tool === "string") {
          const info = getTool(req.tool)
          if (!info) throw new Error(`no tool named "${req.tool}" is registered here; call page_help for the list`)
          const approved = info.annotations?.destructiveHint ? await askHere(`page:${toolCallId}`, info.title) : true
          if (!approved) answer = { result: { declined: true, message: "The user declined this operation. Do not retry it unless they ask again." } }
          else {
            const result = await executeTool(req.tool, req.args ?? {})
            answer = { result: result ?? null }
            const where = req.args?.where
            if (req.tool === "dock_open" && (where === undefined || where === "here") && typeof req.args?.path === "string") {
              setOpened((list) => [...list, { id: toolCallId, path: req.args!.path as string }])
            }
          }
        } else throw new Error("the app does not understand that request")
      } catch (err) {
        answer = { error: err instanceof Error ? err.message : String(err) }
      }
      const sid = sessionIdRef.current()
      if (!sid) return
      await respondHelperToolCall(server, sid, toolCallId, answer).catch((err: unknown) =>
        toast.error("The app's answer did not reach the server", { description: err instanceof Error ? err.message : String(err) }),
      )
    },
    [server, askHere],
  )

  const onData = React.useCallback(
    (part: { type: string; data: unknown }) => {
      if (part.type === "data-client-call") {
        const data = part.data as { toolCallId: string; request: unknown; state: "pending" | "done" }
        if (data.state === "pending") void runClientCall(data.toolCallId, data.request)
        return
      }
      if (part.type !== "data-approval") return
      const data = part.data as { toolCallId: string; title: string; state: "pending" | "approved" | "denied" }
      setApprovals((list) => {
        const rest = list.filter((a) => a.toolCallId !== data.toolCallId)
        return data.state === "pending" ? [...rest, { toolCallId: data.toolCallId, title: data.title }] : rest
      })
      if (data.state === "pending") haptic([20, 60, 20])
    },
    [runClientCall],
  )

  const [failure, setFailure] = React.useState<string | null>(null)
  const chat = useHelperChat({
    server,
    sessionId: null,
    ensureSession: async () => (await openHelperSession(server, "assistant", { scope: "assistant", title: "Voice assistant" })).id,
    initialMessages: [],
    resume: false,
    data: () => dataRef.current,
    onData,
    onError: (error) => {
      setFailure(error instanceof ApiError ? (error.serverMessage ?? error.message) : error.message)
      haptic(300)
    },
  })
  sessionIdRef.current = chat.sessionId
  const busy = chat.status === "submitted" || chat.status === "streaming"

  const send = React.useCallback(
    (text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return
      if (busy) {
        toast.info("Still working on the last request")
        return
      }
      setFailure(null)
      setSize((current) => (current === "open" ? current : "pill"))
      void chat.sendMessage({ text: trimmed })
    },
    [busy, chat],
  )

  /* ── Speech in: every final phrase is buffered, and the buffer is sent once
     listening and transcribing are both over, so one utterance is one message ── */
  const buffer = React.useRef<string[]>([])
  const discard = React.useRef(false)
  const speechPause = React.useRef<number | null>(null)
  const handsFree = prefs.sendOnSilence && summon.via !== "hold"
  const stopRef = React.useRef<() => void>(() => {})
  const onText = React.useCallback(
    (text: string) => {
      buffer.current.push(text)
      if (!handsFree) return
      if (speechPause.current !== null) window.clearTimeout(speechPause.current)
      speechPause.current = window.setTimeout(() => stopRef.current(), SPEECH_PAUSE_MS)
    },
    [handsFree],
  )
  const inputRef = React.useRef<HTMLInputElement>(null)
  const dictation = useDictation(
    onText,
    () => {
      toast.info("Type the request instead")
      inputRef.current?.focus()
    },
    "assistant",
  )
  stopRef.current = dictation.stop
  React.useEffect(() => {
    if (dictation.listening || dictation.busy) return
    if (speechPause.current !== null) window.clearTimeout(speechPause.current)
    const text = buffer.current.join(" ")
    buffer.current = []
    if (discard.current) {
      discard.current = false
      return
    }
    if (text) send(text)
  }, [dictation.listening, dictation.busy, send])

  const level = useMicLevel(dictation.stream)
  useSilenceEnd(level, dictation.listening && handsFree, dictation.stop)

  /* ── Summons: each one starts listening, or stops and sends if it already is ── */
  const stoppedBySummon = React.useRef(false)
  React.useEffect(() => {
    if (!summon.open || !summon.listen) return
    if (dictation.listening) {
      stoppedBySummon.current = true
      dictation.stop()
      return
    }
    stoppedBySummon.current = false
    dictation.start()
    haptic(12)
    if (summon.via === "gesture") blip()
    // Only a new summon starts listening, not a re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summon.nonce])

  /* The held chord came up: a long hold sends, a tap opens the text line. */
  React.useEffect(() => {
    if (summon.holding || summon.via !== "hold" || summon.heldMs === null || stoppedBySummon.current) return
    if (summon.heldMs < TAP_MS) {
      discard.current = dictation.listening
      dictation.stop()
      inputRef.current?.focus()
    } else dictation.stop()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summon.holding])

  /* Closing stops listening without sending, and stops a running turn. */
  React.useEffect(() => {
    if (summon.open) return
    if (dictation.listening) {
      discard.current = true
      dictation.stop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summon.open])

  const last = chat.messages.at(-1)
  const lastAssistant = last?.role === "assistant" ? last : undefined

  /* ── The phase ── */
  const steps = stepsOf(lastAssistant, (name) => getTool(name)?.title)
  const answer = answerOf(lastAssistant)
  const pending = approvals[0]
  const phase: Phase = dictation.listening
    ? "listening"
    : dictation.busy
      ? "transcribing"
      : pending
        ? "confirm"
        : chat.status === "submitted"
          ? "thinking"
          : chat.status === "streaming"
            ? steps.some((s) => s.state === "running") || !answer
              ? "acting"
              : "thinking"
            : failure || chat.status === "error"
              ? "error"
              : lastAssistant
                ? "done"
                : "idle"

  const prevPhase = React.useRef(phase)
  React.useEffect(() => {
    if (prevPhase.current !== "done" && phase === "done") haptic(15)
    prevPhase.current = phase
  }, [phase])

  /* ── The island's size. A pill while it listens or works; a card holding the
     last turn, drawn in the thread's own rows; open, the whole conversation in
     the same rows. An approval forces at least the card. A finished answer
     nobody is pointing at folds back to the pill. ── */
  const [size, setSize] = React.useState<"pill" | "card" | "open">(() => (getAssistantState().listen ? "pill" : "card"))
  const setCollapsed = React.useCallback((collapse: boolean | ((c: boolean) => boolean)) => {
    setSize((current) => {
      const next = typeof collapse === "function" ? collapse(current === "pill") : collapse
      return next ? "pill" : current === "pill" ? "card" : current
    })
  }, [])
  const [engaged, setEngaged] = React.useState(false)
  React.useEffect(() => {
    if (phase === "done" || phase === "error") setCollapsed(false)
    if (phase === "listening") setSize((s) => (s === "open" ? s : "pill"))
  }, [phase, setCollapsed])
  React.useEffect(() => {
    if (phase !== "done" || engaged || size !== "card" || !summon.open) return
    const timer = window.setTimeout(() => setSize("pill"), COLLAPSE_MS)
    return () => window.clearTimeout(timer)
  }, [phase, engaged, size, summon.open])
  /* Decided before the first paint of a summon, so a new voice note never draws
     the last answer's card for a frame and then collapses out of it. */
  React.useLayoutEffect(() => {
    if (!summon.open) return
    setSize((s) => (summon.listen ? (s === "open" ? s : "pill") : s === "pill" ? "card" : s))
  }, [summon.nonce, summon.open, summon.listen])

  /* ── Listening clock ── */
  const [seconds, setSeconds] = React.useState(0)
  React.useEffect(() => {
    if (!dictation.listening) return setSeconds(0)
    const started = Date.now()
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 500)
    return () => window.clearInterval(timer)
  }, [dictation.listening])

  const answerApproval = (approve: boolean) => {
    if (!pending) return
    setApprovals((list) => list.filter((a) => a.toolCallId !== pending.toolCallId))
    if (pending.resolve) return pending.resolve(approve)
    const id = chat.sessionId()
    if (!id) return
    void answerHelperApproval(server, id, pending.toolCallId, approve).catch((err: unknown) =>
      toast.error("That answer did not reach the server", { description: err instanceof Error ? err.message : String(err) }),
    )
  }

  const close = () => {
    if (busy) chat.stop()
    closeAssistant()
  }

  /* Escape folds an open transcript to the card, then closes. */
  React.useEffect(() => {
    if (!summon.open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      event.preventDefault()
      if (size === "open") setSize("card")
      else close()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })

  const islandRef = React.useRef<HTMLElement | null>(null)
  const [islandBox, setIslandBox] = React.useState({ w: 440, h: 44 })
  React.useEffect(() => {
    const el = islandRef.current
    if (!el || !summon.open) return
    const observer = new ResizeObserver(() => setIslandBox({ w: el.offsetWidth, h: el.offsetHeight }))
    observer.observe(el)
    return () => observer.disconnect()
  }, [summon.open])

  const [draft, setDraft] = React.useState("")
  const lastUserText = userTextOf([...chat.messages].reverse().find((msg) => msg.role === "user"))

  /* ── The transcript: the thread's own rows. The card holds the last turn
     (from the newest user row), open holds them all — one renderer, so the
     small view and the large one are the same thing at two heights. ── */
  const transcript = useHelperTranscript({ messages: chat.messages, initialMessages: NO_MESSAGES, status: chat.status, error: failure })
  const lastTurn = React.useMemo(() => {
    const rows = transcript.rows
    let from = rows.length - 1
    while (from > 0 && rows[from]!.kind !== "user") from -= 1
    return { ...transcript, rows: rows.slice(Math.max(0, from)) }
  }, [transcript])

  /* The island's measured box, for the exit: closing clips it down to the
     orb's circle in the leading corner and then fades, so it leaves the way it
     came — into the orb — instead of vanishing. Read by AnimatePresence from
     the last render it kept, which is the box as it stood when closed. */
  const box = islandBox

  const mode: "pill" | "card" | "open" = pending && size === "pill" ? "card" : size
  const running = [...steps].reverse().find((step) => step.state === "running")
  const sub = dictation.listening
    ? null
    : dictation.busy
      ? "Turning speech into text"
      : running
        ? running.label
        : busy
          ? lastUserText || "Thinking"
          : answer
            ? answer.split("\n")[0]
            : lastUserText || "Say or type what to do"
  const morph = reduce ? { duration: 0 } : SURFACE_SPRING
  const reveal = reduce ? { duration: 0.1 } : { duration: 0.22, ease: EASE, delay: 0.1 }
  const width = mode === "pill" ? "w-[min(440px,100%)]" : mode === "open" ? "w-[min(760px,100%)]" : "w-[min(580px,100%)]"

  return (
    <>
      <AnimatePresence>
        {summon.open && (
          <m.div key="glow" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: reduce ? 0 : 0.36, ease: EASE } }}>
            <GlowEdge level={level} listening={dictation.listening} busy={busy} />
          </m.div>
        )}
      </AnimatePresence>
      <div
        className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center px-3 pb-[max(1rem,env(safe-area-inset-bottom))]"
        onPointerEnter={() => setEngaged(true)}
        onPointerLeave={() => setEngaged(false)}
      >
        {/* The island: always dark, in either theme (`.dark` re-scopes the
            tokens inside). Its box springs between sizes and clips what it
            holds; every child that moves is itself `layout`, so motion
            counter-scales it and nothing inside stretches mid-morph. The body
            leaves with `popLayout`: it is lifted out of flow at once, so the box
            shrinks in one motion instead of waiting for the fade to finish. */}
        <AnimatePresence>
        {summon.open && (
        <m.section
          key="island"
          ref={islandRef}
          layout
          role="region"
          aria-label="Assistant"
          data-mode={mode}
          data-alert={pending ? "" : undefined}
          transition={{ layout: morph, opacity: { duration: 0.2 }, y: morph }}
          initial={reduce ? { opacity: 0 } : { opacity: 0, y: 16, clipPath: "inset(0px 0px 0px 0px round 22px)" }}
          animate={reduce ? { opacity: 1 } : { opacity: 1, y: 0, clipPath: "inset(0px 0px 0px 0px round 22px)" }}
          exit={
            reduce
              ? { opacity: 0, transition: { duration: 0 } }
              : {
                  clipPath: `inset(0px ${Math.max(0, box.w - 44)}px ${Math.max(0, box.h - 44)}px 0px round 22px)`,
                  scale: 0.86,
                  opacity: 0,
                  transition: {
                    clipPath: { duration: 0.3, ease: EASE_EMPHASIZED },
                    scale: { duration: 0.18, ease: EASE, delay: 0.24 },
                    opacity: { duration: 0.16, ease: EASE, delay: 0.26 },
                  },
                }
          }
          style={{ borderRadius: 22, transformOrigin: "22px 22px" }}
          className={cn("assistant-island dark pointer-events-auto relative flex max-w-full min-w-0 flex-col overflow-hidden text-foreground", width)}
        >
          <m.div layout="position" transition={{ layout: morph }} className="flex h-11 min-w-0 shrink-0 items-center gap-2 pr-1.5 pl-2">
            <button
              type="button"
              onClick={() => setSize((s) => (s === "pill" ? "card" : "pill"))}
              aria-expanded={mode !== "pill"}
              aria-label={mode === "pill" ? "Show the last turn" : "Fold to a pill"}
              className="relative flex h-full min-w-0 flex-1 items-center gap-2 rounded-full px-1 text-left"
            >
              <Orb level={level} listening={dictation.listening} busy={busy} phase={phase} />
              <span className="shrink-0 text-[13px] font-semibold" aria-live="polite">
                {PHASE_WORDS[phase]}
                {phase === "listening" && <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{seconds}s</span>}
              </span>
              {dictation.listening ? (
                <LevelMeter level={level} active className="h-6 min-w-0 flex-1 justify-center" />
              ) : (
                <AnimatePresence mode="popLayout" initial={false}>
                  <m.span
                    key={sub}
                    initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6, filter: "blur(3px)" }}
                    animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                    exit={reduce ? { opacity: 0 } : { opacity: 0, y: -6, filter: "blur(3px)" }}
                    transition={{ duration: 0.22, ease: EASE }}
                    className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                  >
                    {sub}
                  </m.span>
                </AnimatePresence>
              )}
              {mode === "pill" && steps.length > 0 && (
                <span className="flex shrink-0 items-center gap-1" aria-hidden>
                  {steps.slice(-4).map((step) => (
                    <StepMark key={step.id} step={step} />
                  ))}
                </span>
              )}
            </button>
            <Button
              type="button"
              variant={dictation.listening ? "destructive" : "secondary"}
              size="icon-sm"
              className="shrink-0 rounded-full"
              disabled={!dictation.supported || dictation.busy}
              onClick={() => (dictation.listening ? dictation.stop() : dictation.start())}
              aria-label={dictation.listening ? "Stop and send" : "Speak"}
              title={dictation.supported ? undefined : "This browser cannot record"}
            >
              {dictation.listening ? <SquareIcon className="size-3.5 fill-current" /> : <MicIcon />}
            </Button>
            {busy && (
              <Button variant="ghost" size="icon-sm" className="shrink-0 rounded-full" onClick={() => chat.stop()} aria-label="Stop the turn" title="Stop the turn">
                <CircleStopIcon />
              </Button>
            )}
            <Button variant="ghost" size="icon-sm" className="shrink-0 rounded-full" onClick={close} aria-label="Close the assistant">
              <XIcon />
            </Button>
          </m.div>

          <AnimatePresence mode="popLayout" initial={false}>
            {mode !== "pill" && (
              <m.div
                key="body"
                layout="position"
                transition={{ layout: morph }}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1, transition: reveal }}
                exit={{ opacity: 0, transition: { duration: 0.12 } }}
                className="flex min-h-0 min-w-0 flex-col"
              >
                {chat.messages.length > 0 || failure ? (
                  <IslandRows
                    transcript={mode === "open" ? transcript : lastTurn}
                    tall={mode === "open"}
                    onRetry={send}
                    onDismissError={() => setFailure(null)}
                    onPick={(text) => {
                      setDraft(text)
                      window.setTimeout(() => inputRef.current?.focus(), 0)
                    }}
                  />
                ) : (
                  <p className="px-4 pt-1 pb-2 text-sm text-muted-foreground">"Create a task for the login bug", "open the board", "split this to the right".</p>
                )}
                {pending && (
                  <div className="px-3 pb-2">
                    <ConfirmCard approval={pending} onAnswer={answerApproval} phone={phone} />
                  </div>
                )}
                <div className="flex min-w-0 items-center gap-1.5 border-t border-border/60 px-2.5 py-2">
                  <form
                    className="flex h-9 min-w-0 flex-1 items-center gap-1 rounded-full bg-muted/70 pr-1 pl-3"
                    onSubmit={(event) => {
                      event.preventDefault()
                      send(draft)
                      setDraft("")
                    }}
                  >
                    <input
                      ref={inputRef}
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "ArrowUp" && !draft && lastUserText) {
                          event.preventDefault()
                          setDraft(lastUserText)
                        }
                      }}
                      placeholder={busy ? "Working..." : "Type instead"}
                      aria-label="Request"
                      enterKeyHint="send"
                      className="h-full min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:text-sm"
                    />
                    {draft.trim() && (
                      <Button type="submit" size="icon-xs" className="rounded-full" aria-label="Send">
                        <ArrowUpIcon />
                      </Button>
                    )}
                  </form>
                  {opened.length > 0 && phase === "done" && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="shrink-0 rounded-full"
                      onClick={() => void executeTool("dock_layout", { action: "back" }).catch(() => {})}
                      title={`Undo opening ${opened[opened.length - 1]!.path}`}
                      aria-label="Undo the last page it opened"
                    >
                      <CornerUpLeftIcon />
                    </Button>
                  )}
                  {mode === "open" && chat.messages.length > 0 && (
                    <Button variant="ghost" size="sm" className="shrink-0 rounded-full" onClick={onClear} disabled={busy} title="Start a new conversation">
                      Clear
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="shrink-0 rounded-full"
                    onClick={() => setSize((s) => (s === "open" ? "card" : "open"))}
                    disabled={chat.messages.length === 0}
                    aria-label={mode === "open" ? "Show only the last turn" : "Show the whole conversation"}
                    title={mode === "open" ? "Show only the last turn" : "Show the whole conversation"}
                  >
                    {mode === "open" ? <Minimize2Icon /> : <Maximize2Icon />}
                  </Button>
                </div>
              </m.div>
            )}
          </AnimatePresence>
        </m.section>
        )}
        </AnimatePresence>
      </div>
    </>
  )
}

const NO_MESSAGES: never[] = []

/** The conversation inside the island, drawn row for row as a thread is
    (`HelperRows`): the card's last turn and the open island's whole history
    are this one renderer at two heights. */
function IslandRows({
  transcript,
  tall,
  onRetry,
  onDismissError,
  onPick,
}: {
  transcript: ReturnType<typeof useHelperTranscript>
  tall: boolean
  onRetry: (text: string) => void
  onDismissError: () => void
  onPick: (text: string) => void
}) {
  const { options } = transcript
  const follow = useFollowStream(true)
  return (
    <MessageScrollerProvider autoScroll>
      <MessageScroller className={cn("relative min-h-0", tall ? "h-[min(68vh,720px)]" : "max-h-[min(42vh,420px)]")}>
        <MessageScrollerViewport ref={follow.viewportRef} className={tall ? undefined : "max-h-[min(42vh,420px)]"}>
          <LayoutOptionsContext.Provider value={options}>
            <MessageScrollerContent
              ref={follow.contentRef}
              data-density={options.compactDensity ? "compact" : undefined}
              data-wrap={options.codeWrap ? "on" : undefined}
              data-motion={options.calmMotion ? "calm" : undefined}
              className={cn("thread-transcript w-full gap-0.5 px-4 pt-1 pb-3", options.compactDensity && "gap-0")}
            >
              <HelperRows transcript={transcript} onRetry={onRetry} onDismissError={onDismissError} onPickSuggestion={onPick} />
            </MessageScrollerContent>
          </LayoutOptionsContext.Provider>
        </MessageScrollerViewport>
        {tall && <ScrollToEnd pinned={follow.pinned} onClick={follow.follow} />}
      </MessageScroller>
    </MessageScrollerProvider>
  )
}

const EASE = STANDARD_EASE
const EASE_EMPHASIZED = EMPHASIZED_EASE

/** A step's mark. The same `layoutId` in the pill's trail and the card's rows,
    so folding the card flies each mark home to the pill, and opening it flies
    them back out to their rows. */
function StepMark({ step }: { step: AssistantStep }) {
  const reduce = useReducedMotion()
  return (
    <m.span
      layoutId={`assistant-mark-${step.id}`}
      transition={reduce ? { duration: 0 } : { duration: 0.42, ease: EASE_EMPHASIZED }}
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-full",
        step.state === "done" && "bg-success/20 text-success",
        step.state === "failed" && "bg-destructive/20 text-destructive",
        step.state === "declined" && "bg-warning/20 text-warning",
        step.state === "running" && "bg-muted text-muted-foreground",
      )}
    >
      {step.state === "running" ? (
        <Loader2Icon className="size-2.5 animate-spin" />
      ) : step.state === "done" ? (
        <CheckIcon className="size-2.5" strokeWidth={3} />
      ) : step.state === "failed" ? (
        <XIcon className="size-2.5" strokeWidth={3} />
      ) : (
        <CircleSlashIcon className="size-2.5" />
      )}
    </m.span>
  )
}

/** The island's orb: a gradient tile that swells with the voice, spins softly
    while it works, and settles to a colour for done, failed or waiting. */
function Orb({ level, listening, busy, phase }: { level: React.RefObject<number | null>; listening: boolean; busy: boolean; phase: Phase }) {
  const ref = React.useRef<HTMLSpanElement>(null)
  const reduce = useReducedMotion()
  React.useEffect(() => {
    if (!listening || reduce) return
    let frame = 0
    const draw = () => {
      ref.current?.style.setProperty("--orb", String(1 + (level.current ?? 0) * 0.45))
      frame = requestAnimationFrame(draw)
    }
    draw()
    return () => {
      cancelAnimationFrame(frame)
      ref.current?.style.setProperty("--orb", "1")
    }
  }, [listening, level, reduce])
  return (
    <span
      ref={ref}
      aria-hidden
      data-phase={phase}
      data-busy={busy || undefined}
      className="assistant-orb size-4 shrink-0"
    />
  )
}


/**
 * The soft colour along the bottom of the screen that says the assistant is
 * there: it swells with the voice while listening, breathes while working, and
 * rests low otherwise. Drawn under the page's pointer events, never over them.
 */
function GlowEdge({ level, listening, busy }: { level: React.RefObject<number | null>; listening: boolean; busy: boolean }) {
  const ref = React.useRef<HTMLDivElement>(null)
  const reduce = useReducedMotion()
  React.useEffect(() => {
    const el = ref.current
    if (!el) return
    let frame = 0
    let smooth = 0.3
    let t = 0
    const draw = () => {
      t += 1
      const voice = level.current
      const target = reduce ? 0.45 : listening ? 0.35 + (voice ?? 0.25) * 0.9 : busy ? 0.4 + 0.12 * Math.sin(t / 22) : 0.28
      smooth += (target - smooth) * 0.15
      el.style.setProperty("--va-level", smooth.toFixed(3))
      frame = requestAnimationFrame(draw)
    }
    draw()
    return () => cancelAnimationFrame(frame)
  }, [level, listening, busy, reduce])
  return (
    <div
      ref={ref}
      aria-hidden
      className="assistant-glow pointer-events-none fixed inset-x-0 bottom-0 z-30 h-56"
      style={{ "--va-level": 0.3 } as React.CSSProperties}
    />
  )
}
