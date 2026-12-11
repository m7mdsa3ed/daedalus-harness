/* ── The main sidebar ──
   Laid out after the Claude desktop app's session sidebar, because that is the
   shape people arrive already knowing: one list of every active and recent
   session, filtered by status and grouped by project on demand.

     ┌ brand · Search                              (app-shell.tsx)
     │ New session                                 the one primary row
     │ Tasks · Signals · Graph                     the places, as plain rows
      ├ Sessions   needs-you ·  search · refresh · view
      │ Pinned                                     the ones you said matter
      │ Today / Yesterday / …                      flat, newest activity first,
      │                                            each row naming its project —
      │   or, "By project":
      │   harness                                  a project section, its threads below
      │   website                                  + starts a thread in it
      │   Trash                                    available in the Show filter
     └ usage · server · notifications · Settings   the footer (app-shell.tsx)

   Rows are one line: the agent's mark, the title, and its status (a running
   turn spins, a thread waiting on you says so) or how long ago it last spoke.
   The model and project are the row's tooltip; everything else about a thread is
   in the `ThreadInfoCard`, the header of the row's ⋯ dropdown.

   The sort/filter (`view.tsx`), pins and fold state are device-local: the
   harness's session list is shared, and one person's sidebar must not reorder
   another's.

   Signals are not listed here at all. They are a page of their own
   (`/signals`), so the header carries one row for it.

   This folder is the sidebar: the spacing scale (`scale.ts`), the nav rows
   (`nav.tsx`), the sort/filter store and its menu (`view.tsx`), the
   section/group primitives (`groups.tsx`), the memoized row and list
   (`thread-row.tsx`, `thread-list.tsx`) and the Trash filter's own action
   (`trash.tsx`). This file is the layout that stacks them;
   `components/thread-sidebar.tsx` is the barrel the rest of the app imports
   from. */
import * as React from "react"
import { Archive, ChevronRight, EyeOff, Pin, RefreshCwIcon, Search, Server as ServerIcon, X } from "lucide-react"
import { useNavigate } from "react-router"
import { SidebarGroup, SidebarGroupLabel, useSidebar } from "@/components/ui/sidebar"
import { SidebarEnvContext, type SidebarEnv } from "./env"
import { deriveTiers } from "./tiers"
import { FoldableGroup, ProjectSection } from "./groups"
import { ThreadList } from "./thread-list"
import type { ThreadStatus } from "./thread-row"
import { EmptyTrash } from "./trash"
import { useUnreadIds } from "./activity"
import { ViewMenu } from "./view"
import { useLiveSessions, useThreadStatuses } from "@/lib/thread/statuses"
import type { Actions } from "@/lib/actions"
import { projectPath, settingsPath, threadPath } from "@/lib/router"
import { openInNewTab } from "@/lib/workspace/open-threads"
import { usePins } from "@/lib/pins"
import { setLayoutOption, useLayoutOptions } from "@/lib/layout-options"
import { useAway } from "@/hooks/use-app-visible"
import { useActiveSpace, useAllProjects } from "@/lib/queries/catalog"
import { useConnectedServers } from "@/lib/server-context"
import { setSidebarServer, useSidebarServer } from "@/lib/sidebar-server"
import { ServerSwitcher } from "./server-switcher"
import { SECTION_BODY } from "./scale"

/** Rows a server's section shows before "Show more", split by server. */
const SERVER_PAGE_SIZE = 8
/** A server's section of project folders: taller than one folder's cap, since
    it holds several, and still bounded so the next server stays in reach. */
const SERVER_BODY = "max-h-[min(28rem,55vh)] overflow-y-auto overscroll-contain"
import { useActiveChat, useOpenThreads } from "@/lib/workspace/open-threads"
import { inSpace as isInSpace, isListed, type Project, type SessionMeta } from "@/lib/settings"
import { useStoreSelect, type ThreadItem } from "@/lib/store"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/busy-button"
import { Badge } from "@/components/ui/badge"
import { Spinner } from "@/components/ui/spinner"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { useCoarsePointer } from "@/hooks/use-device"
import { useShortcut } from "@/hooks/use-hotkey"
import { describeError } from "@/lib/errors"
import { toast } from "@/lib/toast"

/** Starting a thread *in* a given project — the + on a project folder, and the
    project page's own button. The same front door ⌘N takes
    (`actions.startThreadIn`, which resolves the profile/agent/model from the
    remembered defaults); only the project is the caller's. A new thread, every
    time, opened as a tab of its own — the draft is invisible to every list
    until it is sent. */
export function useStartThreadIn(actions: Actions) {
  const navigate = useNavigate()
  const { isMobile, setOpenMobile } = useSidebar()
  return React.useCallback(
    (project: Project) => {
      if (isMobile) setOpenMobile(false)
      const id = actions.startThreadIn({ projectId: project.id })
      /* A thread started from a project is a tab of its own. */
      if (id && openInNewTab(threadPath(id))) return
      void navigate(id ? threadPath(id) : settingsPath("projects"))
    },
    [navigate, isMobile, setOpenMobile, actions]
  )
}

/* ── The list ── */
/* Per items array: the streaming thread's array is new per token, every other
   thread's is not, so a token rescans one transcript at most. */
const subagentIds = new WeakMap<readonly ThreadItem[], string[]>()
function subagentIdsOf(items: readonly ThreadItem[] | undefined): string[] {
  if (!items) return []
  let ids = subagentIds.get(items)
  if (!ids) {
    ids = items.flatMap((item) => (item.kind === "subagent" && item.sessionId ? [item.sessionId] : []))
    subagentIds.set(items, ids)
  }
  return ids
}

export function ThreadSidebar({ actions }: { actions: Actions }) {
  /* The session list and the project catalog — never `state.threads` itself,
     which is replaced on every streamed token of every thread. Projects come
     from the query cache, so only a projects refresh reaches this. The rows
     are overlaid with the events socket's word (`useLiveSessions`), so the
     order, the periods and the unread dots move when another device's turn
     does, not at the next refresh. */
  const allSessions = useLiveSessions()
  /* Every connected server's projects — one server's, unless the unified view
     is on. A folder knows its server by the row's stamp. */
  const allProjects = useAllProjects()
  const servers = useConnectedServers()
  const serverStatus = useStoreSelect((state) => state.servers)
  /* ── One server, or all of them ──
     The switcher above the list. Narrowing happens here, before anything is
     derived, so every reading below — tiers, counts, folders, Trash, the
     unread badge — is about the server in front and the rest of the sidebar
     needs no second code path. A stored id that is no longer connected reads
     as "all". */
  const picked = useSidebarServer()
  const shownServer = servers.length > 1 && servers.some((s) => s.id === picked) ? picked : null
  const primaryId = servers[0]?.id
  const onShown = React.useCallback(
    (serverId: string | undefined) => !shownServer || (serverId ?? primaryId) === shownServer,
    [shownServer, primaryId]
  )
  const sessions = React.useMemo(
    () => (shownServer ? allSessions.filter((s) => onShown(s.serverId)) : allSessions),
    [allSessions, shownServer, onShown]
  )
  const projects = React.useMemo(
    () => (shownServer ? allProjects.filter((p) => onShown(p.serverId)) : allProjects),
    [allProjects, shownServer, onShown]
  )
  const serverLabel = React.useCallback(
    (project: Project) => {
      if (servers.length < 2) return undefined
      const id = project.serverId ?? servers[0].id
      const server = servers.find((s) => s.id === id)
      return server ? { name: server.name, offline: serverStatus[id] === "offline" } : undefined
    },
    [servers, serverStatus]
  )
  const { id: activeSpaceId } = useActiveSpace()
  const pins = usePins()
  const options = useLayoutOptions()
  const { sidebarSort: sort, sidebarFilter: filter, sidebarWithin: within } = options
  /* The threads with a tab open, in the dock's order — kept loaded below so a
     tab never goes missing from the list. Published by the dock
     (lib/workspace/open-threads), so a reload rebuilds it from the restored
     layout. */
  const openIds = useOpenThreads()
  const activeThreadId = useActiveChat()
  const navigate = useNavigate()
  const startIn = useStartThreadIn(actions)
  const coarse = useCoarsePointer()
  /* The in-sidebar filter: local to this mount, never stored — it answers "is
     it one of these?", and the palette is the deep search. Closing clears. */
  const [query, setQuery] = React.useState("")
  const [searching, setSearching] = React.useState(false)
  const searchRef = React.useRef<HTMLInputElement>(null)
  const { open: sidebarOpen, setOpen, isMobile, setOpenMobile } = useSidebar()
  const closeSearch = () => {
    setQuery("")
    setSearching(false)
  }
  useShortcut("sidebarFilter", () => {
    if (isMobile) setOpenMobile(true)
    else if (!sidebarOpen) setOpen(true)
    setSearching(true)
    // After the field mounts (and the collapsed sidebar has opened).
    requestAnimationFrame(() => searchRef.current?.focus())
  })
  const [refreshing, setRefreshing] = React.useState(false)
  const refreshSessions = React.useCallback(() => {
    if (refreshing) return
    setRefreshing(true)
    void actions
      .refreshSessions()
      .catch((error: unknown) => toast.error(describeError(error).title))
      .finally(() => setRefreshing(false))
  }, [actions, refreshing])

  const statuses = useThreadStatuses()
  /* Away, nothing on screen has been read — including the thread in front,
     which is the one you left running when you walked off. */
  const away = useAway()
  const unread = useUnreadIds(sessions, statuses, away ? null : activeThreadId)
  const status = React.useCallback(
    (session: SessionMeta): ThreadStatus => statuses.get(session.id) ?? "idle",
    [statuses]
  )

  /* Which projects — and so which threads — belong to the space in front of
     you. A thread is filed under its project, so this is the whole of a
     thread's space. A thread whose project is gone is unattributable: it shows
     in every space (as "Other" below) rather than vanishing from the one space
     it was last worked in. */
  /* Spaces are the primary's rows. Another server's project is filed under
     none of them, which is the "everyone's" a project with no space already
     is — so it shows in every space rather than in none. */
  const spaceProjectIds = React.useMemo(
    () =>
      activeSpaceId
        ? new Set(
            projects
              .filter((project) => !!project.serverId || isInSpace(project, activeSpaceId))
              .map((project) => project.id)
          )
        : null,
    [projects, activeSpaceId]
  )
  const knownProject = React.useMemo(() => new Set(projects.map((project) => project.id)), [projects])
  const inSpace = React.useCallback(
    (session: SessionMeta) =>
      !spaceProjectIds || spaceProjectIds.has(session.projectId) || !knownProject.has(session.projectId),
    [spaceProjectIds, knownProject]
  )
  // The folders this space draws. `projects` stays whole for orphan detection.
  const scopedProjects = React.useMemo(
    () => (spaceProjectIds ? projects.filter((project) => spaceProjectIds.has(project.id)) : projects),
    [projects, spaceProjectIds]
  )

  /* All the derived lists in one memo: none of them depend on anything a
     streamed token changes (statuses is identity-stable, see above), so a
     token costs this component a render but no re-sorting and — through the
     memoized rows — no row re-renders. */
  const projectNames = React.useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects]
  )
  /* The row's project mark reads the same catalog, so a project renamed or
     given a new logo lands on every row without a second query. */
  const projectLogos = React.useMemo(
    () => new Map(projects.map((project) => [project.id, project.logoUrl ?? ""])),
    [projects]
  )
  const { trashed, closed, pinned, filed, hidden } = React.useMemo(
    () =>
      deriveTiers({
        sessions,
        inSpace,
        filter,
        tag: options.sidebarTag,
        showHidden: options.sidebarShowHidden,
        within,
        sort,
        unread,
        statuses,
        pins,
        query,
        projectNames,
      }),
    [sessions, statuses, unread, pins, filter, options.sidebarTag, within, sort, inSpace, query, projectNames, options.sidebarShowHidden]
  )

  /* The Sessions label's numbers come from the unfiltered
     statuses over the space's live threads, so a filter never counts itself away. */
  const counts = React.useMemo(() => {
    let running = 0
    let needsYou = 0
    for (const session of sessions) {
      if (!isListed(session) || session.deletedAt || !inSpace(session)) continue
      const state = statuses.get(session.id)
      if (state === "running") running++
      else if (state === "waiting" || state === "failed") needsYou++
    }
    return { running, needsYou }
  }, [sessions, statuses, inSpace])

  /* The read stamp for the thread in front is the shell's (`useMarkActiveSeen`),
     so it holds while this list is not mounted. */

  const { byProject, orphans } = React.useMemo(() => {
    const byProject = new Map<string, SessionMeta[]>()
    for (const session of filed) {
      const list = byProject.get(session.projectId) ?? []
      list.push(session)
      byProject.set(session.projectId, list)
    }
    /* Every project gets a folder, threads or not: an empty folder still has
       its + — which is how a project you have not started on yet gets its first
       thread from here. Threads whose project is gone fall into "Other". */
    const orphans = [...byProject.keys()].filter((id) => !knownProject.has(id))
    return { byProject, orphans }
  }, [filed, knownProject])

  /* ── Split by server ──
     With several servers connected and the reader asking for it, the list
     is drawn once per server under that server's heading: the same reading
     (flat or by project), narrowed to the threads that server holds. Pinned
     and Hidden stay one group each above and below — they are shortcuts,
     not places. A server with nothing to show still gets its heading, so an
     offline one says so rather than vanishing. */
  const splitting = servers.length > 1 && !shownServer && options.sidebarSplitServers
  const serverSections = React.useMemo(() => {
    if (!splitting) return []
    const primaryId = servers[0].id
    const of = (serverId: string | undefined) => serverId ?? primaryId
    return servers.map((server) => {
      const own = filed.filter((session) => of(session.serverId) === server.id)
      const projectsHere = scopedProjects.filter((project) => of(project.serverId) === server.id)
      const known = new Set(projectsHere.map((project) => project.id))
      const orphansHere = orphans.filter((id) =>
        (byProject.get(id) ?? []).some((session) => of(session.serverId) === server.id) && !known.has(id)
      )
      return {
        id: server.id,
        name: server.name,
        offline: serverStatus[server.id] === "offline",
        filed: own,
        projects: projectsHere,
        orphans: orphansHere,
      }
    })
  }, [splitting, servers, filed, scopedProjects, orphans, byProject, serverStatus])

  /* One section per project, its threads under it — the by-project reading,
     for the whole list or for one server's share of it. */
  const projectSections = (list: Project[], orphanIds: string[]) => (
    <>
      {list
        /* A section with nothing in it is "empty" only when nothing is
           narrowing the list; under a search or a filter it is just not a
           match. */
        .filter(
          (project) =>
            byProject.has(project.id) ||
            (options.sidebarEmptyProjects && !searched && !filtered)
        )
        .map((project) => (
          <ProjectSection
            key={project.id}
            id={project.id}
            name={project.name}
            logoUrl={project.logoUrl}
            cwd={project.cwd}
            description={project.description}
            /* Under its server's heading the chip would only repeat it. */
            server={splitting || shownServer ? undefined : serverLabel(project)}
            sessions={byProject.get(project.id) ?? []}
            onNewThread={() => startIn(project)}
            onOpenProject={() => void navigate(projectPath(project.id))}
          />
        ))}
      {orphanIds.map((id) => (
        <ProjectSection key={id} id={id} name="Other" sessions={byProject.get(id) ?? []} />
      ))}
    </>
  )

  const pinSet = React.useMemo(() => new Set(pins), [pins])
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
  const env = React.useMemo<SidebarEnv>(
    () => ({ actions, status, pinSet, projectNames, projectLogos, children, unread }),
    [actions, status, pinSet, projectNames, projectLogos, children, unread]
  )

  /* ── Threads arrive a page at a time ──
     The store holds a window of the list, not the whole of it (the server
     pages it — `GET /api/sessions/page`), so two things keep the rows the
     sidebar needs in hand. Whatever the toolbar's pin, the tabs opened here and
     the thread in front of you name is loaded on sight, so a tab or a pin never
     goes missing; and the bottom of the panel is a sentinel that asks for the
     next page as you reach it. Loaded rows the in-panel filter hides are still
     loaded — nothing here re-fetches or drops a row to filter it. */
  /* The window of the server in front, or every server's together. Read as
     two numbers so another server's page landing does not re-render this. */
  const windowIds = useStoreSelect((state) =>
    shownServer ? (state.sessionWindows[shownServer]?.ids.length ?? 0) : state.sessionWindow.ids.length
  )
  const windowTotal = useStoreSelect((state) =>
    shownServer ? (state.sessionWindows[shownServer]?.total ?? 0) : state.sessionWindow.total
  )
  const sessionWindow = React.useMemo(() => ({ loaded: windowIds, total: windowTotal }), [windowIds, windowTotal])
  /* And the sub threads those tabs have spawned (an ask, a workflow step):
     drawn under their parent, but born after the page that carried it. A
     joined string, so a streamed token that spawns nothing re-renders nothing. */
  const childIds = useStoreSelect((state) =>
    openIds.flatMap((id) => subagentIdsOf(state.threads[id]?.items)).join(",")
  )
  React.useEffect(() => {
    const needed = [...openIds, activeThreadId, ...childIds.split(",")].filter((id): id is string => !!id)
    if (needed.length === 0) return
    void actions.ensureSessionsLoaded(needed).catch(() => {
      /* Ambient: a thread that could not be looked up simply does not draw. */
    })
  }, [actions, openIds, activeThreadId, childIds])

  const [loadingMore, setLoadingMore] = React.useState(false)
  const sentinelRef = React.useRef<HTMLDivElement>(null)
  /* Handed to the effect below through a ref: the loader is async and has to
     read the window as it stands *after* a page lands, not as this render
     closed over it. */
  const windowRef = React.useRef(sessionWindow)
  windowRef.current = sessionWindow
  const busyRef = React.useRef(false)
  React.useEffect(() => {
    const node = sentinelRef.current
    if (!node) return
    const scroller = node.closest<HTMLElement>('[data-sidebar="content"]')
    let cancelled = false
    const load = async () => {
      if (cancelled || busyRef.current) return
      const seen = windowRef.current
      if (seen.loaded >= seen.total) return
      /* Nothing is scrolled and nothing overflows: there is no long tail to
         reach, so loading one would grow a list nobody is looking at (a page's
         rows land in fold-shut folders). Wait for the panel to be tall enough
         to scroll at all. */
      if (scroller && scroller.scrollHeight <= scroller.clientHeight + 8) return
      const box = scroller?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight }
      // Only when the sentinel is at (or near) the foot of what is in front.
      if (node.getBoundingClientRect().top > box.bottom + 240) return
      const before = seen.loaded
      busyRef.current = true
      setLoadingMore(true)
      try {
        await actions.loadMoreSessions(shownServer ?? undefined)
      } catch {
        /* Quiet: the list simply stops growing, exactly as it would offline. */
      } finally {
        busyRef.current = false
        setLoadingMore(false)
      }
      /* Still in view and the page grew — the reader is at the bottom of a
         panel with room left, so fill it rather than making them jiggle the
         scrollbar. A page that did not grow ends the walk. */
      if (windowRef.current.loaded > before) void load()
    }
    const target: HTMLElement | Window = scroller ?? window
    target.addEventListener("scroll", load, { passive: true })
    window.addEventListener("resize", load)
    void load()
    return () => {
      cancelled = true
      target.removeEventListener("scroll", load)
      window.removeEventListener("resize", load)
    }
  }, [actions, sessionWindow.total, shownServer])

  const hasMore = sessionWindow.loaded < sessionWindow.total
  const trashView = filter === "trash"
  const filtered = filter !== "all" || within !== "any"
  const searched = query.trim() !== ""
  /* The Hidden group is drawn whether or not the list has rows left, so an
     empty list is not "no threads" while some are sitting under it. */
  const nothingListed = filed.length === 0 && hidden.length === 0

  return (
    <SidebarEnvContext.Provider value={env}>
      <SidebarGroup>
        <SidebarGroupLabel className="gap-2 pr-0">
          <span className="truncate">Sessions</span>
          {counts.needsYou > 0 && (
            <Badge
              title={`${counts.needsYou} thread${counts.needsYou === 1 ? "" : "s"} need${counts.needsYou === 1 ? "s" : ""} you`}
              className="bg-warning/10 text-warning tabular-nums"
            >
              {counts.needsYou}
            </Badge>
          )}
          {/* What you missed while away, and the way to see only it. The count
              is the row dots' set, so the two can never disagree. */}
          {unread.size > 0 && (
            <button
              type="button"
              aria-pressed={filter === "unread"}
              title={
                filter === "unread"
                  ? "Showing unread threads — show every thread"
                  : `${unread.size} thread${unread.size === 1 ? " has" : "s have"} news since you last looked — show only those`
              }
              onClick={() => setLayoutOption("sidebarFilter", filter === "unread" ? "all" : "unread")}
              className="rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Badge className="bg-primary/10 text-primary tabular-nums">{unread.size}</Badge>
            </button>
          )}
          <div className="ml-auto flex h-full shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="icon-xs"
              title="Filter threads"
              aria-label="Filter threads"
              aria-pressed={searching}
              onClick={() => (searching ? closeSearch() : (setSearching(true), requestAnimationFrame(() => searchRef.current?.focus())))}
              className={cn(
                "text-muted-foreground",
                coarse && "size-10",
                (searching || query) && "text-primary"
              )}
            >
              <Search />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              title="Refresh threads"
              aria-label="Refresh threads"
              loading={refreshing}
              onClick={refreshSessions}
              className={cn("text-muted-foreground", coarse && "size-10")}
            >
              <RefreshCwIcon className={cn(refreshing && "animate-spin")} />
            </Button>
            <ViewMenu
              sort={sort}
              filter={filter}
              within={within}
              subs={options.sidebarSubThreads}
              compact={options.sidebarCompact}
              showHidden={options.sidebarShowHidden}
              split={servers.length > 1 ? options.sidebarSplitServers : undefined}
            />
          </div>
        </SidebarGroupLabel>
        {searching && (
          <InputGroup className="mb-1">
            <InputGroupInput
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation()
                  closeSearch()
                }
              }}
              placeholder="Filter by title, project or agent"
              aria-label="Filter threads by title, project or agent"
            />
            {query && (
              <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                title="Clear filter"
                aria-label="Clear filter"
                onClick={() => {
                  setQuery("")
                  searchRef.current?.focus()
                }}
              >
                <X />
              </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>
        )}
      </SidebarGroup>

      {servers.length > 1 && (
        <SidebarGroup className="py-0">
          <ServerSwitcher
            servers={servers.map((server) => ({
              id: server.id,
              name: server.name,
              offline: serverStatus[server.id] === "offline",
              count: allSessions.filter(
                (s) => isListed(s) && !s.deletedAt && (s.serverId ?? primaryId) === server.id
              ).length,
              needsYou: allSessions.filter(
                (s) =>
                  (s.serverId ?? primaryId) === server.id &&
                  isListed(s) &&
                  !s.deletedAt &&
                  (statuses.get(s.id) === "waiting" || statuses.get(s.id) === "failed")
              ).length,
            }))}
            value={shownServer ?? "all"}
            onChange={setSidebarServer}
          />
        </SidebarGroup>
      )}

      {nothingListed && (!trashView || trashed.length === 0 || searched) && (
        <SidebarGroup>
          <p className="px-3 py-2 text-xs text-muted-foreground">
            {query.trim()
              ? "No thread matches that."
              : filtered
              ? filter === "trash"
                ? "Trash is empty."
                : filter === "running"
                ? "Nothing is running right now."
                : filter === "waiting"
                  ? "Nothing is waiting on you."
                  : filter === "unread"
                    ? "Nothing unread."
                    : "No thread was active in that time."
              : scopedProjects.length > 0
                ? "No threads yet — start one from a project below."
                : "No threads yet."}
          </p>
        </SidebarGroup>
      )}

      {pinned.length > 0 && options.sidebarShowPinned && !trashView && (
        <FoldableGroup groupKey="__pinned" label="Pinned" icon={<Pin />}>
          <ThreadList sessions={pinned} />
        </FoldableGroup>
      )}

      {/* Flat: every live thread, newest activity first, under Today /
          Yesterday / … headings, each row naming its project. The thread in
          front of you is highlighted in place — it is always one of these.
          Split by server, each server's section holds its own flat list. */}
      {(sort !== "project" || trashView) && filed.length > 0 && !splitting && (
        <SidebarGroup>
          <ThreadList sessions={filed} grouped={!trashView} showProject={trashView ? false : undefined} trash={trashView} />
          {trashView && <EmptyTrash sessions={trashed} actions={actions} />}
        </SidebarGroup>
      )}
      {splitting &&
        serverSections.map((section) => (
          <FoldableGroup
            key={section.id}
            groupKey={`__server:${section.id}`}
            label={section.offline ? `${section.name} · offline` : section.name}
            icon={<ServerIcon />}
            count={section.filed.length}
            flush={sort === "project" && !trashView}
          >
            {sort === "project" && !trashView ? (
              /* A server with many projects scrolls inside its own section,
                 for the same reason its flat list does. */
              <div className={SERVER_BODY}>{projectSections(section.projects, section.orphans)}</div>
            ) : section.filed.length > 0 ? (
              /* Capped, and the section scrolls once it outgrows that — one
                 busy server must not push the next one off the foot of the
                 sidebar. "Show more" reveals the rest; the server picker
                 above is the way to read one server's whole list. */
              <div className={SECTION_BODY}>
                <ThreadList
                  sessions={section.filed}
                  limit={SERVER_PAGE_SIZE}
                  grouped={!trashView}
                  showProject={trashView ? false : undefined}
                  trash={trashView}
                />
              </div>
            ) : (
              <p className="px-3 py-1.5 text-xs text-muted-foreground">
                {section.offline ? "This server could not be reached." : "No threads here."}
              </p>
            )}
          </FoldableGroup>
        ))}
      {splitting && trashView && trashed.length > 0 && (
        <SidebarGroup>
          <EmptyTrash sessions={trashed} actions={actions} />
        </SidebarGroup>
      )}

      {/* By project: one section per project — its name is the heading, its
          threads sit under it, and the section's body scrolls once it outgrows
          its cap (`SECTION_BODY`) so a project with a year of threads in it
          cannot push the next one off the foot of the sidebar. "Show more" is
          still inside each section, past `PROJECT_PAGE_SIZE`.

          This was a tree: a foldable "Projects" tier over a foldable folder per
          project over its threads over its sub threads. Three levels deep, and
          every project after a long open one was a scroll away. The sections
          say the same thing on one level, the way the period headings in the
          flat list do. */}
      {sort === "project" &&
        !trashView &&
        !splitting &&
        scopedProjects.length > 0 &&
        !((filtered || searched) && nothingListed) &&
        projectSections(scopedProjects, orphans)}

      {/* The threads hiding took out of every list. Not a *reading* of the
          list — that filter swapped the list for them, so going to find one
          cost you what you were reading. "Hidden threads" in the view menu
          draws this group instead: a count on its label, shut by default
          (they were hidden) and every row still carrying its own Unhide. It
          sits after the list, because what it holds is what the list above is
          not showing. */}
      {hidden.length > 0 && (
        <FoldableGroup groupKey="__hidden" label="Hidden" icon={<EyeOff />} count={hidden.length} defaultOpen={false}>
          <ThreadList sessions={hidden} />
        </FoldableGroup>
      )}

      {/* Closed threads, likewise: out of the open list, one reopen away,
          shut by default. The Closed filter above swaps the list for them;
          this group leaves the reader where they were. */}
      {closed.length > 0 && (
        <FoldableGroup groupKey="__closed" label="Closed" icon={<Archive />} count={closed.length} defaultOpen={false}>
          <ThreadList sessions={closed} />
        </FoldableGroup>
      )}

      {/* The end of the loaded window, and the sentinel the scroll watches for.
          A page trades the whole list for a window, so this is where the rest of
          the history arrives — as the reader reaches the foot of the panel, or
          when the button below is tapped (a phone, or a panel too short to
          scroll). It draws nothing once the window has caught up with the
          server's count. */}
      {(hasMore || loadingMore) && (
        <div ref={sentinelRef} className="px-2 pt-1 pb-4 group-data-[collapsible=icon]:hidden">
          <Button
            variant="ghost"
            size="sm"
            disabled={loadingMore}
            onClick={() => {
              void actions.loadMoreSessions(shownServer ?? undefined).catch(() => {
                /* Quiet: the window simply stops where it is. */
              })
            }}
            className="w-full text-muted-foreground"
          >
            {loadingMore ? <Spinner /> : <ChevronRight aria-hidden />}
            <span>{loadingMore ? "Loading more\u2026" : "Load more threads"}</span>
          </Button>
          <span className="sr-only">
            {sessionWindow.loaded} of {sessionWindow.total} threads loaded
          </span>
        </div>
      )}

    </SidebarEnvContext.Provider>
  )
}
