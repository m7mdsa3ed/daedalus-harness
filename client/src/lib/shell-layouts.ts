/* -- Shell layouts --
   The app shell's arrangement is a *frame*: a component that lays out the
   shell's parts (`components/shell/`) and nothing else. `AppShell` owns every
   effect, the route-to-tab bridge, the palette, the dialogs and the one dock
   instance; it hands the chosen frame `ShellFrameProps` and renders it. The
   pick is a layout option (`shellLayout`, Settings > Appearance > Interface),
   read during render, so a change swaps the frame on the next commit.

   What a frame must render:
     - exactly one `DockSlot` (`components/shell/dock-area.tsx`): where the dock
       goes. The dock itself is never a frame's child, so a swap keeps every
       tab, connection and scroll position;
     - exactly one `HeaderBand` (`components/shell/header-band.tsx`), in the
       same `position: relative` box as the slot, so the top groups' strips can
       stand in its row;
     - the navigation column somewhere reachable on a phone. The shell's
       `SidebarProvider` is above every frame, so `useSidebar` (the phone sheet,
       `setOpenMobile`) answers for parts used outside a `<Sidebar>`.
   What a frame must not do: own state the shell already owns (the
   threads/settings toggle is `nav.settingsNav`), or read the route to decide
   the sidebar's content -- the reader picks (AGENT.md, Client and UI).

   A frame is code-split except Classic, which is the default. `useShellFrame`
   keeps the frame already on screen while another one's chunk loads -- a
   Suspense fallback would flash Classic's column on every first switch, and a
   layout option is a store write, which can never be a transition -- and the
   saved layout's chunk is fetched as this module loads, ahead of first paint. */
import * as React from "react"

import type { FooterOrientation } from "@/components/shell/footer-icons"
import type { HeaderControlsProps } from "@/components/shell/header-band"
import type { SettingsSectionId } from "@/components/settings/sections"
import type { PresetId } from "@/components/workspace/dock-context"
import { ClassicFrame } from "@/components/shell/frames/classic-frame"
import type { Actions } from "@/lib/actions"
import { SHELL_LAYOUT_IDS, layoutOptionsNow, type ShellLayout, type SidebarVariant } from "@/lib/layout-options"
import type { ServerSettings, SessionMeta } from "@/lib/settings"

export { SHELL_LAYOUT_IDS, type ShellLayout }

/** The frame contract: every part's props, already bound, plus the readings a
    frame may lay itself out by. Spread a part's group onto the part
    (`<BrandRow {...brand} />`, `<NavContent {...nav} />`, `<FooterIcons
    {...footer} />`, `<HeaderControls {...header} />`). */
export interface ShellFrameProps {
  /** Which layout this frame is drawn for (a stub drawing Classic still knows). */
  layout: ShellLayout
  /** Flush or inset (`sidebarVariant`); `html[data-sidebar-layout]` keys the
      stylesheet off the same fact. */
  sidebarVariant: SidebarVariant
  /** The device is a phone (`useIsMobile`): the sidebar is a sheet there. */
  isMobile: boolean
  /** The catalogs have not answered yet. */
  loading: boolean
  /** A project and a runnable profile exist (`useSetupState`). */
  ready: boolean
  settings: ServerSettings
  actions: Actions

  /** `BrandRow` / `BrandMark` + `PaletteButton`. */
  brand: {
    onHome: () => void
    onOpenPalette: () => void
    /** The palette's chord on this device, for the tooltip. */
    paletteChord: string
  }
  /** `NavContent`: threads, or the settings sections. */
  nav: {
    settingsNav: boolean
    onBackFromSettings: () => void
    actions: Actions
    loading: boolean
    /** The one "new tab" door (Cmd/Ctrl+N, the nav row, the strip's +). */
    onNewThread: () => void
  }
  /** `FooterIcons` (pass `orientation` yourself for a rail). */
  footer: {
    settings: ServerSettings
    onAddServer: () => void
    settingsNav: boolean
    onToggleSettingsNav: () => void
    orientation?: FooterOrientation
  }
  /** `HeaderControls` inside the `HeaderBand`. */
  header: HeaderControlsProps
  /** The routed thread's parent when it is a branch (also in `header`). */
  forkedFrom: SessionMeta | undefined
  /** The routed thread itself (also in `header`), for its tag chips. */
  active: SessionMeta | undefined
  /** The sidebar's drag-to-resize handle. It finds its column by
      `closest('[data-slot="sidebar"]')`, so it only works inside a shadcn
      `<Sidebar>`; a frame without one leaves it out. */
  sidebarResizer: React.ReactNode
  /** Start a thread / open a tab: `text` is an ask, `projectId` a project's +. */
  startThread: (opts?: { text?: string; projectId?: string }) => void
  /** Open a settings page (the overview when `section` is omitted). */
  openSettings: (section?: SettingsSectionId) => void
  openPalette: () => void
  /** The dock's arrangement presets. */
  applyDockPreset: (preset: PresetId) => void
}

export interface ShellLayoutDef {
  id: ShellLayout
  label: string
  /** One line, under the tile. */
  description: string
  /** The frame's component; Classic's is in the main bundle. */
  load: () => Promise<FrameComponent>
  /** What the layout becomes below `md`, where there is room for one column. */
  phoneFallback: string
}

type FrameComponent = React.ComponentType<ShellFrameProps>

export const SHELL_LAYOUTS: Record<ShellLayout, ShellLayoutDef> = {
  classic: {
    id: "classic",
    label: "Classic",
    description: "The sidebar beside the tabs",
    load: async () => ClassicFrame,
    phoneFallback: "The sidebar is a sheet behind the header's toggle; the dock is one stack.",
  },
  rail: {
    id: "rail",
    label: "Rail",
    description: "A rail of projects, the list beside it on demand",
    load: async () => (await import("@/components/shell/frames/rail-frame")).RailFrame,
    phoneFallback: "The rail becomes a bottom bar; the list is the sheet a mark opens.",
  },
  stage: {
    id: "stage",
    label: "Stage",
    description: "The work edge to edge, under one title bar with search",
    load: async () => (await import("@/components/shell/frames/stage-frame")).StageFrame,
    phoneFallback: "One row of title bar; the navigator is a sheet from its toggle.",
  },
}

export const SHELL_LAYOUT_LIST: ShellLayoutDef[] = SHELL_LAYOUT_IDS.map((id) => SHELL_LAYOUTS[id])

const loaded = new Map<ShellLayout, FrameComponent>([["classic", ClassicFrame]])
const loading = new Map<ShellLayout, Promise<FrameComponent>>()

/** Fetch a frame's chunk once. A failed chunk is `vite:preloadError`'s to
    recover (`lib/chunk-reload.ts`); the rejection is not swallowed here. */
export function loadShellFrame(id: ShellLayout): Promise<FrameComponent> {
  const ready = loaded.get(id)
  if (ready) return Promise.resolve(ready)
  let pending = loading.get(id)
  if (!pending) {
    pending = SHELL_LAYOUTS[id].load().then((frame) => {
      loaded.set(id, frame)
      return frame
    })
    pending.finally(() => loading.delete(id)).catch(() => {})
    loading.set(id, pending)
  }
  return pending
}

/** The frame to draw for `id`: itself once its chunk is in, until then the
    frame that was last drawn (Classic only on a cold boot whose preload has not
    landed yet). */
export function useShellFrame(id: ShellLayout): FrameComponent {
  const ready = loaded.get(id)
  const last = React.useRef<FrameComponent>(ready ?? ClassicFrame)
  const [, rerender] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => {
    if (ready) {
      last.current = ready
      return
    }
    let live = true
    void loadShellFrame(id).then(() => {
      if (live) rerender()
    })
    return () => {
      live = false
    }
  }, [id, ready])
  return ready ?? last.current
}

// The saved layout's chunk, fetched before AppShell first renders.
if (typeof window !== "undefined") {
  const saved = layoutOptionsNow().shellLayout
  if (saved !== "classic") void loadShellFrame(saved)
}
