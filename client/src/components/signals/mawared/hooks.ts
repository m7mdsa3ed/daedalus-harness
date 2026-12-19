import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "@/lib/toast"
import { useServer } from "@/lib/server-context"
import { signalsKey } from "@/lib/queries/keys"
import { WorkflowApiError, workflowsApi, type EventLogFilters, type SavedSimulationInput, type SaveWalkInput, type ScheduleJobInput, type WorkflowDefinition, type WorkflowStatus } from "./workflows-api"

/* Keys hang off the harness's `signalsKey` (via `useBase`), so the server's one
   `signals` invalidate hint refreshes the builder too. `workflowKeys` is the
   relative tail; `useBase()` prefixes it with the active server. */
export const workflowKeys = {
  all: ["workflows"] as const,
  list: () => ["workflows", "list"] as const,
  detail: (id: number | string) => ["workflows", "detail", String(id)] as const,
  group: (id: number | string) => ["workflows", "group", String(id)] as const,
  instances: (id: string, filters: object) => ["workflows", "instances", id, filters] as const,
  instance: (instanceId: string) => ["workflows", "instance", instanceId] as const,
  schedule: (instanceId: string) => ["workflows", "schedule", instanceId] as const,
  nodeTypes: () => ["workflows", "node-types"] as const,
  templates: () => ["workflows", "templates"] as const,
  resources: () => ["workflows", "resources"] as const,
  tasks: (status: string) => ["workflows", "tasks", status] as const,
  pendingJobs: (filters: object) => ["workflows", "pending-jobs", filters] as const,
  eventLog: (filters: EventLogFilters) => ["workflows", "event-log", filters] as const,
  simulations: (id: string) => ["workflows", "simulations", id] as const,
  simulationRuns: (id: string) => ["workflows", "simulation-runs", id] as const,
}

export function useWorkflows() {
  const base = useBase()
  return useQuery({ queryKey: [...base, ...workflowKeys.list()], queryFn: workflowsApi.list, refetchInterval: 15_000 })
}

export function useWorkflow(id: string | undefined) {
  const base = useBase()
  return useQuery({ queryKey: [...base, ...workflowKeys.detail(id ?? "")], queryFn: () => workflowsApi.get(id!), enabled: id !== undefined })
}






export function useNodeTypes() {
  const base = useBase()
  return useQuery({ queryKey: [...base, ...workflowKeys.nodeTypes()], queryFn: workflowsApi.nodeTypes, staleTime: Infinity })
}

export function useWorkflowCatalog() {
  const base = useBase()
  return useQuery({ queryKey: [...base, ...[...workflowKeys.all, "catalog"]], queryFn: workflowsApi.catalog, staleTime: 30_000 })
}


export function useWorkflowInstances(id: string | undefined, filters: { status?: string; subject?: string }) {
  const base = useBase()
  return useQuery({
    queryKey: [...base, ...workflowKeys.instances(id ?? "", filters)],
    queryFn: () => workflowsApi.instances(id!, filters),
    enabled: id !== undefined,
    refetchInterval: 5_000,
  })
}

export function useWorkflowInstance(instanceId: string | null) {
  const base = useBase()
  return useQuery({
    queryKey: [...base, ...workflowKeys.instance(instanceId ?? "")],
    queryFn: () => workflowsApi.instance(instanceId!),
    enabled: !!instanceId,
    refetchInterval: 5_000,
  })
}

export function useWorkflowResources() {
  const base = useBase()
  return useQuery({ queryKey: [...base, ...workflowKeys.resources()], queryFn: workflowsApi.resources, refetchInterval: 5_000 })
}

/** Pending scheduled jobs across every active run, soonest first. */
export function usePendingJobs(filters: { workflowId?: string; action?: string; withinHours?: number } = {}) {
  const base = useBase()
  return useQuery({ queryKey: [...base, ...workflowKeys.pendingJobs(filters)], queryFn: () => workflowsApi.pendingJobs(filters), refetchInterval: 15_000 })
}

/** Tasks for people (approvals, forms) workflow runs wait on. */
export function useWorkflowTasks(status: "open" | "all" = "open") {
  const base = useBase()
  return useQuery({ queryKey: [...base, ...workflowKeys.tasks(status)], queryFn: () => workflowsApi.tasks(status), refetchInterval: 15_000 })
}

/** Answer a task: the waiting step continues on the outcome's port. */
export function useCompleteTask() {
  const base = useBase()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { taskId: string; outcome: string; values?: Record<string, unknown> }) => workflowsApi.completeTask(input.taskId, input.outcome, input.values),
    onSuccess: () => void qc.invalidateQueries({ queryKey: [...base, ...["workflows", "tasks"]] }),
    onError,
  })
}


/** Event log, newest first; older pages load by id cursor. */
export function useEventLog(filters: EventLogFilters) {
  const base = useBase()
  return useInfiniteQuery({
    queryKey: [...base, ...workflowKeys.eventLog(filters)],
    queryFn: ({ pageParam }) => workflowsApi.eventLog(filters, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => (last.hasMore ? last.events[last.events.length - 1]?.id : undefined),
    placeholderData: (prev) => prev,
    refetchInterval: 10_000,
  })
}

function useInvalidate() {
  const qc = useQueryClient()
  const server = useServer()
  // The whole Signals family: the list page, the run pages and the builder.
  return () => qc.invalidateQueries({ queryKey: signalsKey(server) })
}

/** This server's prefix for every builder key. */
function useBase(): unknown[] {
  return signalsKey(useServer())
}

const onError = (err: Error) => toast.error(err.message)


export function useSaveWorkflow(id: string) {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (data: { name?: string; description?: string; details?: string; draft?: WorkflowDefinition; settings?: Record<string, unknown> }) => workflowsApi.update(id, data),
    onSuccess: () => void invalidate(),
    onError,
  })
}

export function usePublishWorkflow(id: string) {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (data: { note?: string; status?: WorkflowStatus; migrate?: boolean }) => workflowsApi.publish(id, data),
    onSuccess: (res) => {
      void invalidate()
      toast.success(`Published version ${res.version.version}`)
      for (const w of res.warnings) toast.warning(w.message)
    },
    onError,
  })
}

export function useSetWorkflowStatus(id: string) {
  const invalidate = useInvalidate()
  return useMutation({ mutationFn: (status: WorkflowStatus) => workflowsApi.setStatus(id, status), onSuccess: () => void invalidate(), onError })
}

/** Status change from a list row, where the workflow id varies per call. */
export function useSetAnyWorkflowStatus() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, status }: { id: string; status: WorkflowStatus }) => workflowsApi.setStatus(id, status),
    onSuccess: () => void invalidate(),
    onError,
  })
}

/** 409 means the workflow is still in use; callers show why and offer force, so it is not toasted here. */
export function useDeleteWorkflow() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, force }: { id: string; force?: boolean }) => workflowsApi.deleteWorkflow(id, { force }),
    onSuccess: () => void invalidate(),
    onError: (err: Error) => {
      if (err instanceof WorkflowApiError && err.status === 409) return
      onError(err)
    },
  })
}



export function useInstanceAction() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ instanceId, action }: { instanceId: string; action: "cancel" | "wake" }) =>
      action === "cancel" ? workflowsApi.cancelInstance(instanceId) : workflowsApi.wakeInstance(instanceId),
    onSuccess: () => void invalidate(),
    onError,
  })
}

export function useInstanceSchedule(instanceId: string | null) {
  const base = useBase()
  return useQuery({
    queryKey: [...base, ...workflowKeys.schedule(instanceId ?? "")],
    queryFn: () => workflowsApi.schedule(instanceId!),
    enabled: !!instanceId,
    refetchInterval: 5_000,
  })
}

export type ScheduleMutation =
  | { kind: "add"; instanceId: string; job: ScheduleJobInput }
  | { kind: "cancel"; instanceId: string; jobId: string }
  | { kind: "reschedule"; instanceId: string; jobId: string; at: string | number }

export function useScheduleAction() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (m: ScheduleMutation): Promise<unknown> =>
      m.kind === "add"
        ? workflowsApi.addScheduleJob(m.instanceId, m.job)
        : m.kind === "cancel"
          ? workflowsApi.cancelScheduleJob(m.instanceId, m.jobId)
          : workflowsApi.rescheduleJob(m.instanceId, m.jobId, m.at),
    onSuccess: () => void invalidate(),
    onError,
  })
}

export function useSavedSimulations(id: string) {
  const base = useBase()
  return useQuery({ queryKey: [...base, ...workflowKeys.simulations(id)], queryFn: () => workflowsApi.simulations(id) })
}

/** The kept simulation runs of a signal, newest first; undefined id: not asked for. */
export function useSimulationRuns(id: string | undefined) {
  const base = useBase()
  return useQuery({ queryKey: [...base, ...workflowKeys.simulationRuns(id ?? "")], queryFn: () => workflowsApi.simulationRuns(id!), enabled: id !== undefined })
}

/** Re-reads the kept simulation runs, for a caller that has just saved one. */
export function useRefreshSimulationRuns(id: string) {
  const qc = useQueryClient()
  const base = useBase()
  return () => qc.invalidateQueries({ queryKey: [...base, ...workflowKeys.simulationRuns(id)] })
}

export function useDeleteSimulationRun(id: string) {
  const refresh = useRefreshSimulationRuns(id)
  return useMutation({ mutationFn: (runId: string) => workflowsApi.deleteSimulationRun(id, runId), onSuccess: () => void refresh(), onError })
}

export type SimulationMutation =
  | { kind: "create"; data: SavedSimulationInput }
  | { kind: "update"; simId: string; data: Partial<SavedSimulationInput> }
  | { kind: "delete"; simId: string }
  | { kind: "generate"; definition: WorkflowDefinition; settings: Record<string, unknown>; brief?: string }

/** Every write to a signal's saved scenarios; answers the scenario written (null for a delete). */
export function useSimulationAction(id: string) {
  const qc = useQueryClient()
  const base = useBase()
  return useMutation({
    mutationFn: async (m: SimulationMutation) => {
      if (m.kind === "create") return workflowsApi.createSimulation(id, m.data)
      if (m.kind === "update") return workflowsApi.updateSimulation(id, m.simId, m.data)
      if (m.kind === "generate") return workflowsApi.generateSimulation(id, { definition: m.definition, settings: m.settings, brief: m.brief })
      await workflowsApi.deleteSimulation(id, m.simId)
      return null
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: [...base, ...workflowKeys.simulations(id)] }),
    onError,
  })
}

/** Saves a walk as a scenario. Errors are the caller's to draw (a 409 says where the walk no longer fits). */
export function useSaveWalk(id: string) {
  const qc = useQueryClient()
  const base = useBase()
  return useMutation({
    mutationFn: (data: SaveWalkInput) => workflowsApi.saveWalk(id, data),
    onSuccess: () => void qc.invalidateQueries({ queryKey: [...base, ...workflowKeys.simulations(id)] }),
  })
}

/** Saves a run as a scenario of its signal. */
export function useScenarioFromRun() {
  const qc = useQueryClient()
  const base = useBase()
  return useMutation({
    mutationFn: ({ runId, ...data }: { runId: string; name: string; description?: string; expect?: boolean }) => workflowsApi.scenarioFromRun(runId, data),
    onSuccess: (res) => void qc.invalidateQueries({ queryKey: [...base, ...workflowKeys.simulations(res.simulation.signalId)] }),
  })
}

export function useSaveResource() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ name, ...data }: { name: string; capacity: number; paused?: boolean; description?: string | null }) => workflowsApi.saveResource(name, data),
    onSuccess: () => void invalidate(),
    onError,
  })
}
