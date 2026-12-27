/* ── Every route that is not the transcript, in one file ──
   The whole route tree plus the lazy bindings it is made of. A thread is a
   chat panel and never a route; everything else — settings, the board, the
   signals, the inbox, a project's page and
   the landing console — is here, and adding a page is one edit in this file.

   `pageRoutes` returns a *fragment of `<Route>`*, not a component: the dock is
   the main area on every route, so this fragment is rendered by every page tab
   against that tab's own path (`workspace/page-panel.tsx`, `<Routes location>`)
   rather than once at the top of the app. A component here would break that —
   `<Routes>` reads its `<Route>` children directly.

   The pages are imported statically, so a route change renders in place rather
   than suspending on a chunk fetch. The settings sections' pages are bound on
   their rows in `settings/sections.ts`, the one table the sections are declared
   in. */
import * as React from "react"
import { Navigate, Route, useLocation, useParams, type Params } from "react-router"
import { LandingPage } from "@/components/landing/landing-page"
import { PageFrame } from "@/components/page-primitives"
import {
  SETTINGS_SECTIONS,
  sectionMeta,
  sectionOf,
  type SettingsSectionId,
} from "@/components/settings/sections"
import { settingsRootPath, signalsRootPath } from "@/lib/router"
import type { Actions } from "@/lib/actions"
import { useAllProjects } from "@/lib/queries/catalog"
import { useSignals } from "@/lib/queries/signals"
import { useFeature } from "@/lib/queries/surfaces"
import type { ServerSettings } from "@/lib/settings"
import { SettingsLayout } from "@/components/settings/layout"
import { SettingsOverviewPage } from "@/components/settings/overview"
import { ProjectPage } from "@/components/project-page"
import { SignalsPage } from "@/components/signals/page"
import { SignalSettingsPage } from "@/components/signals/settings-page"
import { NoticePage } from "@/components/notifications/notice-page"
import { NotificationsInboxPage } from "@/components/notifications/page"
import { ReportPage } from "@/components/reports/page"
import { TasksWorkspace } from "@/components/tasks"
import { ThreadsGraphPage } from "@/components/threads-graph/page"

export interface PageHeading {
  crumb?: string
  title: string
}

/* The settings frame and its index. Every section's page is bound on its own
   row in `settings/sections.ts`, the one table the sections are declared in. */


/* The routes under /settings, read off the one table (`SETTINGS_SECTIONS`).
   Built once at module scope: none of the section pages takes a prop from the
   shell (the layout does, below), and a fresh element per render would only be
   a new object saying the same thing. The cast widens the `as const` union so
   `sub` can be read on a row that has none. */
const SETTINGS_ROUTES = (
  SETTINGS_SECTIONS as readonly {
    id: SettingsSectionId
    page: React.ComponentType
    sub?: readonly { path: string; page: React.ComponentType }[]
  }[]
).map(({ id, page: Page, sub }) => (
  <React.Fragment key={id}>
    <Route path={id} element={<Page />} />
    {sub?.map(({ path, page: Sub }) => (
      <Route key={path} path={`${id}/${path}`} element={<Sub />} />
    ))}
  </React.Fragment>
))


/** What a page route is called — a page tab's title. Beside the route table
    because adding a page is adding a name for it: the section over the page's
    own name. `null` only for a path that is a thread's (the chat panel names
    itself); before the catalogs load a project is named by its
    kind, and the tab is renamed when the name arrives — never "Page".

    The crumb is dropped where it would only repeat the title — the settings
    overview *is* "Settings" — so a page
    that is its own section stays one line rather than saying its name twice
    in two sizes. */
export function usePageHeading(): (path: string) => PageHeading | null {
  const projects = useAllProjects()
  const signals = useSignals({ enabled: useFeature("signals") }).data?.signals
  return (path) => {
    const pathname = path.split("?")[0]
    const [, first = "", seg = "", sub = ""] = pathname.split("/")
    if (first === "settings") {
      const which = sectionOf(seg)
      return {
        crumb: which ? "Settings" : undefined,
        title: which ? sectionMeta(which).label : "Settings",
      }
    }
    if (first === "board") return { crumb: "Workspace", title: "Tasks" }
    if (first === "notifications") return seg ? { crumb: "Inbox", title: "Notification" } : { crumb: "Workspace", title: "Inbox" }
    if (first === "reports") return { crumb: "Inbox", title: "Report" }
    if (first === "graph") return { crumb: "Workspace", title: "Thread graph" }
    if (first === "signals") {
      if (!seg) return { crumb: "Workspace", title: "Signals" }
      const name = signals?.find((s) => s.id === seg)?.name
      if (sub === "runs") return { crumb: name ?? "Signals", title: "Run" }
      if (sub === "settings") return { crumb: name ?? "Signals", title: "Settings" }
      return { crumb: "Signals", title: name ?? "Signal" }
    }
    if (first === "projects")
      return { crumb: "Projects", title: projects.find((p) => p.id === seg)?.name ?? "Project" }
    if (!first) return { title: "New tab" }
    return null
  }
}

/** What the tree needs from the shell. */
export interface PageRoutesProps {
  settings: ServerSettings
  actions: Actions
  /** Boot gate — the settings layout and the landing console both draw a wait. */
  loading: boolean
  /** A project and a profile exist, so a thread can be started. */
  ready: boolean
  onAddServer: () => void
  onOpenSettings: (section?: SettingsSectionId) => void
}

/* The routes that are pages — everything but a thread, which is a chat
   panel and never a page. Rendered by every page tab against its own path
   (`workspace/page-panel.tsx`), which is why this is a fragment of routes
   and not a `<Routes>`. */
export function pageRoutes({
  settings,
  actions,
  loading,
  ready,
  onAddServer,
  onOpenSettings,
}: PageRoutesProps): React.ReactNode {
  return (
    <>
      <Route
        path="/settings"
        element={
          <SettingsLayout
            settings={settings}
            actions={actions}
            onAddServer={onAddServer}
            loading={loading}
          />
        }
      >
        <Route index element={<SettingsOverviewPage />} />
        {SETTINGS_ROUTES}
        {/* /settings/<unknown> — back to the overview, which lists what exists. */}
        <Route path="*" element={<Navigate to={settingsRootPath()} replace />} />
      </Route>
      {/* /signals is the list (six tabs), /signals/<id> the builder and
          .../runs/<runId> one run — one component reads the path. The builder
          is wide: a canvas beside its rail. */}
      {/* The builder fills the panel edge to edge, like /graph: no page frame. */}
      <Route path="/signals/:signalId" element={<SignalsPage actions={actions} />} />
      {/* A signal's settings on a page of their own — the same schema-driven
          form as the builder's Settings panel, for the values somebody changes
          without touching the graph. Framed like the rest of the pages. */}
      <Route
        path="/signals/:signalId/settings"
        element={
          <PageFrame width="wide">
            <SignalSettingsPage />
          </PageFrame>
        }
      />
      {["/signals", "/signals/:signalId/runs/:runId"].map((path) => (
        <Route
          key={path}
          path={path}
          element={
            <PageFrame width="wide">
              <SignalsPage actions={actions} />
            </PageFrame>
          }
        />
      ))}
      {/* Automations (and the routines and schedules before them) were removed
          for signals; bookmarks, notifications and pushes already out in the
          world point at them, so every old place lands on /signals. */}
      {["/automations/*", "/routines/*", "/schedules/*"].map((path) => (
        <Route key={path} path={path} element={<Navigate to={signalsRootPath()} replace />} />
      ))}
      {/* The inbox as a place — the header's bell is the glance at it. */}
      <Route
        path="/notifications"
        element={
          <PageFrame width="wide">
            <NotificationsInboxPage />
          </PageFrame>
        }
      />
      {/* One signal notice: what its Notify step sent, without the run around it. */}
      <Route
        path="/notifications/:noticeId"
        element={
          <PageFrame width="wide">
            <NoticePage />
          </PageFrame>
        }
      />
      {/* One report: the inbox's own durable row, drawn as the view it carries. */}
      <Route
        path="/reports/:reportKey"
        element={
          <PageFrame width="wide">
            <ReportPage />
          </PageFrame>
        }
      />
      {/* Every running thread as one graph; it fills the panel like the board. */}
      <Route path="/graph" element={<ThreadsGraphPage actions={actions} loading={loading} />} />
      {/* A project's own page: the overview, its threads and its numbers.
          Outside /settings on purpose — settings holds the *form*, and a
          workspace with a history is not a settings screen. */}
      <Route path="/projects/:projectId" element={<ProjectPage actions={actions} />} />
      {/* The task workspace: one board per URL, a task's detail as a
          search param, so both survive a reload and can be shared. */}
      <Route
        path="/board/:boardId?"
        element={
          /* No scroll-under here: the board's scrollers are each view's
             own, so the wrapper pads and the views start below the header
             — under its tint the flat surface reads exactly as a solid
             band would. */
          <div className="flex min-h-0 flex-1 flex-col pt-[var(--app-header-h)]">
            <TasksWorkspace actions={actions} />
          </div>
        }
      />
      {/* The landing console — "New thread" — is the root and the catch-all. */}
      <Route
        path="*"
        element={
          <LandingPage
            loading={loading}
            ready={ready}
            actions={actions}
            onOpenSettings={onOpenSettings}
          />
        }
      />
    </>
  )
}
