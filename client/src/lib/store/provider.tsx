/* eslint-disable react-refresh/only-export-components */
import * as React from "react"
import type { SessionMeta } from "../settings"
import { reducer, type Action } from "./reducer"
import { emptyThread, type State, type ThreadState } from "./thread"

export const initialState: State = {
  sessions: [],
  sessionWindow: { ids: [], total: 0 },
  sessionWindows: {},
  servers: {},
  threads: {},
  liveStatus: {},
}

// ---- context ----

/**
 * The store is an external store now, not a state context, and **the reducer
 * lives in here** rather than in `App`.
 *
 * Both halves of that are load-bearing, and neither works without the other.
 *
 * *Why not a state context.* A context consumer is re-rendered on every
 * provider commit whatever it went on to read, so `StateContext` could never
 * say "only this thread" — and the dock keeps every opened transcript
 * mounted, so one streamed token in a background thread re-rendered every
 * open transcript and re-ran each one's derivations. `useSyncExternalStore`
 * moves the comparison to the value the consumer actually named:
 * `useStoreSelect` publishes a snapshot and React's own `Object.is` decides
 * whether that consumer renders. The reducer already keeps the identities
 * that makes true — `withThread` replaces exactly one thread's object, and
 * every case that edits `sessions` maps untouched rows through — so a token
 * in thread A leaves thread B's snapshot referentially equal, and B does not
 * render at all.
 *
 * *Why the reducer moved.* It was `useReducer` in `App`, which meant every
 * dispatch re-rendered `App` and so recreated the element for the entire
 * tree — subscriptions cannot help a subtree React has already decided to
 * re-render. Owning the reducer here makes `children` a prop this component
 * does not touch, so on a dispatch React sees the same element reference and
 * bails out of the subtree; only `DispatchContext` consumers (a stable value,
 * so never) and the selectors that actually changed are woken.
 *
 * The ref is written in a layout effect and never during render: a render
 * pass can be thrown away, and a snapshot published from one would let a
 * subscriber read state that never committed. Layout rather than passive so
 * subscribers render before paint.
 */
export const DispatchContext = React.createContext<React.Dispatch<Action>>(() => {})

export interface StoreHandle {
  getState: () => State
  subscribe: (listener: () => void) => () => void
}

const StoreHandleContext = React.createContext<StoreHandle | null>(null)

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const [state, dispatch] = React.useReducer(reducer, initialState)
  const stateRef = React.useRef(state)
  const listeners = React.useRef(new Set<() => void>())
  const handle = React.useMemo<StoreHandle>(
    () => ({
      getState: () => stateRef.current,
      subscribe: (listener) => {
        listeners.current.add(listener)
        return () => listeners.current.delete(listener)
      },
    }),
    []
  )
  React.useLayoutEffect(() => {
    stateRef.current = state
    /* Copied before the walk: a listener that unsubscribes as it runs (a
       consumer unmounting on the state it was just told about) would
       otherwise mutate the set being iterated. */
    for (const listener of [...listeners.current]) listener()
  }, [state])
  return (
    <DispatchContext.Provider value={dispatch}>
      <StoreHandleContext.Provider value={handle}>{children}</StoreHandleContext.Provider>
    </DispatchContext.Provider>
  )
}

/** The handle itself, for a consumer that reads state without watching it —
    `useActions` is the one: every read there is out of an event handler, long
    after the render that would have subscribed. */
export function useStoreHandle(): StoreHandle {
  const handle = React.useContext(StoreHandleContext)
  if (!handle) throw new Error("useStoreHandle outside StoreProvider")
  return handle
}

/**
 * Subscribe to one reading of the state. The selector MUST return something
 * the state itself holds (a slice, a thread, a row) — a selector that builds
 * a fresh object returns a new identity per notify and re-renders on every
 * dispatch, which is exactly the wide hook this exists to replace.
 */
export function useStoreSelect<T>(selector: (state: State) => T): T {
  const handle = useStoreHandle()
  const ref = React.useRef(selector)
  ref.current = selector
  const getSnapshot = React.useCallback(() => ref.current(handle.getState()), [handle])
  return React.useSyncExternalStore(handle.subscribe, getSnapshot)
}

/**
 * True under a chat panel that is mounted but not on screen (another tab of
 * its group is in front). `useThread` holds its last snapshot there: the dock
 * keeps every opened thread mounted, and a hidden transcript re-rendering and
 * re-deriving its rows on every token of its own stream is work nobody can
 * see — with several threads running in background tabs it was most of the
 * main thread. Showing the panel flips this back, and the one render that
 * follows reads the thread as it is now.
 */
export const StoreFrozenContext = React.createContext(false)

/** This thread's state and nothing else: re-renders exactly when the reducer
    replaces this thread's object. The one hook every transcript-path consumer
    should be on — the dock keeps every opened transcript mounted, and this is
    what keeps a streamed token in thread A from re-rendering thread B.
    Frozen under `StoreFrozenContext`, which is what keeps it from
    re-rendering a hidden thread A too. */
export function useThread(sessionId: string): ThreadState {
  const frozen = React.useContext(StoreFrozenContext)
  const held = React.useRef<{ id: string; thread: ThreadState } | null>(null)
  return useStoreSelect((state) => {
    /* Idempotent while frozen (the same held object every call) and the live
       value otherwise, so the store's `Object.is` stops every notify a
       hidden panel would otherwise render. */
    if (frozen && held.current?.id === sessionId) return held.current.thread
    const thread = state.threads[sessionId] ?? emptyThread
    held.current = { id: sessionId, thread }
    return thread
  })
}

/**
 * One reading of this thread, re-rendering only when the reading changes —
 * for a consumer that draws a few fields, or something derived from the items,
 * where `useThread` would wake it on every streamed chunk.
 *
 * `read` runs only when this thread's object was replaced (another thread's
 * chunk costs one identity check), and its answer is kept while `same` says it
 * is unchanged. `read` and `same` must be pure over their arguments — a
 * module-level function, not a closure over render state — because a cached
 * answer is not re-read when they change. Frozen under `StoreFrozenContext`,
 * like `useThread`.
 */
/** `useThreadSelect`'s comparator for a small derived reading (a checklist,
    a list of workers): equal when it would serialise the same. */
export function sameJson(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

export function useThreadSelect<T>(
  sessionId: string,
  read: (thread: ThreadState) => T,
  same: (a: T, b: T) => boolean = Object.is
): T {
  const frozen = React.useContext(StoreFrozenContext)
  const held = React.useRef<{ id: string; thread: ThreadState; value: T } | null>(null)
  const fns = React.useRef({ read, same })
  fns.current = { read, same }
  return useStoreSelect((state) => {
    const last = held.current?.id === sessionId ? held.current : null
    if (frozen && last) return last.value
    const thread = state.threads[sessionId] ?? emptyThread
    if (last && last.thread === thread) return last.value
    const next = fns.current.read(thread)
    const value = last && fns.current.same(last.value, next) ? last.value : next
    held.current = { id: sessionId, thread, value }
    return value
  })
}

/** One session's row. Stable across other sessions' changes: every reducer
    case that edits the list maps `s.id === id ? {…s} : s`, so an untouched
    row keeps its identity and only a full list refresh replaces them all. */
export function useSessionMeta(sessionId: string): SessionMeta | undefined {
  return useStoreSelect((state) => state.sessions.find((s) => s.id === sessionId))
}

/** Stable for the life of the reducer, so a consumer that reads only this
    never re-renders on state. */
export function useDispatch(): React.Dispatch<Action> {
  return React.useContext(DispatchContext)
}
