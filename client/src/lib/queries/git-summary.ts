/* ── Branch and uncommitted lines, per thread ──
   One read for the whole sidebar (`GET /api/sessions/git-summary`); each row
   reads its own entry through `select`, which structural sharing keeps the same
   object until that entry changes — so a refresh re-renders only the rows that
   moved. `enabled` is the row's: a trashed thread has no checkout to ask about.

   A turn ending is when the agent's edits land, and the server's events socket
   says so (a `gitSummary` hint, lib/server-events). Edits made in the person's
   own editor send no event, so a poll stays — every minute with the socket
   open, every 20 seconds without it. */
import { useQuery } from "@tanstack/react-query"

import { api } from "@/lib/settings"
import { useServer } from "@/lib/server-context"
import { useServerEventsLive } from "@/lib/server-events"
import { gitSummaryKey } from "./keys"

const POLL_PUSHED_MS = 60_000
const POLL_MS = 20_000

export interface GitSummary {
  branch: string | null
  files: number
  additions: number
  deletions: number
}

export function useGitSummary(sessionId: string, enabled: boolean): GitSummary | undefined {
  const settings = useServer()
  const pushed = useServerEventsLive(settings)
  return useQuery({
    queryKey: gitSummaryKey(settings),
    queryFn: ({ signal }) => api<Record<string, GitSummary>>(settings, "/api/sessions/git-summary", { signal }),
    select: (all) => all[sessionId],
    enabled,
    staleTime: 10_000,
    refetchInterval: pushed ? POLL_PUSHED_MS : POLL_MS,
  }).data
}
