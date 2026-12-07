/* The harness's `Actions` reach the vendored builder through context, so its
   deep components (the Assistant's thread) need no prop threaded through
   mawared's tree. Provided by the builder's entry. */
import * as React from "react"
import type { Actions } from "@/lib/actions"

const Ctx = React.createContext<Actions | null>(null)

export const ActionsProvider = Ctx.Provider

export function useActionsContext(): Actions {
  const actions = React.useContext(Ctx)
  if (!actions) throw new Error("The Signals builder was rendered without the harness actions")
  return actions
}
