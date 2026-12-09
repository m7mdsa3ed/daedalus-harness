/* ── A tab group's menu ──
   The group's tabs, then rename, colour, collapse, ungroup, close — for one
   tab group, as our own
   `Panel` rather than dockview's raw-DOM popup (a bare `<input>`, colour
   swatches no keyboard could reach, and a Close that removed panels past a
   terminal's guard).

   Three doors, one menu: the chip's arrow (`tab-group-chip.tsx`), and a
   right-click or long press on the chip, which dockview reports through
   `getTabGroupChipContextMenuItems` — used as the door only: it opens this
   menu and answers no items, dockview's own "no menu". Which group is open is
   a tiny store here, so the chip can draw its arrow turned while it is.

   **The tabs come first, and opening one does not expand the run.** A
   collapsed group is folded so the strip stays short, and having to unfold it
   to reach one tab undid the point of folding it. The row puts that tab in
   front; the chip stands in for it on the strip while the run stays folded
   (`tab-group-chip.tsx`). Focus lands on the tab in front, else the first,
   so the arrows walk the list at once.

   It drops from the chip, so the name field sits under the label it edits.
   The name is edited live — the chip follows each keystroke — and settled on
   close: trimmed on Enter or a click away, put back on Escape. A name typed
   here is the person's (`claimTabGroup`); the suggestion, picked with the wand,
   hands the name back to the tabs (`autoName`), so it follows them again. The
   colours are one radio group: Left/Right move through it and pick as they go.
   Past the palette sit the reader's recent custom colours and a "+" that opens
   the system colour picker; a custom colour is a hex written as the group's
   colour (`tab-group-colours.ts`), previewed live while the picker is open
   and remembered once it is chosen. */
import * as React from "react"
import type { DockviewApi, GetTabGroupChipContextMenuItemsParams, IDockviewPanel, ITabGroup } from "dockview-react"
import {
  ArrowUpRightIcon,
  FoldHorizontalIcon,
  FolderTreeIcon,
  PinIcon,
  PlusIcon,
  UngroupIcon,
  UnfoldHorizontalIcon,
  WandSparklesIcon,
  XIcon,
} from "lucide-react"

import { Input } from "@/components/ui/input"
import { Panel, PanelContent, PanelItem, PanelLabel, PanelSeparator } from "@/components/ui/panel"
import { MENU_WIDTH } from "@/components/menu-row"
import { renderMenuItems, type MenuItemSpec } from "@/components/item-context-menu"
import { TAB_GROUP_COLORS, descriptorOf, useDock } from "@/components/workspace/dock-context"
import { PANEL_ICONS, PanelIcon } from "@/components/workspace/panel-kinds"
import { PanelStatusDot } from "@/components/workspace/panel-status-dot"
import { useCoarsePointer } from "@/hooks/use-device"
import { usePanelPinned } from "@/lib/workspace/panel-pins"
import { usePanelStatus } from "@/lib/workspace/panel-status"
import { PANEL_SPECS, isPanelKind } from "@/lib/workspace/panels"
import { isCustomColour, rememberCustomColour, useCustomColours } from "@/lib/workspace/tab-group-colours"
import { claimTabGroup, hasAutoName, TAB_GROUP_NAME_MAX, UNTITLED } from "@/lib/workspace/tab-groups"
import { cn } from "@/lib/utils"

type Target = {
  tabGroup: ITabGroup
  /** The strip (dockview group) it stands in. */
  groupId: string
  api: DockviewApi
  /** The chip it drops from and focus goes back to. */
  chip: HTMLElement | null
  /** Where a right-click landed, when the chip is not there to anchor to. */
  point?: { x: number; y: number }
}

/* ── Which menu is open ── */
let current: { target: Target; open: boolean; seq: number } | null = null
let seq = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const snapshot = () => current

/** Open the menu for a tab group, from its chip. */
export function openTabGroupMenu(target: Target): void {
  seq += 1
  current = { target, open: true, seq }
  emit()
}

function setOpen(open: boolean) {
  if (!current || current.open === open) return
  current = { ...current, open }
  emit()
}

function clear() {
  current = null
  emit()
}

/** Whether this tab group's menu is the one open — the chip turns its arrow. */
export function useTabGroupMenuOpenFor(tabGroupId: string): boolean {
  const state = React.useSyncExternalStore(subscribe, snapshot, snapshot)
  return !!state?.open && state.target.tabGroup.id === tabGroupId
}

/** Dockview's chip-menu hook, used as a door: a right-click or long press on
    the chip opens ours, and no items means dockview draws nothing. */
export function onTabGroupChipMenu({ tabGroup, group, api, event }: GetTabGroupChipContextMenuItemsParams) {
  event.preventDefault()
  const root = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  const target = event.target instanceof HTMLElement ? event.target : null
  const chip = target?.closest<HTMLElement>(".tab-group-chip") ?? root?.querySelector<HTMLElement>(".tab-group-chip") ?? null
  /* The menu key fires `contextmenu` at 0,0: drop from the chip instead. */
  const point = event.clientX === 0 && event.clientY === 0 ? undefined : { x: event.clientX, y: event.clientY }
  openTabGroupMenu({ tabGroup, groupId: group.id, api, chip, point })
  return []
}

/** The open menu, rendered once beside the dock. */
export function TabGroupMenuHost() {
  const state = React.useSyncExternalStore(subscribe, snapshot, snapshot)
  if (!state) return null
  return <TabGroupMenu key={state.seq} target={state.target} open={state.open} />
}

function TabGroupMenu({ target, open }: { target: Target; open: boolean }) {
  const { tabGroup, groupId, api } = target
  const dock = useDock()
  const coarse = useCoarsePointer()
  const original = React.useRef({ label: tabGroup.label, auto: hasAutoName(tabGroup) }).current
  const [name, setName] = React.useState(tabGroup.label)
  /* How the name in the field got there, which decides who owns it on close. */
  const [source, setSource] = React.useState<"kept" | "typed" | "suggested">("kept")
  const inputRef = React.useRef<HTMLInputElement>(null)
  const swatches = React.useRef<HTMLDivElement>(null)
  const pickerRef = React.useRef<HTMLInputElement>(null)
  const recent = useCustomColours()

  /* The menu draws the group as it is now: a colour or collapse picked here,
     a tab joining or leaving, re-renders the rows. A group that goes away under
     the menu (its last tab closed) takes the menu with it. */
  const [, redraw] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => {
    const changed = tabGroup.onDidChange(redraw)
    const collapsed = tabGroup.onDidCollapseChange(redraw)
    const panels = tabGroup.onDidPanelChange(redraw)
    const destroyed = tabGroup.onDidDestroy(() => setOpen(false))
    const front = api.onDidActivePanelChange(redraw)
    return () => {
      changed.dispose()
      collapsed.dispose()
      panels.dispose()
      destroyed.dispose()
      front.dispose()
    }
  }, [tabGroup, api])

  const strip = api.getGroup(groupId)
  const tabs = tabGroup.panelIds.flatMap((id) => {
    const panel = api.getPanel(id)
    return panel ? [panel] : []
  })
  const frontId = strip?.activePanel?.id
  const colour = TAB_GROUP_COLORS.find((entry) => entry.id === tabGroup.color)?.value ?? tabGroup.color
  /* Every swatch the menu offers: the palette, then the recent custom colours,
     with the group's own custom colour first when it has fallen off that list. */
  const current = tabGroup.color?.toLowerCase()
  const customs = isCustomColour(current) && !recent.includes(current) ? [current, ...recent] : recent
  const swatchList = [...TAB_GROUP_COLORS, ...customs.map((hex) => ({ id: hex, value: hex, label: `Custom ${hex}` }))]
  const openPicker = () => {
    const input = pickerRef.current
    if (!input) return
    if (isCustomColour(current)) input.value = current
    try {
      input.showPicker()
    } catch {
      input.click()
    }
  }
  const tabsRef = React.useRef<HTMLDivElement>(null)
  /* The tab in front if it is one of these, else the first: where the list
     is read from. Asked at open, after the rows have mounted. */
  const firstFocus = React.useCallback(
    () =>
      tabsRef.current?.querySelector<HTMLElement>("[data-front]") ??
      tabsRef.current?.querySelector<HTMLElement>("[data-panel-row]") ??
      inputRef.current,
    []
  )

  const suggestion = dock.suggestTabGroupName(groupId, tabGroup.id)

  const anchor = React.useMemo(
    () =>
      target.chip?.isConnected
        ? target.chip
        : target.point
          ? { getBoundingClientRect: () => DOMRect.fromRect({ x: target.point!.x, y: target.point!.y, width: 0, height: 0 }) }
          : undefined,
    [target.chip, target.point]
  )
  const returnFocus = React.useMemo(() => (target.chip ? { current: target.chip } : true), [target.chip])

  const settle = (reason?: string) => {
    if (reason === "escape-key") {
      tabGroup.setLabel(original.label)
      return
    }
    const trimmed = name.trim()
    if (trimmed !== tabGroup.label) tabGroup.setLabel(trimmed)
    if (source === "typed") claimTabGroup(tabGroup)
    else if (source === "suggested" && !hasAutoName(tabGroup))
      tabGroup.setComponentParams({ ...tabGroup.componentParams, autoName: true })
  }

  const close = () => {
    settle()
    setOpen(false)
  }

  /* A radio group's arrows: Left/Right walk the colours and pick as they go,
     wrapping at the ends. Up/Down stay the panel's, out to the next row. */
  const stepColour = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
    const forward = (event.key === "ArrowRight") !== rtl
    const at = swatchList.findIndex((entry) => entry.id === current)
    const next = swatchList[(Math.max(at, 0) + (forward ? 1 : -1) + swatchList.length) % swatchList.length]
    event.preventDefault()
    tabGroup.setColor(next.id)
    swatches.current?.querySelector<HTMLElement>(`[data-colour="${next.id}"]`)?.focus()
  }

  const items: MenuItemSpec[] = [
    {
      label: tabGroup.collapsed ? "Expand" : "Collapse",
      icon: tabGroup.collapsed ? <UnfoldHorizontalIcon /> : <FoldHorizontalIcon />,
      onClick: () => tabGroup.toggle(),
    },
    {
      label: "Group tabs by project",
      hint: "One named group per project in this strip",
      icon: <FolderTreeIcon />,
      onClick: () => dock.groupByProject(groupId),
    },
    {
      label: "Ungroup",
      hint: "Keep the tabs, drop the group",
      icon: <UngroupIcon />,
      onClick: () => api.dissolveTabGroup({ groupId, tabGroupId: tabGroup.id }),
    },
    { type: "separator" },
    {
      label: "Close group",
      hint: "Pinned tabs stay open",
      icon: <XIcon />,
      onClick: () => void dock.closeTabGroup(groupId, tabGroup.id),
    },
  ]

  const offerSuggestion = !!suggestion && suggestion !== name.trim()

  return (
    <Panel
      open={open}
      onOpenChange={(next, details) => {
        if (!next) settle(details?.reason)
        setOpen(next)
      }}
      onOpenChangeComplete={(next) => !next && clear()}
    >
      <PanelContent
        anchor={anchor}
        align="start"
        sideOffset={6}
        className={MENU_WIDTH}
        /* On touch the caret waits for a tap: a keyboard rising over the menu
           is not what a long press asked for. */
        initialFocus={coarse ? true : firstFocus}
        finalFocus={returnFocus}
      >
        <PanelLabel id="tab-group-menu-tabs" className="flex items-center justify-between gap-2">
          <span>Tabs</span>
          <span className="font-medium tracking-normal tabular-nums normal-case">{tabs.length}</span>
        </PanelLabel>
        <div
          ref={tabsRef}
          role="group"
          aria-labelledby="tab-group-menu-tabs"
          style={colour ? ({ "--dv-tab-group-color": colour } as React.CSSProperties) : undefined}
          /* A long group scrolls inside the menu rather than pushing its
             settings off a short window. */
          className="flex max-h-[min(15rem,40dvh)] flex-col gap-px overflow-y-auto overscroll-contain"
        >
          {tabs.map((panel) => (
            <GroupTabRow key={panel.id} panel={panel} front={panel.id === frontId} hidden={tabGroup.collapsed} />
          ))}
        </div>
        <PanelSeparator />
        <PanelLabel id="tab-group-menu-name">Name</PanelLabel>
        <div className="flex items-center gap-1 px-1 pb-1">
          <Input
            ref={inputRef}
            /* The panel's arrow keys step out of a field marked as its input. */
            data-panel-input=""
            aria-labelledby="tab-group-menu-name"
            value={name}
            maxLength={TAB_GROUP_NAME_MAX}
            placeholder={suggestion || UNTITLED}
            enterKeyHint="done"
            autoComplete="off"
            spellCheck={false}
            onFocus={(event) => !coarse && event.currentTarget.select()}
            onChange={(event) => {
              setName(event.target.value)
              setSource("typed")
              tabGroup.setLabel(event.target.value)
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return
              event.preventDefault()
              close()
            }}
            className="h-8 min-w-0 flex-1 rounded-xl px-2.5"
          />
          {offerSuggestion && (
            <button
              type="button"
              onClick={() => {
                setName(suggestion)
                setSource("suggested")
                tabGroup.setLabel(suggestion)
                inputRef.current?.focus()
              }}
              aria-label={`Use suggested name: ${suggestion}`}
              title={`Name it "${suggestion}" and keep it in step with its tabs`}
              className="flex size-8 shrink-0 items-center justify-center rounded-xl text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 active:scale-95 motion-reduce:active:scale-100 pointer-coarse:size-10"
            >
              <WandSparklesIcon className="size-4" />
            </button>
          )}
        </div>
        {hasAutoName(tabGroup) && source === "kept" && (
          <p className="px-2.5 pb-1 text-xs text-muted-foreground">Named from its tabs. Type to keep a name of your own.</p>
        )}
        <PanelLabel id="tab-group-menu-colour">Colour</PanelLabel>
        <div className="relative flex flex-wrap items-center gap-0.5 px-1 pb-1">
          <div
            ref={swatches}
            role="radiogroup"
            aria-labelledby="tab-group-menu-colour"
            onKeyDown={stepColour}
            className="flex flex-wrap gap-0.5"
          >
            {swatchList.map((entry, index) => {
              const on = current === entry.id
              /* One stop for the group: the picked colour, else the first. */
              const stop = on || (index === 0 && !swatchList.some((c) => c.id === current))
              return (
                <PanelItem
                  key={entry.id}
                  role="radio"
                  aria-checked={on}
                  aria-label={entry.label}
                  title={entry.label}
                  data-colour={entry.id}
                  tabIndex={stop ? 0 : -1}
                  closeOnClick={false}
                  onClick={() => tabGroup.setColor(entry.id)}
                  className="size-8 min-h-0 flex-none justify-center p-0 pointer-coarse:size-10"
                >
                  <span
                    style={{ "--swatch": entry.value } as React.CSSProperties}
                    className={cn(
                      "size-4.5 rounded-full bg-(--swatch) transition-shadow duration-150 motion-reduce:transition-none",
                      on && "ring-2 ring-(--swatch) ring-offset-2 ring-offset-popover"
                    )}
                  />
                </PanelItem>
              )
            })}
          </div>
          <PanelItem
            aria-label="Custom colour"
            title="Custom colour"
            closeOnClick={false}
            onClick={openPicker}
            className="size-8 min-h-0 flex-none justify-center p-0 text-muted-foreground hover:text-foreground pointer-coarse:size-10"
          >
            <span aria-hidden className="flex size-4.5 items-center justify-center rounded-full border border-dashed border-current">
              <PlusIcon className="size-3" />
            </span>
          </PanelItem>
          {/* The system picker, anchored under the swatches. Visually hidden,
              never display:none, or the picker has nothing to open from. Input
              previews on the group; change is the pick, and is remembered. */}
          <input
            ref={pickerRef}
            type="color"
            tabIndex={-1}
            aria-hidden
            onInput={(event) => tabGroup.setColor(event.currentTarget.value.toLowerCase())}
            onChange={(event) => {
              tabGroup.setColor(event.currentTarget.value.toLowerCase())
              rememberCustomColour(event.currentTarget.value)
            }}
            className="pointer-events-none absolute bottom-0 end-1 size-px opacity-0"
          />
        </div>
        <PanelSeparator />
        {renderMenuItems(items, { Item: PanelItem, Separator: PanelSeparator })}
      </PanelContent>
    </Panel>
  )
}

/** One of the group's tabs, as a row that puts it in front. The tab's own
    mark and reading (`PanelIcon`, `PanelStatusDot`, the running shimmer),
    so the row and the tab it stands for agree. */
function GroupTabRow({ panel, front, hidden }: { panel: IDockviewPanel; front: boolean; hidden: boolean }) {
  const [, redraw] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => {
    const sub = panel.api.onDidTitleChange(redraw)
    return () => sub.dispose()
  }, [panel])
  const kind = panel.api.component
  const Icon = isPanelKind(kind) ? PANEL_ICONS[kind] : null
  const descriptor = descriptorOf(panel)
  const title = panel.title ?? (isPanelKind(kind) ? PANEL_SPECS[kind].defaultTitle : "Panel")
  const status = usePanelStatus(panel.id)
  const pinned = usePanelPinned(panel.id)
  return (
    <PanelItem
      data-front={front || undefined}
      aria-current={front ? "page" : undefined}
      aria-label={[title, status?.label, pinned && "pinned", front && "in front"].filter(Boolean).join(", ")}
      /* Put in front, never unfolded: the chip names it while the run is
         collapsed. */
      onClick={() => panel.api.setActive()}
      className={cn("group-tab-row", front && "bg-muted/70 font-medium")}
    >
      <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
        {descriptor ? <PanelIcon panel={descriptor} className="size-4" /> : Icon && <Icon className="size-4 text-muted-foreground" />}
      </span>
      <span aria-hidden className={cn("min-w-0 flex-1 truncate", status?.tone === "running" && "harness-shimmer")}>
        {title}
      </span>
      <PanelStatusDot status={status} aria-hidden role={undefined} />
      {pinned && <PinIcon aria-hidden className="size-3.5 text-muted-foreground" />}
      {front ? (
        <span aria-hidden className="group-tab-row-front" title={hidden ? "In front, behind the folded group" : "In front"} />
      ) : (
        <ArrowUpRightIcon aria-hidden className="size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover/panel-item:opacity-100 group-focus-visible/panel-item:opacity-100" />
      )}
    </PanelItem>
  )
}
