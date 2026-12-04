/* -- The rail --
   A column of places (56px at the default `railSize`): the brand that goes home, "All threads", one mark
   per project in the space, the + that starts a thread in the scope in front,
   and the footer's icons (space, server, inbox, settings) at its foot. On a
   phone it is the same items as a bottom bar.

   A mark is a scope, not a route: picking one narrows the list column to that
   project's threads and navigates nowhere. The project's page is a place, so
   it is the mark's right-click (long press) rows and its drag payload, the
   same two shapes every place-shaped row in the chrome offers
   (`open-in-menu`, `route-drag`).

   What a mark says without being opened: the active scope wears a pill on the
   rail's edge and the hover ground; a project asking for you (waiting or
   failed) carries the warning dot, one with news you have not read the primary
   dot, and one with a turn running a small spinner at its foot -- the same
   three readings the thread rows make, so the rail and the list never
   disagree about a thread. The counts are the tooltip and the accessible
   name.

   Keyboard: one tab stop, arrows walk every item including the footer's
   (`useRovingFocus`), Home/End jump to the ends. */
import * as React from "react"
import { FolderPlus, Loader2, MessagesSquare, PanelsTopLeft, Plus } from "lucide-react"
import { BrandMark } from "@/components/shell/brand"
import { FooterIcons } from "@/components/shell/footer-icons"
import { ProjectIcon } from "@/components/entity-icon"
import { ItemContextMenu, type MenuItemSpec } from "@/components/item-context-menu"
import { openInItems } from "@/components/open-in-menu"
import { SidebarHeader } from "@/components/ui/sidebar"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { projectPath } from "@/lib/router"
import type { ShellFrameProps } from "@/lib/shell-layouts"
import { cn, stagger } from "@/lib/utils"
import { startRouteDrag } from "@/lib/workspace/route-drag"
import { ALL_PROJECTS } from "./rail-scope"
import type { RailCounts, RailProject } from "./use-rail-projects"
import { useRovingFocus } from "./use-roving-focus"

/** The macOS traffic lights stand over the window's top-left corner, which in
    this layout is the rail's and the list's. Classic gets this from a rule
    keyed on the shadcn sidebar's inner element (index.css), which neither
    column here is, so it is said where it is needed. */
export const DARWIN_TOP =
  "[html[data-desktop=true][data-desktop-platform=darwin]_&]:pt-[var(--desktop-titlebar-height)]"

/** The header row's top offset: the app header's own (`--app-inset-top`, plus
    the inset layout's frame gap above `md`), so the brand, the list's title
    and the tab strip stand on one line. Classic's `SidebarHeader` spacing. */
export const HEADER_ROW_TOP =
  "pt-[var(--app-inset-top)] md:pt-[calc(var(--app-inset-top)+var(--app-frame-gap))]"

const TOOLTIP_DELAY = 150

/** A rail item: a 40px square, the hover and pressed grounds the sidebar's own
    rows wear, the focus ring the brand mark wears. */
/* Sized from `--rail-item` (the frame's `railSize`), 40px when unset -- the
   phone's bar always is. */
const ITEM =
  "group/rail-item relative grid size-[var(--rail-item,2.5rem)] shrink-0 place-items-center rounded-xl text-muted-foreground outline-none transition-colors duration-150 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-pressed:bg-sidebar-accent aria-pressed:text-sidebar-accent-foreground"

function describe(counts: RailCounts): string {
  if (counts.threads === 0) return "No threads yet"
  const parts = [`${counts.threads} thread${counts.threads === 1 ? "" : "s"}`]
  if (counts.needsYou) parts.push(`${counts.needsYou} need${counts.needsYou === 1 ? "s" : ""} you`)
  if (counts.running) parts.push(`${counts.running} running`)
  if (counts.unread) parts.push(`${counts.unread} unread`)
  return parts.join(" \u00b7 ")
}

/** The active scope's pill, on the rail's outer edge (the bar's top edge on a
    phone). Half-height on hover, so the edge previews what a click picks. */
function Pill({ vertical }: { vertical: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute bg-foreground transition-transform duration-200 ease-out motion-reduce:transition-none",
        vertical
          ? "top-1/2 -left-2 h-5 w-1 -translate-y-1/2 scale-y-0 rounded-r-full group-hover/rail-item:scale-y-50 group-aria-pressed/rail-item:scale-y-100"
          : "-top-2 left-1/2 h-1 w-5 -translate-x-1/2 scale-x-0 rounded-b-full group-hover/rail-item:scale-x-50 group-aria-pressed/rail-item:scale-x-100"
      )}
    />
  )
}

/** The readings on a mark. Asking outranks news: both are a dot in the same
    corner, and "needs you" is the one with something to do. */
function Readings({ counts }: { counts: RailCounts }) {
  return (
    <>
      {counts.needsYou > 0 ? (
        <span aria-hidden className="absolute top-0.5 right-0.5 size-2.5 rounded-full bg-warning ring-2 ring-composer" />
      ) : counts.unread > 0 ? (
        <span aria-hidden className="absolute top-1 right-1 size-2 rounded-full bg-primary ring-2 ring-composer" />
      ) : null}
      {counts.running > 0 && (
        <span aria-hidden className="absolute -right-0.5 -bottom-0.5 grid size-4 place-items-center rounded-full bg-composer">
          <Loader2 className="size-3 animate-spin text-muted-foreground motion-reduce:animate-none" />
        </span>
      )}
    </>
  )
}

/** A project's mark at rail size, in a frame that owns its edge. The shared
    `EntityIcon` look (a contained picture on a white disc, 1px of padding,
    an outer 10% ring) leaves a white fringe round a logo that is already a
    filled circle and no visible rim on a dark rail. Here the picture fills
    and is clipped by the frame, and an inset hairline drawn over it gives
    every mark the same crisp edge: a light logo on a light rail, a dark logo
    on a dark one. */
function ProjectMark({ project }: { project: RailProject["project"] }) {
  return (
    <span className="relative grid size-[calc(var(--rail-item,2.5rem)*0.7)] shrink-0 overflow-hidden rounded-full bg-white after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-foreground/15 after:ring-inset">
      <ProjectIcon project={project} className="size-full rounded-none object-contain p-0 ring-0" />
    </span>
  )
}

function RailItem({
  label,
  hint,
  side,
  vertical,
  pressed,
  counts,
  readings = true,
  menu,
  dragPath,
  onClick,
  className,
  style,
  children,
}: {
  /** The accessible name and the tooltip's first line. */
  label: string
  /** The tooltip's second line, also read after the name. */
  hint?: string
  side: "right" | "top"
  vertical: boolean
  /** A scope: pressed while it is the one the list shows. Absent on an action. */
  pressed?: boolean
  counts?: RailCounts
  /** Draw the counts as dots and a spinner (`railReadings`); the tooltip
      and the name say them either way. */
  readings?: boolean
  menu?: MenuItemSpec[]
  /** A place a drag into the dock opens (desktop only). */
  dragPath?: string
  onClick: () => void
  className?: string
  style?: React.CSSProperties
  children: React.ReactNode
}) {
  const trigger = (
    <TooltipTrigger
      delay={TOOLTIP_DELAY}
      render={
        <button
          type="button"
          data-rail-item
          aria-label={hint ? `${label}, ${hint}` : label}
          aria-pressed={pressed}
          onClick={onClick}
          draggable={!!dragPath}
          onDragStart={dragPath ? (event) => startRouteDrag(event, dragPath) : undefined}
          className={cn(ITEM, className)}
          style={style}
        >
          {pressed !== undefined && <Pill vertical={vertical} />}
          {children}
          {counts && readings && <Readings counts={counts} />}
        </button>
      }
    />
  )
  return (
    <Tooltip>
      {menu && menu.length > 0 ? <ItemContextMenu items={menu}>{trigger}</ItemContextMenu> : trigger}
      <TooltipContent side={side} className="flex-col items-start gap-0.5">
        <span className="font-medium">{label}</span>
        {hint && <span className="opacity-70">{hint}</span>}
      </TooltipContent>
    </Tooltip>
  )
}

export interface RailBarProps {
  orientation: "vertical" | "horizontal"
  isMobile: boolean
  loading: boolean
  brand: ShellFrameProps["brand"]
  footer: ShellFrameProps["footer"]
  projects: RailProject[]
  totals: RailCounts
  /** `ALL_PROJECTS` or a project id. */
  scope: string
  /** The list is showing threads (not the settings sections), so the scope
      is something on screen and its mark wears the pill. */
  scopeShown: boolean
  /** The running / needs-you / unread marks on each item. */
  readings: boolean
  onPick: (scope: string) => void
  /** The +: a thread in the scoped project, or a New tab under "All". */
  onNew: () => void
  newLabel: string
  onNewInProject: (projectId: string) => void
  onOpenProject: (projectId: string) => void
  onAddProject: () => void
  className?: string
}

export function RailBar({
  orientation,
  isMobile,
  loading,
  brand,
  footer,
  projects,
  totals,
  scope,
  scopeShown,
  readings,
  onPick,
  onNew,
  newLabel,
  onNewInProject,
  onOpenProject,
  onAddProject,
  className,
}: RailBarProps) {
  const vertical = orientation === "vertical"
  const side = vertical ? "right" : "top"
  const roving = useRovingFocus<HTMLElement>(orientation)

  /* The marks rise in on first paint, staggered by their place in that first
     batch; a project that arrives later rises on its own (index 0), never
     queued behind the ones already there (`stagger`, lib/utils.ts). */
  const firstBatch = React.useRef<Map<string, number> | null>(null)
  if (firstBatch.current === null && projects.length > 0)
    firstBatch.current = new Map(projects.map((entry, index) => [entry.project.id, index + 1]))

  const brandMark = (
    <Tooltip>
      <TooltipTrigger
        delay={TOOLTIP_DELAY}
        render={<div data-rail-part data-no-drag className="grid shrink-0 place-items-center" />}
      >
        <BrandMark
          compact
          onHome={brand.onHome}
          className="size-[var(--rail-item,2.5rem)] justify-center rounded-xl pl-0 transition-colors hover:bg-sidebar-accent [&_svg]:size-5"
        />
      </TooltipTrigger>
      <TooltipContent side={side}>Home</TooltipContent>
    </Tooltip>
  )

  const items = (
    <>
      <RailItem
        label="All threads"
        hint={describe(totals)}
        side={side}
        vertical={vertical}
        pressed={scopeShown && scope === ALL_PROJECTS}
        counts={totals}
        readings={readings}
        onClick={() => onPick(ALL_PROJECTS)}
      >
        <MessagesSquare className="size-5" />
      </RailItem>
      <span
        aria-hidden
        className={cn("shrink-0 bg-sidebar-border", vertical ? "my-1 h-px w-6" : "mx-1 h-6 w-px")}
      />
      {loading && projects.length === 0
        ? [0, 1, 2].map((index) => (
            <Skeleton
              key={index}
              aria-hidden
              className="size-7 shrink-0 animate-none rounded-full skeleton-shimmer"
              style={{ animationDelay: `${index * 120}ms` }}
            />
          ))
        : projects.map((entry) => {
            const { project } = entry
            const page = projectPath(project.id)
            return (
              <RailItem
                key={project.id}
                label={project.name}
                hint={describe(entry)}
                side={side}
                vertical={vertical}
                pressed={scopeShown && scope === project.id}
                counts={entry}
                readings={readings}
                dragPath={isMobile ? undefined : page}
                menu={[
                  { label: "New thread here", icon: <Plus />, onClick: () => onNewInProject(project.id) },
                  { label: "Open page", icon: <PanelsTopLeft />, onClick: () => onOpenProject(project.id) },
                  { type: "separator" },
                  ...openInItems(page, { beside: !isMobile }),
                ]}
                onClick={() => onPick(project.id)}
                /* The initial's size is 0.55em of this (entity-icon.tsx); both
                   follow the item, 22px and 28px at the default 40. */
                className="harness-item-in text-[calc(var(--rail-item,2.5rem)*0.55)]"
                style={stagger(firstBatch.current?.get(project.id) ?? 0)}
              >
                <ProjectMark project={project} />
              </RailItem>
            )
          })}
      {!loading && projects.length === 0 && (
        <RailItem
          label="Add a project"
          hint="Threads run in a project's folder"
          side={side}
          vertical={vertical}
          onClick={onAddProject}
          className="border border-dashed border-sidebar-border"
        >
          <FolderPlus className="size-4" />
        </RailItem>
      )}
    </>
  )

  const newItem = (
    <RailItem label={newLabel} side={side} vertical={vertical} onClick={onNew} className="hover:text-foreground">
      <Plus className="size-5" />
    </RailItem>
  )

  if (vertical)
    return (
      <nav
        aria-label="Places"
        aria-busy={loading && projects.length === 0}
        ref={roving.ref}
        onKeyDown={roving.onKeyDown}
        onFocus={roving.onFocus}
        className={cn("relative flex h-full w-[var(--rail-w,3.5rem)] shrink-0 flex-col border-r border-sidebar-border", className)}
      >
        {/* The header row: a drag region the height of the app header's row.
            `SidebarHeader` for its `data-sidebar="header"`, which is what keeps
            the Windows caption-button padding (index.css) off a 56px column. */}
        <SidebarHeader className={cn("items-center gap-0 p-0", HEADER_ROW_TOP, DARWIN_TOP)}>
          <div data-drag-region className="flex h-[var(--app-header-row-h)] w-full items-center justify-center">
            {brandMark}
          </div>
        </SidebarHeader>
        {/* `data-rail-scroll` is the fade (`index.css`): the column is the one
            thing that scrolls, so it is the box that gets masked, and a rail
            that fits wears no mask at all. */}
        <div
          data-rail-scroll
          className="no-scrollbar flex min-h-0 flex-1 flex-col items-center gap-1.5 overflow-y-auto overscroll-contain px-2 py-2"
        >
          {items}
        </div>
        <div className="flex shrink-0 flex-col items-center gap-1 border-t border-sidebar-border px-2 pt-2 pb-2">
          {newItem}
          <div data-rail-part>
            <FooterIcons {...footer} orientation="vertical" />
          </div>
        </div>
      </nav>
    )

  /* The phone's bottom bar: the same items in a row, the projects scrolling
     between the fixed ends, above the home indicator. The footer's buttons
     grow to the bar's 40px touch size. */
  return (
    <nav
      aria-label="Places"
      aria-busy={loading && projects.length === 0}
      ref={roving.ref}
      onKeyDown={roving.onKeyDown}
      onFocus={roving.onFocus}
      className={cn(
        "relative flex h-[calc(3.5rem+var(--safe-bottom))] shrink-0 items-center gap-1 border-t border-sidebar-border px-1 pb-[var(--safe-bottom)]",
        className
      )}
    >
      {brandMark}
      <div
        data-rail-scroll="x"
        className="no-scrollbar flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto overscroll-contain px-1"
      >
        {items}
      </div>
      {newItem}
      <div data-rail-part className="[&_[data-slot=button]]:size-10">
        <FooterIcons {...footer} orientation="horizontal" menuSide="top" />
      </div>
    </nav>
  )
}
