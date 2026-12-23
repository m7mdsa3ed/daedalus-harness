/* ── The notification inbox (server-side) ──
   One inbox for anything the server decided a person should know about,
   polymorphic on `source` (server/src/notifications.ts): `thread` — a turn
   finished or failed, a permission, a question, linked by `sessionId` — and
   `signal` — a Notify step or an ask, linked by `ref` to its run — and
   `inbox` — an answer or a blocker an agent posted mid-turn. This module
   is the wire half; the cache is lib/queries/surfaces.ts (`useInbox`), which
   `/events`' `notifications` hint keeps current on every device. */

import type { NotificationRef } from "@daedalus/protocol"
import { api, type ServerSettings } from "./settings"

export type { NotificationRef }

export type ThreadNotificationKind = "permission" | "question" | "turn_finished" | "turn_failed"
export type NotificationKind = ThreadNotificationKind | "signal" | "report" | "inbox_answer" | "inbox_blocker"
export type NotificationSource = "thread" | "signal" | "report" | "inbox"
export type NotificationLevel = "info" | "warn" | "error"

export interface AppNotification {
  id: string
  kind: NotificationKind
  /** Absent from a server built before the inbox was polymorphic: a thread notice. */
  source?: NotificationSource
  level?: NotificationLevel | null
  /** A signal notice's own headline (its Notify title). */
  title?: string | null
  sessionId: string | null
  threadTitle: string | null
  body: string | null
  ref?: NotificationRef | null
  data?: unknown
  read: boolean
  createdAt: number
}

export interface InboxState {
  items: AppNotification[]
  unread: number
}

const query = (source?: NotificationSource) => (source ? `?source=${source}` : "")

export const fetchInbox = (settings: ServerSettings, signal?: AbortSignal, source?: NotificationSource) =>
  api<InboxState>(settings, `/api/notifications${query(source)}`, { signal })

/** Mark one notification (or all, when `id` is omitted — of `source` when
    given) read; the server's answer carries the bell's authoritative count. */
export const markRead = (settings: ServerSettings, id?: string, source?: NotificationSource) =>
  api<{ unread: number }>(settings, "/api/notifications/read", {
    method: "POST",
    body: JSON.stringify(id ? { ids: [id] } : source ? { source } : {}),
  })

/** Empty the inbox, or one source's slice of it (explicit user gesture). */
export const clearInbox = (settings: ServerSettings, source?: NotificationSource) =>
  api(settings, `/api/notifications${query(source)}`, { method: "DELETE" })
