/* ── The server-wide events socket, this side ──
   One `/events` WebSocket per connected server (server/src/server-events.ts,
   `ServerEvent` in protocol.ts). It carries two things and nothing else:

   - **absolute per-thread status** (`hello`, `thread_status`, `thread_gone`),
     written into the reducer's `liveStatus` slice and read after a thread's own
     socket and before its row (lib/thread/statuses). Never a patch of
     `state.sessions`: a slow `refreshSessions` reply is older than the newest
     frame and must not undo it.
   - **refetch hints** (`invalidate`), routed to `queryClient.invalidateQueries`
     on the named key families and, for `sessions`, to one debounced
     `refreshSessions` per burst. The GET routes stay the owners of what they
     answer; a hint lost to a reconnect costs a late refresh, never a wrong one.

   Opened only where the server advertises `serverEvents` (`/api/meta`); an
   older server keeps every poll it had. While a socket is down its server's
   `liveStatus` map is dropped — a status nobody can prove any more is never
   drawn — and every poll that was gated off comes back (`useServerEventsLive`),
   so "no events" always degrades to exactly what a device did before.

   The socket is a subscriber, never a peer: the server holds it apart from
   every thread's peers, so a device with nothing open does not silence push. */
import * as React from "react"
import type { QueryClient } from "@tanstack/react-query"
import { useQueries, useQueryClient } from "@tanstack/react-query"

import type { InvalidateHint, ServerEvent } from "@daedalus/protocol"
import type { Action } from "@/lib/store"
import { useDispatch } from "@/lib/store"
import { layoutOptionsNow, useLayoutOptions } from "@/lib/layout-options"
import { useConnectedServers, useServer } from "@/lib/server-context"
import type { ServerSettings } from "@/lib/settings"
import { gitSummaryKey, notificationsKey, pendingKey, scope, signalsKey, tasksKey, threadInboxKey, workflowRunKey } from "@/lib/queries/keys"
import { appMetaQuery } from "@/lib/queries/surfaces"
import { retryWaiting } from "@/lib/thread/network-watch"

/** The socket's address — `/events` on the server, with the bearer token in
    the query like every other upgrade (`wsUrl`, `terminals.ts`). The desktop
    app also says it can host a project's browser (`browserHost=1`), so an
    agent opening the browser waits for its panel's claim instead of landing
    on the server's headless Chrome (feature `browserHostWait`; an older
    server ignores the parameter). Only while "Run the browser here" is on
    (`layout-options.ts`): off, this app makes no claim, and saying it could
    would have an agent wait for one that never comes. */
export function eventsUrl(settings: ServerSettings, browserHost = layoutOptionsNow().browserRunHere): string {
  const url = new URL("/events", settings.url)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  url.searchParams.set("token", settings.token)
  if (browserHost && typeof window !== "undefined" && window.desktop?.browser) url.searchParams.set("browserHost", "1")
  return url.toString()
}

/* ── Liveness ──
   The server pings at the frame level (`trackLiveness`), which proves this end
   alive to the server and tells this end nothing: a path that died without a
   close (a network switch, a NAT timeout, a sleep) reads open until TCP gives
   up, with every poll stood down behind it and `liveStatus` frozen on its last
   word. So this end sends a `ping` text frame, the server answers `pong`, and
   silence past the deadline is a lost socket — thread-socket.ts's cadence. */
const LIVENESS_PING_MS = 30_000
/** Two missed rounds, plus room for a slow timer — thread-socket.ts's deadline. */
const LIVENESS_SILENCE_MS = LIVENESS_PING_MS * 2 + 15_000
/** Reconnect backoff: doubling from one second, capped, never given up on —
    the socket is cheap and the polls stand in for it while it is down. */
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 30_000
/** One `refreshSessions` per burst of `sessions` hints. */
export const SESSIONS_DEBOUNCE_MS = 500

/* ── Which servers have a socket up ──
   A tiny external store, because the reader is a query option (the polls gate
   on it) and not the reducer: whether the socket is open is a fact about this
   device's transport, the one thing the status slice deliberately does not
   say. */
const openServers = new Set<string>()
const openListeners = new Set<() => void>()
let openVersion = 0

function setOpen(serverId: string, open: boolean): void {
  if (open === openServers.has(serverId)) return
  if (open) openServers.add(serverId)
  else openServers.delete(serverId)
  openVersion++
  for (const listener of [...openListeners]) listener()
}

const subscribeOpen = (listener: () => void) => {
  openListeners.add(listener)
  return () => {
    openListeners.delete(listener)
  }
}

/** Whether this server's events socket is open now — which is what lets a poll
    stand down. False on an old server, before the first `hello`, and from the
    moment the socket drops until it is back. */
export function useServerEventsLive(settings?: ServerSettings): boolean {
  const active = useServer()
  const id = (settings ?? active).id
  React.useSyncExternalStore(subscribeOpen, () => openVersion, () => openVersion)
  return openServers.has(id)
}

/** Every server with its events socket open, for a reader that spans them
    (`usePending` reads one per connected server). A fresh set per change, so
    it is a dependency a memo can hold. */
let openSnapshot: ReadonlySet<string> = new Set()
let snapshotVersion = -1
export function useOpenEventServers(): ReadonlySet<string> {
  return React.useSyncExternalStore(subscribeOpen, openSet, openSet)
}
function openSet(): ReadonlySet<string> {
  if (snapshotVersion !== openVersion) {
    openSnapshot = new Set(openServers)
    snapshotVersion = openVersion
  }
  return openSnapshot
}

/* ── What a frame does ──
   Pure apart from the callbacks it is handed, so the check script drives it
   without a socket, a store or a cache. */
export interface EventSinks {
  dispatch: (action: Action) => void
  /** Prefix-invalidate one query family. */
  invalidate: (queryKey: readonly unknown[]) => void
  /** A `sessions` hint: the caller debounces. */
  refreshSessions: () => void
}

export function applyServerEvent(server: ServerSettings, event: ServerEvent, sinks: EventSinks): void {
  switch (event.ev) {
    case "hello":
      sinks.dispatch({ type: "live-hello", serverId: server.id, statuses: event.statuses })
      return
    case "thread_status":
      sinks.dispatch({ type: "live-status", serverId: server.id, id: event.id, status: event.status })
      return
    case "thread_gone":
      sinks.dispatch({ type: "live-gone", serverId: server.id, id: event.id })
      return
    case "invalidate":
      for (const hint of event.hints) applyHint(server, hint, sinks)
      return
    case "pong":
      return
  }
}

function applyHint(server: ServerSettings, hint: InvalidateHint, sinks: EventSinks): void {
  switch (hint.key) {
    case "sessions":
      sinks.refreshSessions()
      return
    case "pending":
      sinks.invalidate(pendingKey(server))
      return
    case "gitSummary":
      sinks.invalidate(gitSummaryKey(server))
      return
    case "workflowRun":
      sinks.invalidate(workflowRunKey(server, hint.sessionId, hint.runId))
      return
    case "threadInbox":
      sinks.invalidate(threadInboxKey(server, hint.sessionId))
      return
    case "signals":
      sinks.invalidate(signalsKey(server))
      return
    case "notifications":
      /* The prefix: the bell's whole inbox and the Signals tab's slice of it. */
      sinks.invalidate(notificationsKey(server))
      return
    case "tasks":
      /* Every plan reading hangs off the `plan` prefix, beside the board's own
         `tasks`/`boards` keys. */
      sinks.invalidate(tasksKey(server))
      sinks.invalidate(scope(server).concat(["plan"]))
      return
  }
}

/** A trailing debounce: one call `ms` after the last request of a burst. */
export function debounced(fn: () => void, ms: number): { request: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    request: () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        fn()
      }, ms)
    },
    cancel: () => {
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}

/* ── One server's socket ── */
class EventsSocket {
  private ws: WebSocket | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private watchdog: ReturnType<typeof setInterval> | null = null
  /** When this socket last heard anything — a frame of any kind. */
  private lastSeenAt = 0
  private attempt = 0
  /** Set once a socket has been open, so a reopen is "the server is back". */
  private everOpen = false
  private closed = false
  private readonly settings: ServerSettings
  private readonly sinks: EventSinks
  private readonly sessions: ReturnType<typeof debounced>

  constructor(settings: ServerSettings, sinks: Omit<EventSinks, "refreshSessions">, refreshSessions: () => void) {
    this.settings = settings
    this.sessions = debounced(refreshSessions, SESSIONS_DEBOUNCE_MS)
    this.sinks = { ...sinks, refreshSessions: this.sessions.request }
  }

  start(): void {
    this.closed = false
    this.connect()
  }

  stop(): void {
    this.closed = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.stopWatchdog()
    this.sessions.cancel()
    const ws = this.ws
    this.ws = null
    ws?.close()
    this.lost()
  }

  private connect(): void {
    if (this.closed) return
    let ws: WebSocket
    try {
      ws = new WebSocket(eventsUrl(this.settings))
    } catch {
      this.schedule()
      return
    }
    this.ws = ws
    ws.addEventListener("message", (message) => {
      if (this.ws !== ws) return
      this.lastSeenAt = Date.now()
      let event: ServerEvent
      try {
        event = JSON.parse(String(message.data)) as ServerEvent
      } catch {
        return
      }
      if (event.ev === "hello") this.opened()
      applyServerEvent(this.settings, event, this.sinks)
    })
    ws.addEventListener("close", () => {
      if (this.ws !== ws) return
      this.ws = null
      this.stopWatchdog()
      this.lost()
      this.schedule()
    })
    // 'close' always follows an 'error' and carries the account; nothing to add.
    ws.addEventListener("error", () => {})
  }

  /** `hello` is what "open" means: before it there is no snapshot, and the
      polls must not stand down on a socket that has not said anything. */
  private opened(): void {
    const reopened = this.everOpen
    this.everOpen = true
    this.attempt = 0
    setOpen(this.settings.id, true)
    this.startWatchdog()
    /* A socket back after a drop is the server back after a restart, which is
       exactly what parks threads — the health poll's question, answered by a
       transport that was going to reconnect anyway. The poll stays for a
       server that cannot say so. A status frame may also have been lost in the
       gap, and the list is the one reading `hello` does not restate. */
    if (reopened) {
      retryWaiting()
      this.sessions.request()
    }
  }

  /** The socket is down: nothing it said can be proven any more. */
  private lost(): void {
    setOpen(this.settings.id, false)
    this.sinks.dispatch({ type: "live-drop", serverId: this.settings.id })
  }

  private schedule(): void {
    if (this.closed || this.retryTimer) return
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** this.attempt)
    this.attempt++
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.connect()
    }, delay)
  }

  private startWatchdog(): void {
    this.stopWatchdog()
    this.lastSeenAt = Date.now()
    this.watchdog = setInterval(() => {
      const ws = this.ws
      if (!ws) return
      /* Nothing heard for two rounds (a dead path, or a page that slept):
         reopen rather than trust a socket that may have died without a close.
         `close()` alone would wait on the peer that stopped answering, so the
         loss is said here and the late `close` is ignored (`this.ws !== ws`).
         The backoff starts from the top — this is not a failing server. */
      if (Date.now() - this.lastSeenAt > LIVENESS_SILENCE_MS) {
        this.ws = null
        this.stopWatchdog()
        ws.close()
        this.lost()
        this.attempt = 0
        this.connect()
        return
      }
      if (ws.readyState === WebSocket.OPEN) ws.send("ping")
    }, LIVENESS_PING_MS)
  }

  private stopWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog)
    this.watchdog = null
  }
}

/**
 * Keep one events socket per connected server that offers the feature.
 * Mounted once, beside the shell's other app-wide watchers (`ConnectedShell`).
 *
 * `refreshSessions` is the actions' own, called with the server whose list
 * moved — one call per burst, debounced per server.
 */
export function useServerEvents(refreshSessions: (server: ServerSettings) => Promise<unknown>): void {
  const servers = useConnectedServers()
  const dispatch = useDispatch()
  const queryClient = useQueryClient()
  const metas = useQueries({ queries: servers.map((server) => appMetaQuery(server)) })
  const offered = servers.filter((_server, i) => (metas[i]?.data?.features ?? []).includes("serverEvents"))
  /* The URL says whether this app hosts a browser, and the server reads it once
     per socket: a changed pick is a new socket, or the server keeps believing
     the old answer until the next drop. */
  const { browserRunHere } = useLayoutOptions()
  const key = offered.map((s) => `${s.id}|${s.url}|${s.token}`).join(",") + `|${browserRunHere}`

  const refresh = React.useRef(refreshSessions)
  refresh.current = refreshSessions

  React.useEffect(() => {
    const sockets = offered.map(
      (server) =>
        new EventsSocket(
          server,
          { dispatch, invalidate: invalidateWith(queryClient) },
          () => void refresh.current(server).catch(() => {})
        )
    )
    for (const socket of sockets) socket.start()
    return () => {
      for (const socket of sockets) socket.stop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key is the set of connections
  }, [key, dispatch, queryClient])
}

const invalidateWith = (queryClient: QueryClient) => (queryKey: readonly unknown[]) =>
  void queryClient.invalidateQueries({ queryKey })
