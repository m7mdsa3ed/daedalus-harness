/* -- Rail --
   A slim rail of places beside a list column, beside the dock:

     rail           48 / 56 / 72px (`railSize`): brand / All threads / a mark per project / + / footer
     list column    the scoped project's threads, every thread, or settings
     dock           the shell's one instance (`DockSlot`), under the header band

   The rail and the list are ONE resizable box (`[data-slot="sidebar"]`, the
   width the shell keeps in `--sidebar-width`), so the shared resizer and the
   stored width work unchanged, and a switch between Classic and Rail leaves
   the dock exactly where it was -- the chrome is the same width, split
   differently. Collapsing (the header's toggle, Cmd/Ctrl+B, or a click
   on the scope already open) folds the list away under the rail and leaves
   the rail standing; a click on any mark brings it back.

   On a phone the rail is a bottom bar with the same items, and the list is the
   shadcn sheet Classic uses (`<Sidebar>` is a Sheet below `md`), opened by a
   mark or the header's toggle.

   Children keep their positions across the phone/desktop switch (the
   `&&` placeholders), so the inset -- and the dock inside it -- is never
   remounted by a resize across the breakpoint. */
import * as React from "react"
import { useNavigate } from "react-router"
import { DockSlot } from "@/components/shell/dock-area"
import { HeaderBand, HeaderControls } from "@/components/shell/header-band"
import { DARWIN_TOP, HEADER_ROW_TOP, RailBar } from "@/components/shell/rail/rail-bar"
import { RailListBody, RailListHeader } from "@/components/shell/rail/rail-list"
import { ALL_PROJECTS, useRailScope } from "@/components/shell/rail/rail-scope"
import { useRailProjects } from "@/components/shell/rail/use-rail-projects"
import { Sidebar, SidebarContent, SidebarHeader, SidebarInset, useSidebar } from "@/components/ui/sidebar"
import { useKeyboardInset } from "@/hooks/use-keyboard-inset"
import { useLayoutOptions, type RailSize } from "@/lib/layout-options"
import { tuck, useColumnSlide } from "@/lib/column-slide"
import { projectPath } from "@/lib/router"
import type { ShellFrameProps } from "@/lib/shell-layouts"
import { cn } from "@/lib/utils"

/** The traffic lights reach ~96px into the window; the rail covers 56 of it,
    so a header band with the list folded away keeps the rest clear. */
const DARWIN_BAND_LEFT = "[html[data-desktop=true][data-desktop-platform=darwin]_&]:pl-[calc(96px-var(--rail-w))]!"

/** `railSize`: the column's width and the square each mark stands in. The
    phone's bar keeps the default -- its size is the thumb's, not a choice. */
const RAIL_METRICS: Record<RailSize, { width: string; item: string }> = {
  compact: { width: "3rem", item: "2.25rem" },
  default: { width: "3.5rem", item: "2.5rem" },
  large: { width: "4.5rem", item: "3.25rem" },
}

export function RailFrame({
  isMobile,
  sidebarVariant,
  loading,
  settings,
  brand,
  nav,
  footer,
  header,
  sidebarResizer,
  startThread,
  openSettings,
}: ShellFrameProps) {
  const { open, setOpen, setOpenMobile } = useSidebar()
  const { railSize, railReadings } = useLayoutOptions()
  const metrics = RAIL_METRICS[railSize]
  const navigate = useNavigate()
  const shell = React.useRef<HTMLDivElement>(null)
  const clip = React.useRef<HTMLDivElement>(null)
  /* Where the list starts and how wide it is, read before the first write. */
  const list = React.useRef<{ left: number; width: number } | null>(null)
  /* The column's edge covers the list and uncovers it, beside the bar. */
  useColumnSlide(
    shell,
    open,
    (el) => el.offsetWidth,
    (el, width) => {
      const body = clip.current!.firstElementChild as HTMLElement
      if (width === null) list.current = null
      else list.current ??= { left: clip.current!.offsetLeft, width: Math.max(1, body.offsetWidth) }
      el.style.width = el.style.minWidth = width === null ? "" : `${width}px`
      /* Shut, the stylesheet parks it a whole width away. */
      body.style.translate = width === null ? "" : "0px"
      tuck(body, width === null ? null : (width - list.current!.left) / list.current!.width)
    }
  )
  const { projects, totals } = useRailProjects()
  const known = React.useMemo(() => new Set(projects.map((entry) => entry.project.id)), [projects])
  const [scope, setScope] = useRailScope(settings.id, known)
  const project = scope === ALL_PROJECTS ? undefined : projects.find((entry) => entry.project.id === scope)?.project
  /* The soft keyboard covers the bottom bar anyway, and a bar riding on top
     of it would stand between the composer and the keys. */
  const keyboardOpen = useKeyboardInset() > 0
  const barShown = isMobile && !keyboardOpen

  /* A mark picks the list's scope and shows it. The settings sections give
     way to threads without navigating (the toggle, not "Back", which also
     steps the tab back). Clicking the scope already open folds the list. */
  const pick = (next: string) => {
    if (nav.settingsNav) footer.onToggleSettingsNav()
    if (isMobile) {
      setScope(next)
      setOpenMobile(true)
      return
    }
    if (next === scope && open && !nav.settingsNav) {
      setOpen(false)
      return
    }
    setScope(next)
    if (!open) setOpen(true)
  }
  const newInProject = (projectId: string) => startThread({ projectId })
  /* The gear swaps the list for the settings sections; a folded list (or the
     closed phone sheet) comes out with it, or the swap is invisible. */
  const railFooter: ShellFrameProps["footer"] = {
    ...footer,
    onToggleSettingsNav: () => {
      footer.onToggleSettingsNav()
      if (footer.settingsNav) return
      if (isMobile) setOpenMobile(true)
      else if (!open) setOpen(true)
    },
  }
  const openProject = (projectId: string) => void navigate(projectPath(projectId))

  const title = nav.settingsNav ? "Settings" : (project?.name ?? "All threads")
  const listHeader = (
    <RailListHeader
      title={title}
      project={nav.settingsNav ? undefined : project}
      paletteChord={brand.paletteChord}
      onOpenPalette={brand.onOpenPalette}
      onNewInProject={newInProject}
    />
  )
  const listBody = <RailListBody {...nav} project={project} onNewInProject={newInProject} />
  const rail = (orientation: "vertical" | "horizontal") => (
    <RailBar
      orientation={orientation}
      isMobile={isMobile}
      loading={loading}
      brand={brand}
      footer={railFooter}
      projects={projects}
      totals={totals}
      scope={scope}
      scopeShown={!nav.settingsNav}
      readings={railReadings}
      onPick={pick}
      onNew={() => (project ? newInProject(project.id) : nav.onNewThread())}
      newLabel={project ? `New thread in ${project.name}` : "New tab"}
      onNewInProject={newInProject}
      onOpenProject={openProject}
      onAddProject={() => openSettings("projects")}
    />
  )

  return (
    <div
      className={cn("flex h-full min-h-0 w-full min-w-0", isMobile ? "flex-col" : "flex-row")}
      style={isMobile ? undefined : ({ "--rail-w": metrics.width, "--rail-item": metrics.item } as React.CSSProperties)}
    >
      {!isMobile && (
        <div
          ref={shell}
          data-slot="sidebar"
          data-rail-shell
          className={cn(
            "relative flex h-full shrink-0",
            open ? "w-(--sidebar-width) min-w-[calc(var(--rail-w)+10rem)]" : "w-(--rail-w) min-w-(--rail-w)"
          )}
        >
          {rail("vertical")}
          {/* The clip: the list keeps its own width and is covered by the page's
              edge rather than re-flowing every row per frame of the fold. */}
          <div ref={clip} className="relative min-w-0 flex-1 overflow-hidden" inert={!open}>
            <div
              className={cn(
                "absolute inset-y-0 left-0 flex w-[calc(var(--sidebar-width)-var(--rail-w))] min-w-40 flex-col",
                !open && "-translate-x-full",
                sidebarVariant === "sidebar" && "border-r border-sidebar-border"
              )}
            >
              <SidebarHeader className={cn("gap-2 px-2 pb-0", HEADER_ROW_TOP, DARWIN_TOP)}>{listHeader}</SidebarHeader>
              <SidebarContent className="gap-0">{listBody}</SidebarContent>
            </div>
          </div>
          {open && sidebarResizer}
        </div>
      )}
      {isMobile && (
        <Sidebar collapsible="offcanvas" variant={sidebarVariant}>
          <SidebarHeader className={cn("gap-2 px-2 pb-0", HEADER_ROW_TOP)}>{listHeader}</SidebarHeader>
          <SidebarContent className="gap-0">{listBody}</SidebarContent>
        </Sidebar>
      )}
      {/* With the bar standing under it, the home indicator is the bar's to
          clear: the composer's `--safe-bottom` padding would be a second gap
          above the bar. */}
      <SidebarInset
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        style={barShown ? ({ "--safe-bottom": "0px" } as React.CSSProperties) : undefined}
      >
        <HeaderBand sidebarVariant={sidebarVariant} className={cn(!isMobile && !open && DARWIN_BAND_LEFT)}>
          <HeaderControls {...header} />
        </HeaderBand>
        <DockSlot />
      </SidebarInset>
      {barShown && rail("horizontal")}
    </div>
  )
}
