/* The store, read once a second instead of once a token: `state.threads` is
   replaced on every streamed chunk of every thread, and a graph rebuilt that
   often redraws nothing anyone can see change. Paused while the page is
   hidden.

   The session list is re-read once on mount. After that a thread with no socket
   moves through the server's events socket (`liveStatus`, and a `sessions`
   hint for the list itself — lib/server-events), which the 1s redraw picks up.
   Only while some connected server's events socket is not open is the list
   re-read every 10s, as it always was. */
import * as React from "react"

import type { Actions } from "@/lib/actions"
import { captureError, type InlineError } from "@/lib/errors"
import { useConnectedServers } from "@/lib/server-context"
import { useOpenEventServers } from "@/lib/server-events"
import { useStoreHandle, type State } from "@/lib/store"

const TICK_MS = 1000
const REFRESH_MS = 10_000

export function useGraphSnapshot(actions: Actions): { state: State; error: InlineError | null; retry: () => void } {
  const handle = useStoreHandle()
  const [state, setState] = React.useState(() => handle.getState())
  const [error, setError] = React.useState<InlineError | null>(null)
  const servers = useConnectedServers()
  const pushed = useOpenEventServers()
  const allPushed = servers.every((server) => pushed.has(server.id))
  const poll = React.useRef(!allPushed)
  poll.current = !allPushed

  const refresh = React.useCallback(() => {
    actions.refreshSessions().then(
      () => setError(null),
      (err: unknown) => setError(captureError(err, "Couldn't refresh the thread list"))
    )
  }, [actions])

  React.useEffect(() => {
    refresh()
    let last = Date.now()
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return
      setState(handle.getState())
      if (poll.current && Date.now() - last >= REFRESH_MS) {
        last = Date.now()
        refresh()
      }
    }, TICK_MS)
    return () => clearInterval(timer)
  }, [handle, refresh])

  return { state, error, retry: refresh }
}
