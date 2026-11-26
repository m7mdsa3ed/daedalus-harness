/* ── A tab group's chip ──
   Dockview's chip was one `div` that collapsed on click and opened a menu on a
   right-click nobody could find. This is ours (`tabGroupChipComponent`): two
   controls in one pill, so each gesture has a target you can see.

   - The **label** (the dot and the name) collapses and expands the run — the
     click dockview's chip always had, now a real button that says which.
   - The **arrow** opens the group's menu (`tab-group-menu.tsx`) — its tabs
     first, so any of them opens from there without expanding the run, then
     rename, colour, ungroup, close. A right-click or a long press anywhere on
     the chip, and the menu key or Shift+F10 on either button, open the same menu.

   A collapsed group can still hold the tab in front (opened from that list, or
   in front when the run folded). The chip then stands in for it: it wears the
   tab-in-front material and names the tab after the group's own name, so the
   strip never shows content with no tab saying what it is.

   The group's colour is set on dockview's wrapper rather than on the chip, so
   the tray behind the whole run (`index.css`, "Tab groups") starts under the
   chip in the same colour dockview puts on each of the group's tabs.

   Dockview still owns the chip's frame — the wrapper it inserts, the drag
   source and drop target bound to it, its position in the strip, and the
   right-click and long-press listeners on that wrapper, which reach the menu
   through `onTabGroupChipMenu`. So nothing here listens for a right-click (it
   would open the menu twice), and pointer-down stops only on the arrow, where
   a drag would be a misfire. */
import * as React from "react"
import type { IDockviewTabGroupChipProps } from "dockview-react"
import { ChevronDownIcon } from "lucide-react"

import { TAB_GROUP_COLORS } from "@/components/workspace/dock-context"
import { openTabGroupMenu, useTabGroupMenuOpenFor } from "@/components/workspace/tab-group-menu"
import { UNTITLED } from "@/lib/workspace/tab-groups"
import { cn } from "@/lib/utils"

type TabGroup = IDockviewTabGroupChipProps["tabGroup"]
type Api = IDockviewTabGroupChipProps["api"]

/** The strip (dockview group) a tab group stands in. Asked for each time: the
    chip's props do not say, and a group dragged to another strip is a new
    group there. */
export function stripOf(api: Api, tabGroup: TabGroup) {
  return api.groups.find((group) => api.getTabGroups({ groupId: group.id }).includes(tabGroup))
}

/** The strip's tab in front, when it is one of this group's — what a collapsed
    chip names. Redrawn on anything that can move it: a switch, a close, a
    layout change, and that tab's own title. */
function useFrontTab(tabGroup: TabGroup, api: Api) {
  const [, redraw] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => {
    const subs = [api.onDidActivePanelChange(redraw), api.onDidRemovePanel(redraw), api.onDidLayoutChange(redraw)]
    return () => subs.forEach((sub) => sub.dispose())
  }, [api])
  const front = stripOf(api, tabGroup)?.activePanel
  const panel = front && tabGroup.containsPanel(front.id) ? front : undefined
  React.useEffect(() => {
    if (!panel) return
    const sub = panel.api.onDidTitleChange(redraw)
    return () => sub.dispose()
  }, [panel])
  return panel
}

function useTabGroupState(tabGroup: TabGroup) {
  const [, redraw] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => {
    const changed = tabGroup.onDidChange(redraw)
    const collapsed = tabGroup.onDidCollapseChange(redraw)
    const panels = tabGroup.onDidPanelChange(redraw)
    return () => {
      changed.dispose()
      collapsed.dispose()
      panels.dispose()
    }
  }, [tabGroup])
  return { label: tabGroup.label, color: tabGroup.color, collapsed: tabGroup.collapsed, size: tabGroup.size }
}

export function TabGroupChip({ tabGroup, api }: IDockviewTabGroupChipProps) {
  const { label, color, collapsed, size } = useTabGroupState(tabGroup)
  const chipRef = React.useRef<HTMLDivElement>(null)
  /* A press on the arrow is a press, never the start of a chip drag. Native,
     because dockview's drag source listens on its wrapper and a React handler
     runs at the root, after the wrapper has already heard it. */
  const arrowRef = React.useRef<HTMLButtonElement>(null)
  React.useEffect(() => {
    const arrow = arrowRef.current
    if (!arrow) return
    const stop = (event: Event) => event.stopPropagation()
    arrow.addEventListener("pointerdown", stop)
    arrow.addEventListener("dragstart", stop)
    return () => {
      arrow.removeEventListener("pointerdown", stop)
      arrow.removeEventListener("dragstart", stop)
    }
  }, [])
  const menuOpen = useTabGroupMenuOpenFor(tabGroup.id)
  const value = TAB_GROUP_COLORS.find((entry) => entry.id === color)?.value ?? color
  /* On the wrapper, so the tray's first cell and the chip inside it read one
     colour. Layout, so the first paint already has it. */
  React.useLayoutEffect(() => {
    const host = chipRef.current?.parentElement
    if (!host) return
    if (value) host.style.setProperty("--dv-tab-group-color", value)
    else host.style.removeProperty("--dv-tab-group-color")
  }, [value])
  const front = useFrontTab(tabGroup, api)
  /* Only while folded: an expanded run shows that tab itself. */
  const standIn = collapsed && front ? (front.title ?? "") : null
  /* A group with no name says so rather than being a bare dot. Drawn, never
     stored: the label stays empty, so a name read off the tabs can still land. */
  const name = label || UNTITLED

  const open = () => {
    /* The strip is asked for at the press: a group dragged to another strip
       is a new group there, but the chip's props do not say which strip. */
    const groupId = stripOf(api, tabGroup)?.id
    if (groupId) openTabGroupMenu({ tabGroup, groupId, api, chip: chipRef.current })
  }
  const menuKey = (event: React.KeyboardEvent) => {
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault()
      open()
    }
  }

  return (
    <div
      ref={chipRef}
      data-collapsed={collapsed || undefined}
      data-front={standIn !== null || undefined}
      data-open={menuOpen || undefined}
      className="tab-group-chip"
    >
      <button
        type="button"
        onClick={() => tabGroup.toggle()}
        onKeyDown={menuKey}
        aria-expanded={!collapsed}
        aria-label={`${name}, ${size} ${size === 1 ? "tab" : "tabs"}${standIn ? `, showing ${standIn}` : ""}. ${collapsed ? "Expand" : "Collapse"} group`}
        title={collapsed ? `Show ${size} ${size === 1 ? "tab" : "tabs"}` : "Collapse group"}
        className="tab-group-chip-label"
      >
        <span aria-hidden className="tab-group-chip-dot" />
        <span className={cn("truncate", !label && "tab-group-chip-untitled", standIn !== null && "tab-group-chip-name")}>{name}</span>
        {standIn && <span className="tab-group-chip-front truncate">{standIn}</span>}
        {collapsed && <span className="tab-group-chip-count">{size}</span>}
      </button>
      <button
        ref={arrowRef}
        type="button"
        draggable={false}
        onClick={() => open()}
        onKeyDown={menuKey}
        aria-haspopup="dialog"
        aria-expanded={menuOpen}
        aria-label={`${name}: tabs and options`}
        title="Tabs and options"
        className="tab-group-chip-arrow"
      >
        <ChevronDownIcon className={cn("size-3 transition-transform duration-150 motion-reduce:transition-none", menuOpen && "rotate-180")} />
      </button>
    </div>
  )
}
