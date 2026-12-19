/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { BOOT_COLORS } from "./boot-colors"
import { oneOf, useModelTool } from "./model-context"
import { BUILTIN_THEMES, type BuiltinTheme } from "./builtin-themes"
import {
  customThemeId,
  customThemesSnapshot,
  isCustomTheme,
  subscribeCustomThemes,
  type CustomTheme,
} from "./custom-themes"

type Theme = "light" | "dark" | "system"

/** A palette id: a built-in one, or `custom:<id>` from the theme builder. */
export type ColorTheme = string

/* The themes that ship in styles/themes.css (just Default, shadcn's stock
   palette), re-exported here so every existing importer keeps its path. A theme
   is a palette plus a radius, three font roles, a depth, a glass strength, a
   measure and a tracking. Anyone wearing a theme that no longer exists is put
   back on Default by `colorThemeExists` below — the same path a deleted custom
   theme takes. */
export { BUILTIN_THEMES, type BuiltinTheme }

export const DEFAULT_COLOR_THEME = "default"

const COLOR_THEME_KEY = "ui.colorTheme"

interface ThemeContext {
  theme: Theme
  setTheme: (t: Theme) => void
  resolved: "light" | "dark"
  colorTheme: ColorTheme
  setColorTheme: (theme: ColorTheme) => void
}

const Ctx = createContext<ThemeContext>({
  theme: "system",
  setTheme: () => {},
  resolved: "light",
  colorTheme: "default",
  setColorTheme: () => {},
})

function getSystemTheme(): "light" | "dark" {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

/** A palette id is usable only if something still defines it: a built-in, or a
    custom theme that has not been deleted since it was selected. */
export function colorThemeExists(value: string, custom: CustomTheme[]): boolean {
  if (isCustomTheme(value)) return custom.some((theme) => theme.id === customThemeId(value))
  return BUILTIN_THEMES.some((theme) => theme.value === value)
}

function storedColorTheme(): ColorTheme {
  const value = localStorage.getItem(COLOR_THEME_KEY) ?? ""
  return colorThemeExists(value, customThemesSnapshot()) ? value : DEFAULT_COLOR_THEME
}

/** The user's saved palettes, live — the builder writes through this store. */
export function useCustomThemes(): CustomTheme[] {
  return useSyncExternalStore(subscribeCustomThemes, customThemesSnapshot, customThemesSnapshot)
}

/* The strip above the header — a browser's address bar, an installed app's
   status bar — is painted by the platform from `<meta name="theme-color">`,
   not by anything in the tree, so it only matches the app if we keep telling
   it what the app currently looks like. The body's rendered background is the
   right source: nothing in the shell paints the top edge, so what shows
   through the safe-area inset is the page. index.html's pre-paint script
   writes a per-mode literal to the same tag first; this replaces it on every
   theme, mode or palette change. */

/** The body's rendered background as hex, or the boot colour for the mode. */
function getThemeColorFromComputedBackground(resolved: "light" | "dark"): string {
  const bodyBg = document.body ? getComputedStyle(document.body).backgroundColor : ""
  const rootBg = getComputedStyle(document.documentElement).backgroundColor
  const computed =
    bodyBg && bodyBg !== "transparent" && bodyBg !== "rgba(0, 0, 0, 0)" ? bodyBg : rootBg
  return colorToHex(computed) ?? BOOT_COLORS[resolved]
}

/** Resolve any CSS colour the browser can paint — the palettes are `oklch`,
    which the computed value keeps as-is — to `#rrggbb` through a 1px canvas.

    Exported because the terminal needs it for the same reason this file does:
    xterm paints to its own surface and parses colours itself, and its parser
    knows `#rgb` and `rgb()` and nothing else — so every token handed to it has
    to come through here or it is silently ignored (see terminal-panel.tsx). */
export function colorToHex(color: string): string | null {
  if (!color) return null
  try {
    const canvas = document.createElement("canvas")
    canvas.width = 1
    canvas.height = 1
    const ctx = canvas.getContext("2d")
    if (!ctx) return null
    ctx.fillStyle = "#ff00ff"
    ctx.fillStyle = color
    if (ctx.fillStyle === "#ff00ff") return null
    ctx.fillRect(0, 0, 1, 1)
    const [red, green, blue] = ctx.getImageData(0, 0, 1, 1).data
    const hex = (channel: number) => channel.toString(16).padStart(2, "0")
    return `#${hex(red)}${hex(green)}${hex(blue)}`
  } catch {
    return null
  }
}

/** Write the one `theme-color` meta, creating it if the document lost it. */
function updateThemeColor(color: string): void {
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (!meta) {
    meta = document.createElement("meta")
    meta.setAttribute("name", "theme-color")
    document.head.appendChild(meta)
  }
  meta.setAttribute("content", color)
}

/** Tint the browser/PWA status bar with the app background for the active theme. */
function applyThemeColor(resolved: "light" | "dark") {
  document.documentElement.style.colorScheme = resolved
  // Read on the next frame so the computed-style read does not force a
  // synchronous reflow right after the root class changed.
  requestAnimationFrame(() => {
    updateThemeColor(getThemeColorFromComputedBackground(resolved))
  })
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(
    () => (localStorage.getItem("theme") as Theme) || "system"
  )
  const [resolved, setResolved] = useState<"light" | "dark">(() => {
    const stored = localStorage.getItem("theme") as Theme | null
    return stored === "light" || stored === "dark" ? stored : getSystemTheme()
  })
  const [colorTheme, setColorTheme] = useState<ColorTheme>(storedColorTheme)
  const customThemes = useCustomThemes()

  // Deleting the palette you are wearing drops you back to Default rather than
  // leaving the app styled by a data attribute nothing defines any more.
  useEffect(() => {
    if (!colorThemeExists(colorTheme, customThemes)) setColorTheme(DEFAULT_COLOR_THEME)
  }, [colorTheme, customThemes])

  useEffect(() => {
    if (theme !== "system") {
      setResolved(theme)
      return
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)")
    const sync = () => setResolved(mq.matches ? "dark" : "light")
    sync()
    mq.addEventListener("change", sync)
    return () => mq.removeEventListener("change", sync)
  }, [theme])

  useEffect(() => {
    document.documentElement.classList.toggle("dark", resolved === "dark")
    document.documentElement.dataset.colorTheme = colorTheme
    localStorage.setItem("theme", theme)
    localStorage.setItem(COLOR_THEME_KEY, colorTheme)
    applyThemeColor(resolved)
    /* Both halves: the resolved colour draws the caption symbols, the *mode*
       points the native blur layer's own tint (main.cjs) — "system" stays
       "system" there, or the OS could never move it again. */
    window.desktop?.setTitleBarTheme?.(resolved, theme, colorTheme)
  }, [theme, resolved, colorTheme, customThemes])

  /* The mode, offered to agents (`lib/model-context.ts`). */
  useModelTool({
    name: "theme_set",
    title: "Switching the theme",
    description: "Switch the app between light, dark and following the system. Answers the mode and what it resolved to.",
    inputSchema: { type: "object", properties: { mode: { type: "string", enum: ["light", "dark", "system"] } }, required: ["mode"], additionalProperties: false },
    execute: ({ mode }) => {
      const next = oneOf(["light", "dark", "system"] as const, mode, "mode")
      setThemeState(next)
      return { mode: next, resolved: next === "system" ? getSystemTheme() : next }
    },
  })

  return (
    <Ctx.Provider value={{ theme, setTheme: setThemeState, resolved, colorTheme, setColorTheme }}>
      {children}
    </Ctx.Provider>
  )
}

export function useTheme() {
  return useContext(Ctx)
}

// ---- appearance: font size + UI scale ----

function storedNumber(key: string, fallback: number, min: number, max: number): number {
  const value = Number(localStorage.getItem(key))
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback
}

/** Root font size in px — rem-based layout scales from it. Written as
    `--app-font-user`, a multiplier (px / 16) over the theme's text axis
    (`html { font-size: calc(var(--app-font-size) * var(--app-font-user)) }`),
    so the theme axis and the browser's default size both still apply. The
    default of 16 is × 1. */
export const FONT_SIZE_DEFAULT = 16
export const FONT_SIZE_MIN = 12
export const FONT_SIZE_MAX = 24

function applyFontSize(px: number) {
  document.documentElement.style.setProperty("--app-font-user", String(px / 16))
}

/** UI scale in percent — scales Tailwind's --spacing unit (default 0.25rem),
    so paddings/gaps/heights tighten or relax without touching text size. It is
    written as `--app-scale`, a multiplier, and `--spacing` is derived from it
    (index.css) so a theme's own density (`--spacing` in its block) composes
    with the reader's scale instead of being overwritten by an inline value. */
export const SCALE_DEFAULT = 100
export const SCALE_MIN = 70
export const SCALE_MAX = 200

function applyScale(pct: number) {
  document.documentElement.style.setProperty("--app-scale", String(pct / 100))
}

/* One store per knob, outside React. The settings sliders and the command
   palette both drive these; component state would let the two disagree until
   one of them remounted. The value is applied on creation, at module load, so
   the app never flashes the defaults. */
function appearanceStore(
  key: string,
  fallback: number,
  min: number,
  max: number,
  apply: (value: number) => void
) {
  let value = storedNumber(key, fallback, min, max)
  apply(value)
  const listeners = new Set<() => void>()

  return {
    get: () => value,
    set(next: number) {
      const clamped = Math.min(max, Math.max(min, Math.round(next) || fallback))
      if (clamped === value) return
      value = clamped
      localStorage.setItem(key, String(value))
      apply(value)
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

const fontSizeStore = appearanceStore(
  "ui.fontSize",
  FONT_SIZE_DEFAULT,
  FONT_SIZE_MIN,
  FONT_SIZE_MAX,
  applyFontSize
)
const scaleStore = appearanceStore("ui.scale", SCALE_DEFAULT, SCALE_MIN, SCALE_MAX, applyScale)

function useAppearanceNumber(
  store: ReturnType<typeof appearanceStore>
): [number, (value: number) => void] {
  const value = useSyncExternalStore(store.subscribe, store.get, store.get)
  return [value, store.set]
}

export function useFontSize() {
  return useAppearanceNumber(fontSizeStore)
}

export function useScale() {
  return useAppearanceNumber(scaleStore)
}

declare global {
  interface Window {
    desktop?: {
      isElectron: boolean
      platform: string
      vibrancy: boolean
      /** This window is a single-thread popout (lib/popout.ts). */
      popout?: boolean
      popoutId?: string
      setTitleBarTheme?: (resolved: "light" | "dark", source: Theme, colorTheme: ColorTheme) => void
      writeClipboard?: (text: string) => Promise<boolean>
      /** The OS spellchecker, for the composer's autocorrect (lib/autocorrect.ts). */
      spelling?: { misspelled: (word: string) => boolean; suggestions: (word: string) => string[] }
      /** Raise an OS notification through the main process (lib/notifications). */
      notify?: (payload: { title: string; body: string; sessionId?: string }) => Promise<boolean>
      /** Subscribe to clicks on those notifications; returns an unsubscribe. */
      onNotificationClick?: (handler: (sessionId: string) => void) => () => void
      /** Tray summary (lib/desktop.ts publishes it, throttled). */
      setActivity?: (summary: DesktopActivity) => void
      /** Global quick-entry accelerator; "" unregisters. */
      setQuickEntry?: (accelerator: string) => Promise<{ ok: true } | { ok: false; error: string }>
      /** Windows backdrop material; changes take effect after restarting the app. */
      getWindowMaterial?: () => Promise<"acrylic" | "mica">
      setWindowMaterial?: (material: "acrylic" | "mica") => Promise<{ ok: true } | { ok: false; error: string }>
      getWindowTranslucent?: () => Promise<boolean>
      setWindowTranslucent?: (value: boolean) => Promise<{ ok: true } | { ok: false; error: string }>
      /** Where this run's client was loaded from (electron/main.cjs). */
      clientSource?: DesktopClientSourceRunning["mode"]
      getClientSource?: () => Promise<{ saved: DesktopClientSource; running: DesktopClientSourceRunning; dev: boolean }>
      /** Persisted for the next launch. */
      setClientSource?: (value: DesktopClientSource) => Promise<{ ok: true } | { ok: false; error: string }>
      /** A thread in a window of its own, drawn with no shell (`lib/popout.ts`). */
      openThreadWindow?: (sessionId: string) => Promise<boolean>
      /** Close only the current Electron window. */
      closeWindow?: () => Promise<boolean>
      /** Notify the main process after the full app workspace mounts. */
      signalWorkspaceReady?: () => void
      /** electron-updater: `check` resolves once a found update has downloaded. */
      update?: {
        check: () => Promise<{ available: boolean; version?: string }>
        install: () => Promise<void>
        /** Every download's progress, background ones too; returns an unsubscribe. */
        onProgress: (handler: (progress: DesktopUpdateProgress) => void) => () => void
      }
      /** A ShortcutId the native menu / tray / hotkey wants run; returns an unsubscribe. */
      onShortcut?: (handler: (id: string) => void) => () => void
      /** Connecting over the system's ssh (electron/ssh.cjs). */
      ssh?: DesktopSsh
      /** The native Browser panel (electron/browser-host.cjs). */
      browser?: DesktopBrowser
    }
  }
  /** Where the desktop shell loads the client from: its bundled build, kept
      current by electron-updater, or a deployed web client by URL. */
  interface DesktopClientSource {
    mode: "bundled" | "remote"
    url: string
  }
  /** What this run loaded; "fallback" is a remote URL that failed, so the bundled client opened. */
  interface DesktopClientSourceRunning {
    mode: "bundled" | "remote" | "fallback"
    url: string
    error: string
  }
  /** electron-updater's `download-progress`, as main forwards it on `update:progress`. */
  interface DesktopUpdateProgress {
    transferred: number
    /** What this download fetches: the changed blocks when differential, the whole installer when not. */
    total: number
    bytesPerSecond: number
    /** The whole installer, from the update's manifest; null when it named none. */
    fileSize: number | null
  }
  /** One project's native browser, as main reports it on `browser:state`. */
  interface DesktopBrowserState {
    projectId: string
    /** Whether this app holds the project's browser on the server: "taken" means
        another app does (agents drive that one), "refused" the server said no,
        "waiting" the claim lands when the agents in `waitingOn` end their turn. */
    claim: "connecting" | "held" | "waiting" | "taken" | "refused"
    /** Threads mid-turn on the server's browser a waiting claim is behind. */
    waitingOn?: string[]
    front: string | null
    /** A still of the page while harness UI covers the panel, as a data URL. */
    still: string | null
    /** The agent driving each tab, by tab id (`BrowserAgentActivity`). */
    activity: Record<string, { sessionId: string; tabId: string; action: string; rect: { x: number; y: number; width: number; height: number } | null; at: number }>
    notice: { text: string; at: number } | null
    tabs: {
      id: string
      url: string
      title: string
      favicon: string | null
      loading: boolean
      canGoBack: boolean
      canGoForward: boolean
      openedBy: "user" | "agent" | "page"
    }[]
  }
  interface DesktopBrowser {
    open: (projectId: string, serverUrl: string, token: string) => Promise<{ ok: true } | { ok: false; error: string }>
    close: (projectId: string) => Promise<void>
    bounds: (projectId: string, rect: { x: number; y: number; width: number; height: number } | null) => void
    occlude: (projectId: string, on: boolean) => void
    navigate: (projectId: string, action: "url" | "back" | "forward" | "reload" | "stop", url?: string) => Promise<void>
    tab: (projectId: string, action: "new" | "select" | "close", tabId?: string, url?: string) => Promise<void>
    devtools: (projectId: string) => Promise<void>
    reclaim: (projectId: string) => Promise<void>
    /** Land a waiting claim now, moving a mid-turn agent to this browser. */
    take?: (projectId: string) => Promise<void>
    onState: (handler: (state: DesktopBrowserState) => void) => () => void
  }
  type SshAnswer<T = object> = Promise<({ ok: true } & T) | { ok: false; error: string }>
  interface DesktopSsh {
    available: () => SshAnswer<{ available: boolean }>
    hosts: () => SshAnswer<{ hosts: string[] }>
    hostKey: (host: string) => SshAnswer<{ known: boolean; fingerprints: string[] }>
    trust: (host: string) => SshAnswer
    probe: (host: string, dir: string) => SshAnswer<{ dir: "checkout" | "occupied" | "absent"; token: string | null; port: number | null }>
    install: (host: string, dir: string, repo: string, port: number) => SshAnswer<{ code: number }>
    freePort: () => SshAnswer<{ port: number }>
    tunnel: (host: string, localPort: number, remotePort: number) => SshAnswer<{ port: number }>
    stop: (host: string) => SshAnswer
    onOutput: (handler: (payload: { host: string; text: string }) => void) => () => void
    onStatus: (handler: (payload: { host: string; state: "connecting" | "open" | "down"; port: number; error: string | null }) => void) => () => void
  }
  interface DesktopActivity {
    running: number
    waiting: number
    items: { id: string; title: string; state: "running" | "waiting" }[]
  }
}
