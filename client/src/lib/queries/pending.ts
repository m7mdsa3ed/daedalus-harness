/* ── What the agents are blocked on, across threads ──
   `GET /api/pending` is read straight off every live bridge's `pending` map on
   the server — never journaled, so there is no event to replay it from. The
   server's events socket (lib/server-events) pushes a `pending` hint whenever
   a question opens or closes on any thread, from any device, which is what
   keeps this fresh. Behind that: a refetch on focus (the client default), an
   invalidation whenever this device's own sockets see a question open or close
   — the count of cards across every thread in the store moving is exactly that
   moment — and, only for a server without the events socket or while it is
   down, a modest poll while a reader is mounted (the phone's nav badge, the
   inbox page).

   One read per connected server, merged — the inbox is the one place a
   question from any server must be answerable — and every item carries the
   server it came from, because the answer has to go back to that one. */
import * as React from "react"
import { useQueries, useQueryClient } from "@tanstack/react-query"

import type { PendingItem as WirePendingItem } from "@daedalus/protocol"
import { api, serverById, type ServerSettings } from "@/lib/settings"
import { useConnectedServers, useServer } from "@/lib/server-context"
import { useStoreSelect } from "@/lib/store"
import { useOpenEventServers } from "@/lib/server-events"
import { pendingKey } from "./keys"

/** A pending question, and the server whose agent is asking it. */
export type PendingItem = WirePendingItem & { serverId: string }

/** The fallback poll, for a server whose events socket is not open. */
const POLL_MS = 15_000

export function usePending() {
  const servers = useConnectedServers()
  const qc = useQueryClient()
  const pushed = useOpenEventServers()
  const results = useQueries({
    queries: servers.map((server) => ({
      queryKey: pendingKey(server),
      queryFn: ({ signal }: { signal: AbortSignal }) => api<WirePendingItem[]>(server, "/api/pending", { signal }),
      staleTime: 0,
      refetchInterval: pushed.has(server.id) ? (false as const) : POLL_MS,
    })),
  })
  /* A number, so the selector is stable between frames and a streamed token
     never re-renders the reader. */
  const openCards = useStoreSelect((state) => {
    let n = 0
    for (const id in state.threads) {
      const t = state.threads[id]
      n += t.permissions.length + t.elicitations.length
    }
    return n
  })
  const first = React.useRef(true)
  React.useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    for (const server of servers) void qc.invalidateQueries({ queryKey: pendingKey(server) })
  }, [openCards, qc, servers])

  const datas = results.map((result) => result.data)
  const data = React.useMemo(
    () =>
      servers.flatMap((server, i) =>
        (Array.isArray(datas[i]) ? (datas[i] as WirePendingItem[]) : []).map((item) => ({ ...item, serverId: server.id }))
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- each answer's identity is the dependency
    [servers, ...datas]
  )
  /* The primary's read is the one whose failure the page reports — the others
     are that server's offline state, not this list's. */
  const primary = results[0]
  return {
    data,
    error: primary?.error ?? null,
    isPending: primary?.isPending ?? false,
    refetch: () => Promise.all(results.map((result) => result.refetch())),
  }
}

/** Answer one permission with the option picked, on the server that asked. A
    409 is a slower answerer losing the race — the item is gone either way, so
    both outcomes invalidate. */
export function useAnswerPending() {
  const fallback = useServer()
  const qc = useQueryClient()
  const [state, setState] = React.useState<{ isPending: boolean; error: Error | null }>({
    isPending: false,
    error: null,
  })
  const mutate = React.useCallback(
    (input: { serverId: string; sessionId: string; requestId: string; optionId: string }) => {
      const server: ServerSettings = serverById(input.serverId) ?? fallback
      setState({ isPending: true, error: null })
      void api(
        server,
        `/api/sessions/${encodeURIComponent(input.sessionId)}/pending/${encodeURIComponent(input.requestId)}`,
        { method: "POST", body: JSON.stringify({ optionId: input.optionId }) }
      )
        .then(
          () => setState({ isPending: false, error: null }),
          (error: Error) => setState({ isPending: false, error })
        )
        .finally(() => void qc.invalidateQueries({ queryKey: pendingKey(server) }))
    },
    [fallback, qc]
  )
  return { ...state, mutate }
}
