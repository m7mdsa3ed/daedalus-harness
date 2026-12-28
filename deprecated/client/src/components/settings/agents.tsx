/* ── Settings › Agents ──
   The registry, and the one place a runtime's spawn command can be changed.

   Only the user's half of a row is editable — name, command, args, env — which
   is exactly the half the seed rules already promise never to overwrite, so an
   edit here survives every future release. The declarative fields beside them
   (which knobs are live, which door the instructions take, how to read a quota) are
   statements about what the protocol on the other end can do rather than
   preferences, so they stay the server's and are not drawn.

   Nothing here touches a running thread: the process it holds was spawned with
   the old command, and an edit reaches it at its next spawn — which the form
   says out loud, because a settings page that silently does nothing to what is
   in front of you is worse than one that does nothing at all.

   Each row also says whether its binary is actually on the server, and what
   answered (`useAgentsStatus`, one ACP handshake per agent, server-cached).
   A row is a contract with a binary somebody else ships, and until this the
   first place a missing one showed was an ENOENT inside a thread — the page
   that lists the row is where "not installed" belongs, next to the line that
   installs it. Versions are what the agent reports over ACP (`agentInfo`),
   not a `--version` flag parsed per CLI, so every runtime reads the same. */
import * as React from "react"
import { Navigate, useNavigate, useParams } from "react-router"
import {
  CheckIcon,
  CopyIcon,
  Cpu,
  DownloadIcon,
  EraserIcon,
  ExternalLinkIcon,
  LogInIcon,
  PencilIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  StoreIcon,
  Trash2Icon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { AgentSetupRow } from "@/components/agent-setup-row"
import { useAgentSetup } from "@/lib/agent-setup"
import { Empty } from "@/components/empty"
import { Button } from "@/components/ui/busy-button"
import { useTableFilter } from "@/lib/use-table-filter"
import { DataTable, TitleCell, type DataTableExpand, type DataTableMobile, type TableAction } from "@/components/ui/data-table"
import type { ColumnDef } from "@/lib/table"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { AgentEnvEditor } from "./agent-env"
import { AgentIcon } from "@/components/entity-icon"
import { useConfirm } from "@/components/confirm-dialog"
import { ErrorNote } from "@/components/error-note"
import { useAsyncAction } from "@/hooks/use-async-action"
import { clearAgentOptions, dropAgentOptionsFor } from "@/lib/agent-options"
import { captureError, inlineFromQuery, reportError, type InlineError } from "@/lib/errors"
import {
  api,
  profileSupports,
  type AcpRegistryEntry,
  type AcpRegistryPage,
  type AgentAuthReading,
  type AgentDef,
  type AgentStatus,
} from "@/lib/settings"
import { useFeature } from "@/lib/queries/surfaces"
import { useAgentsStatus, useInvalidateProfileCatalog, useAgents, useProfiles } from "@/lib/queries/catalog"
import { toast } from "@/lib/toast"
import { writeClipboard } from "@/lib/clipboard"
import { cn } from "@/lib/utils"
import { settingsFormPath, settingsPath } from "@/lib/router"
import {
  Field,
  FormActions,
  FormPageHeader,
  FormSection,
  FormShell,
  Group,
  PageForm,
  PageHeader,
  Row,
  Section,
  StatStrip,
  StatusBadge,
  lines,
} from "./primitives"
import { sectionMeta } from "./sections"
import { useSettingsPage } from "./layout"

export function AgentsPage() {
  const meta = sectionMeta("agents")
  const { settings } = useSettingsPage()
  const profiles = useProfiles()
  const agents = useAgents()
  const { status, loading, error, refresh } = useAgentsStatus()
  const navigate = useNavigate()
  const setup = useAgentSetup()
  const confirm = useConfirm()
  const invalidateProfile = useInvalidateProfileCatalog()
  const canBrowse = useFeature("acpRegistry")
  const [checking, setChecking] = React.useState(false)
  const [installing, setInstalling] = React.useState<ReadonlySet<string>>(() => new Set())
  const byAgent = React.useMemo(
    () => new Map((status?.agents ?? []).map((s) => [s.agentId, s])),
    [status],
  )
  const usesByAgent = React.useMemo(
    () => new Map(agents.map((a) => [a.id, profiles.filter((p) => profileSupports(p, a.id)).length])),
    [agents, profiles],
  )

  /* A re-check spawns every agent once; the button says so while it does. */
  const recheck = async () => {
    setChecking(true)
    try {
      await refresh()
    } catch (err) {
      reportError(err, "Couldn't check the agents")
    } finally {
      setChecking(false)
    }
  }

  /* Both halves of the option cache: the server's probe rows and this
     device's store. Clearing one alone is undone by the other on the next ask. */
  const clearOptions = async () => {
    try {
      await api(settings, "/api/agent-options", { method: "DELETE" })
      clearAgentOptions()
      toast.success("Cached agent options cleared")
    } catch (err) {
      reportError(err, "Couldn't clear the cached options")
    }
  }

  /* The install line, run on the server. Installing and updating are one
     command; a finished run re-checks, which is what replaces the badges. */
  const install = async (agent: AgentDef, update: boolean) => {
    if (installing.has(agent.id)) return
    setInstalling((s) => new Set(s).add(agent.id))
    try {
      await api(settings, `/api/agents/${agent.id}/install`, { method: "POST" })
      toast.success(`${agent.name} ${update ? "updated" : "installed"}`)
      await recheck()
    } catch (err) {
      reportError(err, `Couldn't install ${agent.name}`)
    } finally {
      setInstalling((s) => {
        const next = new Set(s)
        next.delete(agent.id)
        return next
      })
    }
  }

  /* Only a row somebody added; a built-in is reset, never removed. The
     server deletes a binary install's files with it. */
  const remove = async (agent: AgentDef) => {
    const uses = usesByAgent.get(agent.id) ?? 0
    const ok = await confirm({
      title: `Remove ${agent.name}?`,
      description: `The agent row and any files its install unpacked are deleted. Threads on it can no longer be revived${
        uses ? `, and ${uses} ${uses === 1 ? "profile names" : "profiles name"} it` : ""
      }. The binary an npm or uv install put on the machine stays.`,
      confirmLabel: "Remove",
      destructive: true,
    })
    if (!ok) return
    try {
      await api(settings, `/api/agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" })
      dropAgentOptionsFor(agent.id)
      await invalidateProfile()
      toast.success(`${agent.name} removed`)
    } catch (err) {
      reportError(err, `Couldn't remove ${agent.name}`)
    }
  }

  /* The handlers read the latest of the page through one ref, so the table's
     memoised actions are rebuilt only when a reading changes. */
  const live = React.useRef({ install, navigate, setup, remove })
  React.useLayoutEffect(() => {
    live.current = { install, navigate, setup, remove }
  })

  const f = useTableFilter(agents, {
    text: (agent) => `${agent.name} ${agent.id} ${agent.command ?? ""}`,
    placeholder: "Search runtimes…",
    fields: [
      {
        id: "state",
        label: "Status",
        of: (agent) => {
          const s = byAgent.get(agent.id)
          return !s ? undefined : s.installed && !s.error ? "Installed" : s.installed ? "Not responding" : "Not installed"
        },
      },
    ],
  })

  const pending = loading || checking
  const columns = React.useMemo<ColumnDef<AgentDef, unknown>[]>(
    () => [
      {
        id: "agent",
        header: "Agent",
        meta: { title: true, className: "min-w-56" },
        cell: ({ row }) => {
          const command = commandLine(row.original)
          return (
            <TitleCell
              title={row.original.name}
              subtitle={
                <span className="font-mono text-xs" title={command}>
                  {command}
                </span>
              }
            />
          )
        },
      },
      {
        id: "version",
        header: "Version",
        meta: { className: "hidden @panel-md:table-cell w-32" },
        cell: ({ row }) => {
          const s = byAgent.get(row.original.id)
          return s?.installed && !s.error ? (
            <span className="font-mono">{s.agent?.version ? `v${s.agent.version}` : "unknown"}</span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )
        },
      },
      {
        id: "profiles",
        header: "Profiles",
        meta: { className: "hidden @panel-lg:table-cell w-24" },
        cell: ({ row }) => (
          <span className="text-muted-foreground tabular-nums">{usesByAgent.get(row.original.id) ?? 0}</span>
        ),
      },
      {
        id: "status",
        header: "Status",
        meta: { align: "end", className: "w-px whitespace-nowrap" },
        cell: ({ row }) => (
          <div className="flex flex-wrap justify-end gap-1">
            <StatusBadges
              status={byAgent.get(row.original.id)}
              pending={pending}
              busy={installing.has(row.original.id) || setup.busy(row.original.id) !== null}
            />
          </div>
        ),
      },
    ],
    [byAgent, usesByAgent, pending, installing, setup],
  )

  const actions = React.useMemo<TableAction<AgentDef>[]>(
    () => [
      {
        id: "install",
        label: "Install",
        icon: <DownloadIcon />,
        tone: "primary",
        hidden: (a) => {
          const s = byAgent.get(a.id)
          return !s || !s.install || s.installed
        },
        onClick: (a) => void live.current.install(a, false),
      },
      {
        id: "update",
        label: "Update",
        icon: <DownloadIcon />,
        tone: "primary",
        hidden: (a) => {
          const s = byAgent.get(a.id)
          return !s || !s.install || !outdated(s)
        },
        onClick: (a) => void live.current.install(a, true),
      },
      /* The agent's own first way in; several are drawn by name in the
         wizard, and every one is reachable from there too. */
      {
        id: "login",
        label: "Log in",
        icon: <LogInIcon />,
        tone: "primary",
        hidden: (a) => {
          const s = byAgent.get(a.id)
          return !s?.installed || !!s.error || s.authenticated === true || !s.login?.length
        },
        onClick: (a) => {
          const method = byAgent.get(a.id)?.login?.[0]
          if (method) void live.current.setup.login(a, method)
        },
      },
      { id: "edit", label: "Edit", icon: <PencilIcon />, onClick: (a) => void live.current.navigate(settingsFormPath("agents", a.id)) },
      {
        id: "remove",
        label: "Remove",
        icon: <Trash2Icon />,
        tone: "danger",
        hidden: (a) => a.builtIn !== false,
        onClick: (a) => void live.current.remove(a),
      },
    ],
    [byAgent],
  )

  const expand = React.useMemo<DataTableExpand<AgentDef>>(
    () => ({
      render: (agent) => (
        <AgentDetail agent={agent} status={byAgent.get(agent.id)} uses={usesByAgent.get(agent.id) ?? 0} />
      ),
    }),
    [byAgent, usesByAgent],
  )

  const mobile = React.useMemo<DataTableMobile<AgentDef>>(
    () => ({
      renderRow: (agent) => {
        const status = byAgent.get(agent.id)
        return (
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted">
              <AgentIcon agentId={agent.id} className="size-5" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="truncate text-sm font-medium">{agent.name}</div>
              <div className="truncate font-mono text-xs text-muted-foreground">{commandLine(agent)}</div>
              <div className="flex flex-wrap gap-1">
                <StatusBadges status={status} pending={pending} busy={installing.has(agent.id) || setup.busy(agent.id) !== null} showVersion />
              </div>
              {status && (!status.installed || status.error) && (
                <div className="text-xs text-muted-foreground">
                  <StatusLine status={status} />
                </div>
              )}
            </div>
          </div>
        )
      },
    }),
    [byAgent, pending, installing, setup],
  )

  /* The strip's numbers are the measured ones; until the first answer they are
     dashes rather than zeroes, which would read as "nothing installed". */
  const readings = status?.agents ?? []
  const ready = readings.filter((s) => s.installed && !s.error).length
  const broken = readings.filter((s) => !s.installed || s.error).length
  const updates = readings.filter(outdated).length
  const dash = (n: number) => (status ? String(n) : "—")

  return (
    <>
      <PageHeader
        meta={meta}
        facts={
          status ? (
            <span>
              Harness speaks ACP protocol v{status.acp.protocolVersion} through SDK{" "}
              <span className="font-mono">{status.acp.sdkVersion}</span>
              {" · "}checked {new Date(Math.max(...status.agents.map((s) => s.checkedAt), 0)).toLocaleTimeString()}
            </span>
          ) : loading ? (
            <span>Checking which agents are installed…</span>
          ) : null
        }
        action={
          <>
            <Button
              variant="outline"
              title="Forget every agent's probed models, modes and options; each is asked again on next use"
              onClick={() => void clearOptions()}
            >
              <EraserIcon data-icon="inline-start" />
              Clear cached options
            </Button>
            <Button variant="outline" loading={checking} onClick={() => void recheck()}>
              <RefreshCwIcon data-icon="inline-start" />
              Check again
            </Button>
            {canBrowse && (
              <Button onClick={() => void navigate(settingsFormPath("agents", "browse"))}>
                <StoreIcon data-icon="inline-start" />
                Browse
              </Button>
            )}
          </>
        }
      />
      <StatStrip
        stats={[
          { label: "Registered", value: String(agents.length) },
          { label: "Ready", value: dash(ready), tone: "ok" },
          { label: "Needs attention", value: dash(broken), tone: broken > 0 ? "bad" : "default" },
          { label: "Updates", value: dash(updates) },
        ]}
      />
      {error && (
        <Section>
          <ErrorNote error={inlineFromQuery(error, "Couldn't check the agents")} />
        </Section>
      )}
      {/* A login waiting on the person — a link and a code — is drawn where it
          can be read, whichever row started it. */}
      {agents.some((a) => setup.deviceCode(a.id)) && (
        <Section>
          <div className="space-y-2">
            {agents
              .filter((a) => setup.deviceCode(a.id))
              .map((a) => (
                <AgentSetupRow key={a.id} agent={a} status={byAgent.get(a.id)} setup={setup} />
              ))}
          </div>
        </Section>
      )}
      {agents.length === 0 && !loading ? (
        <Empty size="lg" icon={Cpu}>
          The server has no agents registered.
        </Empty>
      ) : (
        <Section>
        <DataTable
          columns={columns}
          data={f.rows}
          getRowId={(a) => a.id}
          isLoading={agents.length === 0 && loading}
          pageSize={50}
          mark={(a) => <AgentIcon agentId={a.id} className="size-5" />}
          actions={actions}
          expand={expand}
          mobile={mobile}
          emptyIcon={<Cpu />}
          emptyMessage={f.narrowed ? undefined : "No runtimes."}
          filtering={f.filtering}
        />
        </Section>
      )}
    </>
  )
}

const commandLine = (agent: AgentDef) =>
  agent.command ? [agent.command, ...(agent.args ?? [])].join(" ") : "—"

/* ── One agent's reading, in badges ──
   Installed: one calm badge, the protocol it answered with and, when npm
   knows a newer one, what is available. Not installed: one red badge, and
   the detail says what is missing and how to get it. Present but silent:
   the handshake's own error, in the badge's title and in the detail. The
   version is its own column on a wide panel; `showVersion` puts it back in
   the badges where there is no column (the phone). */
function StatusBadges({
  status,
  pending,
  busy,
  showVersion = false,
}: {
  status: AgentStatus | undefined
  pending: boolean
  busy: boolean
  showVersion?: boolean
}) {
  /* The agent's own `auth/status` answer, where the server reads it. Drawn
     beside the measured badge and never compared against a version. */
  const authStatus = useFeature("agentAuthStatus")
  if (busy) return <StatusBadge tone="info">Running…</StatusBadge>
  if (!status) {
    return pending ? <StatusBadge>Checking…</StatusBadge> : null
  }
  if (!status.installed) return <StatusBadge tone="bad">Not installed</StatusBadge>
  if (status.error) {
    return (
      <span title={status.error}>
        <StatusBadge tone="bad">Not answering</StatusBadge>
      </span>
    )
  }
  const agentName = status.agent?.name ?? undefined
  return (
    <>
      <span title={agentName}>
        {showVersion ? (
          <StatusBadge dot={false}>{status.agent?.version ? `v${status.agent.version}` : "version unknown"}</StatusBadge>
        ) : (
          <StatusBadge tone="ok">Installed</StatusBadge>
        )}
      </span>
      {authStatus && status.auth ? (
        <AuthBadge auth={status.auth} />
      ) : (
        status.authenticated === false && <StatusBadge tone="warn">Not logged in</StatusBadge>
      )}
      {outdated(status) && <StatusBadge tone="info" dot={false}>v{status.latest} available</StatusBadge>}
      {status.protocolVersion !== null && <StatusBadge dot={false}>ACP v{status.protocolVersion}</StatusBadge>}
    </>
  )
}

/* ACP's `AuthState` as a badge: what the agent itself says about its login,
   beside the measured one. `not_required` can start sessions, so it is not a
   warning; `unknown` is the schema's "something newer than this client reads"
   and is said as such rather than as logged out. The accounts ride the title
   — display fields the schema says are never an identifier. */
const AUTH_BADGE: Record<AgentAuthReading["state"], { tone: "ok" | "warn" | "neutral"; label: string }> = {
  authenticated: { tone: "ok", label: "Logged in" },
  unauthenticated: { tone: "warn", label: "Not logged in" },
  not_required: { tone: "neutral", label: "No login needed" },
  unknown: { tone: "neutral", label: "Login state unknown" },
}

/** One account, in words: its label, then whoever it names. */
function accountLine(account: AgentAuthReading["accounts"][number]): string {
  const who = [account.name, account.email, account.organization].filter(Boolean).join(", ")
  return `${account.label}${who ? ` — ${who}` : ""}${account.active ? " (active)" : ""}`
}

function AuthBadge({ auth }: { auth: AgentAuthReading }) {
  const { tone, label } = AUTH_BADGE[auth.state]
  const accounts = auth.accounts.map(accountLine)
  const title = ["The agent's own answer to ACP auth/status", ...accounts].join("\n")
  return (
    <span title={title}>
      <StatusBadge tone={tone}>{label}</StatusBadge>
    </span>
  )
}

/* "Newer exists" is a *difference*, not a comparison: the published version is
   npm's `latest` tag, which is by definition the one to be on, so anything
   else — behind, a prerelease, a local build — is worth saying. Ordering two
   version strings would be a semver parser we would then have to be right
   about. A `latest` of null is "not askable" and says nothing. */
const outdated = (status: AgentStatus) =>
  status.installed && !!status.latest && !!status.agent?.version && status.latest !== status.agent.version

/* The install command with a copy button — the command is the server's to
   run, not the browser's, so it is offered as text here and run only by the
   row's Install action. */
function InstallLine({ install }: { install: string }) {
  const copy = (text: string) => {
    writeClipboard(text)
      .then(() => toast.success("Install command copied"))
      .catch((err) => reportError(err, "Couldn't copy the command"))
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono break-all text-foreground">{install}</code>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="pointer-coarse:size-11"
        title="Copy the install command"
        aria-label="Copy the install command"
        onClick={() => copy(install)}
      >
        <CopyIcon className="size-3.5" />
      </Button>
    </div>
  )
}

/* What went wrong, if anything: nothing for a healthy agent beyond where it
   was found; for a missing one, what was not found and the install line. */
function StatusLine({ status }: { status: AgentStatus }) {
  if (status.installed && !status.error) {
    return status.path ? <div className="mt-0.5 truncate font-mono text-muted-foreground">{status.path}</div> : null
  }
  return (
    <div className="mt-1 space-y-1">
      {!status.installed && (
        <div className="text-destructive">
          <span className="font-mono">{status.missing}</span> was not found on the server.
        </div>
      )}
      {status.error && <div className="text-destructive">{status.error}</div>}
      {!status.installed && status.install && <InstallLine install={status.install} />}
    </div>
  )
}

/* The row's opened detail (desktop): who it is, where the binary was found,
   what was wrong with it, and the line that installs it. */
function AgentDetail({
  agent,
  status,
  uses,
}: {
  agent: AgentDef
  status: AgentStatus | undefined
  uses: number
}) {
  const authStatus = useFeature("agentAuthStatus")
  return (
    <div className="grid gap-x-8 gap-y-3 py-1 text-sm @panel-md:grid-cols-[auto_minmax(0,1fr)]">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
        <dt className="text-muted-foreground">ID</dt>
        <dd className="truncate font-mono">{agent.id}</dd>
        <dt className="text-muted-foreground">Profiles</dt>
        <dd>{uses}</dd>
        {status?.installed && status.path && (
          <>
            <dt className="text-muted-foreground">Found at</dt>
            <dd className="truncate font-mono" title={status.path}>
              {status.path}
            </dd>
          </>
        )}
        {authStatus && status?.auth && status.auth.accounts.length > 0 && (
          <>
            <dt className="text-muted-foreground">{status.auth.accounts.length === 1 ? "Account" : "Accounts"}</dt>
            <dd className="min-w-0 space-y-0.5">
              {status.auth.accounts.map((account, i) => (
                <div key={i} className="truncate" title={accountLine(account)}>
                  {accountLine(account)}
                </div>
              ))}
            </dd>
          </>
        )}
      </dl>
      <div className="min-w-0 space-y-1.5">
        {status && (!status.installed || status.error) && <StatusLine status={status} />}
        {status?.install && (status.installed || status.error) && (
          <div className="space-y-1">
            <div className="text-muted-foreground">Install command</div>
            <InstallLine install={status.install} />
          </div>
        )}
        {!status && <span className="text-muted-foreground">No reading yet.</span>}
      </div>
    </div>
  )
}

/* ── Settings › Agents › Browse ──
   The ACP Agent Registry, through the server's proxy (`acp-registry.ts`). A
   row says what this server would install — a binary for its own OS and arch,
   an npm package or a uv one — and Add sends only the entry's id: the server
   re-reads the entry and builds the command and install line itself, then
   runs the install. A row already registered under the same id says so. */
export function AgentBrowsePage() {
  const { settings } = useSettingsPage()
  const navigate = useNavigate()
  const meta = sectionMeta("agents")
  const agents = useAgents()
  const { refresh } = useAgentsStatus()
  const invalidateProfile = useInvalidateProfileCatalog()
  const [page, setPage] = React.useState<AcpRegistryPage | null>(null)
  const [error, setError] = React.useState<InlineError | null>(null)
  const [query, setQuery] = React.useState("")
  const [adding, setAdding] = React.useState<ReadonlySet<string>>(() => new Set())

  React.useEffect(() => {
    const abort = new AbortController()
    api<AcpRegistryPage>(settings, "/api/acp-registry", { signal: abort.signal })
      .then(setPage)
      .catch((err) => {
        if (abort.signal.aborted) return
        setError(captureError(err, "Couldn't read the ACP registry"))
        setPage({ version: "", platform: null, entries: [] })
      })
    return () => abort.abort()
  }, [settings])

  const have = React.useMemo(() => new Set(agents.map((a) => a.id)), [agents])

  const add = React.useCallback(
    async (entry: AcpRegistryEntry) => {
      setAdding((s) => new Set(s).add(entry.id))
      try {
        const result = await api<{ agent: AgentDef; install: { ok: boolean; output: string } | null }>(
          settings,
          "/api/agents",
          { method: "POST", body: JSON.stringify({ registryId: entry.id, install: true }) },
        )
        await invalidateProfile()
        await refresh().catch(() => undefined)
        if (result.install && !result.install.ok) {
          toast.error(`${entry.name} added, but the install failed`, {
            description: result.install.output.slice(-400) || "Use Install on its row to try again.",
          })
        } else {
          toast.success(`${entry.name} added`, {
            description: entry.needs.length
              ? `Set ${entry.needs.join(", ")} in its environment before using it.`
              : "Add it to a profile to start threads on it.",
          })
        }
      } catch (err) {
        reportError(err, `Couldn't add ${entry.name}`)
      } finally {
        setAdding((s) => {
          const next = new Set(s)
          next.delete(entry.id)
          return next
        })
      }
    },
    [settings, invalidateProfile, refresh],
  )

  const rows = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    const all = page?.entries ?? []
    return q ? all.filter((e) => `${e.name} ${e.id} ${e.description}`.toLowerCase().includes(q)) : all
  }, [page, query])
  const f = useTableFilter(rows, {
    text: (e) => `${e.name} ${e.id}`,
    fields: [
      { id: "via", label: "Installs as", of: (e) => e.via ?? "unavailable" },
      { id: "added", label: "Status", of: (e) => (have.has(e.id) ? "Added" : "Not added") },
    ],
  })

  const live = React.useRef({ add })
  React.useLayoutEffect(() => {
    live.current = { add }
  })

  const actionFor = React.useCallback(
    (entry: AcpRegistryEntry, wide: boolean) =>
      have.has(entry.id) ? (
        <Badge variant="secondary">
          <CheckIcon data-icon="inline-start" /> Added
        </Badge>
      ) : entry.via ? (
        <Button
          type="button"
          variant="outline"
          size={wide ? "sm" : "default"}
          className={wide ? "pointer-coarse:h-11" : "grow pointer-coarse:h-11"}
          loading={adding.has(entry.id)}
          aria-label={`Add ${entry.name}`}
          onClick={() => void live.current.add(entry)}
        >
          <DownloadIcon data-icon="inline-start" /> Add
        </Button>
      ) : (
        <span className="text-xs text-muted-foreground" title={entry.unsupported ?? undefined}>
          Not available here
        </span>
      ),
    [have, adding],
  )

  const columns = React.useMemo<ColumnDef<AcpRegistryEntry, unknown>[]>(
    () => [
      {
        id: "agent",
        header: "Agent",
        meta: { title: true, className: "min-w-48" },
        cell: ({ row }) => (
          <TitleCell
            title={row.original.name}
            subtitle={<span className="font-mono text-xs">{row.original.id}</span>}
          />
        ),
      },
      {
        id: "about",
        header: "About",
        meta: { className: "hidden @panel-md:table-cell max-w-80 min-w-48" },
        cell: ({ row }) => (
          <span className="line-clamp-2 text-sm whitespace-normal text-muted-foreground">{row.original.description}</span>
        ),
      },
      {
        id: "via",
        header: "Installs as",
        cell: ({ row }) => <RegistryVia entry={row.original} />,
      },
      {
        id: "add",
        header: "",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="flex items-center justify-end gap-2">
            <SourceLink entry={row.original} />
            {actionFor(row.original, true)}
          </span>
        ),
      },
    ],
    [actionFor],
  )

  const renderRow = React.useCallback(
    (entry: AcpRegistryEntry) => (
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex min-w-0 items-center gap-3">
          <RegistryAgentMark entry={entry} className="size-10" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium">{entry.name}</div>
            <div className="truncate font-mono text-xs text-muted-foreground">{entry.id}</div>
          </div>
        </div>
        <p className="line-clamp-3 text-sm text-muted-foreground">{entry.description}</p>
        <RegistryVia entry={entry} />
        <div className="flex items-center gap-2">
          {actionFor(entry, false)}
          <SourceLink entry={entry} />
        </div>
      </div>
    ),
    [actionFor],
  )

  return (
    <>
      <FormPageHeader
        title="Browse ACP agents"
        description={`Agents listed in the ACP Agent Registry. Adding one registers it and installs it on the server${
          page?.platform ? ` (${page.platform})` : ""
        }; log in or add it to a profile afterwards.`}
        onBack={() => void navigate(settingsPath(meta.id))}
      />
      <PageForm onSubmit={(e) => e.preventDefault()}>
        <FormSection id="search" label="Search" hint="Binaries unpack under the server's data directory; npm and uv packages install globally.">
          <InputGroup className="h-9 pointer-coarse:h-11">
            <InputGroupAddon>
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="gemini, goose, cursor…"
              aria-label="Search the ACP registry"
              autoFocus
            />
          </InputGroup>
          <ErrorNote error={error} />
        </FormSection>
        <Section label="Agents" hint={page ? `${f.rows.length} of ${page.entries.length}` : undefined}>
          <DataTable
            columns={columns}
            data={f.rows}
            getRowId={(e) => e.id}
            isLoading={page === null}
            skeletonRows={6}
            mark={(e) => <RegistryAgentMark entry={e} className="size-5" />}
            mobile={{ renderRow }}
            pageSize={50}
            emptyIcon={<Cpu />}
            emptyMessage={query || f.narrowed ? undefined : "The registry answered with no agents."}
            filtering={{ ...f.filtering, search: undefined }}
          />
        </Section>
      </PageForm>
    </>
  )
}

function RegistryVia({ entry }: { entry: AcpRegistryEntry }) {
  if (!entry.via) {
    return (
      <span className="text-sm text-muted-foreground" title={entry.unsupported ?? undefined}>
        {entry.unsupported ?? "Unavailable"}
      </span>
    )
  }
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <Badge variant="outline" className="font-normal">
        {entry.via}
      </Badge>
      <span className="text-sm text-muted-foreground">{entry.version}</span>
      {entry.needs.length > 0 && (
        <span className="font-mono text-xs text-muted-foreground" title="Environment the entry leaves for you to fill in">
          needs {entry.needs.join(", ")}
        </span>
      )}
    </span>
  )
}

function SourceLink({ entry }: { entry: AcpRegistryEntry }) {
  const href = entry.repositoryUrl ?? entry.websiteUrl
  if (!href) return null
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      title="Open the source"
      aria-label={`Open ${entry.name} source`}
      className="text-muted-foreground hover:text-foreground"
    >
      <ExternalLinkIcon className="size-4" />
    </a>
  )
}

/** The registry's icons are monochrome `currentColor` SVGs, which an <img>
    paints black; a mask paints them in the text colour instead, so they read
    on a dark theme as the spec intends. */
function RegistryAgentMark({ entry, className }: { entry: AcpRegistryEntry; className?: string }) {
  if (!entry.icon) return <Cpu aria-hidden="true" className={cn("shrink-0 text-muted-foreground", className)} />
  const mask = `url("${entry.icon.replace(/"/g, "%22")}") center / contain no-repeat`
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block shrink-0 bg-foreground", className)}
      style={{ mask, WebkitMask: mask }}
    />
  )
}

export function AgentFormPage() {
  const { entryId } = useParams()
  const navigate = useNavigate()
  const agents = useAgents()
  const agent = agents.find((a) => a.id === entryId)
  if (!agent) return <Navigate to={settingsPath("agents")} replace />
  return <AgentForm agent={agent} onClose={() => void navigate(settingsPath("agents"))} />
}

function AgentForm({ agent, onClose }: { agent: AgentDef; onClose: () => void }) {
  const { settings } = useSettingsPage()
  const invalidateProfile = useInvalidateProfileCatalog()
  const [form, setForm] = React.useState({
    name: agent.name,
    command: agent.command ?? "",
    args: (agent.args ?? []).join("\n"),
    install: agent.install ?? "",
    icon: agent.icon ?? "",
  })
  /* The env is its own state, as the record it is on the wire: the editor splits
     it three ways and hands back the merged whole, and round-tripping it through
     a `NAME=value` string on every keystroke is exactly the format this replaced.
     `envProblem` is the editor's own verdict on the rows (a bad name, a
     duplicate) — the save is refused on it rather than sending a row the server
     would silently prune. */
  const [env, setEnv] = React.useState<Record<string, string>>(() => ({ ...(agent.env ?? {}) }))
  const [envProblem, setEnvProblem] = React.useState(false)
  /* What this runtime ships, so the editor can tell the profile's wiring from a
     person's keys. An agent somebody added has no baseline, and then every key is
     theirs — which is the honest reading, not a special case. */
  const seededEnv = agent.seededEnv ?? {}
  /* The switches, in their own state: they are not text and must not round-trip
     through the env box. A switch with no stored value is the runtime's
     `fallback`, which is what an untouched one means — so the map holds only
     what somebody changed, and Save sends exactly that. */
  const switches = agent.behavior?.switches ?? []
  const [values, setValues] = React.useState<Record<string, boolean>>(() => ({ ...(agent.behavior?.values ?? {}) }))
  const isOn = (entry: (typeof switches)[number]) => values[entry.key] ?? entry.fallback
  const setSwitch = (key: string, on: boolean) => setValues((v) => ({ ...v, [key]: on }))
  const { busy, error, run } = useAsyncAction()
  const confirm = useConfirm()
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }))
  /* The jump bar: at most four stops, because the app's one segmented control
     stops being readable past about five. Defaults is deliberately not one of
     them — it is a single button at the foot of the page, not a place anybody
     navigates to twice — while the three below are where the editing happens. */
  const formSections = React.useMemo(
    () =>
      [
        { id: "launch", label: "Launch" },
        { id: "environment", label: "Environment" },
        ...(switches.length > 0 ? [{ id: "behavior", label: "Behaviour" }] : []),
        { id: "appearance", label: "Install and icon" },
      ],
    [switches.length],
  )

  /* Both writes end the same way: the server's probe cache is evicted for this
     agent on its side, and the device-local option store on ours — the answers
     in it were a function of the env that just changed. */
  const applied = async (updated: AgentDef, message: string) => {
    dropAgentOptionsFor(agent.id)
    await invalidateProfile()
    toast.success(message, { description: updated.name })
    onClose()
  }

  const save = (e: React.FormEvent) => {
    e.preventDefault()
    /* Refused, not truncated: `recordFromRows` would drop a malformed name and
       the save would say "saved" about a variable that no longer exists. */
    if (envProblem) {
      toast.error("Fix the environment first", {
        description: "A variable name or a duplicate has to be corrected before this can be saved.",
      })
      return
    }
    void run("Couldn't save the agent", async () => {
      const updated = await api<AgentDef>(settings, `/api/agents/${agent.id}`, {
        method: "PUT",
        body: JSON.stringify({
          name: form.name,
          command: form.command,
          args: lines(form.args),
          env,
          /* Empty means "none", not "leave it": both are cleared on the row
             the same way, and a blank field that quietly kept the old value is
             how an edit stops being an edit. */
          install: form.install.trim() || null,
          icon: form.icon.trim() || null,
          /* Only the values: what the switches *are* is the seed's, and a form
             that could rename them would be redefining the runtime. */
          behaviorValues: values,
        }),
      })
      await applied(updated, "Agent saved")
    })
  }

  /* Reset throws away whatever the user put in the form, and there is no
     undo — the row is the only copy. Every other irreversible write in the app
     asks first, and this one asks harder than most, because the button sits in
     the same footer as Save and the two are one slip apart. */
  const reset = async () => {
    const ok = await confirm({
      title: `Reset ${agent.name} to its default?`,
      description:
        "The command, arguments, environment, behaviour switches, install line and icon this agent ships with come back, and whatever you have set here is lost. Threads already running keep the process they have.",
      confirmLabel: "Reset",
      destructive: true,
    })
    if (!ok) return
    await run("Couldn't restore the agent", async () => {
      const restored = await api<AgentDef>(settings, `/api/agents/${agent.id}/reset`, { method: "POST" })
      await applied(restored, "Agent restored to its default")
    })
  }

  return (
    <>
      <FormPageHeader
        title={`Edit ${agent.name}`}
        description={`How the server launches ${agent.id}. Threads already running keep the process they have; the change applies the next time one spawns.`}
        onBack={onClose}
      />
      <PageForm onSubmit={save}>
        <FormShell sections={formSections}>
        <FormSection id="launch" label="Launch" hint="The command the server spawns.">
          <Field label="Name" hint="What the pickers call it.">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} required />
          </Field>
          <Field label="Command" hint="A binary on PATH, or an absolute path.">
            <Input
              value={form.command}
              onChange={(e) => set({ command: e.target.value })}
              className="font-mono"
              required
            />
          </Field>
          <Field label="Arguments" hint="One per line. {placeholders} are filled at spawn.">
            <Textarea
              value={form.args}
              onChange={(e) => set({ args: e.target.value })}
              rows={2}
              className="font-mono"
            />
          </Field>
        </FormSection>
        {/* Its own section, because it is now three kinds of thing rather than
            one box of text (see `agent-env.tsx`). The seeded env is what lets
            the editor tell a key the profile drives from one a person typed. */}
        <FormSection
          id="environment"
          label="Environment"
          hint="What the process is given at spawn. Applied at spawn — a thread already running keeps the process it has."
        >
          <AgentEnvEditor
            env={env}
            seeded={seededEnv}
            onChange={(next, problems) => {
              setEnv(next)
              setEnvProblem(problems.any)
            }}
          />
        </FormSection>
        {/* Descriptive, not protocol — which is why these two are editable
            at all and the declarative fields beside them are not. An agent
            somebody added has no seed to inherit either from: without them a
            row measured as missing showed no way to fix it, and every
            non-built-in wore the same neutral glyph. */}
        {/* Before the descriptive half, and after the environment: these are
            what the runtime *does*, where the fields above are how it is
            launched. */}
        {switches.length > 0 && (
          <FormSection
            id="behavior"
            label="Behaviour"
            hint="What this agent does, rather than how it is launched. Applied at spawn — a thread already running keeps the process it has."
          >
            <Group>
              {switches.map((entry) => (
                <Row key={entry.key} title={entry.label} subtitle={entry.description}>
                  <Switch
                    checked={isOn(entry)}
                    onCheckedChange={(next) => setSwitch(entry.key, next)}
                    aria-label={entry.label}
                  />
                </Row>
              ))}
            </Group>
          </FormSection>
        )}
        <FormSection id="appearance" label="Install and icon" hint="Descriptive only; the protocol never reads them.">
          <Field label="Install command" hint="Shown when the binary is not on the server's PATH.">
            <Input
              value={form.install}
              onChange={(e) => set({ install: e.target.value })}
              className="font-mono"
              placeholder="npm install -g …"
            />
          </Field>
          <Field label="Icon" hint="An image URL or data: URI. app = the harness's own mark.">
            <Input
              value={form.icon}
              onChange={(e) => set({ icon: e.target.value })}
              className="font-mono"
              placeholder="https://… or data:image/png;base64,…"
            />
          </Field>
        </FormSection>
        {agent.builtIn && (
          <FormSection id="reset" label="Defaults" hint="Put this agent back the way it ships.">
            <Button
              type="button"
              variant="outline"
              className="pointer-coarse:h-11"
              disabled={busy}
              onClick={() => void reset()}
            >
              <RotateCcwIcon data-icon="inline-start" /> Reset to default
            </Button>
          </FormSection>
        )}
        </FormShell>
        <FormActions busy={busy} onCancel={onClose} error={error} />
      </PageForm>
    </>
  )
}
