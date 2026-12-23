/* ── A route that stands still ──
   React Router's `useNavigate` reads the location, so every component that can
   navigate renders on every navigation. Focusing a tab writes the URL
   (`followActive`, workspace/dock.tsx) and the dock keeps every opened thread
   mounted, so a tab switch rendered every composer, transcript and picker of
   every open thread, and cost more the more tabs were open.

   Under this, a thread hears only the locations that are its own. The rest are
   another thread's, and what a thread asks the route is whether it is the one
   named; whether it is also the one in front is the dock's to say
   (`useIsFrontPanel`), so holding on to the last one of its own is not a claim
   to the keyboard. Paths inside it have to be absolute, which every door in
   `lib/router` is. */
import * as React from "react"
import { UNSAFE_LocationContext as LocationContext } from "react-router"

import { currentThreadId } from "@/lib/router"

export function StillLocation({ sessionId, children }: { sessionId: string; children: React.ReactNode }) {
  const live = React.useContext(LocationContext)
  const held = React.useRef(live)
  if (currentThreadId(live.location.pathname, live.location.search) === sessionId) held.current = live
  return <LocationContext.Provider value={held.current}>{children}</LocationContext.Provider>
}
