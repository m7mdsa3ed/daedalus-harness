import * as React from "react"
import { Link, useNavigate, useSearchParams } from "react-router"
import { ReactFlowProvider, useReactFlow } from "@xyflow/react"
import { useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeftIcon,
  BugPlayIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  HistoryIcon,
  LayersIcon,
  ListTreeIcon,
  Loader2Icon,
  MapIcon,
  MaximizeIcon,
  NetworkIcon,
  Maximize2Icon,
  Minimize2Icon,
  HourglassIcon,
  PauseIcon,
  Trash2Icon,
  LockIcon,
  RotateCcwIcon,
  PlayIcon,
  PlusIcon,
  Redo2Icon,
  RocketIcon,
  ArrowDownIcon,
  ArrowRightIcon,
  SaveIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  CircleCheckIcon,
  FlaskConicalIcon,
  TriangleAlertIcon,
  VariableIcon,
  Undo2Icon,
  ActivityIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
  SquareDashedMousePointerIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react"
import { toast } from "@/lib/toast"
import { BuilderDock, type BuilderDockHandle, type DockPanelId } from "./BuilderDock"
import { Badge } from "@/components/ui/badge"
import { Button } from "./ui-compat"
import { ButtonGroup } from "@/components/ui/button-group"
import { Popover, PopoverContent, PopoverTrigger } from "./ui-compat"
import { Separator } from "@/components/ui/separator"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui-compat"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui-compat"
import { WorkflowCanvas, type CanvasPendingJob } from "./WorkflowCanvas"
import { NodeInspector } from "./NodeInspector"
import { TriggerInspector } from "./TriggerInspector"
import { NodePickerPopover } from "./NodePicker"
import { CanvasMenu, type CanvasMenuTarget } from "./CanvasMenu"
import { EventsPanel, OverviewPanel, RunsPanel, SettingsPanel, VersionsPanel, type SimulationView } from "./panels"
import { OutlinePanel } from "./OutlinePanel"
import { StatePanel } from "./StatePanel"
import { sectionCards, sectionsOf, stateUsage, type StateUse } from "./structure"
import { SimulatePanel, type SimulateMode } from "./SimulatePanel"
import { useSimulationReview } from "./simulation"
import { WorkflowEditorProvider } from "./WorkflowEditorProvider"
import { DeleteWorkflowDialog } from "./DeleteWorkflowDialog"
import { PublishDialog } from "./PublishDialog"
import { AssistantPanel } from "./AssistantPanel"
import { WORKFLOW_STATUS, effectSummary, statusHelp } from "./status-meta"
import { stepTraces } from "./readable"
import { NODE_W, TRIGGER_H, triggerHeight, directionOf, newNodeId, newTriggerId, nodeHeight, portKey, removeCards, triggerCardId, triggerIdOf, triggerPositions, withEntry } from "./node-meta"
import { elkLayout } from "./elk-layout"
import {
  useNodeTypes,
  usePublishWorkflow,
  useSaveWorkflow,
  useSetWorkflowStatus,
  useWorkflow,
  useWorkflowCatalog,
  useWorkflowInstance,
  useInstanceSchedule,
  workflowKeys,
} from "./hooks"
import { useIsMobile } from "@/hooks/use-mobile"
import { useTheme } from "@/lib/theme"
import { useMcpServers } from "@/lib/queries/catalog"
import type { McpServerDef } from "@/lib/settings"
import { workflowsApi, type EditOp, type FieldSource, type LayoutDirection, type NodeTypeInfo, type ValidationIssue, type WorkflowDefinition, type WorkflowDetail, type WorkflowNode, type WorkflowTrigger } from "./workflows-api"
import { cn } from "@/lib/utils"
import { CANVAS_ISLAND as ISLAND, CanvasIconButton as IconButton, CanvasTopBar as TopBar, canvasHeaderButtonClass as headerButtonClass } from "@/components/canvas-toolbar"
import "./workflows.css"

/** A new trigger of `type`: the keys its kind requires, left blank for the inspector (validation names what is missing). */
function blankTrigger(id: string, type: WorkflowTrigger["type"]): WorkflowTrigger {
  switch (type) {
    case "manual":
      return { id, type }
    case "event":
      return { id, type, event: "", subject: { type: "", id: "" } }
    case "schedule":
      return { id, type, everyMinutes: 60 }
    case "poll":
      return { id, type, everyMinutes: 15, source: { kind: "mcp", server: "", tool: "" }, items: "", subject: { type: "", id: "" } }
    case "webhook":
      return { id, type, secretSetting: "", subject: { type: "", id: "" } }
  }
}

/** What the side sheet shows: the selected step or trigger, or one of the header's sheets. */
type Panel = "node" | SheetId
type SheetId = "assistant" | "outline" | "state" | "events" | "settings" | "runs" | "simulate" | "versions"

// ─── Undo history ────────────────────────────────────────────────────────────

type Snapshot = { definition: WorkflowDefinition; settings: Record<string, unknown> }

/** Undo/redo over the editable draft. Transient changes (drag frames) replace the head. */
function useHistory(initial: Snapshot) {
  const [state, setState] = React.useState({ past: [] as Snapshot[], present: initial, future: [] as Snapshot[] })
  const set = React.useCallback((next: Snapshot, transient = false) => {
    setState((s) => (transient ? { ...s, present: next } : { past: [...s.past.slice(-99), s.present], present: next, future: [] }))
  }, [])
  const undo = React.useCallback(() => setState((s) => (s.past.length ? { past: s.past.slice(0, -1), present: s.past[s.past.length - 1], future: [s.present, ...s.future] } : s)), [])
  const redo = React.useCallback(() => setState((s) => (s.future.length ? { past: [...s.past, s.present], present: s.future[0], future: s.future.slice(1) } : s)), [])
  return { present: state.present, set, undo, redo, canUndo: state.past.length > 0, canRedo: state.future.length > 0 }
}

// ─── Small pieces ────────────────────────────────────────────────────────────

function CanvasControls({
  onLayout,
  busy,
  direction,
  onDirection,
  showMap,
  onToggleMap,
}: {
  onLayout: () => void
  busy: boolean
  direction: LayoutDirection
  onDirection: (d: LayoutDirection) => void
  showMap: boolean
  onToggleMap: () => void
}) {
  const flow = useReactFlow()
  return (
    <div className="pointer-events-auto flex items-center gap-0.5 rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] p-1 shadow-[var(--wf-shadow)]">
      <IconButton label="Zoom out" onClick={() => void flow.zoomOut({ duration: 160 })}>
        <ZoomOutIcon className="size-4" />
      </IconButton>
      <IconButton label="Zoom in" onClick={() => void flow.zoomIn({ duration: 160 })}>
        <ZoomInIcon className="size-4" />
      </IconButton>
      <IconButton label="Fit to screen" shortcut="F" onClick={() => void flow.fitView({ padding: 0.2, duration: 240, maxZoom: 1 })}>
        <MaximizeIcon className="size-4" />
      </IconButton>
      <Separator orientation="vertical" className="mx-0.5 bg-[var(--wf-line)] data-[orientation=vertical]:h-5" />
      <IconButton label="Tidy layout" shortcut="L" onClick={onLayout} disabled={busy}>
        {busy ? <Loader2Icon className="size-4 animate-spin" /> : <NetworkIcon className="size-4" />}
      </IconButton>
      <IconButton label="Flow left to right" active={direction === "right"} onClick={() => onDirection("right")}>
        <ArrowRightIcon className="size-4" />
      </IconButton>
      <IconButton label="Flow top to bottom" shortcut="V" active={direction === "down"} onClick={() => onDirection("down")}>
        <ArrowDownIcon className="size-4" />
      </IconButton>
      <IconButton label={showMap ? "Hide map" : "Show map"} onClick={onToggleMap} active={showMap}>
        <MapIcon className="size-4" />
      </IconButton>
    </div>
  )
}

const SHEETS: Array<{ id: SheetId; label: string; icon: LucideIcon }> = [
  { id: "assistant", label: "Assistant", icon: SparklesIcon },
  { id: "outline", label: "Outline", icon: ListTreeIcon },
  { id: "state", label: "State", icon: VariableIcon },
  { id: "events", label: "Events", icon: ZapIcon },
  { id: "settings", label: "Settings", icon: SlidersHorizontalIcon },
  { id: "runs", label: "Runs", icon: ActivityIcon },
  { id: "simulate", label: "Simulate", icon: BugPlayIcon },
  { id: "versions", label: "Versions", icon: HistoryIcon },
]

// ─── Page ────────────────────────────────────────────────────────────────────

/** The builder for one signal. `signalId` comes from the harness route (`/signals/:signalId`). */
export default function WorkflowBuilderPage({ signalId }: { signalId: string }) {
  const id = signalId
  const { data, isLoading, error } = useWorkflow(id)
  const types = useNodeTypes()
  const { resolved } = useTheme()
  if (error) {
    return (
      <div className={cn("wf-scope grid min-h-0 flex-1 place-items-center", resolved)}>
        <div className="text-center">
          <p className="text-sm text-[var(--wf-ink-2)]">{(error as Error).message}</p>
          <Link to="/signals" className="mt-2 inline-block text-sm text-[var(--wf-accent)] hover:underline">
            Back to signals
          </Link>
        </div>
      </div>
    )
  }
  if (isLoading || !data || types.isLoading) {
    return (
      <div className="wf-scope grid min-h-0 flex-1 place-items-center">
        <Loader2Icon className="size-5 animate-spin text-[var(--wf-ink-3)]" />
      </div>
    )
  }
  // Remount when the stored draft changes (save, restore) so edits start from the server's copy.
  return (
    <ReactFlowProvider>
      <TooltipProvider delayDuration={300}>
        <WorkflowEditor key={`${data.workflow.id}:${data.workflow.updatedAt}`} data={data} />
      </TooltipProvider>
    </ReactFlowProvider>
  )
}

function WorkflowEditor({ data }: { data: WorkflowDetail }) {
  const nodeTypes = useNodeTypes()
  const wf = data.workflow
  const save = useSaveWorkflow(wf.id)
  const publish = usePublishWorkflow(wf.id)
  const setStatus = useSetWorkflowStatus(wf.id)
  const queryClient = useQueryClient()
  const flow = useReactFlow()
  const isMobile = useIsMobile()
  const fullscreen = useFullscreen()
  const navigate = useNavigate()
  const leaving = React.useRef(false)
  const [deleting, setDeleting] = React.useState(false)
  const [publishing, setPublishing] = React.useState(false)

  const [initial] = React.useState<{ loaded: Snapshot }>(() => ({ loaded: { definition: wf.draft, settings: wf.settings } }))
  const history = useHistory(initial.loaded)
  const { definition, settings } = history.present
  const mcpServers = useMcpServers()
  const catalogSignals = useWorkflowCatalog().data?.workflows
  const typeMap = React.useMemo(() => nodeTypeMap(nodeTypes.data?.nodeTypes, mcpServers, catalogSignals ?? []), [nodeTypes.data, mcpServers, catalogSignals])
  const effects = React.useMemo(() => effectSummary(definition, typeMap), [definition, typeMap])
  const [savedSnapshot, setSavedSnapshot] = React.useState<Snapshot>(initial.loaded)
  const dirty = savedSnapshot !== history.present
  const [issues, setIssues] = React.useState<ValidationIssue[]>(data.issues)
  const [selected, setSelected] = React.useState<string | null>(null)
  // ?run=<instanceId> (links from the event log) opens that run in the Runs panel.
  const [searchParams, setSearchParams] = useSearchParams()
  const linkedRun = searchParams.get("run")
  // ?ask=<text> (Create with AI) opens the Assistant and sends that as the first message.
  const [askPrompt, setAskPrompt] = React.useState(() => searchParams.get("ask"))
  // Panels live in the builder's own dock (BuilderDock): several open at once, moved and resized like the app's.
  const dockRef = React.useRef<BuilderDockHandle>(null)
  const [openPanels, setOpenPanels] = React.useState<Set<DockPanelId>>(new Set())
  const [initialPanels] = React.useState<DockPanelId[]>(() => [...(linkedRun ? (["runs"] as const) : []), ...(askPrompt ? (["assistant"] as const) : [])])
  // One fixed-width side sheet floats over the canvas: the selected step, or a sheet opened
  // from the header. It closes like a popover: empty canvas, Escape, its X, or its button again.
  const [checksOpen, setChecksOpen] = React.useState(false)
  // The handler a canvas card opened in the Events sheet.
  const [eventFocus, setEventFocus] = React.useState<string | null>(null)
  // What the canvas spotlights: one section, or the steps that use one state key (never both).
  const [sectionFocus, setSectionFocus] = React.useState<string | null>(null)
  const [stateKey, setStateKey] = React.useState<string | null>(null)
  const [showMap, setShowMap] = React.useState(!isMobile)
  const [picker, setPicker] = React.useState<{ from?: { node: string; port: string }; at?: { x: number; y: number }; screen: { x: number; y: number } } | null>(null)
  /** Opens the step picker under an element (the Add step button) or, without one, at the canvas centre. */
  const openPicker = React.useCallback((anchor?: HTMLElement | null) => {
    const box = (anchor ?? document.querySelector(".wf-canvas"))?.getBoundingClientRect()
    if (!box) return
    setPicker({ screen: anchor ? { x: box.left, y: box.bottom } : { x: box.left + box.width / 2 - 180, y: box.top + box.height / 3 } })
  }, [])
  const [inspected, setInspected] = React.useState<string | null>(linkedRun)
  const review = useSimulationReview()
  // The Simulate panel's mode, and a scenario asked to open in its Scenarios mode (from a run, or a saved walk).
  const [simMode, setSimModeState] = React.useState<SimulateMode>("scenarios")
  const [openScenario, setOpenScenario] = React.useState<string | null>(null)
  // A walk turns "Confirm every step" off for its replays; leaving the walk puts back what it was.
  const stepwiseBeforeWalk = React.useRef<boolean | null>(null)
  const setSimMode = (mode: SimulateMode) => {
    if (mode === simMode) return
    review.clear()
    if (mode === "walk") stepwiseBeforeWalk.current = review.stepwise
    else if (stepwiseBeforeWalk.current !== null) {
      review.setStepwise(stepwiseBeforeWalk.current)
      stepwiseBeforeWalk.current = null
    }
    setSimModeState(mode)
  }
  // What the canvas lights up for the simulation: only steps reviewed so far (and the one under review).
  const { result: simResult, steps: simSteps, cursor: simCursor, stepwise: simStepwise, current: simCurrent } = review
  const simulation = React.useMemo<SimulationView | null>(() => {
    if (!simResult) return null
    const shown = simStepwise ? simSteps.slice(0, Math.min(simCursor + 1, simSteps.length)) : simSteps
    const own = shown.filter((s) => s.workflow === "simulated")
    return {
      visited: own.map((s) => s.nodeId),
      focus: simCurrent && simCurrent.workflow === "simulated" ? simCurrent.nodeId : (own[own.length - 1]?.nodeId ?? null),
      taken: own.filter((s) => s.kind === "done").map((s) => portKey(s.nodeId, s.port ?? "out")),
    }
  }, [simResult, simSteps, simCursor, simStepwise, simCurrent])
  const inspectedDetail = useWorkflowInstance(inspected)
  const inspectedSchedule = useInstanceSchedule(inspected)
  // The traced run's pending jobs, on the step that planned each (soonest first), for the canvas badges.
  const pendingByNode = React.useMemo(() => {
    const jobs = (inspectedSchedule.data?.jobs ?? []).filter((j) => j.status === "pending" && j.nodeId).sort((a, b) => a.at - b.at)
    if (!inspected || jobs.length === 0) return null
    const map = new Map<string, CanvasPendingJob>()
    for (const j of jobs) {
      const prev = map.get(j.nodeId!)
      map.set(j.nodeId!, prev ? { ...prev, count: prev.count + 1 } : { action: j.action, at: j.at, source: j.source, count: 1 })
    }
    return map
  }, [inspected, inspectedSchedule.data])

  const info = typeMap
  const sectionList = React.useMemo(() => sectionsOf({ sections: definition.sections }), [definition.sections])
  const stateUse = React.useMemo(() => stateUsage(definition, info), [definition, info])
  // A section or key that no longer exists (deleted, undone) is no focus.
  const focusedSection = sectionFocus !== null && sectionList.some((s) => s.id === sectionFocus) ? sectionFocus : null
  const activeStateKey = stateKey !== null && stateUse.keys.some((k) => k.key === stateKey) ? stateKey : null
  const spotlight = React.useMemo(() => {
    const key = activeStateKey !== null ? stateUse.keys.find((k) => k.key === activeStateKey) : undefined
    if (key) return new Set([...key.writes, ...key.reads].flatMap((u) => (u.cardId ? [u.cardId] : [])))
    return focusedSection !== null ? sectionCards(definition, focusedSection) : null
  }, [activeStateKey, stateUse, focusedSection, definition])
  const issueByNode = React.useMemo(() => {
    const map = new Map<string, "error" | "warning">()
    for (const i of issues) {
      const id = i.nodeId ?? (i.triggerId ? triggerCardId(i.triggerId) : undefined)
      if (id && map.get(id) !== "error") map.set(id, i.level)
    }
    return map
  }, [issues])
  const traced = inspectedDetail.data
  const traces = React.useMemo(() => (traced ? stepTraces(traced.events) : null), [traced])
  const activity = React.useMemo(() => {
    if (traced) {
      return {
        visited: new Set(traced.events.map((e) => e.nodeId).filter((n): n is string => !!n)),
        taken: new Set(
          traced.events
            .filter((e) => e.type === "node.done" && e.nodeId)
            .map((e) => portKey(e.nodeId!, ((e.data as { port?: string } | null)?.port) ?? "out")),
        ),
        current: traced.instance.currentNode ?? null,
      }
    }
    if (!simulation) return null
    return { visited: new Set(simulation.visited), taken: new Set(simulation.taken), current: simulation.focus }
  }, [traced, simulation])

  const setDefinition = React.useCallback((d: WorkflowDefinition, opts?: { transient?: boolean }) => history.set({ definition: d, settings }, opts?.transient), [history, settings])
  const setSettings = React.useCallback((s: Record<string, unknown>) => history.set({ definition, settings: s }), [history, definition])

  const doSave = React.useCallback(async () => {
    const snapshot = history.present
    const res = await save.mutateAsync({ draft: snapshot.definition, settings: snapshot.settings })
    setIssues(res.issues)
    setSavedSnapshot(snapshot)
    toast.success("Draft saved")
  }, [history.present, save])

  // Selecting a step shows its inspector panel; clearing the selection closes only that panel.
  const select = React.useCallback((nodeId: string | null) => {
    setSelected(nodeId)
    if (nodeId) dockRef.current?.open("node")
    else dockRef.current?.close("node")
  }, [])

  const addNode = React.useCallback(
    (type: string, at?: { x: number; y: number }, from?: { node: string; port: string }) => {
      const nodeId = newNodeId(definition, type)
      const position = at ?? (() => {
        const box = document.querySelector(".wf-canvas")?.getBoundingClientRect()
        const p = box ? flow.screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 }) : { x: 0, y: 0 }
        return { x: p.x - 116, y: p.y - 26 }
      })()
      const node: WorkflowNode = { id: nodeId, type, config: {}, position }
      // Dragged out of a trigger card: that trigger starts at the new step.
      const fromTrigger = triggerIdOf(from?.node)
      const edges =
        from && !fromTrigger
          ? [...definition.edges.filter((e) => !(e.source === from.node && (e.sourcePort ?? "out") === from.port)), { id: `e_${from.node}_${from.port}_${nodeId}`, source: from.node, sourcePort: from.port === "out" ? undefined : from.port, target: nodeId }]
          : definition.edges
      const triggers = fromTrigger ? definition.triggers.map((t) => (t.id === fromTrigger ? withEntry(t, nodeId) : t)) : definition.triggers
      setDefinition({ ...definition, nodes: [...definition.nodes, node], edges, triggers })
      select(nodeId)
    },
    [definition, flow, select, setDefinition],
  )

  /** Adds a trigger card: at `at` when given, else stacked before the step it starts at. */
  const addTrigger = React.useCallback(
    (type: WorkflowTrigger["type"], at?: { x: number; y: number }) => {
      const t = blankTrigger(newTriggerId(definition, type), type)
      setDefinition({ ...definition, triggers: [...definition.triggers, at ? { ...t, position: at } : t] })
      select(triggerCardId(t.id))
    },
    [definition, select, setDefinition],
  )

  // Fire a schedule or poll trigger now. The server runs the published version's trigger, so the card
  // offers this only once one exists; same answer as the inspector's Run now.
  const runTrigger = React.useCallback(
    (triggerId: string) =>
      void workflowsApi
        .runTrigger(wf.id, triggerId)
        .then((r) => toast.success(r.started ? `Started ${r.started} run${r.started === 1 ? "" : "s"}` : `Nothing started (signalled ${r.signalled})`))
        .catch((err: Error) => toast.error(err.message)),
    [wf.id],
  )

  const direction = directionOf(definition)
  const [tidying, setTidying] = React.useState(false)
  const tidy = React.useCallback(
    async (next: LayoutDirection = direction, opts?: { transient?: boolean }) => {
      setTidying(true)
      try {
        setDefinition(await elkLayout(definition, info, next), opts)
        // Wait a frame so React Flow has the new positions and handle sides.
        requestAnimationFrame(() => requestAnimationFrame(() => void flow.fitView({ padding: 0.15, duration: 300, maxZoom: 1 })))
      } catch (err) {
        toast.error(`Tidy failed: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        setTidying(false)
      }
    },
    [definition, direction, flow, info, setDefinition],
  )

  // Stored positions from an older layout can overlap: tidy them once on open (shown as unsaved).
  // Async: ELK runs first and the state update lands after the effect, not inside it.
  const autoTidied = React.useRef(false)
  React.useEffect(() => {
    if (autoTidied.current || info.size === 0) return
    autoTidied.current = true
    if (!overlaps(definition, info)) return
    let live = true
    void elkLayout(definition, info, direction)
      .then((laid) => {
        if (!live) return
        setDefinition(laid, { transient: true })
        requestAnimationFrame(() => requestAnimationFrame(() => void flow.fitView({ padding: 0.15, maxZoom: 1 })))
      })
      .catch((err: Error) => toast.error(`Tidy failed: ${err.message}`))
    return () => {
      live = false
      // StrictMode's test unmount cancels this run; let the remount do it.
      autoTidied.current = false
    }
  }, [definition, direction, flow, info, setDefinition])

  // Follow the step under review: centre it and zoom in to a readable size. The review itself
  // is in the Simulate panel, so the whole canvas is the step's.
  const reviewNode = review.current?.workflow === "simulated" ? review.current.nodeId : null
  React.useEffect(() => {
    if (!reviewNode) return
    const n = flow.getNode(reviewNode)
    if (!n) return
    const w = n.measured?.width ?? NODE_W
    const h = n.measured?.height ?? 60
    const zoom = Math.min(Math.max(flow.getZoom(), 1), 1.3)
    void flow.setCenter(n.position.x + w / 2, n.position.y + h / 2, { zoom, duration: 280 })
  }, [reviewNode, flow])

  // ── Assistant proposals: applied to the live draft as one undo step, laid out if steps were added. ──
  const presentRef = React.useRef(history.present)
  React.useEffect(() => {
    presentRef.current = history.present
  }, [history.present])
  const applyProposal = React.useCallback(
    async (ops: EditOp[]) => {
      const { definition: current, settings: currentSettings } = presentRef.current
      const res = await workflowsApi.applyEdits({ definition: current, settings: currentSettings, ops })
      const unplaced = res.definition.nodes.some((n) => !n.position)
      const laid = unplaced ? await elkLayout(res.definition, info, directionOf(res.definition)) : res.definition
      history.set({ definition: laid, settings: res.settings })
      setIssues(res.issues)
      return { changes: res.changes, touched: res.touched }
    },
    [history, info],
  )
  const focusNodes = React.useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return
      // Wait for React Flow to measure steps that were just added.
      requestAnimationFrame(() => requestAnimationFrame(() => void flow.fitView({ nodes: ids.map((id) => ({ id })), padding: 0.3, duration: 300, maxZoom: 1 })))
    },
    [flow],
  )
  const pickStateUse = React.useCallback(
    (use: StateUse) => {
      if (use.stepId) select(use.stepId)
      if (use.cardId) focusNodes([use.cardId])
    },
    [focusNodes, select],
  )
  /** Puts one section in focus (its steps brought into view, the rest dimmed), or none. */
  const focusSection = React.useCallback(
    (id: string | null) => {
      setSectionFocus(id)
      setStateKey(null)
      if (id !== null) focusNodes(definition.nodes.filter((n) => n.section === id).map((n) => n.id))
    },
    [definition.nodes, focusNodes],
  )
  const focusStateKey = React.useCallback((key: string | null) => {
    setStateKey(key)
    setSectionFocus(null)
  }, [])
  const clearAskPrompt = React.useCallback(() => {
    setAskPrompt(null)
    if (searchParams.has("ask")) {
      const next = new URLSearchParams(searchParams)
      next.delete("ask")
      setSearchParams(next, { replace: true })
    }
  }, [searchParams, setSearchParams])

  const updateNode = (node: WorkflowNode) => setDefinition({ ...definition, nodes: definition.nodes.map((n) => (n.id === node.id ? node : n)) })
  /** Removes a step or a trigger card (by canvas id) with its links. */
  const deleteNode = (cardId: string) => {
    setDefinition(removeCards(definition, new Set([cardId])))
    select(null)
  }
  const updateTrigger = (id: string, next: WorkflowTrigger) => {
    // Renaming a trigger keeps it selected under its new card id.
    setDefinition({ ...definition, triggers: definition.triggers.map((t) => (t.id === id ? next : t)) })
    if (next.id !== id) setSelected(triggerCardId(next.id))
  }
  const duplicateTrigger = (t: WorkflowTrigger) => {
    const id = newTriggerId(definition, t.type)
    const at = triggerPositions(definition).get(t.id) ?? { x: 0, y: 0 }
    setDefinition({ ...definition, triggers: [...definition.triggers, { ...structuredClone(t), id, position: { x: at.x + 32, y: at.y + TRIGGER_H + 16 } }] })
    select(triggerCardId(id))
  }
  const duplicateNode = (node: WorkflowNode) => {
    const copyId = newNodeId(definition, node.type)
    setDefinition({ ...definition, nodes: [...definition.nodes, { ...structuredClone(node), id: copyId, name: node.name ? `${node.name} copy` : undefined, position: { x: (node.position?.x ?? 0) + 32, y: (node.position?.y ?? 0) + 32 } }] })
    select(copyId)
  }

  // Copy/paste of one step. Kept in this browser (not the system clipboard) so it works across
  // workflows and tabs without a permission prompt; edges are not copied.
  const [copied, setCopied] = React.useState<WorkflowNode | null>(readCopiedStep)
  const copyNode = React.useCallback(
    (nodeId: string) => {
      // Steps only: a trigger card is duplicated instead (its menu and inspector).
      const node = definition.nodes.find((n) => n.id === nodeId)
      if (!node) return
      localStorage.setItem(COPIED_STEP_KEY, JSON.stringify(node))
      setCopied(node)
      toast.success(`Copied "${node.name ?? node.id}"`)
    },
    [definition.nodes],
  )
  const pasteNode = React.useCallback(
    (at?: { x: number; y: number }) => {
      // Another tab may have copied since this one loaded.
      const source = readCopiedStep() ?? copied
      if (!source) return
      const id = newNodeId(definition, source.type)
      const position = at ?? { x: (source.position?.x ?? 0) + 32, y: (source.position?.y ?? 0) + 32 }
      setDefinition({ ...definition, nodes: [...definition.nodes, { ...structuredClone(source), id, position }] })
      select(id)
    },
    [copied, definition, select, setDefinition],
  )
  const [menu, setMenu] = React.useState<CanvasMenuTarget | null>(null)

  // Keyboard: save, undo/redo, add, copy/paste, fit, tidy, escape.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const typing = !!target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault()
        if (dirty && !save.isPending) void doSave()
        return
      }
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault()
        openPicker()
        return
      }
      if (typing) return
      if (mod && e.key.toLowerCase() === "c" && selected && !window.getSelection()?.toString()) {
        e.preventDefault()
        copyNode(selected)
      } else if (mod && e.key.toLowerCase() === "v") {
        e.preventDefault()
        pasteNode()
      } else if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault()
        if (e.shiftKey) history.redo()
        else history.undo()
      } else if (mod && e.key.toLowerCase() === "y") {
        e.preventDefault()
        history.redo()
      } else if (!mod && e.shiftKey && e.key.toLowerCase() === "f") {
        fullscreen.toggle()
      } else if (!mod && e.key.toLowerCase() === "f") {
        void flow.fitView({ padding: 0.2, duration: 240, maxZoom: 1 })
      } else if (!mod && e.key.toLowerCase() === "l") {
        void tidy()
      } else if (!mod && e.key.toLowerCase() === "v") {
        void tidy(direction === "down" ? "right" : "down")
      } else if (e.key === "Escape") {
        if (fullscreen.on && !document.fullscreenElement) fullscreen.toggle()
        select(null)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [copyNode, direction, dirty, doSave, flow, fullscreen, history, openPicker, pasteNode, save.isPending, select, selected, tidy])

  // Leaving with unsaved changes.
  React.useEffect(() => {
    if (!dirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!leaving.current) e.preventDefault()
    }
    window.addEventListener("beforeunload", onBeforeUnload)
    return () => window.removeEventListener("beforeunload", onBeforeUnload)
  }, [dirty])

  const selectedNode = definition.nodes.find((n) => n.id === selected) ?? null
  const selectedTrigger = definition.triggers.find((t) => triggerCardId(t.id) === selected) ?? null
  // A workflow starts with a trigger: until it has one, the picker offers only triggers.
  const needsTrigger = definition.triggers.length === 0
  const errors = issues.filter((i) => i.level === "error")
  const allTypes = nodeTypes.data?.nodeTypes ?? []

  const renderPanel = (panel: Panel) => (
    <>
      {panel === "node" && !selectedNode && !selectedTrigger ? <p className="p-4 text-[12.5px] text-[var(--wf-ink-3)]">Select a step or a trigger on the canvas to edit it.</p> : null}
      {panel === "node" && selectedNode ? (
        <NodeInspector
          key={selectedNode.id}
          node={selectedNode}
          info={info.get(selectedNode.type)}
          nodes={definition.nodes}
          sections={sectionList}
          issues={issues.filter((i) => i.nodeId === selectedNode.id).map((i) => i.message)}
          onChange={updateNode}
          onDelete={() => deleteNode(selectedNode.id)}
          onDuplicate={() => duplicateNode(selectedNode)}
        />
      ) : null}
      {panel === "node" && selectedTrigger ? (
        <TriggerInspector
          key={selectedTrigger.id}
          trigger={selectedTrigger}
          data={data}
          definition={definition}
          issues={issues.filter((i) => i.triggerId === selectedTrigger.id).map((i) => i.message)}
          onChange={(next) => updateTrigger(selectedTrigger.id, next)}
          onDelete={() => deleteNode(triggerCardId(selectedTrigger.id))}
          onDuplicate={() => duplicateTrigger(selectedTrigger)}
        />
      ) : null}
      {panel === "assistant" ? (
        <AssistantPanel
          workflowId={wf.id}
          workflowName={wf.name}
          definition={definition}
          settings={settings}
          onApply={applyProposal}
          onFocusNodes={focusNodes}
          initialPrompt={askPrompt}
          onInitialPromptUsed={clearAskPrompt}
        />
      ) : null}
      {panel === "outline" ? <OutlinePanel definition={definition} nodeInfo={info} selected={selected} onSelect={select} focusedSection={focusedSection} onFocusSection={focusSection} /> : null}
      {panel === "state" ? <StatePanel usage={stateUse} activeKey={activeStateKey} onKey={focusStateKey} onPick={pickStateUse} /> : null}
      {panel === "events" ? <EventsPanel definition={definition} onDefinition={(d) => setDefinition(d)} nodeInfo={info} focus={eventFocus} /> : null}
      {panel === "settings" ? <SettingsPanel definition={definition} settings={settings} onDefinition={(d) => setDefinition(d)} onSettings={setSettings} functions={nodeTypes.data?.functions ?? []} nodeInfo={info} /> : null}
      {panel === "runs" ? <RunsPanel workflowId={wf.id} inspected={inspected} onInspect={setInspected} onOpenScenario={openInScenarios} onOpenSimulation={openSimulationRun} /> : null}
      {panel === "simulate" ? (
        <SimulatePanel
          workflowId={wf.id}
          definition={definition}
          settings={settings}
          nodeInfo={info}
          review={review}
          onSelectNode={select}
          mode={simMode}
          onModeChange={setSimMode}
          openScenario={openScenario}
          onOpenScenario={setOpenScenario}
        />
      ) : null}
      {panel === "versions" ? (
        <VersionsPanel
          data={data}
          onRestore={(versionId, version) =>
            void workflowsApi
              .restoreVersion(wf.id, versionId)
              .then(() => {
                toast.success(`Draft restored from v${version}`)
                return queryClient.invalidateQueries({ queryKey: workflowKeys.all })
              })
              .catch((err: Error) => toast.error(err.message))
          }
        />
      ) : null}
    </>
  )

  const panelMeta = (p: Panel) =>
    p === "node" ? { title: selectedTrigger ? "Trigger" : "Step", icon: SlidersHorizontalIcon } : (() => {
      const t = SHEETS.find((x) => x.id === p)!
      return { title: t.label, icon: t.icon }
    })()
  const openPanel = (p: SheetId) => dockRef.current?.open(p)
  /** A run's "Open in Scenarios": the Simulate panel, in its Scenarios mode, with that scenario open. */
  const openInScenarios = (scenarioId: string) => {
    setSimMode("scenarios")
    setOpenScenario(scenarioId)
    openPanel("simulate")
  }
  /** A kept simulation from the Runs panel: its result back in the review, in the Simulate panel's Scenarios mode. */
  const openSimulationRun = (runId: string) => {
    void workflowsApi
      .simulationRun(wf.id, runId)
      .then((run) => {
        setSimMode("scenarios")
        review.load(run.result)
        openPanel("simulate")
      })
      .catch((err: Error) => toast.error(err.message))
  }
  /* The header's islands and the run menu both answer to container queries now,
     so the menu's rows are matched to the header's breakpoints (`@md`, `@lg`) in
     CSS rather than measured here. The ResizeObserver that this page once kept
     to read the canvas's width in pixels is gone with that need. */
  /** A header button: opens its panel (out of the button itself), or closes it
      when it is open. */
  const toggleSheet = (p: SheetId) => (openPanels.has(p) ? dockRef.current?.close(p) : openPanel(p))
  const sheetActive = (p: SheetId) => openPanels.has(p)
  const warnings = issues.length - errors.length

  return (
    <WorkflowEditorProvider definition={definition} settings={settings} slug={wf.slug} projectId={wf.projectId} simulation={review.result} onSettings={setSettings}>
    <div className={cn("wf-scope relative flex min-h-0 flex-1 flex-col overflow-hidden", fullscreen.on && "fixed inset-0 z-40 h-dvh")}>

      <div className="flex min-h-0 flex-1">
        <BuilderDock
          handleRef={dockRef}
          initial={initialPanels}
          onOpenChange={setOpenPanels}
          meta={panelMeta}
          render={renderPanel}
          canvas={
        <div
          className="wf-canvas @container relative h-full min-h-0 min-w-0 flex-1"
          // Right-hand overlays (minimap, trace pill) move clear of the side sheet.
          style={{ "--wf-panel-offset": "0px" } as React.CSSProperties}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("application/wf-node")) {
              e.preventDefault()
              e.dataTransfer.dropEffect = "move"
            }
          }}
          onDrop={(e) => {
            const type = e.dataTransfer.getData("application/wf-node")
            if (!type) return
            e.preventDefault()
            const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY })
            addNode(type, { x: p.x - 116, y: p.y - 26 })
          }}
        >
      {/* ── Controls: floating islands over the canvas (a panel card beside it is never under them). ── */}
      <TopBar className="flex-wrap content-start gap-y-1.5">
        {/* One line, the height of every other island: back, name, a status dot, the live version. The slug is the name's tooltip.
            On a narrow canvas the whole bar wraps rather than pushing its last island under Save and Publish — the controls
            below are what somebody on a laptop reaches for, and `Settings` clipped to `Settin` was the first thing to go. */}
        <div className={cn(ISLAND, "max-w-full gap-1 pr-1 @2xl:max-w-[min(24rem,50%)]")}>
          <Button asChild variant="ghost" size="icon-xs" className="size-6 rounded-md text-[var(--wf-ink-3)] hover:bg-[var(--wf-panel-2)] hover:text-[var(--wf-ink)] dark:hover:bg-[var(--wf-panel-2)]">
            <Link to="/signals" aria-label="All signals">
              <ArrowLeftIcon className="size-3.5" />
            </Link>
          </Button>
          {wf.protected ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <LockIcon className="size-3 shrink-0 text-[var(--wf-ink-3)]" aria-label="Built-in, cannot be deleted" />
              </TooltipTrigger>
              <TooltipContent side="bottom">Built-in workflow: it can be edited or paused, not deleted.</TooltipContent>
            </Tooltip>
          ) : null}
          <h1 className="min-w-0 truncate text-[13px] font-semibold tracking-tight">
            <Link to={`/signals?tab=signals`} className="hover:underline" title={`${wf.name} \u00b7 ${wf.slug}${wf.description ? `\n${wf.description}` : ""}`}>
              {wf.name}
            </Link>
          </h1>
          <span className="wf-status-dot" data-status={wf.status} title={wf.status.replace("_", " ")} aria-label={`Status: ${wf.status.replace("_", " ")}`} />
          {dirty ? <span className="size-1.5 shrink-0 rounded-full bg-[var(--wf-warn)]" title="Unsaved changes" aria-label="Unsaved changes" /> : null}
          {data.versions[0] ? (
            <DropdownMenu>
              <DropdownMenuTrigger className="wf-mono ml-0.5 hidden h-6 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-[11px] text-[var(--wf-ink-3)] hover:bg-[var(--wf-panel-2)] hover:text-[var(--wf-ink)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--wf-accent)] @md:inline-flex">
                v{data.versions.find((v) => v.id === wf.activeVersionId)?.version ?? "?"}
                <ChevronDownIcon className="size-3 opacity-60" />
              </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="wf-scope max-h-[min(60vh,24rem)] w-[min(22rem,calc(100vw-1rem))] overflow-y-auto">
                  <DropdownMenuLabel className="text-xs text-[var(--wf-ink-3)]">Versions</DropdownMenuLabel>
                  {data.versions.map((v) => (
                    <DropdownMenuItem key={v.id} onSelect={() => openPanel("versions")} className="items-start">
                      <span className="grid min-w-0 gap-0.5">
                        <span className="flex items-center gap-1.5">
                          <span className="wf-mono text-xs font-medium">v{v.version}</span>
                          {v.id === wf.activeVersionId ? (
                            <Badge variant="outline" className="wf-pill h-4 px-1 text-[10px]" data-status="active">
                              live
                            </Badge>
                          ) : null}
                          <span className="text-[11px] text-[var(--wf-ink-3)]">{new Date(v.createdAt).toLocaleString()}</span>
                        </span>
                        <span className={cn("line-clamp-2 text-xs", v.note ? "text-[var(--wf-ink-2)]" : "italic text-[var(--wf-ink-3)]")}>{v.note || "No note"}</span>
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <span className="ml-0.5 hidden shrink-0 px-1.5 text-[11px] text-[var(--wf-ink-3)] @md:inline">draft only</span>
          )}
        </div>

        {/* The run, panel and publish islands: `ml-auto` right-aligns them, and the wrap keeps every one of them
            reachable when they no longer fit on one line beside the name. */}
        <div className="pointer-events-none ml-auto flex min-w-0 max-w-full flex-wrap items-start justify-end gap-1.5 @2xl:gap-2">

          <div className={cn(ISLAND, "hidden @md:flex")}>
            <IconButton label="Undo" shortcut="⌘Z" onClick={history.undo} disabled={!history.canUndo}>
              <Undo2Icon className="size-4" />
            </IconButton>
            <IconButton label="Redo" shortcut="⇧⌘Z" onClick={history.redo} disabled={!history.canRedo}>
              <Redo2Icon className="size-4" />
            </IconButton>
            <IconButton label={fullscreen.on ? "Exit full screen" : "Full screen"} shortcut="⇧F" onClick={fullscreen.toggle} active={fullscreen.on}>
              {fullscreen.on ? <Minimize2Icon className="size-4" /> : <Maximize2Icon className="size-4" />}
            </IconButton>

          </div>
          <div className={ISLAND}>
            {/* Checks: a dropdown with the validation issues and the editing tips. */}
            <Popover open={checksOpen} onOpenChange={setChecksOpen}>
              <PopoverTrigger asChild>
                <Button type="button" variant="ghost" size="sm" aria-label={`Checks: ${errors.length} errors, ${warnings} warnings`} className={headerButtonClass(checksOpen)}>
                  {errors.length ? (
                    <CircleAlertIcon className="size-3.5 text-[var(--wf-bad)]" />
                  ) : warnings ? (
                    <TriangleAlertIcon className="size-3.5 text-[var(--wf-warn)]" />
                  ) : (
                    <CircleCheckIcon className="size-3.5 text-[var(--wf-ok)]" />
                  )}
                  <span className="hidden @3xl:inline">Checks</span>
                  {issues.length ? <span className={cn("wf-mono text-[11px]", errors.length ? "text-[var(--wf-bad)]" : "text-[var(--wf-warn)]")}>{issues.length}</span> : null}
                  <ChevronDownIcon className="size-3 opacity-60" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="wf-scope max-h-[min(70vh,32rem)] w-[min(24rem,calc(100vw-1rem))] overflow-y-auto border-[var(--wf-line)] bg-[var(--wf-panel)] p-0 text-[var(--wf-ink)]">
                <OverviewPanel
                  issues={issues}
                  nodeCount={definition.nodes.length}
                  onSelectNode={(n) => {
                    setChecksOpen(false)
                    select(n)
                  }}
                />
              </PopoverContent>
            </Popover>
          </div>
          {/* Below @md the islands' buttons are all hidden and this one menu stands
              for them: three labelled buttons could not fit beside Save and
              Publish at that width, and clipping the third is how `Settings`
              became `Settin`. Menu items below carry the same set. */}
          <div className={cn(ISLAND, "hidden @md:flex")}>
            <Button type="button" variant="ghost" size="sm" aria-pressed={sheetActive("assistant")} onClick={() => toggleSheet("assistant")} className={cn(headerButtonClass(sheetActive("assistant")), "hidden @md:inline-flex")}>
              <SparklesIcon className="size-3.5" />
              <span className="hidden @3xl:inline">Assistant</span>
            </Button>
            {/* The draft as numbered steps and named branches, beside the canvas. */}
            <Button type="button" variant="ghost" size="sm" aria-pressed={sheetActive("outline")} onClick={() => toggleSheet("outline")} className={cn(headerButtonClass(sheetActive("outline")), "hidden @lg:inline-flex")}>
              <ListTreeIcon className="size-3.5" />
              <span className="hidden @3xl:inline">Outline</span>
            </Button>
            {/* Which steps write and read each state key; picking one spotlights them on the canvas. */}
            <Button type="button" variant="ghost" size="sm" aria-pressed={sheetActive("state")} onClick={() => toggleSheet("state")} className={cn(headerButtonClass(sheetActive("state")), "hidden @lg:inline-flex")}>
              <VariableIcon className="size-3.5" />
              <span className="hidden @3xl:inline">State</span>
            </Button>
            {/* Test: simulating the draft and the real runs, each in the sheet. */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="sm" aria-label="Test and runs" className={cn(headerButtonClass(sheetActive("simulate") || sheetActive("runs")), "hidden @md:inline-flex")}>
                  <FlaskConicalIcon className="size-3.5" />
                  <span className="hidden @3xl:inline">Test</span>
                  <ChevronDownIcon className="size-3 opacity-60" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="wf-scope w-64">
                <DropdownMenuItem onSelect={() => openPanel("simulate")}>
                  <BugPlayIcon /> <span className="grid"><span>Simulate</span><span className="text-xs text-[var(--wf-ink-3)]">Drive the draft with your own data</span></span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openPanel("runs")}>
                  <ActivityIcon /> <span className="grid"><span>Runs</span><span className="text-xs text-[var(--wf-ink-3)]">Live and past instances</span></span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button type="button" variant="ghost" size="sm" aria-pressed={sheetActive("events")} onClick={() => toggleSheet("events")} className={cn(headerButtonClass(sheetActive("events")), "hidden @lg:inline-flex")}>
              <ZapIcon className="size-3.5" />
              <span className="hidden @3xl:inline">Events</span>
            </Button>
            <Button type="button" variant="ghost" size="sm" aria-pressed={sheetActive("settings")} onClick={() => toggleSheet("settings")} className={cn(headerButtonClass(sheetActive("settings")), "hidden @lg:inline-flex")}>
              <SlidersHorizontalIcon className="size-3.5" />
              <span className="hidden @3xl:inline">Settings</span>
            </Button>
          </div>
          {/* Save and Publish stand on their own: a button group is already a frame, so no island around it. */}
          <div className="pointer-events-auto flex shrink-0 items-center gap-1.5">
            {/* Save is the one control that disappears before it gets clipped: the run menu carries it on a
                narrow canvas (the run menu's Save row appears below `@lg`), so nothing is lost by hiding it here. */}
          <Button type="button" variant="outline" size="sm" className="hidden h-8 gap-1.5 rounded-lg border-border bg-card px-3 text-xs font-medium shadow-[0_1px_2px_oklch(0_0_0/6%)] hover:bg-muted @lg:inline-flex [&_svg:not([class*='size-'])]:size-3.5" disabled={!dirty || save.isPending} onClick={() => void doSave()}>
            {save.isPending ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
            {dirty ? "Save" : "Saved"}
          </Button>
          <ButtonGroup className="rounded-lg shadow-[0_1px_2px_oklch(0_0_0/6%)]">
            <Button
              type="button"
              size="sm"
              aria-label="Publish"
              className="h-8 gap-1.5 rounded-l-lg px-3 text-xs font-medium has-[>svg]:px-3"
              disabled={publish.isPending}
              onClick={() => setPublishing(true)}
            >
              {publish.isPending ? <Loader2Icon className="size-3.5 animate-spin" /> : <RocketIcon className="size-3.5" />}
              <span className="hidden @md:inline">Publish</span>
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" size="sm" aria-label="Run options" className="h-8 rounded-r-lg border-l border-[color-mix(in_oklch,var(--wf-accent-ink)_25%,transparent)] px-1.5 has-[>svg]:px-1.5">
                  <ChevronDownIcon className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="wf-scope w-64">
                <DropdownMenuItem disabled={!wf.activeVersionId || wf.status === "active"} onSelect={() => setStatus.mutate("active")}>
                  <PlayIcon /> <span className="grid"><span>Activate</span><span className="text-xs text-[var(--wf-ink-3)]">{statusHelp("active", effects)}</span></span>
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!wf.activeVersionId || wf.status === "dry_run"} onSelect={() => setStatus.mutate("dry_run")}>
                  <SquareDashedMousePointerIcon /> <span className="grid"><span>Dry run</span><span className="text-xs text-[var(--wf-ink-3)]">{statusHelp("dry_run", effects)}</span></span>
                </DropdownMenuItem>
                <DropdownMenuItem disabled={wf.status !== "active" && wf.status !== "dry_run"} onSelect={() => setStatus.mutate("draining")}>
                  <HourglassIcon /> <span className="grid"><span>Drain</span><span className="text-xs text-[var(--wf-ink-3)]">{WORKFLOW_STATUS.draining.help}</span></span>
                </DropdownMenuItem>
                <DropdownMenuItem disabled={wf.status !== "active" && wf.status !== "dry_run" && wf.status !== "draining"} onSelect={() => setStatus.mutate("paused")}>
                  <PauseIcon /> <span className="grid"><span>Pause</span><span className="text-xs text-[var(--wf-ink-3)]">{WORKFLOW_STATUS.paused.help}</span></span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => openPanel("versions")}>
                  <HistoryIcon /> Versions
                </DropdownMenuItem>
                <DropdownMenuItem className="@lg:hidden" disabled={!dirty || save.isPending} onSelect={() => void doSave()}>
                  <SaveIcon /> {dirty ? "Save draft" : "Saved"}
                </DropdownMenuItem>
                {/* Phones: the header's sheet buttons are hidden, so they live here. */}
                {SHEETS.filter((t) => t.id !== "versions").map((t) => (
                  <DropdownMenuItem key={t.id} className="@md:hidden" onSelect={() => openPanel(t.id)}>
                    <t.icon /> {t.label}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                {wf.protected ? (
                  <>
                    <DropdownMenuItem disabled>
                      <LockIcon /> Built-in: can't be deleted
                    </DropdownMenuItem>
                  </>
                ) : (
                  <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
                    <Trash2Icon /> Delete workflow
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </ButtonGroup>
          </div>
        </div>
      </TopBar>
          <WorkflowCanvas
            definition={definition}
            nodeInfo={info}
            issues={issueByNode}
            activity={activity}
            pendingByNode={pendingByNode}
            traces={traces}
            selectedId={selected}
            onSelect={select}
            onChange={setDefinition}
            onConnectToEmpty={(from, at, screen) => setPicker({ from, at: { x: at.x, y: at.y - 26 }, screen })}
            onPaneDoubleClick={(at, screen) => setPicker({ at: { x: at.x - 116, y: at.y - 26 }, screen })}
            onPaneMenu={(at, screen) => setMenu({ kind: "pane", at, screen })}
            onNodeMenu={(nodeId, screen) => setMenu({ kind: "node", nodeId, screen })}
            showMiniMap={showMap && !isMobile && !review.reviewing}
            spotlight={spotlight}
            focusedSection={focusedSection}
            onFocusSection={focusSection}
            breakpoints={review.result ? review.breakpoints : undefined}
            onRunTrigger={wf.activeVersionId ? runTrigger : undefined}
            onEventCardClick={(kind, id) => {
              openPanel("events")
              setEventFocus(kind === "handler" ? id : null)
            }}
          >
          </WorkflowCanvas>
          <div className="pointer-events-none absolute inset-x-0 top-16 flex items-start justify-between gap-2 p-3 pr-[calc(var(--wf-panel-offset)+0.75rem)]">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button type="button" size="sm" onClick={(e) => openPicker(e.currentTarget)} className="pointer-events-auto shadow-[var(--wf-shadow)]">
                <PlusIcon className="size-3.5" /> {needsTrigger ? "Add trigger" : "Add step"}
              </Button>
              {sectionList.length > 0 ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" variant="outline" size="sm" aria-label="Focus a section" className="pointer-events-auto max-w-56 gap-1.5 border-[var(--wf-line)] bg-[var(--wf-panel)] shadow-[var(--wf-shadow)] hover:bg-[var(--wf-panel-2)] dark:bg-[var(--wf-panel)] dark:hover:bg-[var(--wf-panel-2)]">
                      <LayersIcon className="size-3.5 shrink-0" />
                      <span className="truncate">{sectionList.find((s) => s.id === focusedSection)?.title ?? "Sections"}</span>
                      <ChevronDownIcon className="size-3 shrink-0 opacity-60" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="wf-scope w-60">
                    <DropdownMenuLabel className="text-xs text-[var(--wf-ink-3)]">Focus a section</DropdownMenuLabel>
                    <DropdownMenuItem onSelect={() => focusSection(null)}>All sections</DropdownMenuItem>
                    {sectionList.map((s) => (
                      <DropdownMenuItem key={s.id} onSelect={() => focusSection(s.id)}>
                        <span className="wf-section-dot" style={{ "--wf-sec": s.css } as React.CSSProperties} />
                        <span className="min-w-0 flex-1 truncate">{s.title}</span>
                        <span className="wf-mono text-[10.5px] text-[var(--wf-ink-3)]">{definition.nodes.filter((n) => n.section === s.id).length}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              {spotlight ? (
                <div data-spotlight className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] py-1 pr-1 pl-3 text-xs shadow-[var(--wf-shadow)]">
                  <span className="min-w-0 truncate">
                    {activeStateKey !== null ? (
                      <>
                        Steps using <span className="wf-mono">state.{activeStateKey}</span>
                      </>
                    ) : (
                      "One section in focus"
                    )}
                  </span>
                  <Button type="button" variant="ghost" size="icon-xs" aria-label="Show every step" className="text-[var(--wf-ink-3)] hover:bg-[var(--wf-panel-2)] hover:text-[var(--wf-ink)] dark:hover:bg-[var(--wf-panel-2)]" onClick={() => (activeStateKey !== null ? focusStateKey(null) : focusSection(null))}>
                    <XIcon className="size-3.5" />
                  </Button>
                </div>
              ) : null}
            </div>
            {activity ? (
              <div className="pointer-events-auto flex items-center gap-2 rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] py-1 pr-1 pl-3 text-xs shadow-[var(--wf-shadow)]">
                <span className="size-1.5 rounded-full bg-[var(--wf-accent)]" />
                {inspected ? "Tracing a run" : "Showing simulation path"}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Clear trace"
                  className="text-[var(--wf-ink-3)] hover:bg-[var(--wf-panel-2)] hover:text-[var(--wf-ink)] dark:hover:bg-[var(--wf-panel-2)]"
                  onClick={() => {
                    setInspected(null)
                    review.clear()
                  }}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
            ) : null}
          </div>
          <div className="pointer-events-none absolute bottom-3 left-3">
            <CanvasControls onLayout={() => void tidy()} busy={tidying} direction={direction} onDirection={(d) => void tidy(d)} showMap={showMap} onToggleMap={() => setShowMap((v) => !v)} />
          </div>
          {definition.nodes.length === 0 && needsTrigger ? (
            <div className="pointer-events-none absolute inset-0 grid place-items-center">
              <div className="wf-rise pointer-events-auto max-w-sm rounded-xl border border-dashed border-[var(--wf-line-strong)] bg-[var(--wf-panel)] p-6 text-center">
                <p className="text-sm font-semibold">An empty workflow</p>
                <p className="mt-1 text-[13px] text-[var(--wf-ink-2)]">Start with what kicks it off: an event such as an inbound call, a schedule, a poll of a list, or a manual start. Steps follow from the trigger.</p>
                <Button type="button" size="sm" onClick={(e) => openPicker(e.currentTarget)} className="mt-4">
                  <PlusIcon className="size-3.5" /> Add a trigger
                </Button>
              </div>
            </div>
          ) : null}

        </div>
          }
        />
      </div>

      <CanvasMenu
        target={menu}
        onClose={() => setMenu(null)}
        canPaste={copied !== null}
        onAddStep={(m) => setPicker({ at: { x: m.at.x - 116, y: m.at.y - 26 }, screen: m.screen })}
        onPaste={(m) => pasteNode({ x: m.at.x - 116, y: m.at.y - 26 })}
        onTidy={() => void tidy()}
        onCopy={copyNode}
        onDuplicate={(id) => {
          const node = definition.nodes.find((n) => n.id === id)
          if (node) duplicateNode(node)
          const trigger = definition.triggers.find((t) => triggerCardId(t.id) === id)
          if (trigger) duplicateTrigger(trigger)
        }}
        onDelete={deleteNode}
      />
      <NodePickerPopover
        at={picker?.screen ?? null}
        onClose={() => setPicker(null)}
        nodeTypes={allTypes}
        title={picker?.from ? "Connect to a new step" : needsTrigger ? "Add a trigger" : "Add a step or trigger"}
        onPick={(type) => addNode(type, picker?.at, picker?.from)}
        // Nothing links into a trigger, so a connection dropped on empty canvas offers steps only.
        onPickTrigger={picker?.from ? undefined : (type) => addTrigger(type, picker?.at)}
        triggersOnly={needsTrigger && !picker?.from}
      />
      <PublishDialog
        open={publishing}
        workflowId={wf.id}
        nextVersion={(data.versions[0]?.version ?? 0) + 1}
        publishing={publish.isPending}
        draft={definition}
        migrateByDefault={Boolean(wf.protected)}
        onOpenChange={setPublishing}
        onPublish={async (note, migrate) => {
          if (dirty) await doSave()
          // Errors are toasted by the hook; rethrow so the dialog keeps the note.
          await publish.mutateAsync({ note, migrate })
          setPublishing(false)
        }}
      />
      <DeleteWorkflowDialog
        workflow={deleting ? { id: wf.id, name: wf.name, slug: wf.slug } : null}
        onOpenChange={(open) => !open && setDeleting(false)}
        onDeleted={() => {
          leaving.current = true
          navigate("/signals")
        }}
      />
    </div>
    </WorkflowEditorProvider>
  )
}

/** The builder's top bar, drawn above the canvas (the harness has no header slot for a page to claim). */
/** The builder's controls float over the canvas as islands instead of a bar
    across it: the canvas runs under them to the top edge. The row itself lets
    the pointer through to the canvas; only the islands take it. */
/**
 * Fullscreen builder: the editor is pinned over the app (so dialogs, popovers
 * and tooltips, which portal to <body>, still show), and the browser goes
 * fullscreen too where it allows it. Leaving browser fullscreen (Esc) leaves both.
 */
function useFullscreen() {
  const [on, setOn] = React.useState(false)
  React.useEffect(() => {
    const onChange = () => {
      if (!document.fullscreenElement) setOn(false)
    }
    document.addEventListener("fullscreenchange", onChange)
    return () => document.removeEventListener("fullscreenchange", onChange)
  }, [])
  const toggle = React.useCallback(() => {
    setOn((v) => {
      if (v) {
        if (document.fullscreenElement) void document.exitFullscreen()
      } else if (document.fullscreenEnabled && !document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(() => undefined)
      }
      return !v
    })
  }, [])
  return { on, toggle }
}

const COPIED_STEP_KEY = "wf_copied_step"

/** The step on the builder's clipboard, shared across tabs through localStorage. */
function readCopiedStep(): WorkflowNode | null {
  try {
    const v = JSON.parse(localStorage.getItem(COPIED_STEP_KEY) ?? "null") as WorkflowNode | null
    return v && typeof v === "object" && typeof v.type === "string" && typeof v.id === "string" ? v : null
  } catch {
    return null
  }
}

/**
 * Step types by name, each carrying the names its stored values are said as:
 * a field that picks an MCP server or a signal may hold the row's id (the
 * runtime takes an id as well as a name or slug), and the card says the row's
 * name. Rides on the type's info because that is what every card measurement
 * and drawing already receives.
 */
function nodeTypeMap(list: NodeTypeInfo[] | undefined, servers: McpServerDef[], signals: Array<{ id: string; name: string }>): Map<string, NodeTypeInfo> {
  const named: Partial<Record<FieldSource, Record<string, string>>> = {
    mcpServers: Object.fromEntries(servers.map((s) => [s.id, s.name])),
    signals: Object.fromEntries(signals.map((s) => [s.id, s.name])),
  }
  return new Map(
    (list ?? []).map((t) => {
      const labels = Object.fromEntries(t.fields.flatMap((f) => (f.source && named[f.source] ? [[f.key, named[f.source]!]] : [])))
      return [t.type, Object.keys(labels).length ? { ...t, labels } : t]
    }),
  )
}

/** True when any two cards (steps or triggers) sit closer than `gap`, or a step has no position yet. */
function overlaps(def: WorkflowDefinition, info: Map<string, NodeTypeInfo>, gap = 12): boolean {
  if (info.size === 0) return false
  if (def.nodes.some((n) => !n.position)) return true
  const triggers = triggerPositions(def)
  const boxes = [
    ...def.nodes.map((n) => ({ x: n.position!.x, y: n.position!.y, w: NODE_W, h: nodeHeight(n, info.get(n.type), directionOf(def)) })),
    ...def.triggers.flatMap((t) => {
      const at = triggers.get(t.id)
      return at ? [{ x: at.x, y: at.y, w: NODE_W, h: triggerHeight(t) }] : []
    }),
  ]
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]
      const b = boxes[j]
      if (a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap) return true
    }
  return false
}
