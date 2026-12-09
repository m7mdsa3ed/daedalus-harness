/* The builder's Assistant (mawared `AssistantPanel`, on harness helpers).
   A helper conversation scoped to the signal (`server/src/helpers/
   signal-copilot.ts`): the harness's own model loop, not an agent thread.
   Every message carries the live draft, so the copilot sees unsaved edits;
   each `propose_changes` call draws as a card whose Apply hands its ops to
   `onApply`, which puts them on the builder's undo history. Nothing is saved
   until the person saves. The conversation lives on the server and is
   remembered per signal on this device.

   It is drawn as a thread is: the messages are read into thread items
   (`lib/helper-transcript.ts`) and go through the transcript's own
   `buildRows` → `RowView`, under the reader's View options, beside the same
   status line, empty state and composer (`Composer` with a `conversation`).
   Only the proposal card is the Assistant's own. */
import * as React from "react"
import type { UIMessage } from "ai"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { CheckIcon, ChevronDownIcon, CircleAlertIcon, LinkIcon, MessagesSquareIcon, MinusIcon, PencilIcon, PlusIcon, RotateCcwIcon, ScanSearchIcon, SettingsIcon, SparklesIcon, Trash2Icon, TriangleAlertIcon, UnlinkIcon, XIcon } from "lucide-react"

import type { AttachmentDelivery } from "@/components/composer-attachments"
import { Composer, type ComposerConversation, type ComposerHandle } from "@/components/composer/composer"
import { useConfirm } from "@/components/confirm-dialog"
import { Notice } from "@/components/notice"
import { SuggestionGroup } from "@/components/suggestion-group"
import { RowView } from "@/components/thread-items/rows"
import { ScrollToEnd } from "@/components/thread-view/scroll-to-end"
import { ThreadStatus } from "@/components/thread-view/thread-status"
import { Entrance } from "@/components/thread-view/thread-view"
import { TurnFooter } from "@/components/thread-view/turn-footer"
import { withTurnSuggestions } from "@/components/thread-view/turn-footers"
import { ThreadWelcome } from "@/components/thread-view/welcome"
import { Button } from "@/components/ui/button"
import { MessageScroller, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport } from "@/components/ui/message-scroller"
import { Panel, PanelContent, PanelItem, PanelLabel, PanelTrigger } from "@/components/ui/panel"
import { Spinner } from "@/components/ui/spinner"
import { useFollowStream } from "@/hooks/use-follow-stream"
import { reportError } from "@/lib/errors"
import { createHelperClock, helperItems, toolText } from "@/lib/helper-transcript"
import { deleteHelperSession, listHelperSessions, openHelperSession, readHelperSession, useHelperChat, type HelperSessionSummary } from "@/lib/helpers"
import { KEYBOARD_CENTER_FLOW, KEYBOARD_LIFT } from "@/lib/keyboard-inset"
import { LayoutOptionsContext, useLayoutOptions } from "@/lib/layout-options"
import { OpenuiActionsContext } from "@/lib/openui/actions"
import { useServer } from "@/lib/server-context"
import { relativeAge } from "@/lib/settings"
import { emptyThread, type ThreadItem, type ThreadState, type ToolItem } from "@/lib/store"
import { SUGGEST_KINDS, type SuggestGroup } from "@/lib/suggestions"
import type { ThreadStatus as Status } from "@/lib/thread/status"
import { burstMs } from "@/lib/tool-batches"
import { ToolCardContext, type ToolCardRenderer } from "@/lib/tool-cards"
import { buildRows, rowTailId, streamingRowIds, type Row } from "@/lib/transcript-rows"
import { cn } from "@/lib/utils"
import { useActionsContext } from "./actions-context"
import { proposalOnCanvas } from "./workflow-edits"
import type { EditOp, WorkflowDefinition } from "./workflows-api"

export type ApplyResult = { changes: string[]; touched: string[] }

export type AssistantPanelProps = {
  workflowId: string
  workflowName: string
  definition: WorkflowDefinition
  settings: Record<string, unknown>
  onApply: (ops: EditOp[]) => Promise<ApplyResult>
  onFocusNodes: (ids: string[]) => void
  initialPrompt?: string | null
  onInitialPromptUsed?: () => void
}

const HELPER = "signal-copilot"
const PROPOSAL_TOOL = "propose_changes"
const sessionKey = (serverId: string, signalId: string) => `daedalus.signal-assistant.${serverId}.${signalId}`
/* Per signal, keyed inside by tool call id: survives switching conversations. */
const cardsKey = (signalId: string) => `daedalus.signal-assistant.cards.${signalId}`

type CardState = "applied" | "discarded"

function stored<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

const STARTERS = ["Explain what this signal does, step by step.", "Find problems in this signal and propose fixes.", "Add a retry with a 10 minute wait when a step fails."]

/* The empty state's starters, in the follow-up cards' own dress: a pick fills
   the composer, unsent, as every suggestion in a thread does. */
const PROMPTS_KIND = SUGGEST_KINDS.find((kind) => kind.id === "prompts")
const STARTER_GROUP: SuggestGroup | null = PROMPTS_KIND
  ? { kind: PROMPTS_KIND, rows: STARTERS.map((text) => ({ line: text, text, fill: text })) }
  : null

/* A helper takes words only, so nothing about delivery applies. */
const NO_DELIVERY: AttachmentDelivery = { caps: undefined, modalities: undefined, hasCatalog: false }
/* The closing blocks the copilot is asked for (`signal-copilot.ts` SYSTEM):
   no project, so no commands, files or asks. */
const HELPER_SUGGEST_KINDS: readonly string[] = ["prompts", "replies"]
const NO_COMMANDS = { definedCommands: new Map<string, string>() }
const EMPTY_ROWS: ReadonlySet<string> = new Set()

export function AssistantPanel(props: AssistantPanelProps) {
  const server = useServer()
  const key = sessionKey(server.id, props.workflowId)
  const scope = `signal:${props.workflowId}`
  /* The conversation on screen. `null` is a fresh one that has no row yet: it
     is opened on the server by its first message (`ensureSession`), so a
     "New conversation" nobody writes in leaves nothing behind in the list. */
  const [sessionId, setSessionId] = React.useState<string | null>(() => localStorage.getItem(key))
  const [loaded, setLoaded] = React.useState<{ id: string | null; messages: UIMessage[]; running: boolean } | null>(null)
  /* Bumped on every pick, so the chat remounts even when the id does not
     change — New from a fresh conversation that has just got its row. */
  const [mount, setMount] = React.useState(0)

  React.useEffect(() => {
    let cancelled = false
    if (!sessionId) {
      setLoaded({ id: null, messages: [], running: false })
      return
    }
    void (async () => {
      try {
        const { session, messages } = await readHelperSession(server, sessionId)
        if (!cancelled) setLoaded({ id: session.id, messages, running: session.activeRunId !== null })
      } catch {
        // Pruned, or the signal's conversations went with a delete: start over.
        if (cancelled) return
        localStorage.removeItem(key)
        setSessionId(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [sessionId, server, key, mount])

  const pick = React.useCallback(
    (id: string | null) => {
      if (id) localStorage.setItem(key, id)
      else localStorage.removeItem(key)
      setLoaded(null)
      setSessionId(id)
      setMount((n) => n + 1)
    },
    [key],
  )

  /* The first message of a fresh conversation opens its row, then the chat
     carries on in it without a remount. */
  const ensureSession = React.useCallback(async (): Promise<string> => {
    const session = await openHelperSession(server, HELPER, { scope, signalId: props.workflowId, title: props.workflowName })
    localStorage.setItem(key, session.id)
    return session.id
  }, [server, scope, props.workflowId, props.workflowName, key])

  if (!loaded || loaded.id !== sessionId)
    return (
      <div role="status" className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        <Spinner className="size-4" /> Opening the conversation…
      </div>
    )

  return (
    <AssistantChat
      key={`${loaded.id ?? "new"}:${mount}`}
      {...props}
      sessionId={loaded.id}
      scope={scope}
      initialMessages={loaded.messages}
      resume={loaded.running}
      ensureSession={ensureSession}
      onPick={pick}
    />
  )
}

type ProposalInput = { summary?: string; ops?: EditOp[] }
type ProposalOutput = { summary: string; changes: string[]; touched: string[]; errors: string[]; warnings: string[] }

/** One proposal in a turn's combined card. */
type ProposalPart = { id: string; summary: string; ops: EditOp[]; output: ProposalOutput | null }
/** A turn's proposals, combined. `parts` are the calls the server accepted
    (in order — each stacked on the last); `refused` the ones it rejected,
    which changed nothing. `settled` once every call answered and the turn is
    over, because a later proposal in a running turn would build on this one. */
type ProposalGroup = { key: string; lastId: string; parts: ProposalPart[]; refused: string[]; settled: boolean }

/** Every turn's proposal group, keyed by the id of the call it is drawn under. */
function groupProposals(items: readonly ThreadItem[], busy: boolean): Map<string, ProposalGroup> {
  const byLast = new Map<string, ProposalGroup>()
  let current: { calls: ToolItem[] } = { calls: [] }
  const turns: ToolItem[][] = [current.calls]
  for (const item of items) {
    if (item.kind === "user") {
      current = { calls: [] }
      turns.push(current.calls)
    } else if (item.kind === "tool" && item.name === PROPOSAL_TOOL) current.calls.push(item)
  }
  turns.forEach((calls, index) => {
    if (calls.length === 0) return
    const open = busy && index === turns.length - 1
    const parts: ProposalPart[] = []
    const refused: string[] = []
    for (const call of calls) {
      const input = (call.rawInput ?? {}) as ProposalInput
      if (call.status === "failed") {
        refused.push(toolText(call) ?? "The proposal did not apply")
        continue
      }
      parts.push({
        id: call.id,
        summary: input.summary ?? "Proposed changes",
        ops: input.ops ?? [],
        output: call.status === "completed" ? ((call.rawOutput as ProposalOutput | undefined) ?? null) : null,
      })
    }
    const last = calls[calls.length - 1]
    byLast.set(last.id, {
      key: calls[0].id,
      lastId: last.id,
      parts,
      refused,
      settled: !open && parts.every((part) => part.output !== null),
    })
  })
  return byLast
}

function AssistantChat({
  workflowName,
  definition,
  settings,
  onApply,
  onFocusNodes,
  initialPrompt,
  onInitialPromptUsed,
  workflowId,
  sessionId: openedId,
  scope,
  initialMessages,
  resume,
  ensureSession,
  onPick,
}: AssistantPanelProps & {
  sessionId: string | null
  scope: string
  initialMessages: UIMessage[]
  resume: boolean
  ensureSession: () => Promise<string>
  onPick: (id: string | null) => void
}) {
  const server = useServer()
  const actions = useActionsContext()
  const queryClient = useQueryClient()
  const [error, setError] = React.useState<string | null>(null)
  /* The row this conversation lives in: known from the start for an old one,
     minted by the first message for a fresh one. */
  const [sessionId, setSessionId] = React.useState<string | null>(openedId)
  const draftRef = React.useRef({ definition, settings })
  draftRef.current = { definition, settings }
  const chat = useHelperChat({
    server,
    sessionId: openedId,
    ensureSession,
    onSession: (id) => {
      setSessionId(id)
      void queryClient.invalidateQueries({ queryKey: conversationsKey(server.id, scope) })
    },
    initialMessages,
    resume,
    // Each message reads the draft as it is when sent, not when the panel opened.
    data: () => ({ draft: draftRef.current }),
    onError: (err) => setError(err.message),
  })
  const busy = chat.status === "submitted" || chat.status === "streaming"

  /* The composer's door: its words go to the helper, and its Stop stops it. */
  const sendRef = React.useRef(chat.sendMessage)
  sendRef.current = chat.sendMessage
  const stopRef = React.useRef(chat.stop)
  stopRef.current = chat.stop
  const conversation = React.useMemo<ComposerConversation>(
    () => ({
      send: (text) => {
        setError(null)
        void sendRef.current({ text })
      },
      stop: () => stopRef.current(),
    }),
    [],
  )

  const initialSent = React.useRef(false)
  React.useEffect(() => {
    if (!initialPrompt || initialSent.current) return
    initialSent.current = true
    onInitialPromptUsed?.()
    conversation.send(initialPrompt)
  }, [initialPrompt, onInitialPromptUsed, conversation])

  /* What became of each proposal, kept per signal on this device and keyed by
     its tool call id (unique across conversations), so an old conversation
     reopened still says which cards were applied. Here, not in the card, so it
     survives the transcript re-rendering while streaming. */
  const [cards, setCardsState] = React.useState<Record<string, CardState>>(() => stored(cardsKey(workflowId), {}))
  const setCard = React.useCallback(
    (id: string, state: CardState) =>
      setCardsState((s) => {
        const next = { ...s, [id]: state }
        try {
          localStorage.setItem(cardsKey(workflowId), JSON.stringify(next))
        } catch {
          // Storage unavailable: the card state lasts until the panel remounts.
        }
        return next
      }),
    [workflowId],
  )
  /* A conversation's turns move it to the top of the list. */
  React.useEffect(() => {
    if (!busy && sessionId) void queryClient.invalidateQueries({ queryKey: conversationsKey(server.id, scope) })
  }, [busy, sessionId, queryClient, server.id, scope])

  /* ── The transcript, as a thread draws it ── */
  /* Deferred for the reason ThreadView gives: a flipped switch re-renders
     every row, and the switch itself should not wait for that. */
  const options = React.useDeferredValue(useLayoutOptions())
  const follow = useFollowStream(options.autoScroll)
  const [clock] = React.useState(() => createHelperClock(initialMessages))
  const lastUser = [...chat.messages].reverse().find((m) => m.role === "user")
  const retryText = lastUser?.parts.find((part) => part.type === "text")?.text
  const items = React.useMemo(() => {
    const read = helperItems(chat.messages, { live: busy, clock, now: Date.now() }).filter(
      (item) => options.showConfigNotices || item.kind !== "notice",
    )
    /* A failed turn is the thread's own error row, at the foot, with Retry. */
    if (error) read.push({ kind: "error", id: "helper-error", title: "The assistant stopped", reason: error, retryText, local: true })
    return read
  }, [chat.messages, busy, clock, error, retryText, options.showConfigNotices])
  const rows = React.useMemo(
    () =>
      buildRows(
        items,
        options.groupTools,
        busy,
        options.groupShellCommands,
        !options.expandEdits,
        options.answersOnly,
        options.parallelGroups ? burstMs(options.batchBurst) : undefined,
      ),
    [items, busy, options.groupTools, options.groupShellCommands, options.expandEdits, options.answersOnly, options.parallelGroups, options.batchBurst],
  )
  const proposalGroups = React.useMemo(() => groupProposals(items, busy), [items, busy])
  const proposalGroupsRef = React.useRef(proposalGroups)
  proposalGroupsRef.current = proposalGroups
  /* ── Proposals, inline, one card per turn ──
     The server stacks a turn's proposals on one working copy
     (`signal-copilot.ts`), each building on the last, so they are one change:
     the turn's calls are combined into a single card drawn under the last of
     them (`lib/tool-cards`), whose Apply runs every op in order — exactly the
     draft the model built and validated. Keyed by the turn's first proposal,
     so the key holds while later ones stream in. */
  const renderCard = React.useCallback<ToolCardRenderer>(
    (item) => {
      const group = proposalGroupsRef.current.get(item.id)
      if (!group) return null
      const ops = group.parts.flatMap((part) => part.ops)
      const state = cards[group.key]
      return (
        <ProposalCard
          group={group}
          card={state}
          onCanvas={state === "applied" && ops.length > 0 ? proposalOnCanvas(definition, settings, ops) : false}
          onApply={async () => {
            const res = await onApply(ops)
            setCard(group.key, "applied")
            onFocusNodes(res.touched)
          }}
          onDiscard={() => setCard(group.key, "discarded")}
          onFocus={onFocusNodes}
        />
      )
    },
    // `proposalGroups` is read through its ref; listing it re-renders the rows when a group moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cards, definition, settings, onApply, onFocusNodes, setCard, proposalGroups],
  )

  /* Each finished turn's closing blocks (follow-ups, quick replies), keyed by
     the row its answer ends on — the thread's own reading (`withTurnSuggestions`). */
  const suggestionsAfter = React.useMemo(() => withTurnSuggestions(items, busy, HELPER_SUGGEST_KINDS, NO_COMMANDS), [items, busy])
  const streamingRows = React.useMemo(
    () => (busy ? streamingRowIds(rows, items[items.length - 1]?.id) : EMPTY_ROWS),
    [busy, rows, items],
  )

  /* Rows rise in only once the panel is up: the loaded history mounts whole. */
  const mounted = React.useRef(false)
  React.useEffect(() => {
    mounted.current = true
  }, [])

  /* The thread's working line: the turn's clock, and what it is doing. */
  const [turnSince, setTurnSince] = React.useState<number | null>(null)
  React.useEffect(() => setTurnSince(busy ? Date.now() : null), [busy])
  const status: Status | null = busy
    ? { kind: "working", tone: "progress", headline: chat.status === "submitted" ? "Thinking" : "Writing", ran: turnSince ? { since: turnSince, before: 0 } : undefined }
    : null

  /* The composer is just a box for words here; the thread state it reads is
     the one fact a helper has — whether a turn is running. */
  const thread = React.useMemo<ThreadState>(() => ({ ...emptyThread, turnActive: busy }), [busy])
  const composerApi = React.useRef<ComposerHandle>(null)
  const pickSuggestion = React.useCallback((text: string) => composerApi.current?.fill(text), [])
  const openuiActions = React.useMemo(() => ({ fill: pickSuggestion }), [pickSuggestion])

  const empty = chat.messages.length === 0 && !error
  const rootRef = React.useRef<HTMLDivElement>(null)
  const composerRef = React.useRef<HTMLDivElement>(null)
  /* The docked composer's height, published for the transcript's reserve and
     the scroll-to-end lift — the same reading ThreadView takes. */
  React.useLayoutEffect(() => {
    const root = rootRef.current
    const composer = composerRef.current
    if (!root || !composer || empty) {
      root?.style.removeProperty("--composer-dock-h")
      return
    }
    const publish = () => root.style.setProperty("--composer-dock-h", `${composer.offsetHeight}px`)
    publish()
    const observer = new ResizeObserver(publish)
    observer.observe(composer)
    return () => observer.disconnect()
  }, [empty])

  const drawRows = (rows: Row[], live: ReadonlySet<string>) =>
    rows.map((row) => (
      <MessageScrollerItem key={row.id} messageId={row.id} className="-mx-2 -my-1 px-2 py-1">
        <Entrance animate={mounted.current}>
          <RowView
            row={row}
            showTimestamps={options.showTimestamps}
            streaming={live.has(row.id)}
            /* Sent again as a new message, as a thread's Retry is: the store
               appends, so re-sending the same message id would duplicate it. */
            onRetry={row.kind === "error" && row.retryText ? () => conversation.send(row.retryText!) : undefined}
            onDismiss={row.kind === "error" ? () => setError(null) : undefined}
          />
        </Entrance>
        {/* No Fork & send: a helper conversation has no branch to send into. */}
        <TurnFooter suggestions={suggestionsAfter.get(rowTailId(row))?.groups} onPick={pickSuggestion} />
      </MessageScrollerItem>
    ))

  return (
    <OpenuiActionsContext.Provider value={openuiActions}>
      <MessageScrollerProvider autoScroll={options.autoScroll}>
        <div
          ref={rootRef}
          data-empty={empty || undefined}
          className="group/thread @container relative grid h-full min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)_auto_minmax(0,0fr)] bg-background text-foreground data-empty:grid-rows-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]"
        >
          <ConversationBar
            scope={scope}
            current={sessionId}
            busy={busy}
            fresh={empty}
            onPick={onPick}
          />
          <MessageScroller className="col-start-1 row-start-2 min-h-0 flex-1">
            <MessageScrollerViewport ref={follow.viewportRef} className={cn(!empty && "[scroll-padding-bottom:var(--composer-dock-h,14rem)]")}>
              <LayoutOptionsContext.Provider value={options}>
                <MessageScrollerContent
                  ref={follow.contentRef}
                  data-density={options.compactDensity ? "compact" : undefined}
                  data-wrap={options.codeWrap ? "on" : undefined}
                  data-motion={options.calmMotion ? "calm" : undefined}
                  className={cn(
                    "thread-transcript mx-auto w-full gap-0.5 px-4 py-4",
                    options.compactDensity && "gap-0 py-2",
                    options.wideTranscript ? "max-w-[82rem]" : "max-w-[var(--harness-chat-width)]",
                    !empty && "pb-[var(--composer-dock-h,13rem)]",
                  )}
                >
                  <ToolCardContext.Provider value={renderCard}>{drawRows(rows, streamingRows)}</ToolCardContext.Provider>
                  {status && (
                    <MessageScrollerItem messageId="status" className="-mx-3 px-3">
                      <div className="harness-item-in py-1">
                        <ThreadStatus status={status} sessionId={`helper:${sessionId ?? "new"}`} actions={actions} />
                      </div>
                    </MessageScrollerItem>
                  )}
                </MessageScrollerContent>
              </LayoutOptionsContext.Provider>
            </MessageScrollerViewport>
            {!empty && <ScrollToEnd pinned={follow.pinned} onClick={follow.follow} />}
          </MessageScroller>
          <div
            ref={composerRef}
            className={cn(
              "col-start-1 row-start-3 min-w-0",
              empty ? cn(KEYBOARD_CENTER_FLOW, "relative") : cn(KEYBOARD_LIFT, "pointer-events-none absolute inset-x-0 bottom-0 z-20"),
            )}
          >
            {empty && (
              <ThreadWelcome
                title={`Build ${workflowName} with AI`}
                body="Describe what should happen. Changes come back as proposals you apply to the canvas, then save."
              />
            )}
            <Composer
              ref={composerApi}
              /* Keyed on the conversation it opened as, so a fresh one gaining
                 its row mid-send does not swap the box's draft storage. */
              sessionId={`helper:${openedId ?? `${workflowId}:new`}`}
              actions={actions}
              thread={thread}
              delivery={NO_DELIVERY}
              conversation={conversation}
              placeholder="Describe a change or ask about this signal…"
              onSend={options.autoScroll ? follow.follow : undefined}
            />
          </div>
          <div className="col-start-1 row-start-4 min-w-0">
            {empty && STARTER_GROUP && (
              <div className="mx-auto w-full max-w-[var(--harness-composer-width)] px-4 pb-4">
                <SuggestionGroup group={STARTER_GROUP} onPick={pickSuggestion} />
              </div>
            )}
          </div>
        </div>
      </MessageScrollerProvider>
    </OpenuiActionsContext.Provider>
  )
}

/* ── A change line, read ──
   The server writes one sentence per change (`server/src/signals/edits.ts`):
   a verb, the step it is about (quoted name or id) and a detail. Read back
   into those three, the card draws it as a diff row — a mark in the gutter,
   the subject in bold, the detail muted — instead of a sentence per line. A
   line that does not parse is drawn whole, as an update. */
type ChangeKind = "add" | "update" | "remove" | "connect" | "disconnect" | "set"
type Change = { kind: ChangeKind; subject: string; detail?: string }

const unquote = (s: string) => s.replace(/^"(.*)"$/, "$1")

function parseChange(line: string): Change {
  const text = line.trim()
  let m: RegExpExecArray | null
  if ((m = /^Add (".*?") \((.+)\)$/.exec(text))) return { kind: "add", subject: unquote(m[1]), detail: m[2] }
  if ((m = /^Update (".*?")(?::\s*(.+))?$/.exec(text))) return { kind: "update", subject: unquote(m[1]), detail: m[2] }
  if ((m = /^Remove handler on (.+)$/.exec(text))) return { kind: "remove", subject: `Handler on ${m[1]}` }
  if ((m = /^Remove (".*?")(?: and (.+))?$/.exec(text))) return { kind: "remove", subject: unquote(m[1]), detail: m[2] }
  if ((m = /^Connect (.+?) -> (.+?)(?: \(was -> (.+)\))?$/.exec(text)))
    return { kind: "connect", subject: `${m[1]} → ${m[2]}`, detail: m[3] ? `was → ${m[3]}` : undefined }
  if ((m = /^Disconnect (.+?) -> (.+)$/.exec(text))) return { kind: "disconnect", subject: `${m[1]} → ${m[2]}` }
  if ((m = /^(Add|Replace) handler on (.+?): (.+)$/.exec(text)))
    return { kind: m[1] === "Add" ? "add" : "update", subject: `Handler on ${m[2]}`, detail: m[3] }
  if ((m = /^Set (triggers|interrupts): (.+)$/.exec(text))) return { kind: "set", subject: m[1][0].toUpperCase() + m[1].slice(1), detail: m[2] }
  if ((m = /^On failure: (.+)$/.exec(text))) return { kind: "set", subject: "On failure", detail: m[1] }
  if ((m = /^Options: (.+)$/.exec(text))) return { kind: "set", subject: "Options", detail: m[1] }
  if ((m = /^Replace settings \((.*)\)$/.exec(text))) return { kind: "set", subject: "Settings", detail: `replace (${m[1]})` }
  if ((m = /^Settings: (.+)$/.exec(text))) return { kind: "set", subject: "Settings", detail: m[1] }
  return { kind: "update", subject: text }
}

/** How each kind is drawn: its gutter glyph, its tone and the word a screen reader hears. */
const KIND: Record<ChangeKind, { icon: React.ComponentType<{ className?: string }>; mark: string; tone: string; word: string }> = {
  add: { icon: PlusIcon, mark: "bg-success/12 text-success", tone: "text-success", word: "Add" },
  update: { icon: PencilIcon, mark: "bg-warning/12 text-warning", tone: "text-warning", word: "Update" },
  remove: { icon: MinusIcon, mark: "bg-destructive/12 text-destructive", tone: "text-destructive", word: "Remove" },
  connect: { icon: LinkIcon, mark: "bg-primary/10 text-primary", tone: "text-primary", word: "Connect" },
  disconnect: { icon: UnlinkIcon, mark: "bg-muted text-muted-foreground", tone: "text-muted-foreground", word: "Disconnect" },
  set: { icon: SettingsIcon, mark: "bg-muted text-muted-foreground", tone: "text-muted-foreground", word: "Set" },
}
const TALLY_ORDER: ChangeKind[] = ["add", "update", "remove", "connect", "disconnect", "set"]
/* Rows shown before the rest fold behind "N more", so a big rebuild does not
   push the conversation off the panel. */
const FOLDED_CHANGES = 6

function ChangeRow({ change }: { change: Change }) {
  const kind = KIND[change.kind]
  const Icon = kind.icon
  const wire = change.kind === "connect" || change.kind === "disconnect"
  return (
    <li className="flex min-w-0 items-start gap-2 py-1">
      <span aria-hidden className={cn("mt-px flex size-5 shrink-0 items-center justify-center rounded-md", kind.mark)}>
        <Icon className="size-3" />
      </span>
      <span className="min-w-0 flex-1 leading-5 [overflow-wrap:anywhere]">
        <span className="sr-only">{kind.word}: </span>
        <span className={cn("font-medium text-foreground", wire && "font-mono text-xs", change.kind === "remove" && "line-through decoration-destructive/50")}>
          {change.subject}
        </span>
        {change.detail && <span className="text-muted-foreground"> · {change.detail}</span>}
      </span>
    </li>
  )
}

/** "+2 ~1 −1": what the whole card does, read at a glance before the rows. */
function ChangeTally({ changes }: { changes: Change[] }) {
  const counts = TALLY_ORDER.map((kind) => [kind, changes.filter((c) => c.kind === kind).length] as const).filter(([, n]) => n > 0)
  if (counts.length === 0) return null
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs tabular-nums">
      {counts.map(([kind, n]) => {
        const Icon = KIND[kind].icon
        return (
          <span key={kind} className={cn("inline-flex items-center gap-0.5", KIND[kind].tone)} title={`${n} ${KIND[kind].word.toLowerCase()}`}>
            <Icon aria-hidden className="size-3" />
            {n}
            <span className="sr-only"> {KIND[kind].word.toLowerCase()}</span>
          </span>
        )
      })}
    </span>
  )
}

/** The card's state, as a pill at the head's end. */
function ProposalStatus({ settled, card, onCanvas }: { settled: boolean; card: CardState | undefined; onCanvas: boolean }) {
  const pill = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium leading-4"
  if (!settled) return <span className={cn(pill, "harness-shimmer text-muted-foreground")}>Preparing</span>
  if (card === "applied" && onCanvas)
    return (
      <span className={cn(pill, "bg-success/12 text-success")}>
        <CheckIcon aria-hidden className="size-3" /> Applied
      </span>
    )
  if (card === "applied") return <span className={cn(pill, "bg-warning/12 text-warning")}>Not on canvas</span>
  if (card === "discarded") return <span className={cn(pill, "bg-muted text-muted-foreground")}>Discarded</span>
  return <span className={cn(pill, "bg-primary/10 text-primary")}>Ready to apply</span>
}

/** A turn's proposals as one card, on the transcript's own card ground. One
    proposal is a title over its diff rows; several stand on a numbered rail
    in the order they stack — the order Apply runs them in. The validation is
    the last proposal's: the result of the whole stack, which is what lands. */
function ProposalCard({
  group,
  card,
  onCanvas,
  onApply,
  onDiscard,
  onFocus,
}: {
  group: ProposalGroup
  card: CardState | undefined
  /** An applied proposal's changes are still in the draft (not undone or reverted). */
  onCanvas: boolean
  onApply: () => Promise<void>
  onDiscard: () => void
  onFocus: (ids: string[]) => void
}) {
  const [pending, setPending] = React.useState(false)
  const [applyError, setApplyError] = React.useState<string | null>(null)
  const [expanded, setExpanded] = React.useState(false)
  const { parts, refused, settled } = group
  const refusedNote =
    refused.length > 0 ? (
      <ul className="space-y-1 ps-1 text-xs text-muted-foreground">
        {refused.map((reason, i) => (
          <li key={i} className="flex items-start gap-1.5">
            <CircleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">Proposal refused: {reason}</span>
          </li>
        ))}
      </ul>
    ) : null
  // Every call refused: nothing to apply, only why (the model reads it and usually proposes again).
  if (parts.length === 0) return refusedNote

  const ops = parts.flatMap((part) => part.ops)
  const touched = [...new Set(parts.flatMap((part) => part.output?.touched ?? []))]
  const final = parts[parts.length - 1].output
  const combined = parts.length > 1
  const parsed = parts.map((part) => (part.output?.changes ?? []).map(parseChange))
  const all = parsed.flat()
  const canApply = settled && !pending && ops.length > 0
  /* Applied and still there is a state; applied and gone (undone, a version
     restored, an unsaved draft dropped) is a proposal to apply again. */
  const live = card === "applied" && onCanvas
  const errors = settled ? (final?.errors ?? []) : []
  const warnings = settled ? (final?.warnings ?? []) : []
  /* Folding counts rows across the whole card, so a long stack folds too. */
  let budget = expanded ? Infinity : FOLDED_CHANGES
  const hiddenCount = Math.max(0, all.length - FOLDED_CHANGES)
  const take = (rows: Change[]) => {
    const shown = rows.slice(0, Math.max(0, budget))
    budget -= shown.length
    return shown
  }
  const apply = async () => {
    setPending(true)
    setApplyError(null)
    try {
      await onApply()
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : String(err))
    } finally {
      setPending(false)
    }
  }
  const title = combined ? `${parts.length} proposals` : parts[0].summary

  return (
    <div className="space-y-1.5">
      <section
        aria-label={combined ? `${parts.length} proposals` : `Proposal: ${parts[0].summary}`}
        className={cn(
          "relative w-full min-w-0 overflow-hidden rounded-xl bg-card text-sm shadow-xs ring-1 ring-foreground/10 transition-[box-shadow,opacity] duration-200",
          live && "ring-success/35",
          card === "applied" && !onCanvas && "ring-warning/35",
          card === "discarded" && "opacity-70",
        )}
      >
        {/* The head: what it is, how big, and where it stands. */}
        <header className="flex items-start gap-2.5 px-3 pt-3 pb-2">
          <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <SparklesIcon className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="font-medium leading-snug text-pretty [overflow-wrap:anywhere]">{title}</p>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              {settled ? (
                <>
                  <ChangeTally changes={all} />
                  {combined && <span>applied together, in order</span>}
                </>
              ) : (
                <span>{combined ? `${parts.length} proposals so far` : "Working out the changes"}</span>
              )}
            </div>
          </div>
          <ProposalStatus settled={settled} card={card} onCanvas={onCanvas} />
        </header>

        {/* The rows. One proposal: its diff. Several: a numbered rail. */}
        <div className="px-3 pb-2">
          {combined ? (
            <ol className="relative space-y-2">
              {parts.map((part, index) => {
                const rows = take(parsed[index])
                const last = index === parts.length - 1
                return (
                  <li key={part.id} className="relative ps-7">
                    {/* The rail: a line from this step's number to the next. */}
                    {!last && <span aria-hidden className="absolute start-[0.6875rem] top-6 bottom-[-0.5rem] w-px bg-border" />}
                    <span
                      aria-hidden
                      className="absolute start-0 top-0.5 flex size-[1.375rem] items-center justify-center rounded-full bg-muted text-[0.6875rem] font-medium text-muted-foreground tabular-nums ring-4 ring-card"
                    >
                      {index + 1}
                    </span>
                    <p className="pt-0.5 leading-5 font-medium [overflow-wrap:anywhere]">{part.summary}</p>
                    {part.output ? (
                      rows.length > 0 && <ul className="mt-0.5">{rows.map((change, i) => <ChangeRow key={i} change={change} />)}</ul>
                    ) : (
                      <p className="harness-shimmer mt-0.5 text-xs text-muted-foreground">Preparing…</p>
                    )}
                  </li>
                )
              })}
            </ol>
          ) : parts[0].output ? (
            <ul>{take(parsed[0]).map((change, i) => <ChangeRow key={i} change={change} />)}</ul>
          ) : (
            <p className="harness-shimmer py-1 text-xs text-muted-foreground">Preparing changes…</p>
          )}
          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              className="mt-1 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              <ChevronDownIcon aria-hidden className={cn("size-3.5 transition-transform", expanded && "rotate-180")} />
              {expanded ? "Show fewer" : `Show ${hiddenCount} more change${hiddenCount === 1 ? "" : "s"}`}
            </button>
          )}
        </div>

        {/* What the result would leave wrong, from the server's validation. */}
        {errors.length + warnings.length > 0 && (
          <div className="mx-3 mb-2 space-y-1 rounded-lg bg-muted/50 px-2.5 py-2 text-xs">
            <p className="font-medium text-muted-foreground">
              {errors.length > 0 ? `${errors.length} issue${errors.length === 1 ? "" : "s"} after applying` : "Worth a look"}
            </p>
            <ul className="space-y-1">
              {errors.map((m, i) => (
                <li key={`e${i}`} className="flex items-start gap-1.5 text-destructive">
                  <CircleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{m}</span>
                </li>
              ))}
              {warnings.map((m, i) => (
                <li key={`w${i}`} className="flex items-start gap-1.5 text-warning">
                  <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{m}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {applyError ? <p role="alert" className="mx-3 mb-2 text-xs text-destructive">{applyError}</p> : null}

        {/* The actions. The primary one is always first and always the same
            width of thought: apply, apply again, or reapply. */}
        <footer className="flex flex-wrap items-center gap-1.5 border-t bg-muted/30 px-2 py-1.5">
          {live ? (
            <span className="px-1 text-xs text-muted-foreground">
              On the canvas, not saved yet<span className="hidden @sm:inline"> · ⌘Z to undo</span>
            </span>
          ) : card === "applied" || card === "discarded" ? (
            <Button
              size="xs"
              variant={card === "applied" ? "default" : "outline"}
              disabled={!canApply}
              onClick={() => void apply()}
              title={card === "applied" ? "These changes are no longer on the canvas; apply them again" : "Apply this after all"}
            >
              {pending ? <Spinner className="size-3" /> : <RotateCcwIcon />}
              {card === "applied" ? "Apply again" : "Reapply"}
            </Button>
          ) : (
            <>
              <Button size="xs" disabled={!canApply} onClick={() => void apply()} title={settled ? undefined : "Waiting for the turn to finish proposing"}>
                {pending ? <Spinner className="size-3" /> : <CheckIcon />}
                {combined ? `Apply all ${parts.length}` : "Apply"}
              </Button>
              <Button size="xs" variant="ghost" className="text-muted-foreground" disabled={!settled} onClick={onDiscard}>
                <XIcon /> Discard
              </Button>
            </>
          )}
          {touched.length > 0 && (
            <Button size="xs" variant="ghost" className="ms-auto text-muted-foreground" onClick={() => onFocus(touched)} aria-label="Show on canvas" title="Show on canvas">
              <ScanSearchIcon /> <span aria-hidden className="hidden @xs:inline">Show on canvas</span>
            </Button>
          )}
        </footer>
      </section>
      {refusedNote}
    </div>
  )
}

/** The query a signal's conversation list lives under. */
const conversationsKey = (serverId: string, scope: string) => ["helper-sessions", serverId, HELPER, scope] as const

/**
 * The Assistant's header: which conversation is on screen, the signal's past
 * conversations to pick up again (the server keeps the newest 20, each with
 * its whole transcript and its run still resumable), and New. A conversation
 * nobody has written in yet has no row (`ensureSession`), so it never lists.
 */
function ConversationBar({
  scope,
  current,
  busy,
  fresh,
  onPick,
}: {
  scope: string
  current: string | null
  busy: boolean
  /** The conversation on screen has nothing in it yet. */
  fresh: boolean
  onPick: (id: string | null) => void
}) {
  const server = useServer()
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const [open, setOpen] = React.useState(false)
  const key = conversationsKey(server.id, scope)
  const list = useQuery({
    queryKey: key,
    queryFn: () => listHelperSessions(server, HELPER, scope),
    staleTime: 30_000,
  })
  const sessions = (list.data ?? []).filter((session) => session.messageCount > 0)
  const shown = sessions.find((session) => session.id === current)
  const remove = async (session: HelperSessionSummary) => {
    const ok = await confirm({
      title: "Delete this conversation?",
      description: `"${session.preview || "Untitled conversation"}" and its proposals go. Changes already applied to the signal stay.`,
      confirmLabel: "Delete",
      destructive: true,
    })
    if (!ok) return
    try {
      await deleteHelperSession(server, session.id)
      if (session.id === current) onPick(null)
      await queryClient.invalidateQueries({ queryKey: key })
    } catch (err) {
      reportError(err, "Couldn't delete the conversation")
    }
  }
  const title = fresh ? "New conversation" : shown?.preview || "This conversation"
  return (
    <div className="row-start-1 flex min-h-10 min-w-0 items-center gap-1 border-b px-2">
      <Panel open={open} onOpenChange={setOpen}>
        <PanelTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="min-w-0 flex-1 justify-start gap-1.5 px-2 font-normal data-popup-open:bg-muted"
              aria-label={`Conversations, ${sessions.length} saved. Showing: ${title}`}
            />
          }
        >
          <MessagesSquareIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate text-start">{title}</span>
          {sessions.length > 0 && (
            <span className="shrink-0 rounded-md bg-muted px-1.5 text-xs leading-5 text-muted-foreground tabular-nums">{sessions.length}</span>
          )}
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        </PanelTrigger>
        <PanelContent align="start" className="w-[min(22rem,calc(100vw-2rem))] max-w-none">
          <PanelLabel>This signal's conversations</PanelLabel>
          {list.isPending ? (
            <div role="status" className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
              <Spinner className="size-4" /> Loading…
            </div>
          ) : list.isError ? (
            <div className="px-2 py-2">
              <Notice tone="error" action={<Button size="xs" variant="outline" onClick={() => void list.refetch()}>Retry</Button>}>
                {list.error.message}
              </Notice>
            </div>
          ) : sessions.length === 0 ? (
            <p className="px-2 py-3 text-sm text-muted-foreground">No conversations yet. The first message you send starts one.</p>
          ) : (
            <div className="max-h-[min(24rem,60vh)] overflow-y-auto">
              {sessions.map((session) => {
                const active = session.id === current
                return (
                  <div key={session.id} className="group/conv relative flex items-stretch">
                    <PanelItem
                      disabled={busy && !active}
                      aria-current={active || undefined}
                      onClick={() => {
                        if (!active) onPick(session.id)
                      }}
                      className="min-w-0 flex-1 items-start py-1.5 pe-9"
                    >
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className={cn("line-clamp-2 text-sm", active && "font-medium")}>{session.preview || "Untitled conversation"}</span>
                        <span className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                          {session.activeRunId && <span className="size-1.5 shrink-0 rounded-full bg-primary motion-safe:animate-pulse" aria-label="Running" />}
                          {session.messageCount} message{session.messageCount === 1 ? "" : "s"} · {relativeAge(session.updatedAt)}
                          {active && <span className="text-foreground"> · open</span>}
                        </span>
                      </span>
                    </PanelItem>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="absolute end-1.5 top-1.5 text-muted-foreground opacity-0 group-hover/conv:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 hover:text-destructive"
                      disabled={busy && active}
                      aria-label={`Delete "${session.preview || "Untitled conversation"}"`}
                      title="Delete conversation"
                      onClick={() => {
                        setOpen(false)
                        void remove(session)
                      }}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                )
              })}
            </div>
          )}
        </PanelContent>
      </Panel>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy || fresh}
        className="shrink-0 text-muted-foreground"
        onClick={() => onPick(null)}
        title="Start a new conversation"
      >
        <PlusIcon /> <span className="hidden @xs:inline">New</span>
      </Button>
    </div>
  )
}
