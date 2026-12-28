/* The mawared workflow builder, vendored (pinned `026da07`) and pointed at
   Signals. Everything in this directory is the upstream builder with its
   imports re-pointed; the harness-specific parts are the adapters:
   - `workflows-api.ts`, `hooks.ts`, `meta.ts`: its API on `/api/signals/*`;
   - `ui-compat.tsx`: its Radix-shaped primitives on the harness's Base UI;
   - `options.tsx` / `option-hooks.ts`: live pickers from harness sources;
   - `AssistantPanel.tsx`: the copilot as a helper conversation with proposal cards.
   A lazy chunk: xyflow, ELK and the builder load only when a signal opens. */
import * as React from "react"

import type { Actions } from "@/lib/actions"
import { useServer } from "@/lib/server-context"
import { ActionsProvider } from "./actions-context"
import { setActiveServer } from "./server"
import WorkflowBuilderPage from "./BuilderPage"

export function MawaredBuilder({ signalId, actions }: { signalId: string; actions: Actions }) {
  const server = useServer()
  // Synchronous, before the builder's first query: its plain API functions read this.
  setActiveServer(server)
  return (
    <ActionsProvider value={actions}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden pt-[var(--app-header-h)]">
        <WorkflowBuilderPage signalId={signalId} />
      </div>
    </ActionsProvider>
  )
}

export default MawaredBuilder
void React
