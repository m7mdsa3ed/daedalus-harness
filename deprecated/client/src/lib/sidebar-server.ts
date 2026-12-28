/* ── Which server the sidebar shows ──
   With several servers connected the thread list can show all of them or one.
   A device-local reading like every other way of looking at the list (sort,
   filter, compact), and not a layout option only because its values are
   server ids, which no fixed choice list can validate. `"all"` is the
   default; an id that is not connected any more reads as `"all"` at the use
   site, so forgetting a server never strands the list on nothing. */
import { createLocalStore } from "./local-store"

const store = createLocalStore<string>(
  "daedalus.sidebar.server",
  (raw) => (typeof raw === "string" && raw ? raw : "all"),
  "all"
)

export const useSidebarServer = store.use
export const setSidebarServer = (next: string): void => store.set(next)
