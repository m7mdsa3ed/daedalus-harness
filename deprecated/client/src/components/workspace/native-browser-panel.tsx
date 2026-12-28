/* ── The desktop Browser panel ──
   On the desktop app, against a server that offers it (`browserNative`), the
   Browser panel is a real browser, not a stream: a WebContentsView main lays
   exactly over this component's page box (electron/browser-host.cjs). Pages
   render and take input natively, so there is no lag, and DevTools is the
   real one. This component is the browser's chrome and its placement: the
   tab strip, the address bar and the buttons stay React, and the page box
   reports its rectangle to main every time it moves.

   While this app holds the project (the claim, `/browser-host`), an agent's
   chrome-devtools-mcp drives these views through the server's `/cdp` relay;
   its activity comes back as the "is driving" badge here (with Pause) and as
   a ring Chrome draws inside the page. If another desktop app takes the
   project, agents drive that one, and this panel says so with a way to take
   it back. docs/plans/browser-devtools.md. */
import * as React from "react"
import type { IDockviewPanelProps } from "dockview-react"
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BotIcon,
  CodeIcon,
  GlobeIcon,
  MonitorIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RotateCwIcon,
  XIcon,
} from "lucide-react"

import { AgentIcon } from "@/components/entity-icon"
import { Notice } from "@/components/notice"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Logo } from "@/components/ui/logo"
import { PanelToolbar } from "@/components/workspace/primitives"
import type { Actions } from "@/lib/actions"
import { reportError } from "@/lib/errors"
import { useAgents } from "@/lib/queries/catalog"
import { useLayoutOptions } from "@/lib/layout-options"
import { useFeature } from "@/lib/queries/surfaces"
import { serverForProject } from "@/lib/server-map"
import { useSessionMeta, useThread } from "@/lib/store"
import { cn } from "@/lib/utils"
import { addressToUrl, fitIn, fitPage } from "@/lib/workspace/browser-input"
import { browserPrefs, setBrowserPrefs } from "@/lib/workspace/browser-prefs"
import { NATIVE_FITS, PageFitMenu } from "@/components/workspace/page-fit-menu"
import { watchOcclusion } from "@/lib/workspace/native-occlusion"
import { usePublishPanelAddress, usePublishPanelStatus } from "@/lib/workspace/panel-status"

type Params = { projectId: string; viewId: string; tabId?: string }
type PanelProps = IDockviewPanelProps<Params> & { actions?: Actions }

const bridge = typeof window !== "undefined" ? window.desktop?.browser : undefined

/** Whether this panel should be the native browser: the desktop app has the
    bridge, the project's server routes agents to it, and the reader has not
    turned "Run the browser here" off (device-local). Flipping it off swaps the
    panel for the streamed one, which unmounts this one and so drops the claim. */
export function useNativeBrowser(projectId: string): boolean {
  const settings = serverForProject(projectId)
  const offered = useFeature("browserNative", settings ?? undefined)
  const { browserRunHere } = useLayoutOptions()
  return !!bridge && !!settings && offered && browserRunHere
}

function useNativeState(projectId: string): DesktopBrowserState | null {
  const [state, setState] = React.useState<DesktopBrowserState | null>(null)
  React.useEffect(() => {
    if (!bridge) return
    return bridge.onState((next) => {
      if (next.projectId === projectId) setState(next)
    })
  }, [projectId])
  return state
}

export function NativeBrowserPanel({ api, params, actions }: PanelProps) {
  const { projectId } = params
  const state = useNativeState(projectId)
  const [openError, setOpenError] = React.useState<string | null>(null)

  /* The host lives as long as this panel: opened on mount, closed on unmount.
     A second panel on the same project shares it (main keys hosts by window
     and project) — the views follow whichever panel reported bounds last. */
  React.useEffect(() => {
    const settings = serverForProject(projectId)
    if (!bridge || !settings) return
    let live = true
    void bridge.open(projectId, settings.url, settings.token).then((result) => {
      if (live && !result.ok) setOpenError(result.error)
    })
    return () => {
      live = false
      bridge.bounds(projectId, null)
      void bridge.close(projectId)
    }
  }, [projectId])

  /* ── Placement ── the page box's rectangle in window coordinates, sent on
     every layout change; hidden (null) while the panel is not visible. The box
     is the page's for the reader's fit (`fitPage`), centred in the panel: the
     view is laid at that rectangle (electron/browser-host.cjs) and the panel's
     own ground fills what is left over, which is the bars the streamed panel
     draws in its canvas. */
  const surfaceRef = React.useRef<HTMLDivElement | null>(null)
  const [pageBox, setPageBox] = React.useState({ left: 0, top: 0, width: 0, height: 0 })
  const [visible, setVisible] = React.useState(api.isVisible)
  /* How this reader lays the page: browserPrefs, device-local, and the same
     pick the streamed panel offers. A native view cannot keep the page's own
     size, so `free` is not one of its rows (NATIVE_FITS) and a stored `free`
     falls back here rather than laying nothing. */
  const { fit: storedFit } = browserPrefs.use()
  const fit = fitIn(storedFit, NATIVE_FITS)
  const fitRef = React.useRef(fit)
  fitRef.current = fit
  React.useEffect(() => {
    const sub = api.onDidVisibilityChange(({ isVisible }) => setVisible(isVisible))
    return () => sub.dispose()
  }, [api])
  React.useEffect(() => {
    const el = surfaceRef.current
    if (!bridge || !el) return
    let frame = 0
    const report = () => {
      frame = 0
      if (!visible) return bridge.bounds(projectId, null)
      const r = el.getBoundingClientRect()
      /* The page's box for this reader's fit (browserPrefs): the 16:9 fit, or
         the whole panel. A native view has no `free` (see NATIVE_FITS). */
      const page = fitPage(fitRef.current, r.width, r.height) ?? { width: r.width, height: r.height }
      if (!(page.width >= 1 && page.height >= 1)) return bridge.bounds(projectId, null)
      /* Centred in the panel: the same box that places the stream in its canvas,
         so the two browsers of one project sit in the same place. */
      const box = {
        x: r.left + (r.width - page.width) / 2,
        y: r.top + (r.height - page.height) / 2,
        width: page.width,
        height: page.height,
      }
      const laid = { left: box.x - r.left, top: box.y - r.top, width: box.width, height: box.height }
      setPageBox((current) =>
        current.left === laid.left && current.top === laid.top && current.width === laid.width && current.height === laid.height
          ? current
          : laid
      )
      bridge.bounds(projectId, box)
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(report)
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(el)
    window.addEventListener("resize", schedule)
    /* The dock moves panels without resizing them (a sash, a tab moving to
       another group); a cheap per-frame watch of the box's origin catches it. */
    let last = ""
    let poll = 0
    const watch = () => {
      const r = el.getBoundingClientRect()
      const now = `${r.left},${r.top},${r.width},${r.height}`
      if (now !== last) {
        last = now
        schedule()
      }
      poll = requestAnimationFrame(watch)
    }
    poll = requestAnimationFrame(watch)
    schedule()
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", schedule)
      cancelAnimationFrame(poll)
      if (frame) cancelAnimationFrame(frame)
    }
    /* `fit` is a dep because a pick changes the box without resizing the panel,
       and nothing else here would hear it. */
  }, [projectId, visible, fit])

  /* ── Occlusion ── harness UI over the page swaps the view for a still. */
  React.useEffect(() => {
    const el = surfaceRef.current
    if (!bridge || !el) return
    const stop = watchOcclusion(el, (covered) => bridge.occlude(projectId, covered))
    return () => {
      stop()
      bridge.occlude(projectId, false)
    }
  }, [projectId])

  const tabs = state?.tabs ?? []
  const front = tabs.find((tab) => tab.id === state?.front) ?? null
  const driver = front ? state?.activity[front.id] : undefined

  React.useEffect(() => {
    api.setTitle(front?.title?.trim() || hostOf(front?.url) || "Browser")
  }, [api, front?.title, front?.url])
  usePublishPanelAddress(api.id, front?.url)
  usePublishPanelStatus(
    api.id,
    state?.claim === "taken"
      ? { tone: "warn", label: "Another desktop app holds this browser" }
      : state?.claim === "waiting"
        ? { tone: "running", label: "Waiting for an agent's turn to end before agents drive this browser" }
      : front?.loading
        ? { tone: "running", label: "Loading" }
        : null
  )

  const [address, setAddress] = React.useState<string | null>(null)
  const go = (text: string) => {
    const url = addressToUrl(text)
    if (!url || !bridge) return
    setAddress(null)
    void bridge.navigate(projectId, "url", url)
  }

  return (
    <div className="flex h-full min-h-0 flex-col pt-[var(--dock-content-overlap,var(--app-header-h))]">
      <div role="tablist" aria-label="Browser tabs" className="flex h-8 shrink-0 items-stretch overflow-x-auto border-b">
        {tabs.map((tab) => {
          const active = tab.id === state?.front
          const label = tab.title?.trim() || hostOf(tab.url) || "New tab"
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={active}
              title={tab.url}
              className={cn(
                "group/tab flex h-8 max-w-48 shrink-0 items-center gap-1 border-r pr-1 pl-2.5 text-xs",
                active ? "bg-background font-medium" : "text-muted-foreground hover:bg-muted/60"
              )}
            >
              <button type="button" className="flex min-w-0 items-center gap-1.5 outline-none" onClick={() => void bridge?.tab(projectId, "select", tab.id)}>
                <TabMark tab={tab} driving={!!state?.activity[tab.id]} />
                <span className="truncate">{label}</span>
              </button>
              <button
                type="button"
                aria-label={`Close ${label}`}
                title="Close tab"
                className="flex size-5 shrink-0 items-center justify-center rounded-sm hover:bg-muted"
                onClick={() => void bridge?.tab(projectId, "close", tab.id)}
              >
                <XIcon className="size-3" />
              </button>
            </div>
          )
        })}
        <button
          type="button"
          aria-label="New tab"
          title="New tab"
          className="flex w-8 shrink-0 items-center justify-center text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          onClick={() => void bridge?.tab(projectId, "new")}
        >
          <PlusIcon className="size-3.5" />
        </button>
      </div>
      <PanelToolbar>
        <Button size="icon-xs" variant="ghost" aria-label="Back" title="Back" disabled={!front?.canGoBack} onClick={() => void bridge?.navigate(projectId, "back")}>
          <ArrowLeftIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Forward"
          title="Forward"
          disabled={!front?.canGoForward}
          onClick={() => void bridge?.navigate(projectId, "forward")}
        >
          <ArrowRightIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={front?.loading ? "Stop" : "Reload"}
          title={front?.loading ? "Stop" : "Reload"}
          disabled={!front}
          onClick={() => void bridge?.navigate(projectId, front?.loading ? "stop" : "reload")}
        >
          {front?.loading ? <XIcon /> : <RotateCwIcon />}
        </Button>
        <form
          className="min-w-0 flex-1"
          onSubmit={(event) => {
            event.preventDefault()
            go(address ?? front?.url ?? "")
          }}
        >
          <Input
            aria-label="Address"
            placeholder="Search or type a URL · browsing from this computer"
            className="h-6 rounded-md px-2 text-xs md:text-xs"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            value={address ?? (front && front.url !== "about:blank" ? front.url : "")}
            onChange={(event) => setAddress(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            onBlur={() => setAddress(null)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault()
                setAddress(null)
              }
            }}
          />
        </form>
        <PageFitMenu
          value={fit}
          onValueChange={(next) => setBrowserPrefs({ fit: next })}
          fits={NATIVE_FITS}
          disabled={!front}
        />
        <ClaimMark
          claim={state?.claim ?? "connecting"}
          waitingOn={state?.waitingOn ?? []}
          onReclaim={() => void bridge?.reclaim(projectId)}
          onTake={bridge?.take ? () => void bridge?.take?.(projectId) : undefined}
        />
        <Button size="icon-xs" variant="ghost" aria-label="DevTools" title="Open DevTools for this page" disabled={!front} onClick={() => void bridge?.devtools(projectId)}>
          <CodeIcon />
        </Button>
      </PanelToolbar>
      {driver && <DriverStrip activity={driver} actions={actions} />}

      <div ref={surfaceRef} className="relative min-h-0 flex-1 overflow-hidden bg-muted/40">
        {/* What shows where the native view is not: a still while harness UI
            covers the panel, and the edge cases before the view is up. It is
            laid in the page's own box, so it stands exactly where the view was. */}
        <div
          aria-hidden
          className="absolute bg-background"
          style={{ left: pageBox.left, top: pageBox.top, width: pageBox.width, height: pageBox.height }}
        >
          {state?.still && <img src={state.still} alt="" className="size-full object-cover object-left-top" />}
        </div>
        {front?.loading && <div aria-hidden className="absolute inset-x-0 top-0 h-0.5 animate-pulse bg-primary" />}
        {!state && !openError && (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
            <Logo working className="me-1.5 size-3.5" /> Opening the browser…
          </div>
        )}
        {openError && (
          <div className="absolute inset-x-2 top-2">
            <Notice tone="error" title="The desktop browser did not open">
              {openError}
            </Notice>
          </div>
        )}
      </div>
    </div>
  )
}

function hostOf(url: string | undefined): string {
  if (!url || url === "about:blank") return ""
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function TabMark({ tab, driving }: { tab: DesktopBrowserState["tabs"][number]; driving: boolean }) {
  const [broken, setBroken] = React.useState(false)
  if (tab.loading) return <Logo working className="size-3.5 shrink-0" />
  if (driving || tab.openedBy === "agent")
    return <BotIcon aria-label="Opened by an agent" className={cn("size-3.5 shrink-0", driving && "text-primary")} />
  if (tab.favicon && !broken) return <img src={tab.favicon} alt="" className="size-3.5 shrink-0" onError={() => setBroken(true)} />
  return <GlobeIcon className="size-3.5 shrink-0" />
}

/** Where agents' browser calls land: this app (held), another one, or still
    the server's while an agent finishes its turn there (waiting). */
function ClaimMark({
  claim,
  waitingOn,
  onReclaim,
  onTake,
}: {
  claim: DesktopBrowserState["claim"]
  waitingOn: string[]
  onReclaim: () => void
  onTake?: () => void
}) {
  if (claim === "waiting") return <WaitingMark sessionId={waitingOn[0]} more={waitingOn.length - 1} onTake={onTake} />
  if (claim === "held")
    return (
      <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground" title="Agents in this project drive this browser">
        <MonitorIcon className="size-3.5" /> This computer
      </span>
    )
  if (claim === "connecting") return <Logo working className="size-3.5 shrink-0" />
  return (
    <Button
      size="xs"
      variant="ghost"
      className="shrink-0 gap-1 text-xs text-warning"
      title={claim === "taken" ? "Another desktop app holds this project's browser; agents drive that one." : "The server refused this app's claim."}
      onClick={onReclaim}
    >
      <MonitorIcon /> {claim === "taken" ? "Take back" : "Retry"}
    </Button>
  )
}

/** A claim held back so a mid-turn agent keeps its page on the server's
    browser. "Take now" moves it anyway: a different browser, so the agent
    loses the page it was on and has to list pages again. */
function WaitingMark({ sessionId, more, onTake }: { sessionId: string | undefined; more: number; onTake?: () => void }) {
  const meta = useSessionMeta(sessionId ?? "")
  const who = meta?.title?.trim() ? `"${meta.title.trim()}"` : "An agent"
  const title =
    `${who}${more > 0 ? ` and ${more} more` : ""} is mid-turn on the server's browser. Agents move here when that turn ends.` +
    (onTake ? " Take now moves them at once; they lose the page they were on." : "")
  if (!onTake)
    return (
      <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground" title={title}>
        <Logo working className="size-3.5" /> After this turn
      </span>
    )
  return (
    <Button size="xs" variant="ghost" className="shrink-0 gap-1 text-xs text-muted-foreground" title={title} onClick={onTake}>
      <Logo working className="size-3.5" /> After this turn · Take now
    </Button>
  )
}

/** The agent driving the front tab, with Pause. Not drawn over the page: the
    page is native, so the badge is a strip above it and the ring is Chrome's. */
function DriverStrip({ activity, actions }: { activity: DesktopBrowserState["activity"][string]; actions?: Actions }) {
  const meta = useSessionMeta(activity.sessionId)
  const agent = useAgents().find((candidate) => candidate.id === meta?.agentId)
  return (
    <div className="flex h-7 shrink-0 items-center gap-1.5 border-b bg-primary/5 px-2 text-xs">
      <AgentIcon agentId={meta?.agentId} className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">
        <span className="font-medium">{agent?.name ?? "An agent"} is driving</span>
        {meta?.title ? <span className="text-muted-foreground"> · {meta.title}</span> : null}
      </span>
      <span className="shrink-0 text-muted-foreground">{activity.action}</span>
      <span className="flex-1" />
      {actions && <PauseAgent sessionId={activity.sessionId} actions={actions} />}
    </div>
  )
}

function PauseAgent({ sessionId, actions }: { sessionId: string; actions: Actions }) {
  const thread = useThread(sessionId)
  if (!thread.canPause || !(thread.turnActive || thread.paused)) return null
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className={cn("shrink-0", thread.paused ? "text-primary hover:text-primary" : "text-muted-foreground")}
      title={thread.paused ? "Let the agent go on" : "Hold the agent at its next step"}
      onClick={() =>
        thread.paused
          ? actions.resume(sessionId).catch(() => {})
          : actions.pause(sessionId).catch((err) => reportError(err, "Couldn't pause the turn"))
      }
    >
      {thread.paused ? <PlayIcon /> : <PauseIcon />}
      {thread.paused ? "Resume" : "Pause agent"}
    </Button>
  )
}
