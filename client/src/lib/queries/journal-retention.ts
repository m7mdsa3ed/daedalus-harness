/* How long a retired thread's journal is kept in the database
   (`server/src/journal-retention.ts`, feature `journalRetention`).

   A server setting, not a device pick: the sweep that applies it runs on the
   server, and two devices disagreeing about the window would be two answers to
   one question. `days` is the whole window — 0 drops a retired archive at the
   next sweep, a positive number keeps it that many days, and -1 turns the sweep
   off. `fallback` is the deployment's `sessionJournalRetentionDays` from
   data/config.json, which is what runs until somebody saves a value here. */
import { api, type ServerSettings } from "@/lib/settings"
import { useServer } from "@/lib/server-context"
import { journalRetentionKey } from "./keys"
import { useApiMutation, useApiQuery } from "./helpers"

/** The deployment's own default (`sessionJournalRetentionDays`), drawn until
    the server answers. */
const DEFAULT_DAYS = 30

export interface JournalRetention {
  days: number
  /** `sessionJournalRetentionDays` in data/config.json — the window in force
      when nothing has been saved here. Absent on a server that predates the
      setting. */
  fallback: number
}

export function useJournalRetention() {
  const settings = useServer()
  const query = useApiQuery<Partial<JournalRetention>>(journalRetentionKey(settings), "/api/settings/journal-retention", {
    staleTime: 30_000,
  })
  const days = typeof query.data?.days === "number" && Number.isInteger(query.data.days) ? query.data.days : DEFAULT_DAYS
  const fallback =
    typeof query.data?.fallback === "number" && Number.isInteger(query.data.fallback) ? query.data.fallback : days
  return { days, fallback, isPending: query.isPending, error: query.error }
}

/** Save the window. Invalidates the key rather than patching the cache: the
    server's answer is authoritative, and the same read is what the page draws. */
export function useSetJournalRetention() {
  const settings = useServer()
  return useApiMutation<{ days: number }, { days: number }>(
    [journalRetentionKey(settings)],
    (s: ServerSettings, input) =>
      api<{ days: number }>(s, "/api/settings/journal-retention", { method: "PUT", body: JSON.stringify(input) }),
  )
}
