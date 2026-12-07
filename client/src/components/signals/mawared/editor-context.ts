import * as React from "react"
import { useParams } from "react-router"
import { useWorkflow } from "./hooks"
import type { SimulationResult, WorkflowDefinition } from "./workflows-api"

/**
 * What the inspector needs to know about the workflow being edited: the live
 * (possibly unsaved) definition and settings, and the last simulation for
 * sample outputs. Mounted by WorkflowEditorProvider; without it, the saved
 * copy of the workflow in the URL is used.
 */
export type WorkflowEditorInfo = {
  definition: WorkflowDefinition | null
  settings: Record<string, unknown>
  slug?: string
  /** The project the workflow runs its threads in. */
  projectId?: string
  simulation?: SimulationResult | null
  /** False when read from the saved copy (draft edits not visible). */
  live: boolean
  /** Write the draft settings (one undo step); absent outside the builder. */
  setSettings?: (settings: Record<string, unknown>) => void
}

export const WorkflowEditorContext = React.createContext<WorkflowEditorInfo | null>(null)

export function useWorkflowEditor(): WorkflowEditorInfo {
  const ctx = React.useContext(WorkflowEditorContext)
  const { id } = useParams()
  // Same query key as the builder page, so this reads the cache, not the network.
  const saved = useWorkflow(ctx ? undefined : id)
  return React.useMemo<WorkflowEditorInfo>(() => {
    if (ctx) return ctx
    const wf = saved.data?.workflow
    return { definition: wf?.draft ?? null, settings: wf?.settings ?? {}, slug: wf?.slug, projectId: wf?.projectId, simulation: null, live: false }
  }, [ctx, saved.data])
}
