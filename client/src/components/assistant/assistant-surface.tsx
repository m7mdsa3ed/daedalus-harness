/* ── The voice assistant's surface ──
   One conversation, two bodies (docs/plans/voice-assistant.md "Design"): a
   floating command bar on a desktop, a bottom sheet on a phone. Both read the
   same state off the same turn, in the same order: listening, transcribing,
   thinking, acting, waiting for an approval, done, or failed.

   The conversation is the `assistant` helper (`server/src/helpers/assistant.ts`):
   speech becomes text through the composer's own `useDictation`, the text is a
   helper message, and the turn's `ui_*` tool answers are run here, through the
   dock's own doors, so a place the model opens is opened as a click would. */
import * as React from "react"
import { useLocation } from "react-router"
import { m, useReducedMotion } from "motion/react"
import { CornerUpLeftIcon, MicIcon, RotateCcwIcon, SendHorizontalIcon, SquareIcon, XIcon } from "lucide-react"

import { Prose } from "@/components/prose"
import { Button } from "@/components/ui/button"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import type { WorkspaceDock } from "@/components/workspace/dock-context"
import { useDictation } from "@/hooks/use-dictation"
import { useIsMobile } from "@/hooks/use-device"
import { closeAssistant, useAssistantState } from "@/lib/assistant"
import { useAssistantPrefs } from "@/lib/assistant-prefs"
import { answerOf, clientActionsOf, navigationsOf, stepsOf, userTextOf, type ClientAction } from "@/lib/assistant-steps"
import { runShortcut } from "@/hooks/use-hotkey"
import { SHORTCUTS, type ShortcutId } from "@/lib/shortcuts"
import { useTheme } from "@/lib/theme"
import { answerHelperApproval, openHelperSession, useHelperChat } from "@/lib/helpers"
import { useServer } from "@/lib/server-context"
import { ApiError } from "@/lib/settings"
import { toast } from "@/lib/toast"
import { activeChatId, useActiveChat } from "@/lib/workspace/open-threads"
import { cn } from "@/lib/utils"

import { blip, ConfirmCard, haptic, LevelMeter, StepTimeline, useMicLevel, useSilenceEnd, type PendingApproval } from "./assistant-parts"

export type AssistantDock = Pick<
  WorkspaceDock,
  | "navigateActive"
  | "openTab"
  | "openRoute"
  | "goBack"
  | "goForward"
  | "reopenClosed"
  | "splitActive"
  | "toggleMaximize"
  | "toggleFullscreen"
  | "toggleFloat"
  | "equalizePanes"
  | "stackAll"
  | "resetLayout"
  | "moveTab"
  | "applyPreset"
  | "focusPanel"
  | "closePanel"
  | "closeOthers"
  | "togglePin"
  | "listPanels"
>
type Dock = AssistantDock

/* The shortcuts the model may press: global ones, minus the assistant's own. */
const PRESSABLE = SHORTCUTS.filter((s) => s.scope === "Global" && s.id !== "assistant").map((s) => ({ id: s.id, label: s.label }))
const PRESSABLE_IDS = new Set<string>(PRESSABLE.map((s) => s.id))

/** Run one client tool's action through the app's own doors. */
function runClientAction(act: ClientAction, dock: Dock, setTheme: (t: "light" | "dark" | "system") => void): void {
  switch (act.action) {
    case "beside":
      return dock.openRoute(act.path, { side: act.side })
    case "tab_focus":
      return dock.focusPanel(act.id)
    case "tab_close":
      return void dock.closePanel(act.id)
    case "tab_pin":
      return dock.togglePin(act.id)
    case "preset":
      return dock.applyPreset(act.preset)
    case "theme":
      return setTheme(act.mode)
    case "shortcut":
      if (PRESSABLE_IDS.has(act.id)) runShortcut(act.id as ShortcutId)
      return
    case "back":
      return void dock.goBack()
    case "forward":
      return void dock.goForward()
    case "reopen_closed":
      return dock.reopenClosed()
    case "split_right":
      return dock.splitActive("right")
    case "split_below":
      return dock.splitActive("below")
    case "maximize":
      return dock.toggleMaximize()
    case "fullscreen":
      return dock.toggleFullscreen()
    case "float":
      return dock.toggleFloat()
    case "equalize":
      return dock.equalizePanes()
    case "stack_all":
      return dock.stackAll()
    case "reset_layout":
      return dock.resetLayout()
    case "next_tab":
      return void dock.moveTab(1)
    case "previous_tab":
      return void dock.moveTab(-1)
    case "close_others": {
      const active = activeChatId()
      const panel = active ? dock.listPanels().find((p) => p.panel.kind === "chat" && p.panel.sessionId === active) : undefined
      if (panel) void dock.closeOthers(panel.id)
      return
    }
  }
}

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

export default function AssistantSurface({ dock }: { dock: Dock }) {
  /* Clear starts a new conversation: a fresh key is a fresh `useChat`, and the
     next send opens a new helper session. */
  const [conversation, setConversation] = React.useState(0)
  return <Conversation key={conversation} dock={dock} onClear={() => setConversation((n) => n + 1)} />
}

function Conversation({ dock, onClear }: { dock: Dock; onClear: () => void }) {
  const server = useServer()
  const summon = useAssistantState()
  const prefs = useAssistantPrefs()
  const phone = useIsMobile()
  const location = useLocation()
  const activeChat = useActiveChat()
  const { setTheme } = useTheme()

  /* ── What the person is looking at, sent beside each message ── */
  const [withContext, setWithContext] = React.useState(true)
  const context = React.useMemo(
    () => ({ path: location.pathname, title: document.title, ...(activeChat ? { sessionId: activeChat } : {}) }),
    [location.pathname, activeChat],
  )
  /* Read at send time: the tabs as they stand, so ui_tab names a real one. */
  const dataFor = () => ({
    ...(withContext ? context : {}),
    tabs: dock.listPanels().map((p) => ({ id: p.id, title: p.title })),
    shortcuts: PRESSABLE,
  })
  const dataForRef = React.useRef(dataFor)
  dataForRef.current = dataFor

  /* ── Approvals: transient parts, so held here rather than in `messages` ── */
  const [approvals, setApprovals] = React.useState<PendingApproval[]>([])
  const onData = React.useCallback((part: { type: string; data: unknown }) => {
    if (part.type !== "data-approval") return
    const data = part.data as { toolCallId: string; title: string; state: "pending" | "approved" | "denied" }
    setApprovals((list) => {
      const rest = list.filter((a) => a.toolCallId !== data.toolCallId)
      return data.state === "pending" ? [...rest, { toolCallId: data.toolCallId, title: data.title }] : rest
    })
    if (data.state === "pending") haptic([20, 60, 20])
  }, [])

  const [failure, setFailure] = React.useState<string | null>(null)
  const chat = useHelperChat({
    server,
    sessionId: null,
    ensureSession: async () => (await openHelperSession(server, "assistant", { scope: "assistant", title: "Voice assistant" })).id,
    initialMessages: [],
    resume: false,
    data: () => dataForRef.current(),
    onData,
    onError: (error) => {
      setFailure(error instanceof ApiError ? (error.serverMessage ?? error.message) : error.message)
      haptic(300)
    },
  })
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
      setCollapsed(false)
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
    setCollapsed(false)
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

  /* ── Places the model asked to open, run once each through the dock ── */
  const last = chat.messages.at(-1)
  const lastAssistant = last?.role === "assistant" ? last : undefined
  const handled = React.useRef(new Set<string>())
  const [opened, setOpened] = React.useState<Array<{ id: string; path: string }>>([])
  React.useEffect(() => {
    for (const nav of navigationsOf(lastAssistant)) {
      if (handled.current.has(nav.id)) continue
      handled.current.add(nav.id)
      if (nav.newTab) dock.openTab(nav.path)
      else dock.navigateActive(nav.path)
      setOpened((list) => [...list, { id: nav.id, path: nav.path }])
    }
    for (const { id, act } of clientActionsOf(lastAssistant)) {
      if (handled.current.has(id)) continue
      handled.current.add(id)
      runClientAction(act, dock, setTheme)
    }
  }, [lastAssistant, dock, setTheme])

  /* ── The phase ── */
  const steps = stepsOf(lastAssistant)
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

  /* ── Desktop: a finished bar folds into a pill, then the pill goes ── */
  const [collapsed, setCollapsed] = React.useState(false)
  const [engaged, setEngaged] = React.useState(false)
  React.useEffect(() => {
    if (phone || phase !== "done" || engaged || !summon.open) return
    const timer = window.setTimeout(() => (collapsed ? closeAssistant() : setCollapsed(true)), COLLAPSE_MS)
    return () => window.clearTimeout(timer)
  }, [phone, phase, engaged, collapsed, summon.open])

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
    const id = chat.sessionId()
    setApprovals((list) => list.filter((a) => a.toolCallId !== pending.toolCallId))
    if (!id) return
    void answerHelperApproval(server, id, pending.toolCallId, approve).catch((err: unknown) =>
      toast.error("That answer did not reach the server", { description: err instanceof Error ? err.message : String(err) }),
    )
  }

  const close = () => {
    if (busy) chat.stop()
    closeAssistant()
  }

  const [draft, setDraft] = React.useState("")
  const lastUserText = userTextOf([...chat.messages].reverse().find((msg) => msg.role === "user"))
  const history = turnsBefore(chat.messages)

  const status = (
    <div className="flex min-w-0 items-center gap-2">
      <span
        className={cn(
          "size-2 shrink-0 rounded-full",
          phase === "listening" ? "animate-pulse bg-destructive" : phase === "error" ? "bg-destructive" : phase === "confirm" ? "bg-warning" : phase === "done" ? "bg-success" : busy ? "animate-pulse bg-primary" : "bg-muted-foreground/40",
        )}
      />
      <span className="truncate text-sm font-medium" aria-live="polite">
        {PHASE_WORDS[phase]}
        {phase === "listening" && <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{seconds}s</span>}
      </span>
      {withContext && (
        <button
          type="button"
          onClick={() => setWithContext(false)}
          title="Stop telling the assistant what you are looking at"
          className="ml-1 hidden min-w-0 max-w-44 items-center gap-1 truncate rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted sm:inline-flex"
        >
          <span className="truncate">on {context.path === "/" ? "New tab" : context.path}</span>
          <XIcon className="size-3 shrink-0" />
        </button>
      )}
    </div>
  )

  const body = (
    <div className="flex min-h-0 flex-col gap-3">
      {history.length > 0 && (
        <ol className="flex flex-col gap-1.5 border-b border-border pb-3" aria-label="Earlier">
          {history.map((turn) => (
            <li key={turn.id} className="min-w-0 text-xs">
              <p className="truncate text-muted-foreground">"{turn.asked}"</p>
              {turn.answered && <p className="truncate">{turn.answered}</p>}
            </li>
          ))}
        </ol>
      )}
      {lastUserText && (phase !== "listening" || history.length > 0) && (
        <p className="text-base break-words text-foreground/90">
          <span className="text-muted-foreground">"</span>
          {lastUserText}
          <span className="text-muted-foreground">"</span>
        </p>
      )}
      <StepTimeline steps={steps} onOpen={(path) => dock.navigateActive(path)} />
      {pending && <ConfirmCard approval={pending} onAnswer={answerApproval} phone={phone} />}
      {answer && <Prose text={answer} className="text-sm" />}
      {opened.length > 0 && phase === "done" && (
        <div className="flex flex-wrap items-center gap-1.5">
          {opened.slice(-1).map((o) => (
            <Button key={o.id} variant="outline" size="xs" onClick={() => dock.goBack()} title="Go back to where you were">
              <CornerUpLeftIcon />
              Undo opening {o.path}
            </Button>
          ))}
        </div>
      )}
      {phase === "error" && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="min-w-0 break-words text-destructive">{failure ?? chat.error?.message ?? "The request failed."}</span>
          {lastUserText && (
            <Button variant="outline" size="xs" onClick={() => send(lastUserText)}>
              <RotateCcwIcon />
              Retry
            </Button>
          )}
        </div>
      )}
      {phase === "idle" && !lastUserText && (
        <p className="text-sm text-muted-foreground">
          Say or type what to do: "create a task for the login bug", "open the board", "which threads are running?"
        </p>
      )}
    </div>
  )

  const micButton = (big: boolean) => (
    <Button
      type="button"
      variant={dictation.listening ? "destructive" : "default"}
      size={big ? "icon-lg" : "icon-sm"}
      className={cn("shrink-0 rounded-full", big && "size-16 [&_svg]:size-6")}
      disabled={!dictation.supported || dictation.busy}
      onClick={() => (dictation.listening ? dictation.stop() : dictation.start())}
      aria-label={dictation.listening ? "Stop and send" : "Speak"}
      title={dictation.supported ? undefined : "This browser cannot record"}
    >
      {dictation.listening ? <SquareIcon /> : <MicIcon />}
    </Button>
  )

  const textLine = (
    <form
      className="flex min-w-0 flex-1 items-center gap-1.5"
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
        placeholder={dictation.listening ? "Listening..." : "Type a request"}
        aria-label="Request"
        enterKeyHint="send"
        className="h-9 min-w-0 flex-1 rounded-md border border-input bg-transparent px-3 text-base outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 sm:text-sm"
      />
      {draft.trim() && (
        <Button type="submit" size="icon-sm" variant="ghost" aria-label="Send">
          <SendHorizontalIcon />
        </Button>
      )}
    </form>
  )

  const actions = (
    <div className="flex shrink-0 items-center gap-0.5">
      {chat.messages.length > 0 && (
        <Button variant="ghost" size="xs" onClick={onClear} disabled={busy} title="Start a new conversation">
          Clear
        </Button>
      )}
      <Button variant="ghost" size="icon-xs" onClick={close} aria-label="Close">
        <XIcon />
      </Button>
    </div>
  )

  /* ── Phone: a bottom sheet with the mic in the thumb zone ── */
  if (phone) {
    return (
      <ResponsiveDialog open={summon.open} onOpenChange={(next) => !next && close()}>
        <ResponsiveDialogContent showCloseButton={false} bodyClassName="gap-4 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <ResponsiveDialogHeader className="flex-row items-center justify-between gap-2 border-b-0 pb-0">
            <ResponsiveDialogTitle className="sr-only">Assistant</ResponsiveDialogTitle>
            {status}
            {actions}
          </ResponsiveDialogHeader>
          <div className="min-h-24">{body}</div>
          <div className="flex flex-col items-center gap-3">
            <div className="flex w-full items-center justify-center gap-4">
              <LevelMeter level={level} active={dictation.listening} className="flex-1 justify-end" />
              {micButton(true)}
              <LevelMeter level={level} active={dictation.listening} className="flex-1 justify-start [transform:scaleX(-1)]" />
            </div>
            {textLine}
          </div>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    )
  }

  /* ── Desktop: a floating bar over the bottom of the window ── */
  return <DesktopBar open={summon.open} collapsed={collapsed} onExpand={() => setCollapsed(false)} onEngage={setEngaged} onEscape={close} pill={answer || PHASE_WORDS[phase]}>
    <div className="flex items-center justify-between gap-2 px-3 pt-2.5">
      {status}
      {actions}
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">{body}</div>
    <div className="flex items-center gap-2 border-t border-border px-3 py-2">
      {micButton(false)}
      {dictation.listening ? <LevelMeter level={level} active className="h-9 flex-1" /> : textLine}
    </div>
  </DesktopBar>
}

function DesktopBar({
  open,
  collapsed,
  pill,
  onExpand,
  onEngage,
  onEscape,
  children,
}: {
  open: boolean
  collapsed: boolean
  pill: string
  onExpand: () => void
  onEngage: (engaged: boolean) => void
  onEscape: () => void
  children: React.ReactNode
}) {
  const reduce = useReducedMotion()
  const returnFocus = React.useRef<HTMLElement | null>(null)
  React.useEffect(() => {
    if (open) returnFocus.current = document.activeElement as HTMLElement | null
    else returnFocus.current?.focus?.()
  }, [open])
  if (!open) return null
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex justify-center px-4">
      <m.section
        role="dialog"
        aria-label="Assistant"
        initial={reduce ? { opacity: 0 } : { opacity: 0, y: 16, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={reduce ? { duration: 0.12 } : { type: "spring", stiffness: 420, damping: 32 }}
        onPointerEnter={() => onEngage(true)}
        onPointerLeave={() => onEngage(false)}
        onFocus={() => onEngage(true)}
        onBlur={(event) => !event.currentTarget.contains(event.relatedTarget as Node | null) && onEngage(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation()
            onEscape()
          }
        }}
        className={cn(
          "pointer-events-auto flex flex-col overflow-hidden border border-border bg-popover text-popover-foreground shadow-lg",
          collapsed ? "max-w-[min(480px,90vw)] rounded-full" : "max-h-[60vh] w-[min(600px,90vw)] rounded-xl",
        )}
      >
        {collapsed ? (
          <button type="button" onClick={onExpand} className="flex min-w-0 items-center gap-2 px-4 py-2 text-left text-sm">
            <span className="size-2 shrink-0 rounded-full bg-success" />
            <span className="truncate">{pill.split("\n")[0]}</span>
          </button>
        ) : (
          children
        )}
      </m.section>
    </div>
  )
}

/** Earlier turns, newest last, as one line asked and one line answered. */
function turnsBefore(messages: ReturnType<typeof useHelperChat>["messages"]): Array<{ id: string; asked: string; answered: string }> {
  const turns: Array<{ id: string; asked: string; answered: string }> = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role !== "user") continue
    const reply = messages[i + 1]?.role === "assistant" ? messages[i + 1] : undefined
    turns.push({ id: msg.id, asked: userTextOf(msg), answered: answerOf(reply).split("\n")[0] ?? "" })
  }
  // The newest turn is drawn in full below.
  return turns.slice(0, -1).slice(-5)
}
