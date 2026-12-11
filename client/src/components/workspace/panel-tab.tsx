/* ── The dock's tab ──
   One tab for every panel kind. It replaces Dockview's default tab, which is
   what makes `dock.closePanel` the only way a panel closes — and therefore the
   only place a dirty editor gets asked.

   ── Dockview owns the ARIA; this file owns the face ──
   dockview-core 8.2 already implements the WAI-ARIA Tabs pattern on the DOM it
   builds around us: `role="tablist"` + `aria-orientation` on the strip,
   `role="tab"` + `aria-selected` + `aria-controls` on each tab,
   `role="tabpanel"` on the content, a **roving tabindex** (the active tab is
   the list's one tab stop) and the keyboard the pattern asks for —
   ArrowLeft/Right, Home, End, Enter/Space with manual activation.

   All of that is load-bearing on one condition, and it is the condition the
   tab this replaces broke: **nothing rendered inside `role="tab"` may be
   focusable.** Dockview routes its key handling with
   `tabs.findIndex(tab => tab.element === event.target)`, so focus landing on a
   nested `<button>` answers -1 and every arrow key goes dead — and a tablist
   with two extra tab stops per tab is not a single tab stop, which is the
   whole point of a roving tabindex. So the ⋮ and the close are `tabIndex={-1}`
   and the keyboard reaches them the way VS Code and Chrome do it: on the tab
   itself, `Delete`/`Backspace` closes and `Shift`+`F10` (or the Menu key)
   opens the actions.

   The one thing dockview cannot know is what the panel is *doing*. Its
   `aria-label` is the plain title, so `useTabLabel` rewrites it with the
   reading and the pin state folded in — a screen reader gets "Fix the reducer,
   running, pinned" where a sighted reader gets a title, an amber dot and a pin.

   ── What the face draws ──
   The mark, the title, the reading, and two controls that appear when pointed
   at. A chat's mark is its thread's agent — the one its sidebar row wears, so the
   strip says which runtime a tab is — and its project rides the second row
   beside the model. Nor is the thread's context
   reading: a tab subscribed to a value written on every streamed token is a
   strip that re-renders per token.

   Narrow screens collapse the title of every tab but the one you are on
   (`index.css`). Four titles sharing a 360px strip are four tabs truncated to
   "Fix th…", which is four identical tabs; a mark is short enough to be whole,
   and a whole thing can be told apart and pressed. */
import * as React from "react"
import type { IDockviewPanelHeaderProps } from "dockview-react"
import { useNavigate } from "react-router"
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  MoreVerticalIcon,
  PanelBottomIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PanelTopIcon,
  PinOffIcon,
  XIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { Panel, PanelContent, PanelItem, PanelSeparator, PanelSub, PanelSubContent, PanelSubTrigger, PanelTrigger } from "@/components/ui/panel"
import { MENU_WIDTH } from "@/components/menu-row"
import {
  ItemContextMenu,
  renderMenuItems,
  type MenuItemSpec,
} from "@/components/item-context-menu"
import { AgentIcon } from "@/components/entity-icon"
import { PanelIcon } from "@/components/workspace/panel-kinds"
import { PanelStatusDot } from "@/components/workspace/panel-status-dot"
import { useDock, useDockOpeners, type TabGroupRow } from "@/components/workspace/dock-context"
import { useIsMobile } from "@/hooks/use-device"
import { openTabOverview, originOf } from "@/lib/workspace/tab-overview"
import { writeClipboard } from "@/lib/clipboard"
import { reportError } from "@/lib/errors"
import { pageKey } from "@/lib/workspace/panels"
import { usePageHeadingFor } from "@/components/workspace/page-panel"
import { activityAt, relativeAge } from "@/lib/settings"
import { useLayoutOptions } from "@/lib/layout-options"
import { useAgents, useAllProjects } from "@/lib/queries/catalog"
import { settingsFormPath, threadPath } from "@/lib/router"
import { useSessionMeta } from "@/lib/store"
import { toast } from "@/lib/toast"
import { useThreadFullscreen } from "@/lib/workspace/fullscreen"
import { usePanelPinned } from "@/lib/workspace/panel-pins"
import { usePanelStatus } from "@/lib/workspace/panel-status"
import { useTabHistory } from "@/lib/workspace/tab-history"
import { useRunHelper } from "@/lib/workspace/use-run-helper"
import { PANEL_SPECS, isPanelKind, parsePanel } from "@/lib/workspace/panels"
import { TAB_GROUP_NAME_MAX } from "@/lib/workspace/tab-groups"
import { useBrowserAvailable } from "@/lib/queries/browser"
import { cn } from "@/lib/utils"

/** What a tab can open beside itself in its tab group — everything the +
    offers but a thread, which the composer's own doors open. */
const GROUPABLE = ["terminal", "web", "tasks", "browser"] as const

type PanelApi = IDockviewPanelHeaderProps["api"]
type ContainerApi = IDockviewPanelHeaderProps["containerApi"]
type Descriptor = ReturnType<typeof parsePanel>

/** The tab `delta` away from this one, wrapping — the strip's own "next" and
    "previous", for the two menu rows. The chord (`dock.tsx`) walks from the
    *active* tab; a menu row opened on a tab that is not the active one walks
    from the one it is on, which is what "next" means in a menu you opened by
    pointing at a tab. */
function stepTabInGroup(api: PanelApi, delta: 1 | -1): void {
  const siblings = api.group?.panels ?? []
  if (siblings.length < 2) return
  const index = siblings.findIndex((panel) => panel.id === api.id)
  const next = siblings[(Math.max(index, 0) + delta + siblings.length) % siblings.length]
  next.api.setActive()
}

/** Dockview's own tab element — the one carrying `role="tab"`, the roving
    tabindex and the `aria-*`. Our content is a child of it, so anything that
    has to be true of the *tab* is reached from here. */
const tabElementOf = (node: HTMLElement | null): HTMLElement | null =>
  node?.closest<HTMLElement>(".dv-tab") ?? null

/** Whether this tab is the one in front. Dockview owns the answer and pushes
    it, so it is a subscription and not a read: `api.isActive` at render time is
    a value that never changes again. */
function useTabActive(api: PanelApi): boolean {
  return React.useSyncExternalStore(
    React.useCallback(
      (onChange) => {
        const disposable = api.onDidActiveChange(onChange)
        return () => disposable.dispose()
      },
      [api]
    ),
    () => api.isActive,
    () => false
  )
}

/**
 * Which sibling closes are possible — "close others" with nothing else in the
 * group is a row that does nothing, and a disabled row says so before it is
 * pressed rather than after.
 *
 * `hasOtherGroups` and `maximized` are the same question asked of the *dock*:
 * a pair of tabs is two groups of one, so `hasOthers` is false for both of them
 * and "fill the dock" is not the row it disables. Whether this tab's group is
 * the maximized one comes from dockview, which is what makes the row able to
 * name the direction it will go.
 *
 * Dragging a tab between groups changes the siblings without adding or
 * removing a panel, which is why the layout event is in here too.
 */
interface TabNeighbours {
  /** Which tab of its thread this is (1-based), when more than one tab shows
      that thread; 0 otherwise. Two identical tabs are told apart by it. */
  copy: number
  hasOthers: boolean
  hasRightward: boolean
  hasOtherGroups: boolean
  maximized: boolean
  /** The tab groups of this strip, and the one holding this tab. */
  tabGroups: { groups: TabGroupRow[]; current?: string }
  inBottom: boolean
}

function useTabNeighbours(api: PanelApi, containerApi: ContainerApi): TabNeighbours {
  const dock = useDock()
  const [state, setState] = React.useState<TabNeighbours>({
    copy: 0,
    hasOthers: false,
    hasRightward: false,
    hasOtherGroups: false,
    maximized: false,
    tabGroups: { groups: [] },
    inBottom: false,
  })
  React.useEffect(() => {
    const sync = () => {
      const panel = containerApi.getPanel(api.id)
      const siblings = panel?.group.panels ?? []
      const index = siblings.findIndex((candidate) => candidate.id === api.id)
      /* Copies of this thread, in dock order — strips left to right, tabs in
         order — so the first one opened reads as plain and the rest as 2, 3. */
      const sessionId = (panel?.params as { sessionId?: unknown } | undefined)?.sessionId
      const copies =
        panel?.api.component === "chat" && typeof sessionId === "string"
          ? containerApi.panels.filter(
              (candidate) =>
                candidate.api.component === "chat" &&
                (candidate.params as { sessionId?: unknown } | undefined)?.sessionId === sessionId
            )
          : []
      setState((previous) => {
        const next = {
          copy: copies.length > 1 ? copies.findIndex((candidate) => candidate.id === api.id) + 1 : 0,
          hasOthers: siblings.length > 1,
        hasRightward: index >= 0 && index < siblings.length - 1,
        hasOtherGroups: containerApi.groups.length > 1,
        maximized: !!panel?.api.isMaximized(),
        /* Tab-group changes are folded into dockview's layout change, which is
           what keeps a menu opened after a rename from naming the old label. */
          tabGroups: dock.tabGroupsBeside(api.id),
          inBottom: dock.isInBottom(api.id),
        }
        return previous.copy === next.copy &&
          previous.hasOthers === next.hasOthers &&
          previous.hasRightward === next.hasRightward &&
          previous.hasOtherGroups === next.hasOtherGroups &&
          previous.maximized === next.maximized &&
          previous.inBottom === next.inBottom &&
          JSON.stringify(previous.tabGroups) === JSON.stringify(next.tabGroups)
          ? previous
          : next
      })
    }
    sync()
    const disposables = [
      containerApi.onDidAddPanel(sync),
      containerApi.onDidRemovePanel(sync),
      containerApi.onDidLayoutChange(sync),
      containerApi.onDidMaximizedGroupChange(sync),
    ]
    return () => disposables.forEach((disposable) => disposable.dispose())
  }, [api, containerApi, dock])
  return state
}

/** Dockview writes the plain title into the tab's `aria-label`; this puts back
    everything the face says and the name does not. Re-applied whenever any part
    of it changes, which is also what recovers it from dockview rewriting the
    label on its own `setTitle`. */
function useTabLabel(
  ref: React.RefObject<HTMLElement | null>,
  hoverDetails: string,
  parts: Array<string | undefined | false>
): void {
  const label = parts.filter(Boolean).join(", ")
  React.useEffect(() => {
    const tab = tabElementOf(ref.current)
    tab?.setAttribute("aria-label", label)
    tab?.setAttribute("title", hoverDetails)
  }, [ref, label, hoverDetails])
}

/**
 * The keyboard a tab answers to on its own, for the controls that may not be
 * focus stops (see the header comment). Bound on dockview's tab element and
 * gated on `event.target` being it, so a key pressed inside the panel — or in
 * the menu this opens — is never claimed. Modified presses are left alone:
 * `Ctrl`/`Cmd` combinations belong to the app's own shortcut table.
 */
function useTabKeys(
  ref: React.RefObject<HTMLElement | null>,
  handlers: { onClose: () => void; onMenu: () => void }
): void {
  const latest = React.useRef(handlers)
  latest.current = handlers
  React.useEffect(() => {
    const tab = tabElementOf(ref.current)
    if (!tab) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target !== tab || event.altKey || event.ctrlKey || event.metaKey) return
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault()
        latest.current.onClose()
      } else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
        event.preventDefault()
        latest.current.onMenu()
      }
    }
    tab.addEventListener("keydown", onKeyDown)
    return () => tab.removeEventListener("keydown", onKeyDown)
  }, [ref])
}

/** A middle click closes the tab, as in every browser. Bound on dockview's tab
    element; `mousedown` is cancelled too, or the button starts the platform's
    autoscroll over the strip. Pinned tabs keep their pin: a middle click is a
    close, and a pin is what you said about closing. */
function useMiddleClickClose(ref: React.RefObject<HTMLElement | null>, onClose: () => void, pinned: boolean): void {
  const latest = React.useRef({ onClose, pinned })
  latest.current = { onClose, pinned }
  React.useEffect(() => {
    const tab = tabElementOf(ref.current)
    if (!tab) return
    const onDown = (event: MouseEvent) => {
      if (event.button === 1) event.preventDefault()
    }
    const onAux = (event: MouseEvent) => {
      if (event.button !== 1 || latest.current.pinned) return
      event.preventDefault()
      latest.current.onClose()
    }
    tab.addEventListener("mousedown", onDown)
    tab.addEventListener("auxclick", onAux)
    return () => {
      tab.removeEventListener("mousedown", onDown)
      tab.removeEventListener("auxclick", onAux)
    }
  }, [ref])
}

/* ── Activation is dockview's, and it must stay dockview's ──
   A tab used to be opened by its click rather than its press: a capture-phase
   `pointerdown` listener called `preventDefault()`, which is the one thing
   dockview's own handler steps aside for (`if (event.defaultPrevented) return`),
   and the click put the panel in front afterwards. It was written for a real
   complaint — pressing a background tab to drag it swapped the panel you were
   looking at before the drag even began — and it cost the whole of drag and
   drop: **a native HTML5 drag is the default action of the `mousedown` that
   arms it**, and preventing a `pointerdown` suppresses that compatibility
   `mousedown` outright. `.dv-tab` is natively `draggable`, so with the press
   prevented no tab could be dragged anywhere — not across a strip, not between
   two groups, not into a nested one.

   Nothing replaces it, because the complaint is upstream's now:
   `_activateOnPointerDown` defers the activation by a frame precisely so
   `dragstart` arms first (dockview #932), and activating on press is what a
   browser tab does anyway. */

export function PanelTab({ api, containerApi, params }: IDockviewPanelHeaderProps) {
  const dock = useDock()
  const ref = React.useRef<HTMLDivElement>(null)
  const [menuOpen, setMenuOpen] = React.useState(false)

  const descriptor = parsePanel(api.component, params)
  const fallback = isPanelKind(api.component) ? PANEL_SPECS[api.component].defaultTitle : "Panel"
  const title = api.title ?? fallback

  const active = useTabActive(api)
  const pinned = usePanelPinned(api.id)
  const status = usePanelStatus(api.id)
  const neighbours = useTabNeighbours(api, containerApi)
  const meta = useSessionMeta(descriptor?.kind === "chat" ? descriptor.sessionId : "")
  const options = useLayoutOptions()
  const projects = useAllProjects()
  const agents = useAgents()
  const projectId =
    descriptor && "projectId" in descriptor
      ? descriptor.projectId
      : descriptor?.kind === "chat"
        ? meta?.projectId
        : undefined
  const project = projects.find((candidate) => candidate.id === projectId)
  const agent = meta ? agents.find((candidate) => candidate.id === meta.agentId) : undefined
  /* The tab's second row: the facts a title cannot carry. A thread names its
     project and the model it runs on (its agent is the mark); a page names the
     section it is in; a shell its directory and a preview its address. Short on
     purpose — the hover card has the rest.

     **Nothing on it is said twice.** A tab group filed by project is named for
     that project, so the chip at the head of the run already says it, and
     repeating it on every tab spent the row on the one fact they all share
     while the model — the fact that differs — was truncated to `cc/cl…`. So
     the project is dropped where the chip is drawn and names it (never on a
     phone, which draws no chip), and the model is its leaf: the part after the
     provider's prefix, which is the part a reader recognises. The whole id is
     in the hover card. */
  const headingFor = usePageHeadingFor()
  const isMobile = useIsMobile()
  const groupLabel = neighbours.tabGroups.groups.find((group) => group.id === neighbours.tabGroups.current)?.label
  const projectSaid = !isMobile && !!project && groupLabel === project.name.slice(0, TAB_GROUP_NAME_MAX)
  const modelLeaf = meta?.model ? meta.model.slice(meta.model.lastIndexOf("/") + 1) || meta.model : undefined
  const subtitle = !options.showTabDetails
    ? ""
    : descriptor?.kind === "chat"
      ? [meta?.draft ? "Draft" : undefined, projectSaid ? undefined : project?.name, modelLeaf].filter(Boolean).join(" · ")
      : descriptor?.kind === "page"
        ? (headingFor(descriptor.path)?.crumb ?? (pageKey(descriptor.path) === "home" ? "Quick actions" : ""))
        : descriptor?.kind === "terminal"
          ? (descriptor.cwd ?? project?.cwd ?? "")
          : descriptor?.kind === "web"
            ? (descriptor.file ?? descriptor.diff?.path ?? "")
            : ""
  /* The age rides the second row and never opens one. */
  /* When the thread last did anything. The age only moves by the minute, so one
     re-render a minute keeps it honest and a tab nobody looks at costs nothing. */
  const [, tick] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => {
    const id = window.setInterval(tick, 60_000)
    return () => window.clearInterval(id)
  }, [])
  const age = descriptor?.kind === "chat" && meta && !meta.draft ? relativeAge(activityAt(meta)) : ""
  const hoverDetails = [
    title,
    status?.label,
    pinned && "Pinned",
    neighbours.copy > 1 && `Tab ${neighbours.copy} of this thread`,
    agent?.name && `Agent: ${agent.name}`,
    project?.name && `Project: ${project.name}`,
    descriptor?.kind === "terminal" && (descriptor.cwd ?? project?.cwd) &&
      `Directory: ${descriptor.cwd ?? project?.cwd}`,
    descriptor?.kind === "web" && (descriptor.file ?? descriptor.diff?.path) &&
      `Location: ${descriptor.file ?? descriptor.diff?.path}`,
    descriptor?.kind === "page" && `Page: ${descriptor.path}`,
    descriptor?.kind === "chat" && meta?.model && `Model: ${meta.model}`,
    descriptor?.kind === "chat" && meta?.effort && `Effort: ${meta.effort}`,
  ]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .filter((part, index, parts) => parts.indexOf(part) === index)
    .join("\n")

  const close = React.useCallback(() => void dock.closePanel(api.id), [dock, api.id])

  useTabLabel(ref, hoverDetails, [title, neighbours.copy > 1 && `copy ${neighbours.copy}`, status?.label, pinned && "pinned"])
  useTabKeys(ref, { onClose: close, onMenu: () => setMenuOpen(true) })
  useMiddleClickClose(ref, close, pinned)
  const history = useTabHistory(api.id)

  const items = useTabMenuItems({
    api,
    dock,
    descriptor,
    title,
    pinned,
    history,
    ...neighbours,
  })

  return (
    <ItemContextMenu items={items}>
      {/* Air above and below, and none to the sides: the strip's `gap` is
          gone and the chip's own inset is the whole of the space between two
          tabs — one number for one distance (`index.css`). The chip is a slab
          *of the row* on a docked strip, so it takes the row's height with a
          2px inset, which is what `py-0.5` here and `h-full` + `m-0.5` below
          add up to.

          **One inset, both ends** (`--tab-pad`, index.css): read off the pill's
          round, so the mark stands in the leading end's curve and the reading
          and the age stand as far from the trailing one. It was two numbers —
          the corner less half a mark in front, the floating controls' own
          inset behind — and the tab's content sat off-centre in its own shape,
          hard against the curve on the side with the least to say. The ⋮ and
          ✕ keep `--frame-p`: they are circles concentric with the corner and
          float over the content, so they answer to the shape and not to it. */}
      <div className="flex h-full min-w-0 flex-1 items-center py-0.5">
        <div
          /* The ref lives here and not on the box above, which is the one
             `ItemContextMenu` merges its trigger onto: a `render` prop composes
             refs, and a ref that has to resolve to find `.dv-tab` should not
             depend on another library getting that composition right. This
             element is ours alone and is still a descendant of the tab. */
          ref={ref}
          data-active={active || undefined}
          /* The ⋮ holding the chip's controls up while its menu is open
             (index.css) — said here, so no `:has([aria-expanded])` has to
             ask for it. */
          data-menu-open={menuOpen || undefined}
          className={cn(
            /* `--dock-chip-h` and not a height of its own: in the header's band
               the chip is the height of the sidebar toggle and the view-settings
               sliders beside it (`HEADER_CHIP`, the same token), because all
               three stand on the one line; on a docked strip it is the row minus
               the 2px of air the cell keeps above and below it. */
            /* Fully round (`--dock-corner` is the pill, `index.css`), the same
               shape as the sidebar toggle and the strip's own buttons — a
               control on the strip's line, not a miniature card. */
            "dock-tab relative mx-0.5 flex h-[var(--dock-tab-h)] min-w-0 flex-1 items-center gap-2 px-(--tab-pad) py-0 text-sm leading-4",
            active ? "text-foreground" : "text-muted-foreground hover:text-foreground"
          )}
        >
          {/* The title takes the rest of the tab's width — the two controls are
              floating (`index.css`), so nothing reserves a gutter for a pair of
              things that only exist while you point at one tab. The title and
              its reading are **one box**: the mask below fades this box's right
              end, so what the controls cover when they arrive is this box, and
              the reading is what they replace there. Leaving the dot outside it
              put the ✕ on top of the dot on hover, which is why it is in here.

              `flex-1 min-w-0` on both this box and the text gives the text a
              real column to truncate in — the grid-of-one this used to be was
              the same idea spelled with `grid-template-columns`. */}
          {/* The mark, at the leading edge and outside the title's box: it is the
              one thing in the chip that never truncates, and the strip's CSS
              colours it (`[data-tab-mark]`, index.css — muted at rest, the
              foreground on the tab you are on). A thread's is its agent's, the
              same mark its sidebar row wears; the hover card names the project
              and the section a page tab belongs to. The reader can turn it off
              (`tabAgentIcon`), because a strip of marks beside a strip of titles
              is a taste and not a fact about the thread. */}
          {/* Every panel's own mark: a thread's agent, a page's section, a
              terminal's kind — so a page tab is not the one bare title in a
              strip of marked ones. **One mark, never a pair**: `PanelIcon`
              draws a thread as its agent overlapped with its project, which is
              right in a list row with room for it and was two glyphs wedged
              into a pill's round end here. The project is the group's chip and
              the second row's; the agent alone is the face, at the size the
              two rows beside it add up to. */}
          {options.tabAgentIcon && descriptor && (
            <span data-tab-mark aria-hidden className="flex shrink-0 items-center">
              {descriptor.kind === "chat" ? (
                <AgentIcon agentId={meta?.agentId} className="size-4 shrink-0" />
              ) : (
                <PanelIcon panel={descriptor} className="size-4" />
              )}
            </span>
          )}
          <span data-tab-title className="flex min-w-0 flex-1 flex-col justify-center">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className={cn("min-w-0 flex-1 truncate", status?.tone === "running" && "harness-shimmer")}>
                {title}
              </span>
              {/* The second tab of one thread is otherwise indistinguishable
                  from the first. Decorative: the name says "copy 2". */}
              {neighbours.copy > 1 && (
                <span
                  aria-hidden
                  data-tab-copy
                  className="shrink-0 rounded-full bg-foreground/8 px-1.5 text-3xs leading-4 font-medium tabular-nums text-muted-foreground"
                >
                  {neighbours.copy}
                </span>
              )}
              {/* What the panel is doing, for a panel you cannot see. Decorative
                  here: the reading is folded into the tab's accessible name above,
                  and a live region per tab inside `role="tab"` is both invalid and
                  a strip that talks over itself. */}
              <PanelStatusDot status={status} aria-hidden role={undefined} title={undefined} />
            </span>
            {subtitle && (
              <span className="flex min-w-0 items-center gap-2 text-xs leading-3.5 font-normal text-muted-foreground">
                <span className="min-w-0 flex-1 truncate">{subtitle}</span>
                {age && <span className="shrink-0 tabular-nums opacity-80">{age}</span>}
              </span>
            )}
          </span>
          {/* **Floating, and laid out in no row at all** (`index.css`): two
              absolutely positioned controls against the chip's trailing inset,
              so the title owns the whole of the tab's width. What they cover
              when they appear, the title no longer says — it fades under them
              instead, and to the same width the pin takes when there is one. */}
          <span data-tab-controls className="absolute inset-y-0 right-(--frame-p) flex items-center">
            {/* One array, two surfaces: this and the right-click (long-press on
                a touch screen). A context menu is a gesture you have to already
                know is there, and on a touch screen it competes with the drag
                that reorders the tab — the ⋮ is how the menu is *found*. */}
            <Panel open={menuOpen} onOpenChange={setMenuOpen}>
              <PanelTrigger
                render={
                  <Button
                    data-tab-action="menu"
                    size="icon-xs"
                    variant="ghost"
                    tabIndex={-1}
                    aria-label={`Actions for ${title}`}
                    className={TAB_CONTROL}
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <MoreVerticalIcon className="size-3.5" />
                  </Button>
                }
              />
              <PanelContent align="end" className={MENU_WIDTH}>
                {renderMenuItems(items, {
                  Item: PanelItem,
                  Separator: PanelSeparator,
                  Sub: PanelSub,
                  SubTrigger: PanelSubTrigger,
                  SubContent: PanelSubContent,
                })}
              </PanelContent>
            </Panel>
            {/* A pinned tab trades its close for the pin that undoes the
                pinning — the same width, and the gesture that got you here gets
                you back. It is the one control drawn without being pointed at:
                pinning is a *state*, and a pinned tab that looked like any
                other until you hovered it is most of what pinning is for. */}
            {pinned ? (
              <TabControl
                data-tab-action="pin"
                label={`Unpin ${title}`}
                icon={PinOffIcon}
                onClick={() => dock.togglePin(api.id)}
              />
            ) : (
              <TabControl
                data-tab-action="close"
                label={`Close ${title}`}
                icon={XIcon}
                onClick={close}
              />
            )}
          </span>
        </div>
      </div>
    </ItemContextMenu>
  )
}

/* `--dock-control-h` square and fully round, so the two of them read as
   controls *inside* the slab rather than as two more small slabs: a 20px box
   in a 28px chip is a button, and two rounded squares at the end of a rounded
   rectangle is a tab made of three rounded rectangles. */
const TAB_CONTROL =
  "size-[var(--dock-control-h)] shrink-0 text-muted-foreground hover:bg-foreground/10 hover:text-foreground"

/**
 * A tab's close / unpin control.
 *
 * `tabIndex={-1}` is the load-bearing prop: a focusable descendant of
 * `role="tab"` breaks both the roving tabindex and dockview's arrow keys (see
 * the header comment). `useTabKeys` is what gives them back a keyboard.
 *
 * The press is stopped and not merely the click, because the press is what
 * starts dockview's drag — without it, aiming at the close and moving two
 * pixels tears the tab out of its group instead of closing it.
 */
function TabControl({
  label,
  icon: Icon,
  onClick,
  ...props
}: {
  label: string
  icon: React.ComponentType<{ className?: string }>
  onClick: () => void
} & Omit<React.ComponentProps<typeof Button>, "onClick">) {
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      tabIndex={-1}
      aria-label={label}
      title={label}
      className={TAB_CONTROL}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
      {...props}
    >
      <Icon className="size-3.5" />
    </Button>
  )
}

/**
 * The tab's actions, as data. Built once and rendered into both the ⋮ and the
 * right-click menu, so the two cannot drift.
 */
function useTabMenuItems({
  api,
  dock,
  descriptor,
  title,
  pinned,
  hasOthers,
  hasRightward,
  hasOtherGroups,
  maximized,
  tabGroups,
  inBottom,
  history,
}: TabNeighbours & {
  api: PanelApi
  dock: ReturnType<typeof useDock>
  descriptor: Descriptor
  title: string
  pinned: boolean
  history: { canBack: boolean; canForward: boolean }
}): MenuItemSpec[] {
  const navigate = useNavigate()
  const runHelper = useRunHelper(dock)
  /* Floating and popping out are wide-window gestures: on a phone a float covers
     the whole dock and a popout is a second browser window, neither of which is
     the "panel beside a panel" these rows exist for. */
  const isMobile = useIsMobile()
  const fullscreen = useThreadFullscreen()
  /* The thread's row, for the project it belongs to — not drawn on the face,
     but "Project commands" below is this thread's project's. A row keeps its
     identity unless it changes (see `useSessionMeta`), so this is not a
     subscription to anything a turn writes. */
  const meta = useSessionMeta(descriptor?.kind === "chat" ? descriptor.sessionId : "")
  const projects = useAllProjects()
  const project = meta ? projects.find((candidate) => candidate.id === meta.projectId) : undefined
  /* The project a panel opened *from this tab* acts on: its own, or its
     thread's. A board or a page has none, and the opener falls back. */
  const projectId =
    descriptor && "projectId" in descriptor ? descriptor.projectId : (meta?.projectId ?? undefined)
  /* The same opener the header menu and the chords call, so "open it with this
     tab" and "open it" differ in where it lands and in nothing else. */
  const { onOpenPanel } = useDockOpeners()
  /* The browser is offered only where the server can run one. */
  const browser = useBrowserAvailable()
  const groupable = GROUPABLE.filter((kind) => kind !== "browser" || browser)
  /* Only a thread or a page is a place: the rest are not navigated, so they
     have no history, no second copy and no link. */
  const place = descriptor?.kind === "chat" ? threadPath(descriptor.sessionId) : descriptor?.kind === "page" ? descriptor.path : null

  return [
    /* The tab's own Back and Forward, first: where you went is about this tab
       before anything about arranging it. Drawn only on a tab that navigates. */
    ...(place
      ? ([
          {
            label: "Back",
            icon: <ArrowLeftIcon />,
            shortcut: "tabBack",
            disabled: !history.canBack,
            onClick: () => void dock.goBack(api.id),
          },
          {
            label: "Forward",
            icon: <ArrowRightIcon />,
            shortcut: "tabForward",
            disabled: !history.canForward,
            onClick: () => void dock.goForward(api.id),
          },
          { type: "separator" },
        ] satisfies MenuItemSpec[])
      : []),
    ...([
          /* Four directions as an icon row, like Windows 11's context menu.
             A lone tab has nothing to leave behind — the move would make a
             new group and empty this one. */
          {
            type: "icons",
            items: (
              [
                ["left", "Split left", PanelLeftIcon],
                ["right", "Split right", PanelRightIcon],
                ["above", "Split up", PanelTopIcon],
                ["below", "Split down", PanelBottomIcon],
              ] as const
            ).map(([direction, label, Icon]) => ({
              icon: <Icon className="size-4" />,
              label,
              disabled: !hasOthers || isMobile,
              onClick: () => dock.splitActive(direction, api.id),
            })),
          },
          { type: "separator" },
        ] satisfies MenuItemSpec[]),
    /* Close comes first and names *this* tab, so a pinned panel still has a way
       out — the bulk closes below are the ones pinning is a defence against.
       Every tab closes, the last one included: an empty dock goes to the
       landing console (`dock-surface.tsx`). */
    { label: "Close", shortcut: "closeTab", onClick: () => void dock.closePanel(api.id) },
    {
      type: "sub",
      label: "Close more",
      items: [
        { label: "Close others", disabled: !hasOthers, onClick: () => void dock.closeOthers(api.id) },
        {
          label: "Close to the right",
          disabled: !hasRightward,
          onClick: () => void dock.closeToTheRight(api.id),
        },
        { label: "Close all", disabled: !hasOthers, onClick: () => void dock.closeGroup(api.id) },
      ],
    },
    /* ── Arranging ──
       The dock's own rows, on a tab rather than in a menu behind the app's
       chrome. On a phone a split is a column the fold-back takes away in the
       next microtask, so the rows are not offered — the same answer the
       palette gives. */
    { type: "separator" },
    ...([
          {
            type: "sub",
            label: "Arrange",
            items: [
              /* One row, and it says which way it will go: filling a pair takes
                 the fill away, so "Fill the dock" on an already-filled group
                 would name the state it is about to leave. The chord toggles,
                 because a key cannot know which of the two is true. */
              {
                label: maximized ? "Restore the columns" : "Fill the dock",
                shortcut: "fillPanel",
                disabled: !hasOtherGroups || isMobile,
                onClick: () => dock.toggleMaximize(api.id),
              },
              {
                label: fullscreen ? "Leave full screen" : "Full screen",
                shortcut: "fullscreen",
                onClick: () => dock.toggleFullscreen(api.id),
              },
              {
                label: "Move left",
                disabled: !hasOthers || isMobile,
                onClick: () => {
                  api.setActive()
                  dock.moveTab(-1)
                },
              },
              {
                label: "Move right",
                disabled: !hasOthers || isMobile,
                onClick: () => {
                  api.setActive()
                  dock.moveTab(1)
                },
              },
              { label: "Even out the panes", shortcut: "equalizePanes", disabled: !hasOtherGroups || isMobile, onClick: () => dock.equalizePanes() },
            ],
          },
        ] satisfies MenuItemSpec[]),
    /* The strip's two walking keys are not about *this* tab, but the menu is
       where a reader who has not found the sheet asks what the tabs answer to —
       and the row prints whatever chord they are bound to. */
    {
      type: "sub",
      label: "Switch tab",
      items: [
        { label: "Next tab", shortcut: "nextTab", disabled: !hasOthers, onClick: () => stepTabInGroup(api, 1) },
        { label: "Previous tab", shortcut: "prevTab", disabled: !hasOthers, onClick: () => stepTabInGroup(api, -1) },
        /* The phone's strip has no switcher button: its overview is the tab
           pulled down. This is the same door for a reader who cannot drag. */
        ...(isMobile
          ? ([
              {
                label: "All tabs",
                onClick: () =>
                  openTabOverview(api.group.id, originOf(api.group.element.querySelector(".dv-tabs-and-actions-container"))),
              },
            ] satisfies MenuItemSpec[])
          : []),
      ],
    },
    { type: "separator" },
    { label: pinned ? "Unpin" : "Pin", onClick: () => dock.togglePin(api.id) },
    /* ── Tab groups ──
       Dockview's own: a coloured chip over a run of tabs in this strip, which
       the chip renames, recolours and collapses. A tab joins one by its menu or
       by being dragged into the run. The menu lists this strip's groups only —
       a tab group never spans two strips. */
    {
      type: "sub",
      label: "Tab group",
      items: [
        { label: "New tab group", onClick: () => dock.addToTabGroup(api.id, null) },
        { label: "Group tabs by project", onClick: () => dock.groupByProject(api.group.id) },
        ...(tabGroups.groups.length > 0
          ? ([
              { type: "separator" },
              ...tabGroups.groups.map(
                (group): MenuItemSpec => ({
                  label: group.label,
                  hint: group.hint || undefined,
                  disabled: group.id === tabGroups.current,
                  onClick: () => dock.addToTabGroup(api.id, group.id),
                })
              ),
            ] satisfies MenuItemSpec[])
          : []),
        ...(tabGroups.current
          ? ([
              { type: "separator" },
              { label: "Remove from tab group", onClick: () => dock.removeFromTabGroup(api.id) },
            ] satisfies MenuItemSpec[])
          : []),
      ],
    },
    /* ── Open something *with* this tab ──
       Two ways, and the difference is whether you see both. "Terminal" joins
       this tab's tab group, right after it — one strip, one visible at a time.
       "Terminal below" / "… to the right" is a split beside this tab's strip,
       which is the only way to watch a shell and a transcript together; each
       kind keeps the side it already opens toward. The project is this tab's,
       not the one in front, and the destination travels with the call — the
       terminal is a server round trip away. No splits on a phone. */
    ...(onOpenPanel
      ? ([
          {
            type: "sub",
            label: "Open with this tab",
            items: [
              ...groupable.map(
                (kind): MenuItemSpec => ({
                  label: PANEL_SPECS[kind].defaultTitle,
                  onClick: () =>
                    onOpenPanel(kind, false, { into: { group: api.group.id, beside: api.id }, projectId }),
                })
              ),
              ...(isMobile
                ? []
                : ([
                    { type: "separator" },
                    ...groupable.map(
                      (kind): MenuItemSpec => ({
                        label: `${PANEL_SPECS[kind].defaultTitle} ${kind === "terminal" ? "below" : "to the right"}`,
                        onClick: () =>
                          onOpenPanel(kind, false, {
                            into: { group: api.group.id, split: kind === "terminal" ? "below" : "right" },
                            projectId,
                          }),
                      })
                    ),
                  ] satisfies MenuItemSpec[])),
            ],
          },
        ] satisfies MenuItemSpec[])
      : []),
    /* ── The bottom panel ──
       A strip along the bottom of the dock (dockview's edge group) that
       collapses to its tabs — somewhere a terminal can sit under every column
       at once. Sent there by name only; nothing opens there. The way back is
       never withheld, phone included, because a narrow window folds it. */
    {
      type: "sub",
      label: "Move to",
      items: [
        inBottom
          ? { label: "The main area", onClick: () => dock.moveToMain(api.id) }
          : { label: "The bottom panel", disabled: isMobile, onClick: () => dock.moveToBottom(api.id) },
        { label: "A floating window", disabled: isMobile, onClick: () => dock.toggleFloat(api.id) },
        {
          label: "A new window",
          disabled: isMobile,
          onClick: () => {
            void dock.popoutPanel(api.id).then((opened) => {
              /* A blocked popup is silent otherwise — the click appears to do
                 nothing at all, which reads as a broken menu item rather than
                 as a browser setting the user can change. */
              if (!opened) toast.error("The browser blocked the new window")
            })
          },
        },
      ],
    },
    /* The project's saved shell lines, on the tab of a thread that belongs to
       it: a helper acts on one project, and which project that is, is a fact
       about this tab. A helper runs in a terminal panel, so the dock is already
       the thing it needs. */
    ...(project?.helpers?.length
      ? ([
          { type: "separator" },
          {
            type: "sub",
            label: "Project commands",
            hint: `Saved shell lines for ${project.name}`,
            items: [
              ...project.helpers.map(
                (helper): MenuItemSpec => ({
                  label: helper.name,
                  onClick: () => void runHelper(helper, project.id),
                })
              ),
              { type: "separator" },
              {
                label: "Manage helpers…",
                onClick: () => void navigate(settingsFormPath("projects", project.id)),
              },
            ],
          },
        ] satisfies MenuItemSpec[])
      : []),
    /* A tab is an isolated outlet, so the same place may stand in two of them;
       and a place has an address worth sending. Neither row is drawn on a tab
       that is not a place — a greyed row is a question nobody asked. */
    ...(place
      ? ([
          { type: "separator" },
          { label: "Duplicate tab", onClick: () => dock.openTab(place) },
          {
            label: "Copy link",
            onClick: () => {
              writeClipboard(new URL(place, window.location.origin).toString())
                .then(() => toast.success("Link copied"))
                .catch((err) => reportError(err, `Couldn't copy the link to ${title}`))
            },
          },
        ] satisfies MenuItemSpec[])
      : []),
  ]
}
