/* A thread's inbox as the server keeps it (`GET /api/sessions/:id/inbox`, feature
   `threadInbox`): what its agent posted while it worked and what the reader asked.
   The `threadInbox` hint on `/events` keeps it current. */
import { threadInboxKey } from "./keys"
import { useApiMutation, useApiQuery } from "./helpers"
import { useFeature } from "./surfaces"
import { useServer } from "@/lib/server-context"
import { api } from "@/lib/settings"

export interface ThreadInboxEntry {
  id: string
  kind: "decision" | "finding" | "milestone" | "blocker" | "answer" | "question"
  text: string
  replyTo: string | null
  author: string | null
  createdAt: number
}

export interface ThreadInboxState {
  items: ThreadInboxEntry[]
  /** The thread's agent has the inbox server, so a question would reach it. */
  canAsk: boolean
}

/** Off for a draft and for a subagent, which have no inbox (404 and 409). */
export function useThreadInbox(sessionId: string, enabled: boolean): ThreadInboxState | undefined {
  const settings = useServer()
  const offered = useFeature("threadInbox")
  return useApiQuery<ThreadInboxState>(threadInboxKey(settings, sessionId), `/api/sessions/${sessionId}/inbox`, {
    enabled: enabled && offered,
    staleTime: 5_000,
    retry: false,
  }).data
}

export function useAskThread(sessionId: string) {
  const settings = useServer()
  return useApiMutation<string, { entry: ThreadInboxEntry }>([threadInboxKey(settings, sessionId)], (s, text) =>
    api(s, `/api/sessions/${sessionId}/inbox`, { method: "POST", body: JSON.stringify({ kind: "question", text }) })
  )
}
