import * as React from "react"
import { Plus, Server, Trash2, Pencil, ArrowRightLeft, Unplug, Layers } from "lucide-react"
import { useConfirm } from "@/components/confirm-dialog"
import { Button } from "@/components/ui/button"
import { Empty } from "@/components/empty"
import { usePrompt } from "@/components/prompt-dialog"
import { teardownPush } from "@/lib/push"
import {
  loadServers,
  loadUnifiedView,
  removeServer,
  renameServer,
  serverName,
  setActiveServer,
  setUnifiedView,
  subscribeServers,
  type ServerSettings,
} from "@/lib/settings"
import { Switch } from "@/components/ui/switch"
import { useStoreSelect } from "@/lib/store"
import { InstallGroup, SecurityGroup, SiteDataGroup } from "./app"
import { DataTable, TitleCell } from "@/components/ui/data-table"
import type { ColumnDef } from "@/lib/table"
import type { TableAction } from "@/components/ui/data-table"
import { Group, PageHeader, Row, Section, StatusBadge } from "./primitives"
import { errorText } from "@/lib/errors"
import { useAppMeta } from "@/lib/queries"
import { SERVER_UPDATE_COMMAND } from "@/lib/compat"
import { ChangelogDialog } from "@/components/changelog-dialog"
import { CopyButton } from "@/components/ui/copy-button"
import { sectionMeta } from "./sections"
import { useSettingsPage } from "./layout"
import { useTableFilter } from "@/lib/use-table-filter"
import { checkDesktopUpdate, hasDesktopUpdater, installDesktopUpdate, useDesktopUpdateProgress } from "@/lib/desktop"
import { formatBytes } from "@/lib/attachments"
import { Progress } from "@/components/ui/progress"

/* ── General ──
   The servers this device knows (lib/settings stores several side by side),
   then the device side of the install. Managing servers lives here and not
   in the sidebar any more: switching, renaming and forgetting are settings —
   rare, deliberate, and worth a page with room to say what each does — and
   the sidebar footer now just names the active server and links here. */
export function GeneralPage() {
  const { settings, onAddServer } = useSettingsPage()
  const meta = sectionMeta("general")
  return (
    <>
      <PageHeader
        meta={meta}
        action={
          <Button onClick={onAddServer}>
            <Plus data-icon="inline-start" /> Add server
          </Button>
        }
      />
      <ServersGroup active={settings} onAdd={onAddServer} />
      <InstallGroup hint="This device: origin-local state, nothing here talks to the server. Install it, check the browser trusts the page, and repair it when it doesn't." />
      <SecurityGroup />
      <SiteDataGroup />
      <AboutStrip />
    </>
  )
}

/* Switching re-boots the app against the newly-active connection in place —
   threads, the ACP sockets and the whole store belong to one server, and
   App.tsx ends and rebuilds all three off `setActiveServer`. Renaming the
   active server is still a hard navigation: its name is read from `settings`
   throughout the app. */
function ServersGroup({ active, onAdd }: { active: ServerSettings; onAdd: () => void }) {
  const confirm = useConfirm()
  const prompt = usePrompt()
  const [servers, setServers] = React.useState(loadServers)
  /* The stored list moves from other tabs and from the connect screen too. */
  React.useEffect(() => subscribeServers(() => setServers(loadServers())), [])
  const unified = React.useSyncExternalStore(subscribeServers, loadUnifiedView, loadUnifiedView)
  /* How each connected server's list is doing — only the unified view connects
     more than the primary. */
  const statuses = useStoreSelect((state) => state.servers)

  const switchTo = (server: ServerSettings) => {
    if (server.id === active.id) return
    setActiveServer(server.id)
  }
  const startRename = async (server: ServerSettings) => {
    const name = await prompt({
      title: "Rename server",
      value: server.name,
      placeholder: serverName(server.url),
      confirmLabel: "Save",
    })
    if (name && name !== server.name) {
      renameServer(server.id, name)
      if (server.id === active.id) {
        location.assign("/")
        return
      }
      setServers(loadServers())
    }
  }
  /* Forgetting a server has to drop this device from its push list first —
     the token outlives the connection, so a server nobody is connected to any
     more would go on notifying this device with no way left in the UI to stop
     it. The navigation waits, but only briefly, since an unreachable server is
     one of the reasons to disconnect. With the unified view every stored
     server was registered, so a non-active one is torn down too. */
  const forget = async (server: ServerSettings) => {
    const isActive = server.id === active.id
    const ok = await confirm({
      title: isActive ? `Disconnect from ${server.name}?` : `Forget ${server.name}?`,
      description: isActive
        ? "Forgets this server's URL and token on this device and reloads. Threads live on the server and are not touched; other stored servers stay."
        : "Forgets this server's URL and token on this device. Nothing on the server is touched.",
      confirmLabel: isActive ? "Disconnect" : "Forget",
      destructive: true,
    })
    if (!ok) return
    if (isActive) {
      void Promise.race([teardownPush(active), new Promise((resolve) => setTimeout(resolve, 2000))]).finally(
        () => {
          removeServer(server.id)
          location.assign("/")
        }
      )
      return
    }
    void Promise.race([teardownPush(server), new Promise((resolve) => setTimeout(resolve, 2000))])
    removeServer(server.id)
    setServers(loadServers())
  }

  const meta = useAppMeta()
  const version = meta.data?.version

  const columns = React.useMemo<ColumnDef<ServerSettings, unknown>[]>(
    () => [
      {
        id: "name",
        header: "Server",
        meta: { title: true },
        cell: ({ row }) => <TitleCell title={row.original.name} subtitle={<span className="font-mono">{row.original.url}</span>} />,
      },
      {
        id: "version",
        header: "Version",
        meta: { className: "hidden @panel-md:table-cell" },
        cell: ({ row }) =>
          row.original.id === active.id && version ? (
            <span className="font-mono text-sm">{version}</span>
          ) : (
            <span className="hidden text-muted-foreground @panel-md:inline">—</span>
          ),
      },
      {
        id: "status",
        header: "Status",
        meta: { align: "end" },
        cell: ({ row }) => {
          if (row.original.id === active.id)
            return <StatusBadge tone="ok">{unified && servers.length > 1 ? "Primary" : "Connected"}</StatusBadge>
          const status = unified ? statuses[row.original.id] : undefined
          if (status === "online") return <StatusBadge tone="ok">Connected</StatusBadge>
          if (status === "offline") return <StatusBadge tone="warn">Offline</StatusBadge>
          if (status === "loading") return <StatusBadge tone="neutral">Connecting</StatusBadge>
          return <StatusBadge tone="neutral" dot={false}>Saved</StatusBadge>
        },
      },
    ],
    [active.id, version, unified, statuses, servers.length]
  )

  /* Memoised: the table memoises each row against its actions. The handlers close over
     `active` and `confirm` only (the rest is setState), so those are the deps. */
  /* eslint-disable react-hooks/exhaustive-deps */
  const actions = React.useMemo<TableAction<ServerSettings>[]>(() => [
    { id: "switch", label: unified ? "Make primary" : "Switch", icon: <ArrowRightLeft />, onClick: switchTo, hidden: (s) => s.id === active.id, position: "left" },
    { id: "rename", label: "Rename", icon: <Pencil />, onClick: (s) => void startRename(s), position: "left" },
    { id: "disconnect", label: "Disconnect", icon: <Unplug />, tone: "danger", onClick: (s) => void forget(s), hidden: (s) => s.id !== active.id },
    { id: "forget", label: "Forget", icon: <Trash2 />, tone: "danger", onClick: (s) => void forget(s), hidden: (s) => s.id === active.id },
  ], [active, confirm, prompt, unified])
  /* eslint-enable react-hooks/exhaustive-deps */

  const f = useTableFilter(servers, {
    text: (s) => `${s.name} ${s.url}`,
    placeholder: "Search servers…",
    fields: [{ id: "status", label: "Status", of: (s) => (s.id === active.id ? "Connected" : "Saved") }],
  })

  return (
    <>
    <Section
      label="Servers"
      count={servers.length}
      hint={
        unified
          ? "Every server's threads and projects are listed together, and each thread runs on its own server. The primary is the one settings, the library and imports are about."
          : "Each server keeps its own threads; this device stores the URL and token of every one it knows."
      }
    >
      {servers.length === 0 ? (
        <Empty
          size="lg"
          icon={Server}
          action={
            <Button className="pointer-coarse:h-11" onClick={onAdd}>
              <Plus data-icon="inline-start" /> Add server
            </Button>
          }
        >
          No servers stored on this device.
        </Empty>
      ) : (
        <DataTable
          columns={columns}
          data={f.rows}
          filtering={f.filtering}
          getRowId={(s) => s.id}
          mark={() => <Server />}
          actions={actions}
          rowClassName={(s) => (s.id === active.id ? "bg-muted [&>td:first-child]:bg-muted" : undefined)}
          emptyIcon={<Server />}
        />
      )}
    </Section>
    {/* Only worth offering with something to combine. A device-local choice:
        which servers this device stores is already its own. */}
    {servers.length > 1 && (
      <Group label="Unified view">
        <Row
          icon={Layers}
          title="Show all servers together"
          subtitle="Lists every stored server's threads and projects in one sidebar. Nothing is copied: a thread keeps running on the server it was started on."
        >
          <Switch checked={unified} onCheckedChange={setUnifiedView} aria-label="Show all servers together" />
        </Row>
      </Group>
    )}
    </>
  )
}

/* ── About ──
   What is running where: the deployment's version from /api/meta and the build
   this device is running (a compile-time constant), shown apart because they
   can legitimately differ — the browser keeps serving a cached shell until its
   pending update is applied — plus the changelog both halves of a release are
   written into. */
function AboutStrip() {
  const meta = useAppMeta()
  const [changelogOpen, setChangelogOpen] = React.useState(false)
  return (
    <>
      <Group label="About" hint="The deployment's version and the build this device is running can differ until a pending update is applied.">
        <Row title="Server" subtitle="The harness deployed on the active connection.">
          {meta.data ? (
            <StatusBadge tone="info" dot={false}>{meta.data.version}</StatusBadge>
          ) : meta.isError ? (
            <span title={errorText(meta.error)}>
              <StatusBadge tone="bad">Unavailable</StatusBadge>
            </span>
          ) : null}
        </Row>
        <Row title="Client" subtitle="The build this device is running.">
          <StatusBadge tone="info" dot={false}>{__APP_VERSION__}</StatusBadge>
        </Row>
        {hasDesktopUpdater() && <DesktopUpdateRow />}
        <Row title="Update the server" subtitle="Run on the server host, in the harness checkout.">
          <span className="flex min-w-0 items-center gap-1">
            <code className="min-w-0 truncate rounded-md bg-muted px-2 py-0.5 font-mono text-sm">{SERVER_UPDATE_COMMAND}</code>
            <CopyButton text={SERVER_UPDATE_COMMAND} size="icon-sm" className="shrink-0 pointer-coarse:size-11" />
          </span>
        </Row>
        <Row title="Changelog" subtitle="What changed in each release.">
          <Button
            variant="outline"
            size="sm"
            className="pointer-coarse:h-11"
            disabled={!meta.data}
            onClick={() => setChangelogOpen(true)}
          >
            What's new · Changelog
          </Button>
        </Row>
      </Group>
      <ChangelogDialog open={changelogOpen} onOpenChange={setChangelogOpen} />
    </>
  )
}

/* The desktop shell's own check (main.cjs "Updates"). The background check
   runs every six hours on its own; this is the person asking now. A found
   update is downloaded before the answer comes back, so the next press is the
   restart into it. Only drawn where main runs an updater.

   While a download runs (this one or the background check's) the row reads
   main's `download-progress`: bytes fetched against what this download
   fetches, and that against the whole installer, which is how a differential
   update shows itself — "12 MB of 115 MB installer" rather than 115 of 115. */
type DesktopUpdateState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "current" }
  | { phase: "ready"; version?: string }
  | { phase: "failed"; error: string }

function DesktopUpdateRow() {
  const [state, setState] = React.useState<DesktopUpdateState>({ phase: "idle" })
  const progress = useDesktopUpdateProgress()
  const downloading = progress !== null && progress.transferred < progress.total && state.phase !== "ready"
  const check = async () => {
    setState({ phase: "checking" })
    try {
      const { available, version } = await checkDesktopUpdate()
      setState(available ? { phase: "ready", version } : { phase: "current" })
    } catch (error) {
      setState({ phase: "failed", error: errorText(error) })
    }
  }
  const install = async () => {
    try {
      await installDesktopUpdate()
    } catch (error) {
      setState({ phase: "failed", error: errorText(error) })
    }
  }
  const subtitle =
    downloading ? <DownloadProgress progress={progress} />
    : state.phase === "checking" ? "Checking and downloading..."
    : state.phase === "current" ? "This is the newest published build."
    : state.phase === "ready" ? `Version ${state.version ?? "?"} is downloaded. Restart to install it.`
    : state.phase === "failed" ? state.error
    : "Checks the update feed now. It also checks on its own every six hours."
  return (
    <Row title="Desktop app" subtitle={subtitle}>
      {state.phase === "ready" ? (
        <Button size="sm" className="pointer-coarse:h-11" onClick={() => void install()}>
          Restart to update
        </Button>
      ) : (
        <Button variant="outline" size="sm" className="pointer-coarse:h-11" disabled={state.phase === "checking" || downloading} onClick={() => void check()}>
          {downloading ? "Downloading..." : state.phase === "checking" ? "Checking..." : "Check for updates"}
        </Button>
      )}
    </Row>
  )
}

function DownloadProgress({ progress }: { progress: DesktopUpdateProgress }) {
  const { transferred, total, bytesPerSecond, fileSize } = progress
  const differential = fileSize !== null && total < fileSize
  return (
    <span className="flex flex-col gap-1.5">
      <span className="tabular-nums">
        {formatBytes(transferred)} of {formatBytes(total)}
        {differential ? ` (changed blocks of a ${formatBytes(fileSize)} installer)` : fileSize !== null ? " (full installer)" : ""}
        {bytesPerSecond > 0 ? ` · ${formatBytes(bytesPerSecond)}/s` : ""}
      </span>
      <Progress value={total > 0 ? (transferred / total) * 100 : null} className="max-w-64" aria-label="Update download" />
    </span>
  )
}

