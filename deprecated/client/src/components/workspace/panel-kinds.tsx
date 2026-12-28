/* Icons and chrome per panel kind. Kept beside the registry rather than inside
   `lib/workspace/panels.ts`, which stays a pure storage schema — a serialized
   layout has no business importing a component. */
import {
  ActivityIcon,
  AppWindowIcon,
  BellIcon,
  BotIcon,
  GlobeIcon,
  MessageSquareIcon,
  NetworkIcon,
  SquareKanbanIcon,
  SquarePenIcon,
  SquareTerminalIcon,
  RadioTowerIcon,
  type LucideIcon,
} from "lucide-react"

import { AgentIcon, ProjectIcon } from "@/components/entity-icon"
import { SETTINGS_OVERVIEW, sectionMeta, sectionOf } from "@/components/settings/sections"
import { useAllProjects, useProjects } from "@/lib/queries/catalog"
import { useSessionMeta } from "@/lib/store"
import { cn } from "@/lib/utils"
import { pageKey, type PanelDescriptor, type PanelKind } from "@/lib/workspace/panels"

/** What a *kind* looks like — the answer where there is no instance to ask
    about, which is the "open a panel" menu. An open panel is `PanelIcon`. */
export const PANEL_ICONS: Record<PanelKind, LucideIcon> = {
  chat: MessageSquareIcon,
  terminal: SquareTerminalIcon,
  web: AppWindowIcon,
  tasks: SquareKanbanIcon,
  page: AppWindowIcon,
  browser: GlobeIcon,
}

/** A page tab wears the mark its sidebar row wears — the section's icon for a
    settings page, the project's own face for a project, the console's pen —
    so a tab and the row that opened it are visibly the same place. Keyed on
    the route's first segment, the same split `pageKey` makes. */
const PAGE_ICONS: Record<string, LucideIcon> = {
  home: SquarePenIcon,
  board: SquareKanbanIcon,
  signals: RadioTowerIcon,
  notifications: BellIcon,
  agents: BotIcon,
  graph: NetworkIcon,
}

function PageIcon({ path, className }: { path: string; className?: string }) {
  const [, first = "", second = ""] = path.split("?")[0].split("/")
  const projects = useProjects()
  if (first === "settings") {
    const section = sectionOf(second)
    const Icon = section ? sectionMeta(section).icon : SETTINGS_OVERVIEW.icon
    return <Icon className={className} />
  }
  if (first === "projects")
    return <ProjectIcon project={projects.find((p) => p.id === second)} className={className} />
  if (first === "t") return <ActivityIcon className={className} />
  const Icon = PAGE_ICONS[pageKey(path)] ?? AppWindowIcon
  return <Icon className={className} />
}

/**
 * The mark an **open** panel wears.
 *
 * A chat panel is a thread, and its face pairs the agent mark with the
 * project's mark. Both come from the cached catalogs through the shared
 * `entity-icon.tsx` renderers, so tabs identify the runtime and its workspace.
 *
 * Every other kind *is* its kind — an IDE is an IDE — so it keeps the kind
 * glyph above.
 */
export function PanelIcon({
  panel,
  className = "size-3.5",
}: {
  panel: PanelDescriptor | null
  className?: string
}) {
  /* Unconditional, because a hook is: a non-chat panel asks for a session that
     does not exist and gets nothing, which is the same answer as not asking. */
  const meta = useSessionMeta(panel?.kind === "chat" ? panel.sessionId : "")
  if (!panel) return null
  if (panel.kind === "chat")
    return (
      <ChatPanelIcon
        agentId={meta?.agentId}
        projectId={meta?.projectId}
        className={cn("shrink-0", className)}
      />
    )
  if (panel.kind === "page") return <PageIcon path={panel.path} className={cn("shrink-0", className)} />
  const Icon = PANEL_ICONS[panel.kind]
  return <Icon className={cn("shrink-0", className)} />
}

export function ChatPanelIcon({
  agentId,
  projectId,
  className,
}: {
  agentId?: string
  projectId?: string
  className: string
}) {
  /* Every connected server's: a strip and a list hold threads of all of them,
     and only a thread's own subtree is pointed at its server. */
  const projects = useAllProjects()
  const project = projects.find((candidate) => candidate.id === projectId)
  return (
    <span data-mark-pair="" className="inline-flex shrink-0 items-center -space-x-1">
      <AgentIcon agentId={agentId} className={className} />
      {projectId && <ProjectIcon project={project} className={className} />}
    </span>
  )
}
