/* ── Composer ──
   The box, the shelf above it and the toolbar beneath. One component for every
   surface that takes a prompt.

   ── The card is three bands ──
   **The scope band on top** — where this thread runs, what it carries, how full
   its window is, and whether this device can get a message out about it:
   project · connection · tools · … · the context ring. It is the band that does
   not change when the thread starts. Both halves used to be draft-only rows on
   the shelf, which meant the project vanished at the moment it started
   mattering: while you were typing the *first* message you could see which
   directory the agent would edit, and from the second message on you could not.
   A started thread's project is fixed (it is the cwd) so it reads out rather
   than picks, and the tools menu already knew how to do both. The connection
   sits directly after it, because the two are the questions the rest of the
   floor is read against — and because it is the one reading whose answer the
   shelf's own ground then wears (`tone` below). The ring at the end is the same
   `ContextIndicator` the tab wears, opening upward.

   **The textarea.** **Then one toolbar** that reads left to right as *what goes
   in → who answers → what happens*: the "+" menu (attach, photo, mention,
   command, code block), the model/config cluster, then the counters and the
   actions, ending on a filled Send. Every control on the row is the same shape,
   and the three that act on the whole message wear a filled ground instead of a
   border: the "+" muted, Send primary, Stop destructive. The scale follows the
   pointer — 24px (`icon-xs`) under a
   mouse, 32px (`icon-sm`) under a finger, where the same row had to double as a
   touch target (`useCoarsePointer`, see below).

   Nothing else is in the card. The shelf above it (`ComposerStrip`) holds every
   *state you consult while typing* — the queue, the checklist, the running
   subagents, attachments, pastes — and it tucks its bottom edge behind the
   scope band, so what is transient stacks above what is permanent.

   What used to be five separate buttons (attach, voice, pause, stop, send)
   competing for a row that is 300px wide on a phone is now a menu on the left
   and the actions on the right. The "+" holds everything that *adds to* the
   message; Send is always drawn — a muted disabled chip while the box is empty,
   a filled primary disc the moment there is something to send — with the mic
   beside it while the box is empty and Stop beside it while a turn runs. Queue
   and steer are still the two sends (⏎ and the steer chord), said in Send's
   tooltip rather than in a menu.

   Features the toolbar offers beyond the old row:
   — a length reading once a prompt is long enough for its size to matter,
     with a rough token estimate (4 chars ≈ 1 token — an estimate, said as one);
   — camera capture on touch (`capture="environment"` on a second picker);
   — Clear, which puts back the box, the parked pastes and the attachments in
     one go, from the "+" menu.

   Everything about what a *send* is — the empty rule, the upload gate, the
   draft/pastes/attachments carried back on failure, `beforeSend`, harness-command
   interception — is unchanged from the version that lived in thread-view.tsx,
   and the comments on it travelled with it.

   ── What lives beside this file ──
   The card and its two rows are here, because the rule is about the two of
   them together. The pieces that are a subject of their own are not:
   `add-menu.tsx` (the "+", and the pickers only it clicks),
   `text-insertions.ts` (what that menu types on the user's behalf),
   `enhance-button.tsx` (the rewrite and every read behind it), `keys.ts` (the
   one ordering of Enter and the completers), `prompt-history.ts` (the Up
   walk). Nothing about the *connection* is here at all — it is a `Notice` at
   the foot of the transcript (`components/thread-view/thread-status.tsx`). */
import type * as acp from "@daedalus/acp"
import * as React from "react"
import { useLocation, useNavigate } from "react-router"
import {
  ArrowUp,
  Check,
  Ellipsis,
  Maximize2,
  Minimize2,
  Pause,
  PhoneOff,
  Play,
  Square,
  } from "lucide-react"

import { Button } from "@/components/ui/busy-button"
import { ComposerRunEffect, effectOnComposer } from "@/components/composer/run-effect"
import { Panel, PanelContent, PanelTrigger } from "@/components/ui/panel"
import { Spinner } from "@/components/ui/spinner"
import { KEY_MARK, READING_MARK } from "@/components/composer/indicator"
import { ProjectIcon } from "@/components/entity-icon"
import { optionKey, useAgentCommands } from "@/lib/agent-options"
import {
  AgentsIndicator,
  ChangesIndicator,
  ContextIndicator,
  PlanIndicator,
  RepoIndicator,
  TodoIndicator,
} from "@/components/composer-status"
import { ComposerAttachments, type AttachmentDelivery } from "@/components/composer-attachments"
import { ComposerEditor, type TextSurface } from "@/components/composer/composer-editor"
import { quoteLines } from "@/components/composer/editor-text"
import { ComposerStrip } from "@/components/composer-strip"
import { ComposerAddMenu } from "@/components/composer/add-menu"
import { EnhanceButton } from "@/components/composer/enhance-button"
import { VoiceButton } from "@/components/composer/voice-button"
import { PeakIndicator } from "@/components/composer/peak-indicator"
import { GoalDialog, GoalIndicator } from "@/components/composer/goal-indicator"
import { composerKeyDown } from "@/components/composer/keys"
import { usePromptHistory } from "@/components/composer/prompt-history"
import { PromptHistoryWalk } from "@/components/composer/history-menu"
import { selectionOf, textInsertions } from "@/components/composer/text-insertions"
import { DraftScopeRow } from "@/components/draft-config"
import { ConfigPopover } from "@/components/session-config"
import { FileMentionMenu, useFileMentions } from "@/components/file-mentions"
import {
  HARNESS_COMMANDS,
  SlashCommandMenu,
  harnessCommandFor,
  useSlashCommands,
} from "@/components/slash-commands"
import { ProjectCommandMenu, shellLineFor, useProjectCommands } from "@/components/project-commands"
import { useFimCompletion } from "@/components/composer/fim-completion"
import { threadRecap } from "@/lib/thread/recap"
import { useComposerAttachments } from "@/hooks/use-composer-attachments"
import { useCoarsePointer, useIsMobile } from "@/hooks/use-device"
import { useScreenRecord } from "@/hooks/use-screen-record"
import { ScreenRecordReview, ScreenRecordingRow } from "@/components/composer/screen-record"
import { useDictation } from "@/hooks/use-dictation"
import { useAgents, useCommands, useProfiles } from "@/lib/queries/catalog"
import { defaultVoice, useVoiceProviders, voiceFor } from "@/lib/queries/voice"
import { endVoiceCall, startVoiceCall, useVoiceCallActive } from "@/lib/voice-call"
import type { Actions } from "@/lib/actions"
import { setComposerPrefs, useComposerPrefs } from "@/lib/composer-prefs"
import { useLayoutOptions } from "@/lib/layout-options"
import { clearDraft, loadDraft, saveDraft } from "@/lib/drafts"
import { consumeComposerFocusRequest, useComposerFocusRequest } from "@/lib/composer-focus"
import { consumeComposerInsertRequest, useComposerInsertRequest } from "@/lib/composer-insert"
import { reportError } from "@/lib/errors"
import { withTaskContext } from "@/lib/tasks-board"
import { HARNESS_MCP_ID, splitTaskContext } from "@/lib/task-mentions"
import { useFeature } from "@/lib/queries/surfaces"
import { splitSentContext, withMentionContext } from "@/lib/mentions/context"
import { hasKindMention } from "@/lib/mentions"
import { mcpPromptCommands, mcpPromptFor, readMcpResourceFile, renderMcpPrompt } from "@/lib/mcp-composer"
import { useServer } from "@/lib/server-context"
import { useIsFrontPanel } from "@/components/workspace/dock-context"
import { useChords } from "@/lib/keybindings"
import { isTypingTarget } from "@/lib/shortcuts"
import { useShortcut } from "@/hooks/use-hotkey"
import {
  clearPastes,
  expandPastes,
  isLongPaste,
  livePastes,
  loadPastes,
  mintPaste,
  pasteToken,
  savePastes,
  type Paste,
} from "@/lib/pastes"
import {
  useComposerHistory,
  useInvalidateShellHistory,
  useProjectScripts,
  useProjects,
  useRecordComposerHistory,
  useShellHistory,
  useThreadMcp,
} from "@/lib/queries"
import { currentThreadId } from "@/lib/router"
import type { SessionMeta } from "@/lib/settings"
import { formatChord } from "@/lib/shortcuts"
import { composerLock } from "@/lib/thread/phase"
import { useStoreHandle, useThread, type ComposerThread, type ThreadState } from "@/lib/store"
import type { TurnChanges } from "@/lib/workspace/git-api"
import { holdOf } from "@/lib/thread/hold"
import { formatTokens } from "@/lib/tokens"
import { cn } from "@/lib/utils"

/* Lazy: the realtime providers ride this chunk, so a composer with no call
   never pays for them. */
import { land, settleHeight, takeoff } from "@/lib/morph"

const VoiceCall = React.lazy(() => import("@/components/thread-view/voice-call"))

/* A call narrates the transcript as it is written, so it is the one part of
   the composer that wants the whole thread — and it is mounted only for the
   length of a call, so it subscribes to it itself rather than making the box
   take the items on every chunk. */
function LiveVoiceCall(props: Omit<React.ComponentProps<typeof VoiceCall>, "thread">) {
  const thread = useThread(props.sessionId)
  return <VoiceCall {...props} thread={thread} />
}

/* Past this the prompt is long enough that its size is worth a reading, and
   the expand toggle is worth a slot on the row. Both are about the same
   question — "is this more than a sentence" — so they share one answer. */
const LONG_PROMPT_CHARS = 240
const LONG_PROMPT_LINES = 3

/** What the transcript's suggestion card can ask the composer to do. The card
    lives next to the answer that offered the prompts, far from the box, so the
    fill goes through a handle rather than shared state — and the handle is
    imperative because filling is a moment, not a mode. */
export interface ComposerHandle {
  /** Fill the box like a history recall: replaced, unsent, caret at the end. */
  fill(prompt: string): void
  /** Whether a `fill` would replace anything. Escape's take-back asks first:
      the message it hands back has already left the queue by the time it
      arrives, so it must never land on top of something typed since. */
  isEmpty(): boolean
  /** Add an excerpt under what is typed as `> ` lines — drawn in the box as a
      quote card — caret on the line after it. The transcript's "Ask about this". */
  quote(excerpt: string): void
}

/* Memoized: `ThreadView` re-renders on every streamed token, and the
   composer — the Tiptap editor, the indicators, the menus — was re-rendered
   with it on the urgent pass, holding the *old* deferred thread, before its
   own low-priority pass with the new one. Every prop it is handed is stable
   between tokens, so the urgent pass now skips it. */
/** What a non-thread conversation hands the composer (see `conversation`). */
export interface ComposerConversation {
  /** Send the words. The composer has already cleared itself; the caller owns
      the failure and the transcript row that says it. */
  send: (text: string) => void
  stop: () => void
}

export const Composer = React.memo(function Composer({
  sessionId,
  actions,
  thread,
  meta,
  /* Resolved by ThreadView and handed down: the transcript's error rows read
     the same answer (see `wentInline`), and two `useAttachmentDelivery` calls
     in one tree would be two subscriptions to the same absolute state. */
  delivery,
  changes,
  onSend,
  beforeSend,
  placeholder,
  autoFocus,
  voiceCall = false,
  conversation,
  ref,
}: {
  sessionId: string
  actions: Actions
  /** The thread's settings and state, never its transcript (`composerThreadOf`):
      a chunk changes the items and nothing here, so the box does not re-render
      per chunk. The readings that need the items select their own by
      `sessionId`. `items` is passed only by a conversation, which is not in
      the store and has nowhere else to be read from. */
  thread: ComposerThread & { items?: ThreadState["items"] }
  meta?: SessionMeta
  delivery: AttachmentDelivery
  /** The newest turn that wrote to the worktree, already gated by the
      transcript (`withTurnChanges`) — the composer holds no opinion about
      which turn qualifies, only about where the reading is drawn. */
  changes?: TurnChanges
  /** Fired as a message goes out — the transcript uses it to follow to the end. */
  onSend?: () => void
  /** Awaited between "the words have been taken" and the send itself; `false`
      (or a throw) puts them back in the box and sends nothing. While it runs
      the send button shows busy. The build page scaffolds the project here. */
  beforeSend?: (text: string) => Promise<boolean>
  /** Overrides the idle placeholder only; the lock and queue notes still win. */
  placeholder?: string
  /** Take the caret without being the routed thread — the landing console,
      whose route is `/` and whose only purpose is this box. Still refused on
      touch, and still only for a draft. */
  autoFocus?: boolean
  /** Offer the voice call. Wherever it is offered, something has to draw the
      call card with it — a thread view at the transcript's foot, the landing
      console above its box (`landing-page.tsx`). */
  voiceCall?: boolean
  /** A conversation that is not a thread — a helper chat such as the signal
      Assistant. The box, its keys, its menus and its view options are the
      same; what a send and a stop do are the caller's, and every door that
      only a thread has (attachments, `!` lines, MCP prompts, the queue and
      the steer) is closed, because nothing on the other end would take it. */
  conversation?: ComposerConversation
  ref?: React.Ref<ComposerHandle>
}) {
  const navigate = useNavigate()
  const location = useLocation()
  /* The draft lives on this device, per session (lib/drafts). ThreadView is
     keyed by the thread's key today so the initializer would be enough — the
     effect keeps it correct if that key ever goes away. */
  const [text, setText] = React.useState(() => loadDraft(sessionId))
  /* The box as it is NOW, for the one reader that runs long after the render it
     was written in: a send that fails asks whether the composer is still the
     empty one it left behind before putting the words back. */
  const textRef = React.useRef(text)
  const expandingTasks = React.useRef(false)
  const expandingMentions = React.useRef(false)
  const mentionKinds = useFeature("mentionKinds")
  /* A goal is the runtime's (`session_config.goalActions`) and the server's to
     carry (`sessionGoal`); "Set a goal" is offered only with no goal yet. */
  const goalFeature = useFeature("sessionGoal")
  const canSetGoal = goalFeature && !thread.goal && thread.goalActions.includes("set")
  const [goalDialog, setGoalDialog] = React.useState(false)
  const composerRef = React.useRef<TextSurface>(null)
  const [expanded, setExpanded] = React.useState(false)
  const [editorOverflows, setEditorOverflows] = React.useState(false)
  const onEditorOverflowChange = React.useCallback((overflowing: boolean) => {
    setEditorOverflows(overflowing)
  }, [])
  textRef.current = text
  /* ── The box's part in the thread's morphs (lib/morph.ts) ──
     Sent, the words lift out of the editor into the bubble or the queued row
     they become, and the editor eases down from the height they held. Filled
     (a suggestion, a queued message's Edit, a send that never left), the words
     fly in from the row that was holding them and the editor eases up to hold
     them. Both are decided here and
     drawn after the editor has taken the new text: Tiptap syncs `value` in its
     own effect, which runs before this parent's. */
  const morphRoot = React.useRef<HTMLDivElement>(null)
  const editorBox = () => morphRoot.current?.querySelector<HTMLElement>(".composer-editor") ?? null
  const morphSettle = React.useRef<number | null>(null)
  const morphLanding = React.useRef<string | null>(null)
  React.useEffect(() => {
    const box = editorBox()
    const words = morphLanding.current
    const from = morphSettle.current
    morphLanding.current = null
    morphSettle.current = null
    /* Landed first, while the box is at its natural height: the settle below
       starts it back at the old one, and the ghost follows it open. */
    if (words !== null) land("msg", box, words)
    if (from !== null) settleHeight(box, from)
  }, [text])
  React.useEffect(() => setText(loadDraft(sessionId)), [sessionId])
  React.useEffect(() => saveDraft(sessionId, text), [sessionId, text])
  /* ── Warming the draft's agent behind the keystrokes ──
     A draft has no process, so its first send pays the whole cold start. Typing
     is the only moment the server can be told to start one early, and it is
     asked here rather than in a render: `saveDraft` above is what writes these
     words, and `actions.prewarmDraft` reads them back once the typing pauses —
     so an untyped draft, which writes `""`, asks for nothing at all. The
     trigger is the draft's text change and nothing else; page load, a pick and
     a tab coming to the front are not typing.

     Emptying the box is the cancel: a draft nobody is writing is one whose
     agent should not be booted. A draft that is sent clears its text through
     the same path, but by then it is no longer a draft (`createSession`'s
     `promote-draft`), and `cancelPrewarm` refuses a thread that has a row. */
  const changeText = (next: string) => {
    setText(next)
    if (!draft) return
    if (next.trim()) actions.prewarmDraft(sessionId)
    else actions.cancelPrewarm(sessionId)
  }
  /* The sidecar for long pastes: the body is parked here and a token stands in
     for it in `text` (lib/pastes). Same per-session localStorage bargain as the
     draft, in a second key rather than a widened value — every caller of
     `loadDraft` depends on it being a string. */
  const [pastes, setPastes] = React.useState<Paste[]>(() => loadPastes(sessionId))
  React.useEffect(() => setPastes(loadPastes(sessionId)), [sessionId])
  React.useEffect(() => savePastes(sessionId, pastes), [sessionId, pastes])
  /* A chip is a view of a token, so a token the user deleted drops its paste —
     checked on every keystroke, and again at send. Kept as a derived list
     rather than by pruning state: pruning inside a render is a write during a
     render, and the persisted array is what a reload has to agree with. */
  const shownPastes = React.useMemo(() => livePastes(text, pastes), [text, pastes])
  /* Files, which are not text and so cannot be a token in it: they are
     uploaded as they are picked and travel as references beside the prompt. */
  const files = useComposerAttachments(sessionId)
  /* A conversation carries words only: the files would upload against a
     thread that does not exist and never reach the other end. */
  const canAttach = !conversation
  const [dragging, setDragging] = React.useState(false)
  const dragCounter = React.useRef(0)
  /* `beforeSend` in flight: the box is taken, the button is busy. */
  const [gated, setGated] = React.useState(false)
  /* The turn is held at its step boundary — by the user's pause, or because
     it failed and is waiting rather than having ended (`lib/thread/hold.ts`).
     It changes two things here and nothing else: what a plain send does, and
     what the box says it will do. */
  const hold = holdOf(thread)
  const isMobile = useIsMobile()
  const coarse = useCoarsePointer()
  const prefs = useComposerPrefs()
  /* The reader's arrangement of the box (View options). The CSS keyed on
     `data-composer-layout` does the arranging; the markup is one tree. */
  const view = useLayoutOptions()
  const composerLayout = view.composerLayout
  /* Strip keeps the scope row on a started thread; Footer moves the thread's
     readings out of the send row into a line under the card. */
  const stripLayout = composerLayout === "strip"
  const keepsStrip = stripLayout && view.stripPosition === "above"
  const readingsBelow = stripLayout && view.stripPosition === "below"
  /* Strip: which half of the band this thread gets. `keepsStrip` is the scope
     row above the card and `readingsBelow` the same band under it (see
     `scopeAbove`, decided once `draft` is known). */
  // Rebindable in Settings › Keyboard, so it is read rather than named here.
  const steerChords = useChords("steer")
  /* The voice note: the install's transcription model when one is chosen, else
     the browser's own recogniser (`hooks/use-dictation.tsx`). A recording that
     fails to transcribe can be kept as an attachment instead. */
  const voice = useDictation(
    (transcript) => setText((t) => (t ? t + " " : "") + transcript),
    (file) => {
      if (canAttach) files.add([file])
    }
  )
  const screenRecord = useScreenRecord((file) => files.add([file]))
  /* A draft has no connection, so none of the connection states apply to it —
     it is waiting to be typed into, which is the one case where the composer
     must stay live whatever else is true. Everything else comes from the phase:
     `typable` is almost always true (refusing words the user has already written
     is the bug, not the safety) and `submittable` is what goes false while a
     thread is opening — which is what stops a second Enter on a draft from
     POSTing the same session id twice. */
  const draft = meta?.draft === true
  /* Where the scope row is drawn. A started thread keeps it above the card only
     when the strip was asked to sit there (`keepsStrip`) — its readings are the
     band's other half. A draft has that row either way (the project is still a
     choice), so the position alone decides, and a draft on a Strip below draws
     it under the card exactly where the thread it becomes will. */
  const scopeAbove = draft ? !readingsBelow : keepsStrip
  /* Voice mode, beside dictation: offered once a backend is set up. A draft may
     start one — the call buffers its lines until the first send makes the row. */
  const voiceBackend = defaultVoice(useVoiceProviders().data)
  const inCall = useVoiceCallActive(sessionId)
  /* Whether there is anything to offer at all — a browser with no speech API
     and no configured backend is a row with no voice on it, not a key that does
     nothing. Which of the two the key runs is the button's own pick
     (`composer/voice-button.tsx`). */
  const screenOffered = screenRecord.supported && canAttach
  const voiceOffered = voice.supported || screenOffered || Boolean(voiceBackend && voiceCall)
  /* The thread's MCP servers, read by the harness's own client: their prompts
     join the `/` menu and their resources the `@` one, for every runtime. */
  const server = useServer()
  /* The call's backend: project, then profile, then default — the order the
     server resolves `?sessionId=` in, decided once here so the bar and the
     token it connects with agree on which one they are using. */
  const voiceProvider = voiceFor(
    useVoiceProviders().data,
    useProjects().find((p) => p.id === meta?.projectId)?.defaults?.voiceProvider,
    useProfiles().find((p) => p.id === meta?.profileId)?.voiceProvider
  )
  const mcpServers = useThreadMcp(sessionId, !draft && !conversation)
  const lock = composerLock(thread.phase, draft)
  const disabled = !lock.typable

  /* The draft is cleared optimistically: a failure leaves a transcript row that
     carries the exact text and a Retry button, which is a better home for it
     than a textarea the user has since typed into. */
  /* The prompt history is the server's and global (lib/composer-history): what
     Up walks, and what the history page lists. Read here so a recall is served
     from the cache rather than a round trip. */
  const composerHistory = useComposerHistory()
  const recordHistory = useRecordComposerHistory()

  const send = async (opts: { steer?: boolean } = {}) => {
    if (gated) return
    /* A held turn is stopped, not running — so Enter *steers* it rather than
       queueing behind it. The queue drains when a turn ends, and a held turn
       never ends on its own: words queued here sat there until the user
       noticed, and a *paused* turn was the worse case, because Resume is the
       only thing that would ever drain them and nothing said so. Steered,
       they join the turn at the boundary it is waiting at, which is exactly
       when they are wanted — "try the other file instead" said while it
       waits, delivered on Continue or Resume. The steer chord still means
       what it always did; this only changes what the plain send does, and
       only while the turn is held. */
    const steering = opts.steer ?? (hold.paused || prefs.busySend === "steer")
    const value = text.trim()
    /* The one place the empty-prompt rule lives, and it has learned about
       attachments: an image with no sentence is a real prompt. An upload still
       in flight is not — the prompt would name a row the server does not have
       yet — so it waits rather than sending less than was meant. */
    if (!value && files.ready.length === 0) return
    if (files.uploading) return
    /* The thread is on its way to existing (a create or a respawn POST is in
       flight, or the transcript is still being read). The words stay in the box
       rather than being taken and dropped: Enter used to re-enter `actions.send`
       here, find the row still flagged as a draft, and POST the same session id
       a second time — which the server answers with a 409 and the user sees as
       a failure to send the message that was already sending. */
    if (!lock.submittable) return
    /* A conversation has no queue: one turn at a time. */
    if (conversation && thread.turnActive) return
    /* An MCP prompt is rendered by its server and put in the box, not sent:
       the words are the server's, and the person reads them before the agent
       does. The line stays if the server fails, so nothing typed is lost. */
    const mcpPrompt = draft || conversation ? null : mcpPromptFor(value, mcpServers, thread.availableCommands)
    if (mcpPrompt) {
      void renderMcpPrompt(server, sessionId, mcpPrompt.server.id, mcpPrompt.prompt.name, mcpPrompt.args)
        .then((rendered) => {
          if (rendered) setText(rendered)
          else reportError(new Error("the prompt came back empty"), `Couldn't render /${mcpPrompt.server.name}:${mcpPrompt.prompt.name}`)
        })
        .catch((err) => reportError(err, `Couldn't render /${mcpPrompt.server.name}:${mcpPrompt.prompt.name}`))
      return
    }
    const command = draft || conversation ? null : harnessCommandFor(value, thread.availableCommands)
    /* Gated on the capability rather than on the menu, because the menu is only
       an affordance: a `/compact` typed out in full on a runtime that does not
       take the request falls through and is sent as a prompt, which is what the
       user asked for and possibly what that agent understands. */
    if (command?.name === "compact" && thread.canCompact) {
      setText("")
      clearDraft(sessionId)
      void actions.compact(sessionId)
      return
    }
    /* A `!` line is run against the project and written into the transcript —
       it is not a prompt, so the agent never sees it. On a started thread it is
       journaled; on a draft it is drawn locally and nothing is saved, so the
       draft stays a draft (`actions.runShell`). */
    const line = conversation || (draft && !meta?.projectId) ? null : shellLineFor(value)
    if (line) {
      void runProjectCommand(line)
      return
    }
    /* The tokens become their bodies here, at the last moment, exactly as
       `mentions.ts` derives resource links from the text at the last moment.
       Everything downstream sees the string it always did. */
    /* A recalled message carries the blocks it was sent with, `<tasks>` and
       `<context>` in either order; they are made again below, never doubled. */
    let outgoing = splitSentContext(expandPastes(value, pastes)).text
    /* A task mention brings the task along, appended the way a paste's body
       is — only where the agent has the Harness MCP the block tells it to use
       (`lib/task-mentions.ts`). Read before the box clears, so a failed read
       leaves the words where they were; and once, however often Enter lands. */
    if (meta?.mcpServerIds?.includes(HARNESS_MCP_ID)) {
      if (expandingTasks.current) return
      expandingTasks.current = true
      try {
        outgoing = await withTaskContext(server, outgoing)
      } catch (err) {
        reportError(err, "Couldn't read the mentioned task")
        return
      } finally {
        expandingTasks.current = false
      }
    } else {
      outgoing = splitTaskContext(outgoing).text
    }
    /* A typed mention (`@thread:abc`) brings what it names along, after the
       task block, the same way — only where the server can expand it
       (`mentionKinds`), else it goes as the words typed. */
    if (mentionKinds && meta?.projectId && hasKindMention(outgoing)) {
      if (expandingMentions.current) return
      expandingMentions.current = true
      try {
        outgoing = await withMentionContext(server, outgoing, { projectId: meta.projectId, sessionId })
      } catch (err) {
        reportError(err, "Couldn't read the mentioned items")
        return
      } finally {
        expandingMentions.current = false
      }
    }
    const attachments = files.ready.map(({ id, name, mimeType, size }) => ({
      id,
      name,
      mimeType,
      size,
    }))
    /* Kept for the send that never leaves: what goes back in the box is what
       was typed, tokens and all, not the expanded string that went out. */
    const carriedPastes = pastes
    const carriedFiles = files.attachments
    /* The words leave the box as themselves: kept for the bubble (or the
       queued row) that is about to hold them. An attachment with no sentence
       has no words to carry. */
    const box = editorBox()
    if (value) takeoff("msg", box, outgoing)
    morphSettle.current = box?.offsetHeight ?? null
    setText("")
    setPastes([])
    clearDraft(sessionId)
    clearPastes(sessionId)
    files.clear()
    /* A message that never reached the server comes back here rather than
       surviving only as a Retry button on a `local` error row — which is a row
       this device alone holds and a reload deletes, taking the words with it.
       Refused when the user has started typing again: that is a different
       message, and `actions.send` keeps Retry on the row for exactly that. */
    const onUnsent = () => {
      if (textRef.current.trim()) return false
      /* The way back is the way out, reversed: the bubble that was holding the
         words took off as it was dropped (`SentBubble`), and the box lands it.
         Matched on what went out, which is what the bubble drew. Only with
         words to put back: no render follows an empty fill, and a ref left
         set would fire on the next keystroke. */
      if (value) {
        morphSettle.current = editorBox()?.offsetHeight ?? null
        morphLanding.current = outgoing
      }
      setText(value)
      setPastes(carriedPastes)
      files.restore(carriedFiles)
      return true
    }
    /* The gate runs with the box already cleared, on purpose: what it does
       may navigate (the build page opens the thread it just made), and a
       composer mounting on the new route reads this device's draft storage —
       which must not still hold the words that are about to be sent. A `false`
       is the same recovery a send that never left gets. */
    if (beforeSend) {
      setGated(true)
      let ok = false
      try {
        ok = await beforeSend(value)
      } catch {
        ok = false
      } finally {
        setGated(false)
      }
      if (!ok) {
        onUnsent()
        return
      }
    }
    /* Recorded once the send has actually left, never before: a message that
       died on the way back into the box (`onUnsent`) is still in the composer,
       and a history that already holds it would offer the same words twice.
       `actions.send` resolves for all three commit paths — the draft it had to
       create first, the prompt, and the message that was queued behind a
       running turn — and rejects for every failure, so this one `then` is the
       whole of "what we sent".

       The words recorded are `value`, what was *typed*, not the `outgoing`
       string with its paste tokens expanded: recalling a line should put the
       same short token back in the box, not the document behind it.

       Fire and forget, and its failure is swallowed: a history that did not
       record is not a send that failed, and there is nothing the user would do
       about it. */
    onSend?.()
    if (conversation) {
      conversation.send(outgoing)
      if (value) recordHistory.mutate({ text: value, sessionId: null, threadTitle: null })
      return
    }
    void actions
      .send(sessionId, outgoing, {
        ...opts,
        steer: steering,
        steerDelayMs: prefs.steerGraceMs,
        attachments,
        onUnsent,
      })
      .then(() => {
        if (!value) return
        recordHistory.mutate({ text: value, sessionId, threadTitle: meta?.title ?? null })
      })
      .catch(() => {})
  }

  /* Up/Down walk what has already been sent — from anywhere, not just here.
     It goes after the slash menu in the key handler below: while that menu is
     open the arrows are its. */
  const history = usePromptHistory(composerHistory.items, setText, composerRef)

  /* Running an agent command is just sending `/name args` as the prompt — the
     agent resolves it — so the menu only completes the name. Drafts advertise
     no commands (no process yet); they are also offered no harness commands. */
  /* A draft has no process, so it is offered none of these. `/compact` is
     dropped again where the runtime does not take the request — offering a
     command that can only answer "this agent decides for itself" is worse than
     not offering it. */
  const harnessCommands = React.useMemo(
    () =>
      draft
        ? []
        : [
            ...HARNESS_COMMANDS.filter((c) => c.name !== "compact" || thread.canCompact),
            ...mcpPromptCommands(mcpServers),
          ],
    [draft, thread.canCompact, mcpServers],
  )
  /* A draft has no process to advertise anything, so it is offered every
     library slash command (where its runtime reads commands out of the
     workspace) plus the catalog the option probe's throwaway session
     advertised — built-ins, user skills, plugins. These appear for invocation
     only; their content is not appended to ordinary prompts. The thread that
     follows replaces both with its own `available_commands_update`. */
  const libraryCommands = useCommands()
  const agents = useAgents()
  /* A started thread's project, read out on the send row: the draft's scope
     row (where it is a choice) goes away after the first message. */
  const threadProject = useProjects().find((p) => p.id === meta?.projectId)
  const probedCommands = useAgentCommands(
    meta ? optionKey(meta.profileId, meta.agentId, meta.serverId) : "",
    meta ? [optionKey(`default:${meta.agentId}`, meta.agentId, meta.serverId)] : []
  )
  const draftCommands = React.useMemo((): acp.AvailableCommand[] => {
    if (!draft) return []
    const agent = agents.find((a) => a.id === meta?.agentId)
    const own =
      agent && !agent.workspaceLayout?.commands
        ? []
        : libraryCommands.map((c) => ({
            name: c.name,
            description: c.description,
            ...(c.argumentHint ? { input: { hint: c.argumentHint } } : {}),
          }))
    // What the probe's session advertised, minus a name the picks already say.
    const taken = new Set(own.map((c) => c.name))
    return [...own, ...probedCommands.filter((c) => !taken.has(c.name))]
  }, [draft, agents, meta?.agentId, libraryCommands, probedCommands])
  const agentCommands = draft ? draftCommands : thread.availableCommands
  const slash = useSlashCommands(text, agentCommands, setText, harnessCommands)
  const hasCommands = agentCommands.length > 0 || harnessCommands.length > 0

  /* `!` suggests the project's saved shell lines and the scripts its
     package.json files declare. A project command is not a prompt: `send`
     above runs the line it names against the project and writes the result
     into the transcript, so nothing travels to the agent. The helper rows
     ride on `useProjects()` — the server folds a project's helpers into its
     list — and the script rows on one query per project. A draft is offered
     them too: its line runs without a journal and leaves the draft a draft. */
  const projects = useProjects()
  const project = meta?.projectId
    ? projects.find((candidate) => candidate.id === meta.projectId)
    : undefined
  const helpers = project?.helpers ?? []
  const scripts = useProjectScripts(meta?.projectId ?? "", Boolean(meta?.projectId)).data ?? []
  /* Plus what has already been run here — a routine is re-run far more often
     than it is written, and the server's tally is what puts the daily line at
     the top of the menu. The server's, not this device's: the line you build
     with belongs to the workspace, so the phone offers what the desktop ran. */
  const shellHistory =
    useShellHistory(meta?.projectId ?? "", Boolean(meta?.projectId)).data ?? []
  const invalidateShellHistory = useInvalidateShellHistory()
  const commands = useProjectCommands({ text, helpers, scripts, history: shellHistory, setText })
  /* The line runs in the project and its output lands in the transcript as a
     `_daedalus/shell` row — no turn, no prompt. Which directory and environment
     it runs in is not the client's to decide: the server resolves a line that
     IS one of the saved commands back to its helper (so a helper's own cwd and
     env still apply, whether the line was picked or typed), and runs anything
     else in the project root. */
  const runProjectCommand = (line: string) => {
    /* Send and forget, exactly as a prompt is: the row the running line
       already draws IS the feedback, and `runShell` settles it itself —
       including on failure, whose error row is the thing to read, not a box
       still holding the line. */
    setText("")
    clearDraft(sessionId)
    void actions
      .runShell(sessionId, line, draft ? meta?.projectId : undefined)
      .catch((err) => {
        reportError(err, `Couldn't run ${line}`)
      })
      /* The server counted the run; this is the cache catching up, so the
         next `!` already has the line at the top. Whether it failed is not
         the tally's business — a line that failed is one you are about to
         run again with a flag fixed. */
      .finally(() => {
        if (meta?.projectId) invalidateShellHistory(meta.projectId)
      })
  }

  /* `@` offers paths and thread resources alongside draft MCP servers.
     It reads the token at the caret — a file is named mid-sentence,
     unlike a command — so the textarea has to be reachable. It goes after the
     command menu in the key handler: whichever menu is open owns the arrows. */

  /* Draft threads take the caret when routed, and explicit palette requests
     can take it for an existing thread the user chose to open. Scoped to the
     routed thread so a background dock tab never grabs the caret. After a frame,
     dockview has finished activating its panel. */
  /* A new thread is a route change into an empty screen whose only purpose is
     the box, so the box takes the caret itself — "New thread" then typing,
     with nothing to click in between. Scoped tightly, because focus taken
     wrongly is worse than focus not taken:
     — only a draft (an existing thread is opened to read at least as often as
       to write to, and stealing focus there scrolls a phone to the bottom);
     — only while this thread is the routed one, since the dock keeps every
       opened transcript mounted and a background panel must not grab the caret
       — or while the caller says so (`autoFocus`), which is the landing
       console: its draft is never the routed thread (the route is `/`), so it
       was the one new thread whose box the user had to click into;
     — never on touch, where focusing raises the keyboard over the screen the
       user has just arrived at.
     After a frame: dockview moves focus itself as it activates a new panel,
     and the later mover wins. */
  const inFront = useIsFrontPanel()
  const routed = inFront && currentThreadId(location.pathname, location.search) === sessionId
  /* Only the composer in front of you answers the call chord, like the
     pickers' keys: a background tab's composer must not start a call. */
  const voiceChord = formatChord(useChords("voiceCall")[0] ?? "")
  /* Each chord *picks* its mode before it runs it: the row has one voice key
     that acts on the last pick, so a chord that started a call without saying
     so would leave the key counting down a call the reader never picked. A
     chord naming the mode already running stops it, which is the same key in
     the same place. */
  useShortcut(
    "voiceCall",
    () => {
      setComposerPrefs({ voiceMode: "call" })
      if (inCall) return endVoiceCall(sessionId)
      startVoiceCall(sessionId)
    },
    { enabled: Boolean(voiceBackend && voiceCall && (routed || autoFocus)), scope: "composer" }
  )
  useShortcut(
    "voiceNote",
    () => {
      if (!voice.supported || voice.busy) return false
      setComposerPrefs({ voiceMode: "note" })
      if (voice.listening) voice.stop()
      else voice.start()
    },
    { enabled: routed || autoFocus, scope: "composer" }
  )
  useShortcut(
    "focusComposer",
    (event) => {
      if (isTypingTarget(event.target)) return false
      composerRef.current?.focus()
    },
    { enabled: routed || autoFocus, scope: "composer" }
  )
  const focusRequest = useComposerFocusRequest(sessionId)
  React.useEffect(() => {
    if (!(routed || autoFocus)) return
    if (focusRequest !== 0 && isMobile) {
      consumeComposerFocusRequest(sessionId, focusRequest)
      return
    }
    if (isMobile || (!draft && focusRequest === 0)) return
    const frame = requestAnimationFrame(() => {
      if (focusRequest !== 0) consumeComposerFocusRequest(sessionId, focusRequest)
      composerRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [sessionId, draft, routed, autoFocus, isMobile, focusRequest])

  const mentions = useFileMentions({
    text,
    setText,
    projectId: meta?.projectId,
    sessionId,
    inputRef: composerRef,
    mcpServers,
    draft,
    linkedMcpServerIds: meta?.mcpServerIds,
    onResource: (resource) => {
      readMcpResourceFile(server, sessionId, resource.serverId, resource.uri, resource.name)
        .then((file) => files.add([file]))
        .catch((err) => reportError(err, `Couldn't read ${resource.uri}`))
    },
    onMcpServer: (picked) => {
      if (!meta?.draft) return
      const selected = new Set(meta.mcpServerIds ?? [])
      selected.add(picked.id)
      actions.configureDraft(meta.id, { mcpServerIds: [...selected] })
    },
  })

  /* The completion lane's ghost text (fim-completion.ts). Both callbacks are
     memoised because the hook debounces on their identity — a fresh function
     every render would re-arm the timer forever. */
  const fimCaret = React.useCallback(() => {
    const surface = composerRef.current
    if (!surface) return null
    /* A selection is not a place to fill: the gap would replace text the reader
       chose, which is an edit, not a suggestion. Nor is an IME composition: the
       string is not yet what was typed. */
    if (surface.composing) return null
    return surface.selectionStart === surface.selectionEnd ? surface.selectionStart : null
  }, [])
  const fimInsert = React.useCallback(
    (gap: string, at: number) => {
      const current = textRef.current
      const next = current.slice(0, at) + gap + current.slice(at)
      setText(next)
      mentions.requestCaret(at + gap.length)
      return next
    },
    [mentions.requestCaret, setText]
  )
  /* What the thread has said, so a gap can be finished as a *reply*: capped and
     cheap (`thread/recap.ts`). Read when a completion is asked for, not per
     render — the items move on every streamed chunk, and the box no longer
     renders for them. */
  const store = useStoreHandle()
  const conversationItems = thread.items
  const fimContext = React.useCallback(
    () => threadRecap(conversationItems ?? store.getState().threads[sessionId]?.items ?? []),
    [conversationItems, store, sessionId]
  )
  const fim = useFimCompletion({
    text,
    caret: fimCaret,
    insert: fimInsert,
    enabled: !disabled,
    context: fimContext,
  })

  /* Both readers of the caret: the `@` completer, and the ghost, which a caret
     move retires because it was drawn for another place. */
  const onEditorSelect = React.useCallback(() => {
    mentions.onSelect()
    fim.onSelect()
  }, [mentions.onSelect, fim.onSelect])

  const { insertMention, insertCommand, insertProjectCommand, insertCodeBlock } = textInsertions({
    text,
    setText,
    requestCaret: mentions.requestCaret,
    inputRef: composerRef,
  })

  /* Everything that would have gone: the words, the parked pastes and the
     files. The persisted copies go with them — a draft cleared here and
     restored by a reload is a draft the user cleared twice. */
  const clearAll = () => {
    setText("")
    setPastes([])
    clearDraft(sessionId)
    clearPastes(sessionId)
    files.clear()
    /* Emptying the box is the cancel, and Clear is the one door that empties it
       without going through `changeText` — the other four `setText("")`s are
       sends, where the thread takes the process over. */
    if (draft) actions.cancelPrewarm(sessionId)
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  /* A suggested follow-up picked from its card in the transcript: it fills the
     box the way a history recall does — replaced, unsent, editable — and takes
     the caret to its end. The caret goes through the mention hook's slot for
     the reason `onPaste` gives: rewriting `text` is a render, and the wanted
     position has to be re-applied after it. The card is a sibling of this
     component, so the fill is exposed as the imperative handle rather than
     shared state. It is also where the prompt enhancer's rewrite lands: that
     is the same act — replaced, unsent, caret at the end. */
  const applySuggestion = React.useCallback(
    (prompt: string) => {
      /* Nothing to draw when the box already holds these words: no render
         follows, and a ref left set would fire on the next keystroke. */
      if (prompt !== textRef.current) {
        morphSettle.current = editorBox()?.offsetHeight ?? null
        morphLanding.current = prompt
      }
      setText(prompt)
      mentions.requestCaret(prompt.length)
      requestAnimationFrame(() => composerRef.current?.focus())
    },
    [mentions.requestCaret]
  )
  React.useImperativeHandle(
    ref,
    () => ({
      fill: applySuggestion,
      isEmpty: () => text.trim() === "",
      quote: (excerpt) => {
        const typed = text.replace(/\s+$/, "")
        applySuggestion(`${typed ? `${typed}\n\n` : ""}${quoteLines(excerpt.trim())}\n\n`)
      },
    }),
    [applySuggestion, text]
  )

  /* Text handed in from outside the transcript — the Preview's "Pick element" —
     added *under* what is typed rather than replacing it, the way a quote is.
     Consumed by revision, so a request never lands twice. */
  const insertRequest = useComposerInsertRequest(sessionId)
  React.useEffect(() => {
    if (!insertRequest) return
    consumeComposerInsertRequest(sessionId, insertRequest.revision)
    const typed = textRef.current.replace(/\s+$/, "")
    const next = typed ? `${typed}\n\n${insertRequest.text}` : insertRequest.text
    setText(next)
    mentions.requestCaret(next.length)
    requestAnimationFrame(() => composerRef.current?.focus())
  }, [sessionId, insertRequest, mentions.requestCaret])

  /* A long paste is parked rather than pasted: the token goes in at the caret
     and the body waits in the sidecar until send. Below the threshold nothing
     happens at all — the affordance has to be invisible for the pastes people
     actually make (a URL, an error line, a name).

     The caret is the same hazard `file-mentions.tsx` documents: rewriting
     `text` is a render, and the caret it wants has to be re-applied *after*
     that render and ahead of the sync from `selectionStart`. So it goes through
     that hook's own slot rather than a second mechanism racing it. */
  const onPaste = (event: ClipboardEvent): boolean => {
    /* Files BEFORE text: a screenshot on the clipboard usually carries a
       text/plain fallback too, and reading text first would turn every
       screenshot paste into an empty chip. `items` is the fallback: an image
       copied from a page or some OS clipboards rides there with `files` empty. */
    const data = event.clipboardData
    const listed = [...(data?.files ?? [])]
    const pastedFiles = listed.length > 0
      ? listed
      : [...(data?.items ?? [])].flatMap((item) => (item.kind === "file" ? (item.getAsFile() ?? []) : []))
    if (pastedFiles.length > 0 && canAttach) {
      event.preventDefault()
      files.add(pastedFiles)
      return true
    }
    const plain = event.clipboardData?.getData("text/plain")
    if (!plain) return false
    /* A short paste carrying a link is taken too, so the URL becomes the same
       chip a typed one does — ProseMirror's input rules never see a paste. It
       goes through `setText`, which reparses into the box's link atoms, and the
       caret is re-applied after the render (`file-mentions.tsx`'s slot). */
    if (!isLongPaste(plain) && /https?:\/\//i.test(plain)) {
      event.preventDefault()
      const el = composerRef.current
      const [start, end] = selectionOf(el, text.length)
      mentions.requestCaret(start + plain.length)
      setText(text.slice(0, start) + plain + text.slice(end))
      return true
    }
    if (!isLongPaste(plain)) return false
    event.preventDefault()
    /* The same body pasted again is the ask for the text itself: the chip it
       already is expands in place (the chip's own "Expand" does the same), and
       this paste adds nothing of its own. */
    const twin = shownPastes.find((paste) => paste.text === plain)
    if (twin) {
      const token = pasteToken(twin.n)
      const at = text.indexOf(token)
      const body = plain.replace(/\r\n?/g, "\n")
      mentions.requestCaret(at + body.length)
      setText(text.slice(0, at) + body + text.slice(at + token.length))
      return true
    }
    const el = composerRef.current
    const [start, end] = selectionOf(el, text.length)
    const paste = mintPaste(pastes, plain)
    const token = pasteToken(paste.n)
    setPastes([...pastes, paste])
    mentions.requestCaret(start + token.length)
    setText(text.slice(0, start) + token + text.slice(end))
    return true
  }



  /* What the row reads about the prompt. `lines` counts newlines rather than
     wrapped rows: the wrap depends on the width and the reading should not
     change as a panel is dragged. */
  const chars = text.length
  const lines = chars === 0 ? 0 : text.split("\n").length
  const long = chars >= LONG_PROMPT_CHARS || lines >= LONG_PROMPT_LINES
  const hasContent = text.trim().length > 0 || files.attachments.length > 0 || shownPastes.length > 0
  const canSend =
    !disabled &&
    !gated &&
    lock.submittable &&
    !files.uploading &&
    !(conversation && thread.turnActive) &&
    (text.trim().length > 0 || files.ready.length > 0)
  /* The row's one scale, the Button's own: `icon-xs` (24px) under a mouse,
     `icon-sm` (32px) under a finger. Every icon button in the composer takes
     it, so the row is one size and one language. */
  const iconSize = coarse ? "icon-sm" : "icon-xs"
  const steerChord = formatChord(steerChords[0] ?? "")
  /* A running turn takes a message (queued or steered) only on a thread. */
  const queues = thread.turnActive && !conversation

  /* The tooltip is where the full sentence goes: nothing is laid out for it, so
     the box above can keep the short one. */
  const sendVerb = hold.paused
    ? "Continue"
    : queues
      ? prefs.busySend === "steer" ? "Steer" : "Queue"
      : "Send"
  const sendTitle = gated
    ? "Working…"
    : hold.paused
      ? hold.sendHintDetail
      : queues
        ? prefs.busySend === "steer"
          ? `Steer the running turn (${steerChord} queues instead)`
          : `Queue (${steerChord} steers the running turn instead)`
        : "Send"

  /* The "+" menu, at the head of the toolbar row. */
  const addMenu = (
    <ComposerAddMenu
      disabled={disabled || gated}
      size={iconSize}
      coarse={coarse}
      onFiles={files.add}
      onLibraryFile={files.addFromLibrary}
      canAttach={canAttach}
      canMention={Boolean(meta?.projectId)}
      hasCommands={hasCommands}
      hasProjectCommands={helpers.length > 0 || scripts.length > 0}
      hasHistory={composerHistory.items.length > 0}
      hasContent={hasContent}
      onMention={insertMention}
      onCommand={insertCommand}
      onProjectCommand={insertProjectCommand}
      onCodeBlock={insertCodeBlock}
      /* Picking replaces the box rather than appending: this is "recall
         that prompt", the same act Up performs. */
      onHistory={(picked) => {
        setText(picked)
        requestAnimationFrame(() => {
          const el = composerRef.current
          if (!el) return
          el.focus()
          el.setSelectionRange(el.value.length, el.value.length)
        })
      }}
      onClear={clearAll}
      onSetGoal={canSetGoal ? () => setGoalDialog(true) : undefined}
    />
  )

  /* Away for the whole of a voice call, whose controls take the box's place. */
  const away = inCall

  /* The readings, in one cluster: how far the checklist has got, how many
     workers are out, what the last turn wrote, how full the window is — one
     number true of the thread right now, glanced at constantly and read in
     full rarely, so one shape (a 24px trigger over a popover) in one place.
     Each draws nothing with nothing to say, so an idle thread's is the ring. */
  const others = meta ? (
    <>
      {/* The goal leads: it is the one reading with words that can run long. */}
      <GoalIndicator thread={thread} sessionId={sessionId} actions={actions} />
      <TodoIndicator sessionId={sessionId} />
      <AgentsIndicator sessionId={sessionId} />
      <ChangesIndicator changes={changes} />
      {/* The branch is not here: it is where the work lands, so it stands beside
          the project in the scope row (`DraftScopeRow`, `RepoIndicator`). */}
      {/* What the hour does to this model's price — only while a schedule
          says the row's number is not it. */}
      <PeakIndicator meta={meta} />
      {/* What is left of the account, beside the number that says whether this
          thread's own window is the nearer wall. A started thread only: reading
          a plan costs a CLI probe on the server, and a draft nobody has sent a
          message from should not pay for one to draw a number beside a box
          that has no window in it yet. */}
      {!draft && <PlanIndicator thread={thread} meta={meta} actions={actions} />}
    </>
  ) : null
  const ring = meta ? <ContextIndicator sessionId={sessionId} side="top" size="icon-xs" /> : null
  const readings = meta ? (
    <>
      {others}
      {ring}
    </>
  ) : null

  return (
    /* In a call the shelf rides down out of the way and the card morphs into a
       pill — a transform, an opacity and a clip, never `hidden`, so the height
       it reserves for the transcript (measured off this element as
       `--composer-dock-h`) does not move. `inert` too, or the box would keep
       the caret and the tab order while it is clipped away. Out of a call the
       box never leaves. */
    <div
      ref={morphRoot}
      data-composer-away={away || undefined}
      className={cn(
        "relative px-4 pt-1 pb-[max(0.75rem,var(--safe-bottom))]",
        away ? "pointer-events-none" : "pointer-events-auto"
      )}
    >
      {/* In a call the card morphs into this pill (its clip-path below shrinks
          onto exactly this box) and the pill is the way out of it: it ends the
          call, which gives the box back. */}
      <button
        type="button"
        tabIndex={away ? 0 : -1}
        aria-hidden={!away || undefined}
        aria-label="End voice call"
        title={`End voice call${voiceChord ? ` (${voiceChord})` : ""}`}
        onClick={() => endVoiceCall(sessionId)}
        className={cn(
          "composer-pill absolute bottom-[max(0.75rem,var(--safe-bottom))] right-[max(1rem,calc((100%_-_var(--harness-composer-width))/2))] z-20",
          "transition-opacity duration-300 ease-out motion-reduce:transition-none",
          away ? "pointer-events-auto opacity-100 delay-100" : "pointer-events-none opacity-0"
        )}
      >
        <PhoneOff className="size-4 shrink-0 text-destructive" />
      </button>
      {/* The call's controls, beside the pill that ends it: the box is away
          for the whole call, so this is where it is run from. Mounted here,
          not in the transcript, so a call belongs to the composer it replaces. */}
      {inCall && voiceProvider && (
        <div className="pointer-events-auto absolute bottom-[max(0.75rem,var(--safe-bottom))] right-[calc(max(1rem,calc((100%_-_var(--harness-composer-width))/2))_+_var(--composer-pill)_+_0.5rem)] z-20">
          <React.Suspense fallback={null}>
            <LiveVoiceCall
              sessionId={sessionId}
              actions={actions}
              settings={server}
              provider={voiceProvider}
              draft={draft}
            />
          </React.Suspense>
        </div>
      )}
      <ComposerStrip
        aria-hidden={away || undefined}
        inert={away || undefined}
        /* The Strip layout's join (View options): joined, the shelf is exactly
           the card's width and the card squares its top corners against it, one
           object; separate, it stops tucking behind the card and stands above it
           with a gap. Other layouts keep the default tucked shelf. */
        data-join={keepsStrip ? (view.stripAttached ? "joined" : "separate") : undefined}
        data-labels={keepsStrip ? (view.stripLabels || undefined) : undefined}
        data-align={keepsStrip ? view.stripAlign : undefined}
        className={cn(
          "transition-[translate,opacity] duration-300 ease-out motion-reduce:transition-none",
          away && "translate-y-6 opacity-0"
        )}
        /* ── The scope row ──
           Where this thread runs, what it carries, how full it is — the shelf's
           floor, under whatever the turn has put on it. It survives the first
           message: the row is the same either side of it, only the project
           stops being a choice. The ring is here rather than on the send row
           because context occupancy is a fact about the thread, not a control.
           Nothing without a `meta`, which is a thread the server has not
           answered for yet.

           The connection is not here. It was a reading on this row, and for a
           while the one whose tone the shelf's whole ground wore; a dead
           connection is a sentence with a button rather than a number glanced
           at, so it is a `Notice` at the foot of the transcript with the other
           things the thread is doing (`ThreadStatus`). */
        /* Only a draft has a scope row: the project is still a choice there.
           A started thread's scope is spawned and read-only, so its band was
           a strip of facts over the card — the readings ride the send row
           instead (`readings`), and the shelf is left to what is about the
           message being typed. */
        footer={
          meta && scopeAbove && (draft || keepsStrip) && (
            <DraftScopeRow
              meta={meta}
              actions={actions}
              editable={draft}
              keys={routed || autoFocus}
              trailing={draft || keepsStrip ? readings : undefined}
            />
          )
        }
      >
        {/* The shelf is only what is about the message being typed. The
            checklist and the running-agent count are readings of the *thread*
            and live in the footer's cluster; the queue is the user's own
            sentences and lives in the transcript, as sentences. */}
        {/* A recording in progress will become an attachment: said first, with its Stop. */}
        <ScreenRecordingRow
          startedAt={screenRecord.startedAt}
          bytes={screenRecord.bytes}
          budget={screenRecord.budget}
          onStop={screenRecord.stop}
        />
        {/* What is riding along with the message but is not in the box: a file. */}
        <ComposerAttachments
          attachments={files.attachments}
          delivery={delivery}
          onRemoveAttachment={files.remove}
          onRetryAttachment={files.retry}
          onReplaceAttachment={files.replace}
        />
        {/* Says what the box is showing and how to get back out of it — without
            it, a recalled prompt is indistinguishable from one you typed. */}
        {history.browsing && history.index !== null && (
          <PromptHistoryWalk rows={history.rows} selected={history.index} onSelect={history.select} />
        )}
        {/* Last on the shelf, nearest the composer: these suggestions are about
            the text being typed right now, where everything above belongs to
            the turn. It is a row, not an overlay, so the plan and the history
            notice stay readable while you complete a command. */}
        <SlashCommandMenu state={slash} />
        <ProjectCommandMenu state={commands} projectId={meta?.projectId ?? undefined} />
        <FileMentionMenu state={mentions} />
      </ComposerStrip>
      {/* relative/z-10: the composer paints over the strip's tucked bottom edge.
          It draws no edge and no focus ring: the composer's own ground meeting
          the page is the seam, like the shelf above it. Its only ring is
          destructive, while voice is listening.

          It is also the drop target, and deliberately the whole card rather
          than the textarea: a file aimed at "the composer" lands on the button
          row or the padding as often as on the box. `dragCounter` is what makes
          the overlay stable — `dragleave` fires as the pointer crosses into a
          child, so a boolean would flicker the whole way across. */}
      <div
        data-slot="composer-card"
        data-composer-layout={composerLayout}
        data-has-content={hasContent || undefined}
        data-density={view.composerDensity}
        data-corner={view.composerCorner}
        data-divider={view.composerDivider || undefined}
        data-tools={view.composerToolsAt}
        data-send-label={view.composerSendLabel}
        data-elevation={view.composerElevation}
        data-accent-focus={view.composerAccentFocus || undefined}
        data-strip-attach={view.stripAttached || undefined}
        data-strip-position={stripLayout ? view.stripPosition : undefined}
        aria-hidden={away || undefined}
        inert={away || undefined}
        className={cn(
          "relative z-10 mx-auto w-full max-w-[var(--harness-composer-width)]",
          /* A card — tall and variable in height, its 2xl-derived corner capped
             so it stays a lozenge, its padding derived from that corner so the
             trailing key's curve shares its centre. */
          "composer-grid rounded-composer p-composer-pad",
          /* The morph: clipped down to the pill's box (`--composer-pill` square,
             bottom right) while away. Open is a negative inset, not `none`, so the
             two shapes interpolate. A
             clip moves no layout, so `--composer-dock-h` holds. The pill
             corner uses the theme's pill radius, so square themes stay square. */
          "transition-[clip-path,ring-color] duration-300 ease-out motion-reduce:transition-none",
          "[&>*]:transition-opacity [&>*]:duration-200",
          away
            ? "[clip-path:inset(calc(100%_-_var(--composer-pill))_0_0_calc(100%_-_var(--composer-pill))_round_var(--app-radius-pill))] [&>*]:opacity-0"
            : "[clip-path:inset(-5rem)]",
          /* The flat card: one solid ground (no glass, no blur) with a hairline
             edge, which steps up to the quiet focus ring while the box has the
             caret. Listening outranks both. */
          "bg-composer ring-1 ring-edge",
          /* Depth, not glass: one contact shadow, deepening with the caret so
             focus reads as the card coming forward, not only a ring colour. */
          "shadow-[0_1px_0_0_rgb(0_0_0/0.04),0_10px_30px_-18px_rgb(0_0_0/0.35)] transition-shadow",
          "has-[.composer-editor:focus-within]:ring-focus-soft has-[.composer-editor:focus-within]:shadow-[0_1px_0_0_rgb(0_0_0/0.05),0_18px_40px_-18px_rgb(0_0_0/0.45)]",
          voice.listening && "ring-destructive/40 has-[.composer-editor:focus-within]:ring-destructive/40"
        )}
        onDragOver={(e) => {
          if (!canAttach || !e.dataTransfer.types.includes("Files")) return
          e.preventDefault()
          e.dataTransfer.dropEffect = "copy"
        }}
        onDragEnter={(e) => {
          if (!canAttach || !e.dataTransfer.types.includes("Files")) return
          dragCounter.current += 1
          setDragging(true)
        }}
        onDragLeave={(e) => {
          if (!canAttach || !e.dataTransfer.types.includes("Files")) return
          dragCounter.current -= 1
          if (dragCounter.current <= 0) setDragging(false)
        }}
        onDrop={(e) => {
          if (!canAttach || !e.dataTransfer.types.includes("Files")) return
          e.preventDefault()
          dragCounter.current = 0
          setDragging(false)
          files.add(e.dataTransfer.files)
        }}
      >
        {dragging && (
          <div
            className={cn(
              "pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-composer border-2 border-dashed border-primary bg-composer text-sm font-medium text-primary"
            )}
          >
            Drop to attach
          </div>
        )}
        {/* The run glow: a turn in flight is smoke drifting along the card's
            top edge, half over the transcript (the card's
            `clip-path: inset(-5rem)` lets it out) and half inside, held and
            dimmed while the turn is paused. Decorative — the transcript and
            the Stop key say the same thing in words. */}
        {(thread.turnActive || (thread.canPause && thread.paused)) &&
          effectOnComposer(view.composerRunEffect, view.runScope) && (
            <ComposerRunEffect effect={view.composerRunEffect} paused={thread.paused} calm={view.calmMotion} />
          )}
        <ComposerEditor
          ref={composerRef}
          value={text}
          onChange={changeText}
          onSelect={onEditorSelect}
          onPaste={onPaste}
          pastes={shownPastes}
          ghost={fim.ghost}
          onAcceptGhost={coarse ? fim.accept : undefined}
          pending={fim.pending}
          autocorrect={prefs.autocorrect}
          onOverflowChange={onEditorOverflowChange}
          expanded={expanded}
          coarse={coarse}
          onKeyDown={composerKeyDown({
            slash,
            commands,
            completion: fim,
            mentions,
            history,
            isMobile,
            enterSends: prefs.enterSends,
            steerByDefault: prefs.busySend === "steer",
            steerChords,
            send,
          })}
          ariaLabel="Message the agent"
          placeholder={
            /* Every one of these is a hint for a one-line box, so they are kept
               short enough to read whole in a narrow panel: the queue hint used
               to spell out "for when the agent finishes", which wrapped in a
               column and was cut through the middle of its second line. What
               the reader needs from it is which of the two things their message
               will do, and the queue is the answer. */
            lock.note ??
            (voice.listening && !text
              ? voice.engine === "server"
                ? "Recording… stop to transcribe"
                : "Listening…"
              : voice.busy && !text
                ? "Transcribing…"
              : hold.paused
                ? `${hold.sendHint}…`
                : queues
                  ? "Queue a message…"
                  : (placeholder ?? "Message the agent…"))
          }
          disabled={disabled || gated}
          className={cn(
            /* Same reading size as the transcript's messages: the card carries
               the `--text-sm` bump `.thread-transcript` sets, so typing matches
               what is being answered. */
            "composer-text w-full min-w-0 px-1 text-sm md:text-sm",
            /* Keep the compact default, with more room available on demand:
               the expand button appears past the cap (`onOverflowChange`). */
            expanded ? "max-h-[min(50vh,32rem)]" : "max-h-40",
            /* The card's roomier line under a thumb. */
            coarse && "[&_.tiptap]:min-h-11"
          )}
        />
        {/* The controls are direct children of the card, one named slot each —
            tools, model, keys, send — and the layout (View options) places
            them with grid areas measured on the composer's own width
            (index.css, "Composer layouts"). One control language: every icon
            button is the Button's own `iconSize`. */}
        <div data-slot="composer-tools" className="flex min-w-0 items-center gap-1 text-muted-foreground">
          {addMenu}
          {/* The prompt enhancer acts on the words in the box, so it sits with
              the tools that add to the message. */}
          <EnhanceButton
            sessionId={sessionId}
            meta={meta}
            draft={draft || Boolean(conversation)}
            text={text}
            disabled={disabled}
            gated={gated}
            hasContent={hasContent}
            size={iconSize}
            onEnhanced={applySuggestion}
          />
        </div>
        {/* Who answers and how: the project read-out and the settings pill.
            `@container` so the pill's own ladder (`PillLabel`) measures the
            room this slot has. */}
        <div data-slot="composer-model" className="@container flex min-w-0 items-center gap-1 overflow-hidden">
          {!draft && !keepsStrip && !readingsBelow && threadProject && (
            <span
              title={threadProject.cwd ? `${threadProject.name} - ${threadProject.cwd}` : threadProject.name}
              className="flex h-6 min-w-0 max-w-32 shrink items-center gap-1 px-1 text-xs text-muted-foreground pointer-coarse:h-8"
            >
              <ProjectIcon project={threadProject} className="size-3.5 shrink-0" />
              <span className="hidden min-w-0 truncate @panel-sm:inline">{threadProject.name}</span>
              <span className="sr-only @panel-sm:hidden">Project {threadProject.name}</span>
            </span>
          )}
          {/* The branch beside the project: the directory and the checkout are
              the two halves of where the work lands. */}
          {!draft && !keepsStrip && !readingsBelow && meta && <RepoIndicator meta={meta} />}
          {meta && (
            <ConfigPopover meta={meta} sessionId={sessionId} actions={actions} thread={thread} keys={routed || autoFocus} />
          )}
        </div>
          <div data-slot="composer-send" className="flex shrink-0 items-center justify-end gap-1">
          {/* A started thread's readings, on the send row — its scope band is
              gone, and these are the only part of it that changes. */}
          {!draft && !keepsStrip && !readingsBelow && readings && (
            /* On a narrow panel the row belongs to the model pill and Send, so
               only the ring stays; the rest return where the row has room. */
            <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
              <div className="hidden items-center gap-0.5 @panel-sm:flex">{others}</div>
              {/* On a phone the same readings are one tap away rather than
                  gone: a ⋯ beside the ring opens them as a row, and each still
                  opens its own popover from there. */}
              <Panel>
                <PanelTrigger
                  render={
                    <Button
                      variant="ghost"
                      size={iconSize}
                      className="text-muted-foreground @panel-sm:hidden"
                      title="Thread readings"
                      aria-label="Thread readings"
                    />
                  }
                >
                  <Ellipsis className={KEY_MARK} />
                </PanelTrigger>
                <PanelContent layout="card" side="top" align="end" className="w-auto max-w-[calc(100vw-2rem)]">
                  <div className="flex flex-wrap items-center gap-1 text-muted-foreground">{others}</div>
                </PanelContent>
              </Panel>
              {ring}
            </div>
          )}
          {/* How long the prompt is, once that is worth knowing. The token
              figure is an estimate and is printed as one (the tilde); it is
              there so a pasted document reads as "about 3k tokens" before it
              is sent, not after. Only where the row has room for words. */}
          {long && (
            <span
              className="hidden shrink-0 px-1 text-xs tabular-nums text-muted-foreground @panel-sm:inline"
              title={`${chars.toLocaleString()} characters, ${lines} lines — roughly ${formatTokens(Math.ceil(chars / 4))} tokens`}
            >
              {formatTokens(chars)} · ~{formatTokens(Math.ceil(chars / 4))} tok
            </span>
          )}
          {/* A soft keyboard has no Tab, so on a touch screen a drawn suggestion
              is taken here (or by tapping the ghost itself). The press is
              held back from the button so the keyboard stays up. */}
          {coarse && fim.ghost && (
            <Button
              variant="secondary"
              size={iconSize}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => fim.accept()}
              title="Accept suggestion"
              aria-label="Accept suggestion"
            >
              <Check className={KEY_MARK} />
            </Button>
          )}
          {(editorOverflows || expanded) && (
            <Button
              variant="ghost"
              size={iconSize}
              className={cn(
                "text-muted-foreground",
                expanded && "text-primary hover:text-primary"
              )}
              onClick={() => setExpanded((current) => !current)}
              title={expanded ? "Collapse composer" : "Expand composer"}
              aria-label={expanded ? "Collapse composer" : "Expand composer"}
              aria-pressed={expanded}
            >
              {expanded ? <Minimize2 className={KEY_MARK} /> : <Maximize2 className={KEY_MARK} />}
            </Button>
          )}
          {/* One key for both ways of talking to a thread — a dictated note and
              a call are the same gesture at different lengths, and as two
              buttons which of them existed depended on two unrelated facts
              (the browser's speech API, a configured backend). The fold beside
              it changes which one a click runs; a live one always wins, so the
              same key stops what it started. */}
          {voiceOffered && (
            <VoiceButton
              size={iconSize}
              disabled={disabled}
              active={voice.listening ? "note" : inCall ? "call" : screenRecord.recording ? "screen" : null}
              busy={voice.busy ? "note" : null}
              dictation={{
                supported: voice.supported,
                reason: "This browser has no speech recognition, and no transcription model is chosen in Settings › AI",
              }}
              call={{
                supported: Boolean(voiceBackend && voiceCall),
                reason: voiceBackend ? "Not offered on this surface" : "No voice backend — add one in Settings › Voice",
                shortcut: voiceChord || undefined,
              }}
              screen={{
                supported: screenOffered,
                reason: "This browser can't record the screen",
              }}
              onStart={(mode) =>
                mode === "note" ? voice.start() : mode === "screen" ? void screenRecord.start() : startVoiceCall(sessionId)
              }
              onStop={(mode) =>
                mode === "note" ? voice.stop() : mode === "screen" ? screenRecord.stop() : endVoiceCall(sessionId)
              }
            />
          )}
          <GoalDialog open={goalDialog} onOpenChange={setGoalDialog} sessionId={sessionId} actions={actions} />
          <ScreenRecordReview
            file={screenRecord.review}
            onAccept={screenRecord.accept}
            onDiscard={screenRecord.discard}
            onEdited={screenRecord.replace}
            onRetake={() => {
              screenRecord.discard()
              void screenRecord.start()
            }}
          />
          {/* Pause is the harness's own agent's, not ACP's: the runtime holds
              at its next step boundary and carries on from there, where Stop
              throws the step away. Shown while a turn runs, and while a hold
              is on — a paused session with no turn open holds its next prompt,
              so the toggle has to be there to take it off.

              The same control releases a turn the *runtime* held, because it
              is the same hold: a turn that failed waits at the same boundary
              for the same resume. Only the words change — after a model change
              this is Continue, and continuing is what it does. */}
          {/* The run's own controls share one segment: they act on the turn, not
              on the message, so they sit together apart from Send. */}
          {(thread.turnActive || (thread.canPause && thread.paused)) && (
          <div className="flex shrink-0 items-center gap-0.5 animate-in fade-in-0 duration-200 motion-reduce:animate-none">
          {thread.canPause && (thread.turnActive || thread.paused) && (
            <Button
              variant="ghost"
              size={iconSize}
              className={cn(
                "text-muted-foreground",
                thread.paused && "text-primary hover:text-primary"
              )}
              onClick={() =>
                /* Resume records its own failure in the thread (a toast would
                   be the second telling); pause records nothing, so it toasts. */
                thread.paused
                  ? actions.resume(sessionId).catch(() => {})
                  : actions.pause(sessionId).catch((err) => reportError(err, "Couldn't pause the turn"))
              }
              title={
                hold.byError
                  ? "Continue — change the model first if the same one will fail again"
                  : hold.paused
                    ? "Resume"
                    : "Pause at the next step"
              }
            >
              {thread.paused ? <Play className={KEY_MARK} /> : <Pause className={KEY_MARK} />}
            </Button>
          )}
          {thread.turnActive && (
            <Button
              variant="ghost"
              size={iconSize}
              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              /* Stop and Escape are the same gesture, so they answer the same
                 way: a message the user has not seen land comes back into the
                 box rather than staying parked in a queue nothing will drain.
                 Only into an empty one — see `ComposerHandle.isEmpty`. */
              onClick={() =>
                conversation
                  ? conversation.stop()
                  : actions
                      .stop(sessionId, {
                        ...(text.trim() === "" ? { onReclaim: applySuggestion } : {}),
                      })
                      .catch(() => {})
              }
              title="Stop"
              aria-label="Stop"
            >
              <Square className={KEY_MARK} />
            </Button>
          )}
          </div>
          )}
          {/* Always drawn, even on an empty box: the affordance you aim at
              stays in the same place before and after you type, rather than
              appearing the moment the first character lands. When there is
              nothing to send `canSend` is false and it wears the stock disabled
              look. The row's own size and gap, like every other key — its fill
              and the theme's key shape are what make it the one to aim at. */}
          {/* Always drawn in the same place. The key names what a press does —
              Send, Queue or Steer — once the panel has room for the word, so a
              message typed into a running turn never surprises its writer. */}
          <Button
            size={coarse ? "sm" : "xs"}
            className={cn(
              "composer-send rounded-key gap-1.5 px-2 transition-[transform,background-color,box-shadow] duration-150 motion-reduce:transition-none",
              coarse ? "min-w-8" : "min-w-6",
              canSend && "active:translate-y-px"
            )}
            onClick={() => void send()}
            disabled={!canSend}
            loading={gated}
            title={sendTitle}
            aria-label={sendTitle}
          >
            <span data-slot="send-verb" className="text-xs font-medium">{sendVerb}</span>
            {gated ? <Spinner className={KEY_MARK} /> : <ArrowUp className={KEY_MARK} strokeWidth={2.5} />}
          </Button>
          </div>
      </div>
      {/* Strip, below the card: the project and the thread's readings on the
          shelf's own surface, mirroring the strip above — tucked up behind the
          card when joined, a separate band when not. The same scope row either
          side of the card: a draft's project is still a choice, and it travels
          under the box with the readings exactly as a started thread's does. */}
      {readingsBelow && meta && (
        <div
          data-slot="composer-strip-below"
          data-labels={view.stripLabels || undefined}
          data-align={view.stripAlign}
          data-join={view.stripAttached ? "joined" : "separate"}
          aria-hidden={away || undefined}
          inert={away || undefined}
          className="mx-auto w-full min-w-0 bg-shelf text-xs text-muted-foreground"
        >
          <DraftScopeRow
            meta={meta}
            actions={actions}
            editable={draft}
            keys={routed || autoFocus}
            trailing={readings}
          />
        </div>
      )}
    </div>
  )
})
