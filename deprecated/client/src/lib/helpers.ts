/* ── AI helper conversations, client half ──
   A helper is the harness's own model loop (`server/src/helpers/`): the
   signal Assistant, the form builder, the commit draft. Each conversation is a
   row on the server, never a thread, so this side holds only the session id
   and lets `useChat` draw it.

   The transport sends the newest message and the turn's `data` — never the
   whole history, which the server already has — and resumes a turn still
   running after a reload (`GET .../stream`). */
import * as React from "react"
import { useChat } from "@ai-sdk/react"
import { DefaultChatTransport, type UIMessage } from "ai"
import { api, type ServerSettings } from "./settings"

export type HelperSession = {
  id: string
  helper: string
  scope: string
  signalId: string | null
  profileId: string
  model: string
  title: string
  activeRunId: string | null
  createdAt: number
  updatedAt: number
}

export async function openHelperSession(
  settings: ServerSettings,
  helper: string,
  body: { scope?: string; signalId?: string | null; profileId?: string | null; model?: string | null; title?: string; data?: Record<string, unknown> },
): Promise<HelperSession> {
  const { session } = await api<{ session: HelperSession }>(settings, `/api/helpers/${encodeURIComponent(helper)}/sessions`, {
    method: "POST",
    body: JSON.stringify(body),
  })
  return session
}

export async function readHelperSession(settings: ServerSettings, id: string): Promise<{ session: HelperSession; messages: UIMessage[] }> {
  return api(settings, `/api/helper-sessions/${encodeURIComponent(id)}`)
}

/** A conversation as the server lists it: the row plus its size and opening words. */
export type HelperSessionSummary = HelperSession & { messageCount: number; preview: string }

/** A scope's conversations, newest first (the server keeps 20). */
export async function listHelperSessions(settings: ServerSettings, helper: string, scope: string): Promise<HelperSessionSummary[]> {
  const { sessions } = await api<{ sessions: HelperSessionSummary[] }>(
    settings,
    `/api/helpers/${encodeURIComponent(helper)}/sessions?scope=${encodeURIComponent(scope)}`,
  )
  return sessions
}

export async function deleteHelperSession(settings: ServerSettings, id: string): Promise<void> {
  await api(settings, `/api/helper-sessions/${encodeURIComponent(id)}`, { method: "DELETE" })
}

/** Answer a tool call waiting for a person (a transient `data-approval` part). */
export async function answerHelperApproval(settings: ServerSettings, id: string, toolCallId: string, approve: boolean): Promise<void> {
  await api(settings, `/api/helper-sessions/${encodeURIComponent(id)}/approve`, {
    method: "POST",
    body: JSON.stringify({ toolCallId, approve }),
  })
}

/** The app's answer to a client call (a transient `data-client-call` part). */
export async function respondHelperToolCall(
  settings: ServerSettings,
  id: string,
  toolCallId: string,
  answer: { result: unknown } | { error: string },
): Promise<void> {
  await api(settings, `/api/helper-sessions/${encodeURIComponent(id)}/tool-result`, {
    method: "POST",
    body: JSON.stringify({ toolCallId, ...answer }),
  })
}

export async function cancelHelperTurn(settings: ServerSettings, id: string): Promise<void> {
  await api(settings, `/api/helper-sessions/${encodeURIComponent(id)}/cancel`, { method: "POST" })
}

/**
 * A helper conversation as a `useChat`. `data` is read when each message is
 * sent (a ref, not a dependency), so the builder's live draft is the one on
 * screen at send time. `initialMessages` and `resume` come from
 * `readHelperSession`.
 *
 * `sessionId` may be null for a conversation with no row yet: `ensureSession`
 * opens it on the first send, and the chat carries on in it — so a "new
 * conversation" nobody writes in never becomes a row.
 */
export function useHelperChat(opts: {
  server: ServerSettings
  sessionId: string | null
  ensureSession?: () => Promise<string>
  initialMessages: UIMessage[]
  resume: boolean
  data?: () => Record<string, unknown>
  onError?: (error: Error) => void
  /** Every data part as it arrives, transient ones included (they never reach
      `messages`): an approval request, for one. */
  onData?: (part: { type: string; id?: string; data: unknown }) => void
  /** Told once a fresh conversation has its row. */
  onSession?: (id: string) => void
}) {
  const { server } = opts
  const dataRef = React.useRef(opts.data)
  dataRef.current = opts.data
  const idRef = React.useRef(opts.sessionId)
  const ensureRef = React.useRef(opts.ensureSession)
  ensureRef.current = opts.ensureSession
  const onSessionRef = React.useRef(opts.onSession)
  onSessionRef.current = opts.onSession
  /* The chat's own id never changes for the life of this hook: a fresh
     conversation that gets its row mid-send keeps its messages on screen. */
  const [chatId] = React.useState(() => opts.sessionId ?? `helper-new-${Math.random().toString(36).slice(2)}`)
  const base = (id: string) => new URL(`/api/helper-sessions/${encodeURIComponent(id)}`, server.url).toString()
  const resolveId = React.useCallback(async (): Promise<string> => {
    if (idRef.current) return idRef.current
    const ensure = ensureRef.current
    if (!ensure) throw new Error("this conversation has no session")
    const id = await ensure()
    idRef.current = id
    onSessionRef.current?.(id)
    return id
  }, [])
  const transport = React.useMemo(
    () =>
      new DefaultChatTransport<UIMessage>({
        api: "/",
        headers: { authorization: `Bearer ${server.token}` },
        prepareSendMessagesRequest: async ({ messages }) => ({
          api: `${base(await resolveId())}/messages`,
          body: { message: messages[messages.length - 1], data: dataRef.current?.() ?? {} },
        }),
        prepareReconnectToStreamRequest: () => ({ api: `${base(idRef.current ?? "none")}/stream` }),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [server.url, server.token, resolveId],
  )
  const chat = useChat<UIMessage>({
    id: chatId,
    messages: opts.initialMessages,
    transport,
    resume: opts.resume && opts.sessionId !== null,
    onError: opts.onError,
    onData: opts.onData as never,
  })
  /* Stop on the server too: a closed stream does not end a helper turn (a
     reload resumes it), so the client's own stop is only half of it. */
  const stop = React.useCallback(() => {
    void chat.stop()
    const id = idRef.current
    if (id) void cancelHelperTurn(server, id).catch(() => {})
  }, [chat, server])
  /** The conversation's row id, once it has one. */
  const sessionId = React.useCallback(() => idRef.current, [])
  return { ...chat, stop, sessionId }
}
