/* ── /graph — every running thread as one graph ──
   Who started whom, and who is waiting on you: threads under their projects,
   the asks and workflow runs each one started, and the subagents working
   inside it. The drawing is `threadGraph` (lib/thread/thread-graph), the same
   read-only `InteractiveFlowchart` a workflow run draws with; this page only
   gathers its inputs, holds the connections that bring transcripts, and says
   what the selected node is. A click selects, a double-click opens, and the
   card's buttons open the thread here, in a new tab or to the side. Lazy, like
   every page: `@xyflow/react` rides it. */
import * as React from "react"
import { Activity, ArrowDown, ArrowRight, BellRing, Columns2, FolderTree, Layers, NetworkIcon, Search, SquareArrowOutUpRight, X } from "lucide-react"
import { useNavigate } from "react-router"

import { Empty } from "@/components/empty"
import { AgentIcon, ProjectIcon } from "@/components/entity-icon"
import { ErrorNote } from "@/components/error-note"
import { CanvasIconButton, CanvasIsland, CanvasIslandSeparator, CanvasTopBar, canvasHeaderButtonClass } from "@/components/canvas-toolbar"
import { HoldThreads } from "@/components/threads-graph/hold-threads"
import { useGraphSnapshot } from "@/components/threads-graph/use-graph-snapshot"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { useIsMobile } from "@/hooks/use-device"
import type { Actions } from "@/lib/actions"
import { InteractiveFlowchart } from "@/lib/openui/interactive-flowchart"
import { useAgents, useAllProjects } from "@/lib/queries/catalog"
import { projectPath, threadPath } from "@/lib/router"
import { activityAt, relativeAge, type SessionMeta } from "@/lib/settings"
import { agentStateIn, type AgentState } from "@/lib/thread/statuses"
import {
  isActiveState,
  needsYouState,
  STATE_HINT,
  threadGraph,
  type GraphScope,
  type ThreadGraphNode,
} from "@/lib/thread/thread-graph"
import { openBeside, openInNewTab } from "@/lib/workspace/open-threads"

/** How many threads the page opens a connection to for their workers: each
    one replays a window of its journal, so the cost is bounded here. */
const HOLD_LIMIT = 12
const ALL_PROJECTS = "__all__"

const SCOPES: { value: GraphScope; label: string; icon: typeof Activity }[] = [
  { value: "active", label: "Active", icon: Activity },
  { value: "needs-you", label: "Needs you", icon: BellRing },
  { value: "all", label: "All", icon: Layers },
]

type Direction = "down" | "right"

export function ThreadsGraphPage({ actions, loading }: { actions: Actions; loading: boolean }) {
  const navigate = useNavigate()
  const projects = useAllProjects()
  const agents = useAgents()
  const mobile = useIsMobile()
  const [scope, setScope] = React.useState<GraphScope>("active")
  const [query, setQuery] = React.useState("")
  const [projectId, setProjectId] = React.useState<string | null>(null)
  const [direction, setDirection] = React.useState<Direction>("down")
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const { state, error, retry } = useGraphSnapshot(actions)

  const states = React.useMemo(() => {
    const map = new Map<string, AgentState>()
    for (const s of state.sessions) map.set(s.id, agentStateIn(state, s))
    return map
  }, [state])

  const graph = React.useMemo(
    () => threadGraph({ sessions: state.sessions, threads: state.threads, states, projects, scope, projectId, query }),
    [state, states, projects, scope, projectId, query]
  )

  const live = React.useMemo(
    () => state.sessions.filter((s) => !s.draft && !s.deletedAt && (!projectId || s.projectId === projectId)),
    [state.sessions, projectId]
  )
  const counts = React.useMemo(() => {
    let active = 0
    let needsYou = 0
    for (const s of live) {
      const st = states.get(s.id) ?? "idle"
      if (isActiveState(st)) active++
      if (needsYouState(st)) needsYou++
    }
    return { active, needsYou }
  }, [live, states])

  /* Top-level threads at work: their transcripts are where workers live. A
     child's workers are its own thread's, reached by opening it. */
  const held = React.useMemo(
    () =>
      live
        .filter((s) => !s.parentSessionId && isActiveState(states.get(s.id) ?? "idle"))
        .slice(0, HOLD_LIMIT)
        .map((s) => s.id),
    [live, states]
  )

  /* Faces and facts for the drawing: a project wears its logo and says its
     description, a thread its agent's mark and what it is running on. Added
     here because the graph builder stays free of React. */
  const drawn = React.useMemo(() => {
    const sessionById = new Map(state.sessions.map((s) => [s.id, s]))
    return graph.nodes.map((node): ThreadGraphNode => {
      if (node.kind === "project") {
        const project = projects.find((p) => p.id === node.projectId)
        const threads = live.filter((s) => s.projectId === node.projectId)
        const busy = threads.filter((s) => isActiveState(states.get(s.id) ?? "idle")).length
        return {
          ...node,
          glyph: <ProjectIcon project={project} className="size-8 text-base" />,
          text: project?.description?.trim() || undefined,
          facts: [`${busy} active`, `${threads.length} threads`],
        }
      }
      if (node.kind !== "thread" || !node.open) return node
      const s = sessionById.get(node.open)
      if (!s) return node
      const st = states.get(s.id) ?? "idle"
      const facts = [
        agents.find((a) => a.id === s.agentId)?.name ?? s.agentId,
        s.model || null,
        s.effort ? `effort ${s.effort}` : null,
        s.context && s.context.size > 0 ? `ctx ${Math.round((s.context.used / s.context.size) * 100)}%` : null,
        ((age) => (age === "now" ? "active now" : `${age} ago`))(relativeAge(activityAt(s))),
        s.peerCount ? `${s.peerCount} viewing` : null,
      ].filter((f): f is string => Boolean(f))
      return {
        ...node,
        glyph: <AgentIcon agentId={s.agentId} className="size-8" />,
        text: s.lastTurnError ? s.lastTurnError : node.hint,
        accent: st === "failed" || st === "held" ? "error" : st === "waiting" ? "warn" : st === "running" ? "info" : "neutral",
        facts,
      }
    })
  }, [graph, projects, live, states, state.sessions, agents])

  const byNode = React.useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph])
  const selected = selectedId ? byNode.get(selectedId) : undefined
  // A pick that left the drawing (filtered out, finished) is no pick.
  React.useEffect(() => {
    if (selectedId && !byNode.has(selectedId)) setSelectedId(null)
  }, [selectedId, byNode])

  const pathOf = (node: ThreadGraphNode | undefined): string | null =>
    node?.kind === "project" && node.projectId ? projectPath(node.projectId) : node?.open ? threadPath(node.open) : null

  const filtered = query.trim() !== "" || projectId !== null
  const projectName = projectId ? (projects.find((p) => p.id === projectId)?.name ?? "Project") : "All projects"

  const empty = !(loading && state.sessions.length === 0) && graph.nodes.length === 0

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <HoldThreads ids={held} />
      {/* The canvas is the page; everything else floats over it. */}
      <div className="absolute inset-0 flex flex-col">
        {graph.nodes.length > 0 && (
          <InteractiveFlowchart
            nodes={drawn}
            edges={graph.edges}
            direction={direction}
            fill
            readOnly
            selectedId={selectedId}
            onNodeClick={(id) => setSelectedId((current) => (current === id ? null : id))}
            onNodeDoubleClick={(id) => {
              const path = pathOf(byNode.get(id))
              if (path) void navigate(path)
            }}
            onPaneClick={() => setSelectedId(null)}
          />
        )}
      </div>

      {(loading && state.sessions.length === 0) || empty ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 pt-[var(--app-header-h)]">
          {loading && state.sessions.length === 0 ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Spinner /> Loading threads…
            </div>
          ) : (
            <Empty size="lg" icon={NetworkIcon}>
              {filtered
                ? "No thread matches this filter."
                : scope === "active"
                  ? "Nothing is running right now. Switch to All to see every thread with a live agent."
                  : scope === "needs-you"
                    ? "Nothing is waiting on you."
                    : "No thread has a live agent right now."}
            </Empty>
          )}
        </div>
      ) : null}

      <CanvasTopBar className="top-[var(--app-header-h)] flex-wrap @panel-sm:flex-nowrap">
        {/* One line at the island's own height, as the signals builder's title
            is: a second line of caption inside a 32px pill was squeezed against
            both edges. The counts sit beside the name as quiet figures, and
            "need you" takes the warning ink only when something does. */}
        <CanvasIsland className="max-w-full gap-1.5 ps-2 pe-2.5 @panel-sm:max-w-[min(28rem,45%)]">
          <NetworkIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <h1 className="shrink-0 text-[13px] font-semibold tracking-tight">Thread graph</h1>
          <CanvasIslandSeparator className="hidden @panel-sm:block" />
          <p className="hidden min-w-0 truncate text-xs text-muted-foreground tabular-nums @panel-sm:block">
            {graph.nodes.length} {graph.nodes.length === 1 ? "node" : "nodes"}
            <span aria-hidden> · </span>
            {counts.active} active
            <span aria-hidden> · </span>
            <span className={counts.needsYou > 0 ? "font-medium text-warning" : undefined}>
              {counts.needsYou} {counts.needsYou === 1 ? "needs" : "need"} you
            </span>
          </p>
        </CanvasIsland>

        <div role="toolbar" aria-label="Thread graph filters" className="pointer-events-none flex min-w-0 flex-wrap items-start justify-end gap-2 @panel-sm:ms-auto">
          <CanvasIsland aria-label="Which threads" role="group">
            {SCOPES.map((s) => (
              <Button
                key={s.value}
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={scope === s.value}
                onClick={() => setScope(s.value)}
                className={canvasHeaderButtonClass(scope === s.value)}
              >
                <s.icon className="size-3.5" />
                <span className={scope === s.value ? "" : "hidden @panel-md:inline"}>{s.label}</span>
                {s.value !== "all" && (
                  <span className="font-mono text-[11px] text-muted-foreground">{s.value === "active" ? counts.active : counts.needsYou}</span>
                )}
              </Button>
            ))}
          </CanvasIsland>

          <CanvasIsland role="group" aria-label="Filter" className="gap-1">
            <div className="relative w-40 @panel-md:w-52">
              <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter by title…"
                aria-label="Filter threads by title"
                className="h-8 border-transparent bg-transparent ps-8 shadow-none focus-visible:border-border"
              />
            </div>
            <CanvasIslandSeparator />
            <Select value={projectId ?? ALL_PROJECTS} onValueChange={(v) => setProjectId(!v || v === ALL_PROJECTS ? null : v)}>
              <SelectTrigger size="sm" className="h-8 w-40 border-transparent bg-transparent shadow-none" aria-label="Project">
                <SelectValue>
                  <span className="flex min-w-0 items-center gap-1.5">
                    {projectId ? <ProjectIcon project={projects.find((p) => p.id === projectId)} className="size-4" /> : <FolderTree className="size-3.5 text-muted-foreground" />}
                    <span className="truncate">{projectName}</span>
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_PROJECTS}>All projects</SelectItem>
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    <span className="flex min-w-0 items-center gap-2">
                      <ProjectIcon project={p} className="size-4" />
                      <span className="truncate">{p.name}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {filtered && (
              <CanvasIconButton
                label="Clear filters"
                onClick={() => {
                  setQuery("")
                  setProjectId(null)
                }}
              >
                <X className="size-4" />
              </CanvasIconButton>
            )}
          </CanvasIsland>

          <CanvasIsland role="group" aria-label="Layout">
            <CanvasIconButton label="Flow top to bottom" active={direction === "down"} onClick={() => setDirection("down")}>
              <ArrowDown className="size-4" />
            </CanvasIconButton>
            <CanvasIconButton label="Flow left to right" active={direction === "right"} onClick={() => setDirection("right")}>
              <ArrowRight className="size-4" />
            </CanvasIconButton>
          </CanvasIsland>
        </div>
      </CanvasTopBar>

      {error ? (
        <div className="absolute inset-x-3 top-[calc(var(--app-header-h)+4rem)] z-20 @panel-sm:start-auto @panel-sm:w-96">
          <CanvasIsland className="block p-0">
            <ErrorNote error={error} onRetry={retry} />
          </CanvasIsland>
        </div>
      ) : null}

      {selected && (
        <NodeCard
          node={selected}
          session={selected.open ? state.sessions.find((s) => s.id === selected.open) : undefined}
          state={selected.open ? (states.get(selected.open) ?? "idle") : undefined}
          agentName={(id) => agents.find((a) => a.id === id)?.name ?? id}
          childCount={graph.edges.filter((e) => e.from === selected.id).length}
          path={pathOf(selected)}
          beside={!mobile}
          onOpen={(path) => void navigate(path)}
          onClose={() => setSelectedId(null)}
        />
      )}
    </div>
  )
}

const KIND_LABEL: Record<ThreadGraphNode["kind"], string> = {
  project: "Project",
  thread: "Thread",
  run: "Workflow run",
  worker: "Subagent",
  pending: "Pending step",
  fold: "Subagent batch",
}

/** What the selected node is, over the canvas: its facts and the three ways to open it. */
function NodeCard({
  node,
  session,
  state,
  agentName,
  childCount,
  path,
  beside,
  onOpen,
  onClose,
}: {
  node: ThreadGraphNode
  /** The thread the node opens — its own, or the parent of a worker. */
  session: SessionMeta | undefined
  state: AgentState | undefined
  agentName: (id: string) => string
  childCount: number
  path: string | null
  beside: boolean
  onOpen: (path: string) => void
  onClose: () => void
}) {
  const own = node.kind === "thread"
  const facts: [string, string][] = []
  if (own && state) facts.push(["State", STATE_HINT[state]])
  else if (node.hint) facts.push(["State", node.hint])
  if (session && node.kind !== "project") {
    if (!own) facts.push(["In thread", session.title || "Thread"])
    facts.push(["Agent", agentName(session.agentId)])
    if (session.model) facts.push(["Model", session.model])
    facts.push(["Last activity", relativeAge(activityAt(session))])
  }
  if (childCount > 0) facts.push([node.kind === "project" ? "Threads" : "Started", String(childCount)])
  const error = own ? session?.lastTurnError : null
  const openLabel = node.kind === "project" ? "Open project" : own ? "Open thread" : "Open parent thread"

  return (
    <aside
      className="absolute inset-x-3 bottom-3 z-20 grid max-h-[60%] gap-3 overflow-y-auto rounded-xl border bg-card/95 p-4 text-sm shadow-lg backdrop-blur @panel-sm:inset-x-auto @panel-sm:end-3 @panel-sm:top-[calc(var(--app-header-h)+4rem)] @panel-sm:bottom-auto @panel-sm:max-h-[calc(100%-var(--app-header-h)-5rem)] @panel-sm:w-72"
      aria-label="Selected node"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs text-muted-foreground">{KIND_LABEL[node.kind]}</div>
          <div className="font-medium [overflow-wrap:anywhere]">{node.label}</div>
        </div>
        <Button variant="ghost" size="icon-xs" onClick={onClose} aria-label="Close">
          <X />
        </Button>
      </div>
      {facts.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
          {facts.map(([key, value]) => (
            <React.Fragment key={key}>
              <dt className="text-muted-foreground">{key}</dt>
              <dd className="min-w-0 truncate" title={value}>
                {value}
              </dd>
            </React.Fragment>
          ))}
        </dl>
      )}
      {error && <p className="line-clamp-3 text-xs text-destructive" title={error}>{error}</p>}
      {path && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => onOpen(path)}>
            {openLabel}
          </Button>
          <Button variant="outline" size="icon-sm" title="Open in new tab" aria-label="Open in new tab" onClick={() => openInNewTab(path) || onOpen(path)}>
            <SquareArrowOutUpRight />
          </Button>
          {beside && (
            <Button variant="outline" size="icon-sm" title="Open to the side" aria-label="Open to the side" onClick={() => openBeside(path) || onOpen(path)}>
              <Columns2 />
            </Button>
          )}
        </div>
      )}
    </aside>
  )
}
