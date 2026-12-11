/* -- The list column --
   What the rail's scope opens: the threads of one project, every thread
   ("All", which is exactly Classic's list -- `NavContent`), or the settings
   sections while the gear has them on (`nav.settingsNav`, the shell's own
   toggle -- the column never reads the route).

   The project's list is the sidebar's own parts narrowed to one project: the
   same tiers (`deriveTiers`, so the reader's sort, filter, period and pin
   settings all hold), the same memoized rows (`ThreadList`) and the same
   per-list environment ThreadSidebar provides. What it does not repeat is
   what only makes sense across projects: the server switcher, the per-server
   split and the project sections. */
import * as React from "react"
import { Archive, ChevronRight, EyeOff, PanelsTopLeft, Pin, Plus } from "lucide-react"
import { useNavigate } from "react-router"
import { ProjectIcon } from "@/components/entity-icon"
import { PaletteButton } from "@/components/shell/brand"
import { SettingsNav, SidebarNav, ThreadSidebar } from "@/components/thread-sidebar"
import { SidebarEnvContext, type SidebarEnv } from "@/components/sidebar/env"
import { FoldableGroup } from "@/components/sidebar/groups"
import { deriveTiers } from "@/components/sidebar/tiers"
import { ThreadList } from "@/components/sidebar/thread-list"
import type { ThreadStatus } from "@/components/sidebar/thread-row"
import { EmptyTrash } from "@/components/sidebar/trash"
import { useUnreadIds } from "@/components/sidebar/activity"
import { ViewMenu } from "@/components/sidebar/view"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { SidebarGroup, SidebarGroupLabel } from "@/components/ui/sidebar"
import { SidebarGroupsSkeleton } from "@/components/ui/skeletons"
import { Spinner } from "@/components/ui/spinner"
import { useAway } from "@/hooks/use-app-visible"
import type { Actions } from "@/lib/actions"
import { setLayoutOption, useLayoutOptions } from "@/lib/layout-options"
import { usePins } from "@/lib/pins"
import { projectPath } from "@/lib/router"
import type { Project, SessionMeta } from "@/lib/settings"
import { useStoreSelect } from "@/lib/store"
import { useLiveSessions, useThreadStatuses } from "@/lib/thread/statuses"
import { cn } from "@/lib/utils"
import { openWithGesture } from "@/lib/workspace/open-gesture"
import { useActiveChat, useOpenThreads } from "@/lib/workspace/open-threads"

/** The column's header row: what the column is showing, the project's two
    doors (a thread here, its page), and the palette. A drag region, level with
    the tab strip. */
export function RailListHeader({
  title,
  project,
  paletteChord,
  onOpenPalette,
  onNewInProject,
}: {
  title: string
  project?: Project
  paletteChord: string
  onOpenPalette: () => void
  onNewInProject: (projectId: string) => void
}) {
  const navigate = useNavigate()
  return (
    <div data-drag-region className="flex h-[var(--app-header-row-h)] min-w-0 items-center gap-2 pl-3">
      {/* The initial is 0.55em of its parent's size (entity-icon.tsx). */}
      {project && (
        <span className="shrink-0 text-xl leading-none">
          <ProjectIcon project={project} className="size-5" />
        </span>
      )}
      <h2 className="min-w-0 truncate text-sm font-medium" title={title}>
        {title}
      </h2>
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        {project && (
          <>
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground"
              title={`New thread in ${project.name}`}
              aria-label={`New thread in ${project.name}`}
              onClick={() => onNewInProject(project.id)}
            >
              <Plus />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground"
              title="Open the project's page"
              aria-label={`Open ${project.name}'s page`}
              onClick={(event) => {
                const path = projectPath(project.id)
                if (openWithGesture(event, path)) return
                void navigate(path)
              }}
            >
              <PanelsTopLeft />
            </Button>
          </>
        )}
        <PaletteButton chord={paletteChord} onOpen={onOpenPalette} />
      </div>
    </div>
  )
}

/** The column's body for the scope in front. */
export function RailListBody({
  settingsNav,
  onBackFromSettings,
  actions,
  loading,
  onNewThread,
  project,
  onNewInProject,
}: {
  settingsNav: boolean
  onBackFromSettings: () => void
  actions: Actions
  loading: boolean
  onNewThread: () => void
  project?: Project
  onNewInProject: (projectId: string) => void
}) {
  if (settingsNav) return <SettingsNav onBack={onBackFromSettings} />
  /* The nav rows stay above the list in every scope: the scope narrows the
     threads, nothing else. */
  return (
    <>
      <SidebarNav onNewThread={onNewThread} />
      {loading ? (
        <SidebarGroupsSkeleton />
      ) : project ? (
        <ProjectThreads project={project} actions={actions} onNewThread={() => onNewInProject(project.id)} />
      ) : (
        <ThreadSidebar actions={actions} />
      )}
    </>
  )
}

function ProjectThreads({
  project,
  actions,
  onNewThread,
}: {
  project: Project
  actions: Actions
  onNewThread: () => void
}) {
  const sessions = useLiveSessions()
  const statuses = useThreadStatuses()
  const pins = usePins()
  const options = useLayoutOptions()
  const { sidebarSort: sort, sidebarFilter: filter, sidebarWithin: within } = options
  const activeThreadId = useActiveChat()
  const openIds = useOpenThreads()
  const away = useAway()
  const unread = useUnreadIds(sessions, statuses, away ? null : activeThreadId)

  const status = React.useCallback(
    (session: SessionMeta): ThreadStatus => statuses.get(session.id) ?? "idle",
    [statuses]
  )
  const inProject = React.useCallback((session: SessionMeta) => session.projectId === project.id, [project.id])
  const projectNames = React.useMemo(() => new Map([[project.id, project.name]]), [project.id, project.name])
  const projectLogos = React.useMemo(
    () => new Map([[project.id, project.logoUrl ?? ""]]),
    [project.id, project.logoUrl]
  )

  const { trashed, closed, pinned, filed, hidden } = React.useMemo(
    () =>
      deriveTiers({
        sessions,
        inSpace: inProject,
        filter,
        tag: options.sidebarTag,
        showHidden: options.sidebarShowHidden,
        within,
        sort,
        unread,
        statuses,
        pins,
        projectNames,
      }),
    [sessions, inProject, filter, options.sidebarTag, options.sidebarShowHidden, within, sort, unread, statuses, pins, projectNames]
  )

  const needsYou = React.useMemo(
    () =>
      filed.filter((session) => {
        const state = statuses.get(session.id)
        return state === "waiting" || state === "failed"
      }).length,
    [filed, statuses]
  )

  /* Sub threads (asks, workflow steps) are drawn under their parent's row. */
  const children = React.useMemo(() => {
    const byParent = new Map<string, SessionMeta[]>()
    for (const session of sessions) {
      if (!session.parentSessionId || session.deletedAt || session.draft) continue
      const list = byParent.get(session.parentSessionId) ?? []
      list.push(session)
      byParent.set(session.parentSessionId, list)
    }
    for (const list of byParent.values()) list.sort((a, b) => a.createdAt - b.createdAt)
    return byParent
  }, [sessions])
  const pinSet = React.useMemo(() => new Set(pins), [pins])
  const env = React.useMemo<SidebarEnv>(
    () => ({ actions, status, pinSet, projectNames, projectLogos, children, unread }),
    [actions, status, pinSet, projectNames, projectLogos, children, unread]
  )

  /* The tabs and the thread in front are loaded on sight, as the full list
     does, so a tab of this project never goes missing from it. */
  React.useEffect(() => {
    const needed = [...openIds, activeThreadId].filter((id): id is string => !!id)
    if (needed.length === 0) return
    void actions.ensureSessionsLoaded(needed).catch(() => {
      /* Ambient: a thread that could not be looked up simply does not draw. */
    })
  }, [actions, openIds, activeThreadId])

  /* The store holds a window of the list. An older thread of this project
     may be past it, so the foot offers the next page by hand. */
  const loaded = useStoreSelect((state) => state.sessionWindow.ids.length)
  const total = useStoreSelect((state) => state.sessionWindow.total)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const loadMore = () => {
    setLoadingMore(true)
    void actions
      .loadMoreSessions()
      .catch(() => {
        /* Quiet: the window simply stops where it is. */
      })
      .finally(() => setLoadingMore(false))
  }

  const trashView = filter === "trash"
  const narrowed = filter !== "all" || within !== "any"
  const nothing = filed.length === 0 && hidden.length === 0

  return (
    <SidebarEnvContext.Provider value={env}>
      <SidebarGroup>
        <SidebarGroupLabel className="gap-2 pr-0">
          <span className="truncate">Threads</span>
          {needsYou > 0 && (
            <Badge
              title={`${needsYou} thread${needsYou === 1 ? "" : "s"} need${needsYou === 1 ? "s" : ""} you`}
              className="bg-warning/10 text-warning tabular-nums"
            >
              {needsYou}
            </Badge>
          )}
          <div className="ml-auto flex h-full items-center">
            <ViewMenu
              sort={sort}
              filter={filter}
              within={within}
              subs={options.sidebarSubThreads}
              compact={options.sidebarCompact}
              showHidden={options.sidebarShowHidden}
            />
          </div>
        </SidebarGroupLabel>
      </SidebarGroup>

      {nothing && (!trashView || trashed.length === 0) &&
        (narrowed ? (
          <SidebarGroup>
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {trashView ? "Nothing from this project is in the Trash." : "Nothing in this project matches the view."}
            </p>
            <Button
              variant="ghost"
              size="sm"
              className="mx-1 justify-start text-muted-foreground"
              onClick={() => {
                setLayoutOption("sidebarFilter", "all")
                setLayoutOption("sidebarWithin", "any")
              }}
            >
              Show every thread
            </Button>
          </SidebarGroup>
        ) : (
          <Empty className="flex-none gap-3 px-4 py-10">
            <EmptyHeader>
              <EmptyMedia className="text-[2rem]">
                <ProjectIcon project={project} className="size-12" />
              </EmptyMedia>
              <EmptyTitle className="text-sm">No threads in {project.name} yet</EmptyTitle>
              <EmptyDescription className="text-xs">
                {loaded < total ? "Older threads may be further back." : "A thread started here runs in its folder."}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button size="sm" onClick={onNewThread}>
                <Plus />
                New thread here
              </Button>
            </EmptyContent>
          </Empty>
        ))}

      {pinned.length > 0 && options.sidebarShowPinned && !trashView && (
        <FoldableGroup groupKey="__pinned" label="Pinned" icon={<Pin />}>
          <ThreadList sessions={pinned} showProject={false} />
        </FoldableGroup>
      )}

      {filed.length > 0 && (
        <SidebarGroup>
          <ThreadList sessions={filed} grouped={!trashView} showProject={false} trash={trashView} />
          {trashView && <EmptyTrash sessions={trashed} actions={actions} />}
        </SidebarGroup>
      )}

      {hidden.length > 0 && (
        <FoldableGroup groupKey="__hidden" label="Hidden" icon={<EyeOff />} count={hidden.length} defaultOpen={false}>
          <ThreadList sessions={hidden} showProject={false} />
        </FoldableGroup>
      )}

      {closed.length > 0 && (
        <FoldableGroup groupKey="__closed" label="Closed" icon={<Archive />} count={closed.length} defaultOpen={false}>
          <ThreadList sessions={closed} showProject={false} />
        </FoldableGroup>
      )}

      {loaded < total && (
        <div className="px-2 pt-1 pb-4">
          <Button
            variant="ghost"
            size="sm"
            disabled={loadingMore}
            onClick={loadMore}
            className={cn("w-full text-muted-foreground")}
          >
            {loadingMore ? <Spinner /> : <ChevronRight aria-hidden />}
            <span>{loadingMore ? "Loading more\u2026" : "Load older threads"}</span>
          </Button>
          <span className="sr-only">
            {loaded} of {total} threads loaded
          </span>
        </div>
      )}
    </SidebarEnvContext.Provider>
  )
}
