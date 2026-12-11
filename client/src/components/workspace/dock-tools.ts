/* ── The dock's tools, for agents ──
   What the workspace can do, registered by the dock itself for as long as it
   is mounted (`lib/model-context.ts`): list the tabs, open a place, act on a
   tab, and arrange the layout. Every one goes through the same door a click or
   a shortcut does, so a model's navigation is handled exactly like a person's. */
import type { WorkspaceDock } from "@/components/workspace/dock-context"
import { appPath, oneOf, useModelTool } from "@/lib/model-context"
import type { PanelDescriptor } from "@/lib/workspace/panels"

const WHERE = ["here", "tab", "beside"] as const
const SIDES = ["right", "below", "left", "above"] as const
const TAB_ACTIONS = ["focus", "close", "pin"] as const
const LAYOUT_ACTIONS = [
  "back",
  "forward",
  "reopen_closed",
  "split_right",
  "split_below",
  "maximize",
  "fullscreen",
  "float",
  "equalize",
  "stack_all",
  "reset_layout",
  "next_tab",
  "previous_tab",
  "preset",
] as const
const PRESETS = ["focus", "columns", "rows", "columns3", "grid"] as const

/** What a tab holds, in the words a model can use: a thread, a page path, or its kind. */
function describe(panel: PanelDescriptor): Record<string, unknown> {
  if (panel.kind === "chat") return { kind: "thread", sessionId: panel.sessionId, path: `/t/${panel.sessionId}` }
  if (panel.kind === "page") return { kind: "page", path: panel.path }
  return { kind: panel.kind }
}

type DockTools = Pick<
  WorkspaceDock,
  | "listPanels"
  | "isPinned"
  | "activeDescriptor"
  | "navigateActive"
  | "openTab"
  | "openRoute"
  | "focusPanel"
  | "closePanel"
  | "togglePin"
  | "goBack"
  | "goForward"
  | "reopenClosed"
  | "splitActive"
  | "toggleMaximize"
  | "toggleFullscreen"
  | "toggleFloat"
  | "equalizePanes"
  | "stackAll"
  | "resetLayout"
  | "moveTab"
  | "applyPreset"
>

export function useDockTools(dock: DockTools): void {
  const requireTab = (id: unknown) => {
    const found = dock.listPanels().find((p) => p.id === id)
    if (!found) throw new Error(`no open tab has id "${String(id)}"; call dock_tabs for the list`)
    return found.id
  }

  useModelTool({
    name: "dock_tabs",
    title: "Looking at the open tabs",
    description: "The open tabs: each one's id (for dock_tab), title, what it holds (a thread with its sessionId, or a page with its path), whether it is pinned, and which is in front.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    execute: () => {
      const front = dock.activeDescriptor()
      return dock.listPanels().map((p) => ({
        id: p.id,
        title: p.title,
        ...describe(p.panel),
        pinned: dock.isPinned(p.id),
        ...(front && JSON.stringify(front) === JSON.stringify(p.panel) ? { front: true } : {}),
      }))
    },
  })

  useModelTool({
    name: "dock_open",
    title: "Opening a page",
    description:
      "Open an app path, e.g. /settings/ai, /projects/<id>, /t/<threadId>, /board, /signals, /notifications. `where`: here (the tab in front, the default, as a sidebar click), tab (a new tab) or beside (a new column, or row with side).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        where: { type: "string", enum: [...WHERE] },
        side: { type: "string", enum: [...SIDES], description: "With where=beside; default right." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    execute: ({ path, where, side }) => {
      const to = appPath(path)
      const how = where === undefined ? "here" : oneOf(WHERE, where, "where")
      if (how === "tab") dock.openTab(to)
      else if (how === "beside") dock.openRoute(to, { side: side === undefined ? "right" : oneOf(SIDES, side, "side") })
      else dock.navigateActive(to)
      return { opened: to, where: how }
    },
  })

  useModelTool({
    name: "dock_tab",
    title: "Changing a tab",
    description: "Focus, close or pin (toggle) one open tab, by its id from dock_tabs. A closed tab comes back with dock_layout reopen_closed.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, action: { type: "string", enum: [...TAB_ACTIONS] } },
      required: ["id", "action"],
      additionalProperties: false,
    },
    execute: async ({ id, action }) => {
      const tab = requireTab(id)
      const act = oneOf(TAB_ACTIONS, action, "action")
      if (act === "focus") dock.focusPanel(tab)
      else if (act === "close") await dock.closePanel(tab)
      else dock.togglePin(tab)
      return act === "pin" ? { id: tab, pinned: dock.isPinned(tab) } : { id: tab, done: act }
    },
  })

  useModelTool({
    name: "dock_layout",
    title: "Arranging the workspace",
    description:
      "Move through the tab in front's history (back, forward), bring back the last closed tab (reopen_closed), or rearrange: split_right, split_below, maximize, fullscreen, float, equalize, stack_all, reset_layout, next_tab, previous_tab, or preset with `preset` (focus, columns, rows, columns3, grid).",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: [...LAYOUT_ACTIONS] }, preset: { type: "string", enum: [...PRESETS] } },
      required: ["action"],
      additionalProperties: false,
    },
    execute: ({ action, preset }) => {
      const act = oneOf(LAYOUT_ACTIONS, action, "action")
      let moved = true
      switch (act) {
        case "back": moved = dock.goBack(); break
        case "forward": moved = dock.goForward(); break
        case "reopen_closed": dock.reopenClosed(); break
        case "split_right": dock.splitActive("right"); break
        case "split_below": dock.splitActive("below"); break
        case "maximize": dock.toggleMaximize(); break
        case "fullscreen": dock.toggleFullscreen(); break
        case "float": dock.toggleFloat(); break
        case "equalize": dock.equalizePanes(); break
        case "stack_all": dock.stackAll(); break
        case "reset_layout": dock.resetLayout(); break
        case "next_tab": moved = dock.moveTab(1); break
        case "previous_tab": moved = dock.moveTab(-1); break
        case "preset": dock.applyPreset(oneOf(PRESETS, preset, "preset")); break
      }
      if (!moved) throw new Error(`nothing to do: ${act.replaceAll("_", " ")} has nowhere to go`)
      return { done: act }
    },
  })
}
