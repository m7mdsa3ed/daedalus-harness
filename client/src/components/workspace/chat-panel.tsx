import * as React from "react"
import type { IDockviewPanelProps } from "dockview-react"

import { ErrorBoundary } from "@/components/error-boundary"
import { ThreadSkeleton } from "@/components/thread-view/skeleton"
import { ChatPanelFrontContext } from "@/components/workspace/dock-context"
import { ThreadDock } from "@/components/workspace/thread-dock"
import type { Actions } from "@/lib/actions"
import { emptyThread, StoreFrozenContext, useSessionMeta, useStoreSelect } from "@/lib/store"
import { markFor } from "@/lib/thread/phase"
import type { ThreadActivity } from "@/lib/thread/state"
import { backgroundRunning } from "@/lib/thread/statuses"
import { cn } from "@/lib/utils"
import { usePublishPanelStatus, type PanelStatus } from "@/lib/workspace/panel-status"
import { useThreadConnection } from "@/lib/thread/use-thread-connection"
import { ThreadLinksProvider } from "@/lib/workspace/thread-links"
import { useThreadLinksFor } from "@/lib/workspace/use-thread-links"
import { ThreadServerProvider } from "@/lib/server-context"
import { StillLocation } from "@/lib/still-location"

/* What the tab says about a thread nobody is looking at.

   Every reading that is not `idle` gets one; the tone is what decides how loud
   it is drawn (`components/workspace/panel-status-dot`). `connecting` is the
   one deliberate absence: opening a thread is not news about it, and a mark
   that appears on every reattach is a mark nobody reads.

   This used to be a glyph prefixed onto the panel's own title, back when the
   title was the only channel a tab had. The label here is the whole sentence,
   because a status is now data and the tab has somewhere to put it. */
const TAB_STATUS: Record<ThreadActivity, PanelStatus | null> = {
  waiting: { tone: "attention", label: "Waiting on you" },
  failed: { tone: "warn", label: "The last turn failed" },
  running: { tone: "running", label: "Working" },
  reconnecting: { tone: "warn", label: "Reconnecting" },
  offline: { tone: "warn", label: "Offline" },
  stopped: { tone: "warn", label: "Stopped" },
  gone: { tone: "warn", label: "Deleted" },
  connecting: null,
  idle: null,
}

/** A thread, and the one panel kind that holds an ACP connection open. Every
    other panel observes the store; this is where `useThreadConnection` is
    called, which is why two panels for one session must never exist (see
    `panelId`). */
export function ChatPanel({
  actions,
  api,
  params,
}: IDockviewPanelProps<{ sessionId: string }> & { actions: Actions }) {
  /* This panel is mounted for every opened thread at once, so it reads its own
     session and its own thread and nothing wider — the tab marker below must
     not be recomputed because some other panel's turn streamed a token. An
     absent thread reads as `emptyThread`, which the marker already spells as
     no marker. */
  const meta = useSessionMeta(params.sessionId)

  /* Hold the thread open for as long as this panel is mounted. Keyed on the id
     and on what can actually change the open decision — never on the row object,
     which `refreshSessions` replaces on every poll: that made a list refresh
     re-fire an open for every mounted transcript, and an open landing inside
     another open is two peers on one session. The connection records its own
     failures in the thread, which is the panel the user is already staring at. */
  useThreadConnection(params.sessionId)

  /* Tab status. A dock keeps every transcript mounted, so the tab strip is the
     only place a thread you are not looking at can say anything — and "waiting
     on you" is the one worth interrupting for, which is why it outranks
     "running" rather than being merged into it. */
  /* The word, not the thread: this panel stays subscribed while hidden (the
     tab is how a hidden thread speaks), and the thread object moves on every
     token while the word moves a few times a turn. */
  const failed = !!meta?.lastTurnError
  const activity = useStoreSelect((state) => {
    const thread = state.threads[params.sessionId] ?? emptyThread
    return markFor(
      thread.phase,
      thread.turnActive,
      thread.permissions.length > 0 || thread.elicitations.length > 0,
      failed,
      thread.phase.kind === "live" && (thread.background || backgroundRunning(thread.items))
    )
  })
  const status = TAB_STATUS[activity]
  usePublishPanelStatus(api.id, status)

  /* Only ever *forward*: a session this client has not heard of yet is not a
     reason to rename its tab. The dock restores titles from its own layout
     (dockview serializes them) before the session list has loaded, so writing
     the placeholder unconditionally renamed every restored tab to "Thread" and
     only repaired it if the list arrived — a slow or failed bootstrap left the
     placeholder on screen for good. */
  React.useEffect(() => {
    if (meta?.title) api.setTitle(meta.title)
  }, [api, meta?.title])

  /* What makes a path or a source in a tool call clickable — shared with every
     other surface that renders a transcript (see lib/workspace/use-thread-links). */
  const links = useThreadLinksFor(params.sessionId)

  /* Hidden outright while this tab is not the one in front. Dockview hides an
     inactive panel with `visibility`, and the thread dock's own `always`
     overlays escape it — every thread drew over the others, so only the last
     one mounted showed. `display: none` has no inheritance to escape. */
  const visible = React.useSyncExternalStore(
    /* The store's own way in, which no transition holds back: a tab is closed in
       one (`dock.tsx`), and the thread it uncovers is on screen at once. */
    React.useCallback(
      (onChange: () => void) => {
        const sub = api.onDidVisibilityChange(onChange)
        return () => sub.dispose()
      },
      [api]
    ),
    () => api.isVisible,
    () => false
  )

  /* A thread coming back catches up with what it missed, and that is a render of
     its whole view: after the frame that shows it, never in front of it. Until
     then it is drawn as it was left. */
  const frozen = React.useDeferredValue(!visible)

  /* In front = the active tab of the active group. Several tabs can show one
     thread, so the route cannot tell them apart; dockview's own state can. */
  const inFront = React.useSyncExternalStore(
    React.useCallback(
      (onChange: () => void) => {
        const subs = [api.onDidActiveChange(onChange), api.onDidActiveGroupChange(onChange)]
        return () => subs.forEach((sub) => sub.dispose())
      },
      [api]
    ),
    () => api.isActive && api.isGroupActive,
    () => false
  )
  /* Who is told is the composer and what hangs off it: after the frame, as above. */
  const front = React.useDeferredValue(inFront)

  /* No row yet: the session list has not landed, so there is nothing to
     connect to and `ThreadView` cannot mount (every read below it is keyed by
     the row). That is the longest blank this panel ever shows — a cold boot
     waiting on the server — so it is the one that gets the stand-in. Once the
     row arrives the transcript's own gate takes over (`skeletonShown`). */
  if (!meta) return <ThreadSkeleton className="h-full" />

  return (
    /* Kept mounted and hidden with `display: none`, never unmounted. Dockview
       hides an inactive panel with `visibility`, which the thread dock's own
       `always` overlays escape — every thread drew over the others. `display:
       none` cannot be escaped, and it is what lets a Preview's file and a
       shell come back to what they were: unmounting this on every tab switch
       threw them away and rebuilt them on the way back, so scroll and state
       went. */
    <div className={cn("flex h-full min-h-0 flex-col", !visible && "hidden")}>
      <ErrorBoundary name="this thread" resetKeys={[meta.id]}>
        <ThreadLinksProvider value={links}>
          {/* The tab is a dock of the thread's own panels (`thread-dock.tsx`) —
              on a phone too, where it stacks them as tabs. */}
          <ChatPanelFrontContext.Provider value={front}>
            {/* Hidden, the thread's own views hold their last snapshot
                (`StoreFrozenContext`); the tab status above stays live. */}
            <StoreFrozenContext.Provider value={frozen}>
              {/* Everything under a thread asks the server that holds it. */}
              <ThreadServerProvider sessionId={meta.id}>
                <StillLocation sessionId={meta.id}>
                  <ThreadDock key={meta.id} sessionId={meta.id} actions={actions} />
                </StillLocation>
              </ThreadServerProvider>
            </StoreFrozenContext.Provider>
          </ChatPanelFrontContext.Provider>
        </ThreadLinksProvider>
      </ErrorBoundary>
    </div>
  )
}
