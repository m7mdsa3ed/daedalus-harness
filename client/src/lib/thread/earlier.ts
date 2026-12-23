/* ── The page before ──
   A page of history goes through the very fold a replay does - the socket's
   switch, the callbacks, the reducer - into a store of its own that nobody
   watches. What comes out is put above the thread as it is (`joinEarlier`), so a
   page costs what is in it whatever the thread has grown to. */
import type { EarlierPage } from "@daedalus/protocol"

import { api, type ServerSettings } from "../settings"
import { emptyThread, initialState, reducer, type Action, type State, type ThreadState } from "../store"
import { ThreadSocket, type ReplayDocument } from "../thread-socket"
import { makeThreadCallbacks } from "./callbacks"
import { newFoldState, type CallbackHost } from "./fold-context"
import { IDLE_PHASE } from "./phase"

/** One request in that place, back to `through` when a turn was asked for. */
export function readEarlier(server: ServerSettings, id: string, before: number, through?: number): Promise<EarlierPage> {
  const params = new URLSearchParams({ before: String(before), ...(through !== undefined && { through: String(through) }) })
  return api<EarlierPage>(server, `/api/sessions/${id}/earlier?${params}`)
}

/** One bracket into a thread of its own, or onto a copy of `onto`. */
export function foldBracket(server: ServerSettings, id: string, doc: ReplayDocument, onto?: ThreadState): ThreadState {
  let state: State = onto ? { ...initialState, threads: { [id]: onto } } : initialState
  const nothing = () => {}
  const host: CallbackHost = {
    id,
    dispatch: (action: Action) => void (state = reducer(state, action)),
    getState: () => state,
    state: { ...newFoldState(), seamless: true },
    phaseNow: () => IDLE_PHASE,
    isCurrent: () => false,
    isDisposed: () => false,
    probe: () => undefined,
    apply: nothing,
    clearRecovery: nothing,
    scheduleReconnect: nothing,
    markReviving: nothing,
    holdForRestart: nothing,
    endRestartHold: nothing,
    forgetJournal: nothing,
    openFromStore: async () => {},
    detach: nothing,
    grown: nothing,
    titleOf: () => "",
  }
  const socket: ThreadSocket = new ThreadSocket(id, server, makeThreadCallbacks(host, () => socket))
  socket.play(doc)
  return state.threads[id] ?? emptyThread
}

export function foldEarlier(server: ServerSettings, id: string, before: number, page: EarlierPage): ThreadState {
  return foldBracket(server, id, {
    attached: {
      ev: "attached",
      from: page.from,
      to: before,
      resumed: false,
      archived: false,
      acpSessionId: null,
      window: { head: page.head, usage: null, durationMs: 0, toolDurationMs: 0 },
    },
    frames: page.frames,
    caughtUp: { ev: "caught_up", cursor: before, promptActive: false, queue: [] },
  })
}

/* ── Who is reading the past ──
   A view that is not at the end of its thread keeps every row of it. */
const reading = new Map<string, Set<symbol>>()

export function readPast(id: string): () => void {
  const view = Symbol(id)
  const views = reading.get(id) ?? new Set()
  reading.set(id, views.add(view))
  return () => {
    views.delete(view)
    if (views.size === 0 && reading.get(id) === views) reading.delete(id)
  }
}

export const pastIsRead = (id: string): boolean => reading.has(id)
