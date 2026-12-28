import * as React from "react"
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client"
import { AppShell } from "@/components/app-shell"
import { AppToaster } from "@/components/app-toaster"
import { TitleTooltips } from "@/components/title-tooltips"
import { ConfirmProvider } from "@/components/confirm-dialog"
import { PromptProvider } from "@/components/prompt-dialog"
import { NewTagProvider } from "@/components/new-tag-dialog"
import { CatalogFormProvider } from "@/lib/catalog-add"
import { ConnectScreen } from "@/components/connect-screen"
import { SshGate } from "@/components/ssh-connect"
import { IncompatibleServer } from "@/components/incompatible-server"
import { useActions } from "@/lib/actions"
import { refreshNotificationOffer } from "@/lib/notifications"
import { setupPushAll } from "@/lib/push"
import { connectedServers, connectLink, loadSettings, subscribeActiveServer, subscribeServers, type ServerSettings } from "@/lib/settings"
import { pruneAgentOptions } from "@/lib/agent-options"
import { mountThemeSync } from "@/lib/custom-theme-sync"
import { makeQueryClient } from "@/lib/queries/client"
import { persistOptionsFor } from "@/lib/queries/persist"
import { useProfiles } from "@/lib/queries/catalog"
import { useServerHealth } from "@/lib/queries/surfaces"
import { compatOf } from "@/lib/compat"
import { navigateTo } from "@/lib/router"
import { ServerProvider } from "@/lib/server-context"
import { currentRegistry } from "@/lib/thread/registry"
import { useServerEvents } from "@/lib/server-events"
import { StoreProvider } from "@/lib/store"
import { ThemeProvider } from "@/lib/theme"
import { reportError } from "@/lib/errors"

/** How a server is reached — what makes it a different connection. */
const reachedBy = (server: ServerSettings) => `${server.url}|${server.token}`

function App() {
  const [settings, setSettings] = React.useState<ServerSettings | null>(loadSettings)
  // "Add server" reuses the connect screen over the shell; connecting activates
  // the new server, and the reload below is what re-bootstraps against it.
  /* A connect link for a server this device is not already on opens the
     connect screen over the shell, prefilled (`connectLink`). */
  const [adding, setAdding] = React.useState(
    () => !!connectLink && !!settings && settings.url.replace(/\/+$/, "") !== connectLink.url
  )
  /* Switching connections is a state change, not a reload: `Connected` and the
     store below are keyed by the server id, so the new server starts cold —
     one query cache, one reducer, one bootstrap. What React cannot unmount is
     the thread registry, which is module-level because it holds live sockets,
     so the old server's are ended here before the new tree mounts. The route
     goes back to the root: a thread id belongs to the server that minted it. */
  React.useEffect(
    () =>
      subscribeActiveServer(() => {
        currentRegistry()?.destroyAll()
        navigateTo("/")
        setSettings(loadSettings())
      }),
    []
  )
  /* The reducer is the provider's, not this component's, and that is what
     makes every narrow subscription below it count: holding it here re-ran
     App on every dispatch, which recreated the element for the whole tree, so
     a background thread's streamed token re-rendered every open transcript
     whatever it had subscribed to. See lib/store. */

  return (
    <ThemeProvider>
      <ConfirmProvider>
        <PromptProvider>
          <NewTagProvider>
            <StoreProvider key={settings?.id ?? "none"}>
              {settings && !adding ? (
                <SshGate key={settings.id} settings={settings} onChooseAnother={() => setAdding(true)}>
                  <Connected key={settings.id} settings={settings} onAddServer={() => setAdding(true)} />
                </SshGate>
              ) : (
                <ConnectScreen
                  onConnected={(next) => {
                    if (adding) return location.assign("/")
                    setSettings(next)
                  }}
                  onCancel={settings && adding ? () => setAdding(false) : undefined}
                />
              )}
              {/* Bottom-trailing on a desktop, top on a phone, and no `theme` prop
                  to reconcile: the Base UI toast is drawn entirely out of the
                  palette's own tokens, so it follows the app's mode rather than the
                  OS's the way sonner's hardcoded per-theme colours had to be talked
                  out of. */}
              <AppToaster />
              <TitleTooltips />
            </StoreProvider>
          </NewTagProvider>
        </PromptProvider>
      </ConfirmProvider>
    </ThemeProvider>
  )
}

function Connected({
  settings,
  onAddServer,
}: {
  settings: ServerSettings
  onAddServer: () => void
}) {
  // One cache per connection: `Connected` is keyed by settings.id, so a new
  // server starts cold here, and keys.ts scopes every entry by server anyway.
  const [queryClient] = React.useState(() => makeQueryClient())
  const [persistOptions] = React.useState(() => persistOptionsFor(settings))

  /* The provider has to sit ABOVE anything that reads the cache, and
     `useActions` does (it holds a `useQueryClient` for the callback-time reads
     described in lib/actions) — so the shell below it is a component of its
     own rather than the rest of this one's body.

     The *persisting* provider: the cache is written to localStorage and read
     back on the next load, so a reload paints the app it had instead of a
     screen of skeletons while the same requests run again (lib/queries/persist
     for what is kept and for how long). Children render straight away; what
     the restore holds is the *fetching* — every query stays parked until the
     dump has been read, so a request is never fired for something the cache
     was about to answer. The read itself is synchronous localStorage, resolved
     in this provider's own mount effect, so the parked window is a tick. */
  return (
    <ServerProvider settings={settings}>
      <PersistQueryClientProvider client={queryClient} persistOptions={persistOptions}>
        {/* Inside the cache, not beside PromptProvider: the shared project and
            profile forms it mounts read the catalog and the connection. */}
        <CatalogFormProvider>
          <CompatGate settings={settings} onAddServer={onAddServer}>
            <ConnectedShell settings={settings} onAddServer={onAddServer} />
          </CompatGate>
        </CatalogFormProvider>
      </PersistQueryClientProvider>
    </ServerProvider>
  )
}

/** Holds the shell back only on a definite answer that this build and the
    server cannot work together. Loading, a failed read and offline all let it
    through: unreachable is not incompatible, and the reconnect UI owns it. */
function CompatGate({
  settings,
  onAddServer,
  children,
}: {
  settings: ServerSettings
  onAddServer: () => void
  children: React.ReactNode
}) {
  const health = useServerHealth(settings)
  /* The answer is persisted, so a failed or paused (offline) re-read would
     otherwise keep painting the last one — which may predate a server update. */
  const fresh = !health.isError && health.fetchStatus !== "paused"
  const compat = health.data && fresh ? compatOf(health.data) : "ok"
  if (compat === "ok") return children
  return (
    <IncompatibleServer
      compat={compat}
      settings={settings}
      onAddServer={onAddServer}
      onRecheck={() => void health.refetch()}
    />
  )
}

function ConnectedShell({
  settings,
  onAddServer,
}: {
  settings: ServerSettings
  onAddServer: () => void
}) {
  const actions = useActions(settings)
  const booted = React.useRef(false)
  const [loaded, setLoaded] = React.useState(false)
  /* A boot whose session list never arrived is not a server with no threads.
     The shell uses this to hold back the dock's prune, which otherwise closes
     every restored tab against an empty list and lets the debounced layout
     save make that permanent. */
  const [bootFailed, setBootFailed] = React.useState(false)

  React.useEffect(() => {
    if (booted.current) return
    booted.current = true
    // The route decides which thread opens (see lib/router) — bootstrap only loads data.
    actions
      .bootstrap()
      .then(() => {
        setBootFailed(false)
        void setupPushAll()
      })
      .catch((err) => {
        setBootFailed(true)
        reportError(err, "Couldn't load anything from the server")
      })
      .finally(() => {
        setLoaded(true)
        // The enable-notifications offer is now a persistent toast, not a header
        // row — show it once the page is up and the Toaster can render it.
        refreshNotificationOffer()
      })
  }, [actions, settings])

  /* ── The set of connected servers, changing under a running page ──
     The unified view switched on or off, a server added or forgotten, a
     stored server re-pointed: each is a server joining or leaving the page,
     never a reload. A joining one boots its first page beside the others; a
     leaving one has its sockets closed and its rows dropped. The primary is
     not one of these — switching it is `subscribeActiveServer`'s, above. */
  const known = React.useRef(new Map(connectedServers().map((s) => [s.id, reachedBy(s)])))
  React.useEffect(
    () =>
      subscribeServers(() => {
        /* A change of primary is a remount of this whole tree (see App), and
           this tree is the one being left. */
        if (loadSettings()?.id !== settings.id) return
        const next = connectedServers()
        const seen = known.current
        const ids = new Set(next.map((s) => s.id))
        for (const id of [...seen.keys()]) {
          if (ids.has(id) || id === settings.id) continue
          actions.dropServer(id)
          seen.delete(id)
        }
        let joined = false
        for (const server of next) {
          if (server.id === settings.id) continue
          const how = reachedBy(server)
          const was = seen.get(server.id)
          if (was === how) continue
          /* A stored server re-pointed (a new URL or token) is the old one
             leaving and the new one joining. */
          if (was !== undefined) actions.dropServer(server.id)
          seen.set(server.id, how)
          joined = true
          void actions.bootServer(server).catch(() => {})
        }
        if (joined) void setupPushAll()
      }),
    [actions, settings.id]
  )

  /* Custom themes live in the database now (themes table, /api/themes): adopt
     this server's saved rows into the local store on connect, and push every
     studio edit through. Keyed by the server id like everything else here, so
     a switch tears one sync down and mounts the next. */
  React.useEffect(() => mountThemeSync(settings), [settings])

  /* The server-wide events socket, one per connected server that offers it
     (lib/server-events): thread status for every list, and the refetch hints
     the polls stood in for. */
  useServerEvents(actions.refreshSessions)

  return (
    <>
      <PruneAgentOptions />
      <AppShell
        loading={!loaded}
        failed={bootFailed}
        settings={settings}
        actions={actions}
        onAddServer={onAddServer}
      />
    </>
  )
}

/** A deleted profile's remembered option set is dead weight, and its id will
    never be asked for again. It hangs off the profile list rather than off a
    refresh call, because the list is a query now and its refetches are the
    cache's own (stale, focus) — there is no single place a re-read happens. */
function PruneAgentOptions() {
  const profiles = useProfiles()
  React.useEffect(() => {
    if (profiles.length > 0) pruneAgentOptions(profiles.map((profile) => profile.id))
  }, [profiles])
  return null
}

export default App
