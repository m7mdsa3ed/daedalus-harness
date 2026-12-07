import * as React from "react"
import { WorkflowEditorContext, type WorkflowEditorInfo } from "./editor-context"
import type { SimulationResult, WorkflowDefinition } from "./workflows-api"

/** Gives the inspector the live draft (definition + settings), a way to edit the settings, and the last simulation. */
export function WorkflowEditorProvider({
  definition,
  settings,
  slug,
  projectId,
  simulation,
  onSettings,
  children,
}: {
  definition: WorkflowDefinition
  settings: Record<string, unknown>
  slug?: string
  projectId?: string
  simulation?: SimulationResult | null
  onSettings?: (settings: Record<string, unknown>) => void
  children: React.ReactNode
}) {
  const value = React.useMemo<WorkflowEditorInfo>(
    () => ({ definition, settings, slug, projectId, simulation: simulation ?? null, live: true, setSettings: onSettings }),
    [definition, settings, slug, projectId, simulation, onSettings],
  )
  return <WorkflowEditorContext.Provider value={value}>{children}</WorkflowEditorContext.Provider>
}
