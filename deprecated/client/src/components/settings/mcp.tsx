import * as React from "react"
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { MARKDOWN_COMPONENTS } from "@/components/prose"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Textarea } from "@/components/ui/textarea"
import {
  api,
  authSummary,
  mcpNeedsAuth,
  mcpSubtitle,
  type McpAuthProbe,
  type McpCheckResult,
  type McpServerBuiltin,
  type McpServerDef,
  type RegistryEntry,
  type RegistryDetail,
  type RegistryPage,
  type RegistrySource,
  type ServerSettings,
} from "@/lib/settings"
import { Button } from "@/components/ui/busy-button"
import { toast } from "@/lib/toast"
import {
  BadgeCheckIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  FlameIcon,
  DownloadIcon,
  GlobeIcon,
  KeyRoundIcon,
  SearchIcon,
  PencilIcon,
  Trash2Icon,
  PlugZapIcon,
  PlusIcon,
  PlugIcon,
  SearchCheckIcon,
  StoreIcon,
  TerminalIcon,
  UnplugIcon,
  WrenchIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { EntityIcon, McpIcon, mcpHue, mcpHueStyle } from "@/components/entity-icon"
import { ImageIcon } from "lucide-react"
import { ErrorNote } from "@/components/error-note"
import { Empty } from "@/components/empty"
import { PickerSkeleton, SkeletonText } from "@/components/ui/skeletons"
import { Skeleton } from "@/components/ui/skeleton"
import { useConfirm } from "@/components/confirm-dialog"
import { Panel, PanelContent, PanelItem, PanelTrigger } from "@/components/ui/panel"
import { DataTable, TitleCell, type TableAction } from "@/components/ui/data-table"
import type { ColumnDef } from "@/lib/table"
import { useCatalogState, useInvalidateCatalog, useMcpServers } from "@/lib/queries/catalog"
import { mcpCatalogKey } from "@/lib/queries/keys"
import { useFeature } from "@/lib/queries/surfaces"
import { useBrowserStatus } from "@/lib/queries/browser"
import { Notice } from "@/components/notice"
import { useQueries, useQueryClient, type UseQueryResult } from "@tanstack/react-query"
import { cn } from "@/lib/utils"
import { useTableFilter } from "@/lib/use-table-filter"
import {
  FIELD_GRID,
  Field,
  FormActions,
  FormPageHeader,
  FormSection,
  FormShell,
  Group,
  INSET,
  LogoUpload,
  PageForm,
  PageHeader,
  Row,
  Section,
  Segmented,
  ROWS_CARD,
  StatusBadge,
  type StatusTone,
  Toolbar,
  lines,
} from "./primitives"
import { KeyValueRows } from "./key-value-rows"
import { ENV_KEY, recordFromRows, rowsFromRecord, type KeyValueRow } from "@/lib/key-value-rows"
import { sectionMeta } from "./sections"
import { useSettingsPage } from "./layout"
import { LibraryImportPage, saveLibraryEntry } from "./library"
import { captureError, inlineFromQuery, reportError, type InlineError } from "@/lib/errors"
import { useAsyncAction } from "@/hooks/use-async-action"
import { mcpDetailPath, settingsFormPath, settingsPath } from "@/lib/router"

type BuiltinKind = McpServerBuiltin["builtin"]

/* `hint` is the sentence the Add menu needs to make a choice; `detail` is the
   phrase the list needs to identify a row already there. */
const BUILTINS: {
  kind: BuiltinKind
  label: string
  hint: string
  detail: string
}[] = [
  { kind: "web-search", label: "Web search", detail: "web search + fetch", hint: "The harness's web search + fetch tools, on the backends set in Settings › Web search" },
  { kind: "knowledge", label: "Knowledge base", detail: "per-project knowledge base", hint: "A per-project knowledge base the agent can read and write" },
  { kind: "agents", label: "Agents", detail: "agents and workflows", hint: "Let the agent hand work to another worker: a subagent on its own model, another profile and agent pair (Codex, Claude Code, Daedalus), or a multi-step workflow — each drawn as a subagent in the calling thread" },
  { kind: "harness", label: "Harness", detail: "manage the harness", hint: "Let the agent manage the harness itself — read and write tasks on the board, list projects, and add profiles" },
  { kind: "plan", label: "Plan", detail: "plan and todos on the task board", hint: "Let the agent keep its plan and todos on a task of the board, where you can follow them and a restarted thread picks them up — plan_get, plan_set, plan_step and plan_note. Replaces the runtime's own todo list where it can be switched off; the Daedalus agent always has it" },
  { kind: "inbox", label: "Inbox", detail: "posts while it works", hint: "Let the agent tell you things without ending its turn: decisions, findings, milestones, blockers and answers. The full feed stays with the thread; answers and blockers also reach your inbox" },
  { kind: "browser", label: "Browser", detail: "drive the project browser", hint: "Let the agent drive the project's browser, the one in the Browser panel, with Chrome DevTools — snapshots, real clicks and typing, screenshots, console and network, traces and Lighthouse. Needs Chrome and chrome-devtools-mcp 1.14+ on the server" },
]

const builtinOf = (kind: BuiltinKind) => BUILTINS.find((b) => b.kind === kind)

/* ── The page ──
   A compact list of servers, one line each, grouped by what the reader has to do about them. The
   question this page answers is "which of these is working, and what does a
   thread that links it get?", so a server that needs a hand (OAuth nobody
   connected, a check that failed) is lifted out of the list into its own group
   at the top, with the fix shown under its row unopened; the rest are split
   into the reader's own servers and the harness's built-ins, because those
   differ in what can be done to them (a built-in has nothing to edit).

   A row is one line - mark, name over endpoint, what it offers, status - and
   is itself the disclosure for its facts and counts. Narrow, the offers and
   transport drop out, the status becomes its dot, and Check folds into the
   row's menu, so a phone keeps one line per server.
   The listing each row draws is the server's own stored one (`mcp_catalog`);
   nothing here connects until Check says so. */

type Health = "connected" | "auth" | "error" | "idle"

/** One server with the stored reading its card is drawn from. */
interface ServerRow {
  server: McpServerDef
  health: Health
  /** The status in words. */
  text: string
  data: McpCheckResult | undefined
  /** The message of a read that failed. */
  readError: string | undefined
  fetching: boolean
}

/** A built-in whose server is a *thread's* own is never connectable from here,
    so its card says so instead of reading a connection it cannot make. */
const isThreadScoped = (server: McpServerDef) => server.type === "builtin" && !!server.threadScoped

/** One server's health, from the stored listing. OAuth that nobody has
    connected outranks the listing: the server will have answered 401, and
    "Offline" would send the reader to debug a thing that needs a Connect. */
function healthOf(server: McpServerDef, data: McpCheckResult | undefined, error: unknown): { health: Health; text: string } {
  if (isThreadScoped(server)) return { health: "idle", text: "Per thread" }
  if (mcpNeedsAuth(server)) return { health: "auth", text: "Needs authorization" }
  if (!!error || (!!data && !data.ok && !data.deferred)) return { health: "error", text: "Offline" }
  if (data?.deferred) return { health: "idle", text: "Not connected" }
  if (data?.ok) return { health: "connected", text: "Connected" }
  return { health: "idle", text: "Reading…" }
}

const TONE: Record<Health, StatusTone> = {
  connected: "ok",
  auth: "warn",
  error: "bad",
  idle: "neutral",
}

const needsAttention = (row: ServerRow) => row.health === "auth" || row.health === "error"

const FILTERS: { id: "all" | Exclude<Health, "idle">; label: string }[] = [
  { id: "all", label: "All" },
  { id: "connected", label: "Connected" },
  { id: "auth", label: "Needs auth" },
  { id: "error", label: "Error" },
]
type StatusFilter = (typeof FILTERS)[number]["id"]

/** What a server is, in one line a reader can scan: its URL, its command, or
    what the built-in is for. */
function endpointOf(server: McpServerDef): string {
  if (server.type === "http") return server.url
  if (server.type === "stdio") return [server.command, ...server.args].join(" ")
  return builtinOf(server.builtin)?.hint ?? ""
}

const transportOf = (server: McpServerDef) =>
  server.type === "builtin" ? "Built-in" : server.type === "http" ? "HTTP" : "stdio"

/** The read each card makes, taken out of the query objects so the combined
    answer is plain data (structurally shared, stable between unrelated
    renders). */
const readListings = (results: UseQueryResult<McpCheckResult, Error>[]) =>
  results.map((r) => ({ data: r.data, error: r.error?.message, fetching: r.isFetching }))


export function McpPage() {
  const { settings } = useSettingsPage()
  const navigate = useNavigate()
  const invalidate = useInvalidateCatalog()
  const confirm = useConfirm()
  const qc = useQueryClient()
  const meta = sectionMeta("mcp")
  const mcpServers = useMcpServers()
  const catalog = useCatalogState("mcp-servers")

  /* The harness's own servers, added from one menu rather than typed in:
     there is nothing to type — the row is a handle, and the command, env and
     credentials are synthesized at spawn. Idempotent server-side (fixed id),
     and an entry is hidden once present, since a second copy is the same row;
     the menu itself goes once all of them are. */
  const has = (kind: BuiltinKind) =>
    mcpServers.some((s) => s.type === "builtin" && s.builtin === kind)
  const inject = async (kind: BuiltinKind) => {
    try {
      await api(settings, `/api/mcp-servers/builtin/${kind}`, { method: "POST" })
      await invalidate("mcp-servers")
    } catch (err) {
      reportError(err, `Couldn't add the ${kind} server`)
    }
  }
  /* The browser and inbox rows are only offered by a server that serves them. */
  const browserMcp = useFeature("browserMcp")
  const threadInbox = useFeature("threadInbox")
  const missing = BUILTINS.filter(
    (b) => !has(b.kind) && (b.kind !== "browser" || browserMcp) && (b.kind !== "inbox" || threadInbox)
  )

  /* The same key and fetch `useMcpCatalog` makes, so a card's own read (the
     mark's) and this one are a single cache entry and a single request — the
     page needs every server's answer in one place, and a hook cannot be
     called in a loop. */
  const listings = useQueries({
    queries: mcpServers.map((s) => ({
      queryKey: mcpCatalogKey(settings, s.id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api<McpCheckResult>(settings, `/api/mcp-servers/${s.id}/catalog`, { signal }),
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      retry: false,
      enabled: !isThreadScoped(s),
    })),
    combine: readListings,
  })

  const rows = React.useMemo<ServerRow[]>(
    () =>
      mcpServers.map((server, i) => {
        const l = listings[i]
        return {
          server,
          ...healthOf(server, l?.data, l?.error),
          data: l?.data,
          readError: l?.error,
          fetching: !!l?.fetching,
        }
      }),
    [mcpServers, listings]
  )

  const [query, setQuery] = React.useState("")
  const [status, setStatus] = React.useState<StatusFilter>("all")
  const needle = query.trim().toLowerCase()
  const count = (id: StatusFilter) => (id === "all" ? rows.length : rows.filter((r) => r.health === id).length)
  const shown = rows.filter(
    (r) =>
      (status === "all" || r.health === status) &&
      (!needle || `${r.server.name} ${mcpSubtitle(r.server)} ${endpointOf(r.server)}`.toLowerCase().includes(needle))
  )
  const attention = shown.filter(needsAttention)
  const own = shown.filter((r) => !needsAttention(r) && r.server.type !== "builtin")
  const builtin = shown.filter((r) => !needsAttention(r) && r.server.type === "builtin")
  const clearFilters = () => {
    setQuery("")
    setStatus("all")
  }

  const [checking, setChecking] = React.useState<ReadonlySet<string>>(new Set())
  const check = (server: McpServerDef) => {
    setChecking((s) => new Set(s).add(server.id))
    /* The toast flavour, because Check stays on screen: it connects *now* —
       the one door that refuses the stored answer — and writes what comes back
       into the cache the card draws from. */
    api<McpCheckResult>(settings, `/api/mcp-servers/${server.id}/check`, { method: "POST" })
      .then((result) => qc.setQueryData(mcpCatalogKey(settings, server.id), result))
      .catch((err) => reportError(err, `Couldn't check ${server.name}`))
      .finally(() =>
        setChecking((s) => {
          const next = new Set(s)
          next.delete(server.id)
          return next
        })
      )
  }
  const remove = async (server: McpServerDef) => {
    if (
      !(await confirm({
        title: `Delete "${server.name}"?`,
        description: `The MCP server is removed from the library and unlinked from every profile and thread that used it. Threads already running keep it until they are restarted.`,
        destructive: true,
        confirmLabel: "Delete",
      }))
    )
      return
    try {
      await api(settings, `/api/mcp-servers/${server.id}`, { method: "DELETE" })
      await invalidate("mcp-servers")
    } catch (err) {
      reportError(err, "Couldn't delete the MCP server")
    }
  }
  const refresh = React.useCallback(() => invalidate("mcp-servers"), [invalidate])

  /* Browse sits beside Import for a reason: they are the same question asked of
     two places — what is already on this machine, and what the world has
     published. Neither writes a row without the form. */
  const newButton = (
    <Button onClick={() => void navigate(settingsFormPath(meta.id))}>
      <PlusIcon data-icon="inline-start" /> New MCP server
    </Button>
  )
  const browseButton = (
    <Button variant="outline" onClick={() => void navigate(settingsFormPath(meta.id, "browse"))}>
      <StoreIcon data-icon="inline-start" /> Browse
    </Button>
  )
  const importButton = (
    <Button variant="outline" onClick={() => void navigate(settingsFormPath(meta.id, "import"))}>
      <DownloadIcon data-icon="inline-start" /> Import
    </Button>
  )
  const builtins = missing.length > 0 && (
    <Panel>
      <PanelTrigger
        render={
          <Button variant="outline" title="Add one of the harness's own MCP servers">
            <PlusIcon data-icon="inline-start" /> Add built-in
            <ChevronDownIcon data-icon="inline-end" className="opacity-60" />
          </Button>
        }
      />
      <PanelContent align="end" className="w-64">
        {missing.map(({ kind, label, hint }) => (
          <PanelItem key={kind} onClick={() => void inject(kind)} title={hint}>
            <McpIcon server={{ id: `builtin:${kind}`, type: "builtin", builtin: kind, name: label }} className="size-4" /> {label}
          </PanelItem>
        ))}
      </PanelContent>
    </Panel>
  )

  /* The row is DataTable's list row (the one every settings table draws), so
     the page states only what a server row says: its cells, its actions, its
     detail, and the fix it shows unopened. Handlers read the latest closure
     through a ref so the memoised columns and actions keep one identity. */
  const latest = React.useRef({ settings, navigate, check, remove, refresh })
  latest.current = { settings, navigate, check, remove, refresh }

  const actions = React.useMemo<TableAction<ServerRow>[]>(
    () => [
      {
        id: "check",
        label: (r) => (checking.has(r.server.id) ? `Checking ${r.server.name}…` : "Check now"),
        icon: (r) => <SearchCheckIcon className={cn(checking.has(r.server.id) && "animate-pulse")} />,
        hidden: (r) => isThreadScoped(r.server),
        disabled: (r) => checking.has(r.server.id) || r.fetching,
        onClick: (r) => latest.current.check(r.server),
      },
      {
        id: "edit",
        label: "Edit",
        icon: <PencilIcon />,
        // A built-in has nothing to edit — it is resolved at spawn, not stored.
        hidden: (r) => r.server.type === "builtin",
        onClick: (r) => void latest.current.navigate(settingsFormPath("mcp", r.server.id)),
      },
      {
        id: "tools",
        label: "What it offers",
        icon: <WrenchIcon />,
        hidden: (r) => !r.data?.ok,
        onClick: (r) => void latest.current.navigate(mcpDetailPath(r.server.id)),
      },
      {
        id: "delete",
        label: "Delete",
        icon: <Trash2Icon />,
        tone: "danger",
        onClick: (r) => void latest.current.remove(r.server),
      },
    ],
    [checking]
  )

  const columns = React.useMemo<ColumnDef<ServerRow, unknown>[]>(
    () => [
      {
        id: "server",
        header: "Server",
        meta: { title: true },
        cell: ({ row }) => <McpServerCell row={row.original} />,
      },
      {
        id: "offers",
        header: "Offers",
        meta: { align: "end", className: "hidden w-40 @panel-md:table-cell" },
        cell: ({ row }) => (
          <span className="block truncate" title={row.original.data?.ok ? listedWhen(row.original.data) : undefined}>
            {offersShort(row.original)}
          </span>
        ),
      },
      {
        id: "status",
        header: "Status",
        meta: { className: "w-px" },
        cell: ({ row }) => (
          <span className="flex" title={row.original.data && !row.original.data.ok ? row.original.data.error : row.original.readError}>
            <StatusBadge tone={TONE[row.original.health]}>{row.original.text}</StatusBadge>
          </span>
        ),
      },
    ],
    []
  )

  const renderExpanded = React.useCallback(
    (row: ServerRow) => <McpExpanded row={row} settings={latest.current.settings} refresh={latest.current.refresh} />,
    []
  )
  /* A server that needs a hand says why under its row without being opened. */
  const renderBelow = React.useCallback(
    (row: ServerRow) =>
      needsAttention(row) ? (
        <div className="space-y-2">
          <McpDetail row={row} settings={latest.current.settings} refresh={latest.current.refresh} />
        </div>
      ) : null,
    []
  )
  const renderMobileRow = React.useCallback((row: ServerRow) => <McpMobileLine row={row} />, [])
  const renderMark = React.useCallback((row: ServerRow) => <McpMark server={row.server} />, [])

  const group = (label: string, hint: string | undefined, list: ServerRow[]) =>
    list.length > 0 && (
      <Section label={label} hint={hint} count={list.length}>
        <DataTable
          variant="list"
          header={false}
          columns={columns}
          data={list}
          getRowId={(r) => r.server.id}
          actions={actions}
          mark={renderMark}
          expand={{ render: renderExpanded, cards: true }}
          below={renderBelow}
          mobile={{ renderRow: renderMobileRow }}
          viewToggle={false}
          pageSize={100}
          hidePageSize
        />
      </Section>
    )

  return (
    <>
      <PageHeader
        meta={meta}
        action={
          <>
            {newButton}
            {browseButton}
            {importButton}
            {builtins}
          </>
        }
      />
      {catalog.error ? (
        <Section>
          <ErrorNote error={inlineFromQuery(catalog.error, "Couldn't read the MCP servers")} onRetry={catalog.refetch} />
        </Section>
      ) : rows.length === 0 && !catalog.isPending ? (
        <Empty size="lg" icon={meta.icon} action={newButton}>
          No MCP servers yet — add one, browse the registry, or import from the agents' own configs.
        </Empty>
      ) : (
        <>
          <Toolbar
            search={query}
            onSearch={setQuery}
            placeholder="Search MCP servers…"
            chips={FILTERS.map(({ id, label }) => ({ id, label, count: catalog.isPending ? undefined : count(id) }))}
            chip={status}
            onChip={(id) => setStatus(id as StatusFilter)}
          />
          {catalog.isPending ? (
            <Section>
              <ul aria-busy="true" aria-label="Loading MCP servers" className={ROWS_CARD}>
                {[0, 1, 2, 3].map((i) => (
                  <li key={i} className="flex items-center gap-3 px-3.5 py-3 @panel-sm:px-4.5">
                    <Skeleton className="size-8 rounded-lg" />
                    <div className="flex-1 space-y-1.5">
                      <Skeleton className="h-3.5 w-1/3" />
                      <Skeleton className="h-3 w-1/2" />
                    </div>
                    <Skeleton className="hidden h-5 w-20 rounded-full @panel-sm:block" />
                  </li>
                ))}
              </ul>
            </Section>
          ) : shown.length === 0 ? (
            <Empty
              icon={PlugIcon}
              action={
                <Button variant="outline" onClick={clearFilters}>
                  Clear filters
                </Button>
              }
            >
              No servers match {needle ? <>“{query.trim()}”</> : "this filter"}.
            </Empty>
          ) : (
            <div aria-live="polite">
              {group("Needs attention", "Fix these before a thread links them — the card says what is wrong.", attention)}
              {group("Your servers", undefined, own)}
              {group("Built-in", "The harness's own servers, resolved when a thread spawns.", builtin)}
            </div>
          )}
        </>
      )}
    </>
  )
}

/* ── The row's parts ── */

/** How old the listing is: a remembered answer must never read as a
    connection that just happened. */
function listedWhen(result: McpCheckResult) {
  const connected = `connected in ${result.ms}ms`
  if (!result.checkedAt) return connected
  const mins = Math.round((Date.now() - result.checkedAt) / 60_000)
  if (mins < 1) return `${connected}, just now`
  return `${connected}, ${mins < 60 ? `${mins}m` : `${Math.round(mins / 60)}h`} ago`
}

/** The short reading a row carries in its own line: what a thread that links
    the server gets, or why there is nothing to say yet. */
function offersShort(row: ServerRow): string {
  if (isThreadScoped(row.server)) return "Per thread"
  const data = row.data
  if (!data?.ok) return row.fetching ? "Reading…" : "—"
  const parts = [
    `${data.tools.length} ${data.tools.length === 1 ? "tool" : "tools"}`,
    data.prompts.length > 0 && `${data.prompts.length} ${data.prompts.length === 1 ? "prompt" : "prompts"}`,
    data.resources.length > 0 && `${data.resources.length} ${data.resources.length === 1 ? "resource" : "resources"}`,
  ].filter(Boolean)
  return parts.join(" · ")
}

const TRANSPORT_ICON = { builtin: PlugIcon, http: GlobeIcon, stdio: TerminalIcon } as const

/** The server's own disc: its hue when it has one, the muted tile otherwise.
    Fills the list row's mark slot. */
function McpMark({ server }: { server: McpServerDef }) {
  const hue = mcpHue(server)
  return (
    <span
      data-mcp-disc={hue == null ? undefined : ""}
      style={mcpHueStyle(server)}
      className={cn("grid size-full place-items-center", hue == null && "bg-muted text-muted-foreground")}
    >
      <McpIcon server={server} className="size-4" />
    </span>
  )
}

/** Name and transport over the endpoint: what the server is, in one cell. */
function McpServerCell({ row }: { row: ServerRow }) {
  const { server } = row
  const TransportIcon = TRANSPORT_ICON[server.type]
  return (
    <span className="block min-w-0">
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate text-sm leading-5 font-medium">{server.name}</span>
        <span className="hidden shrink-0 items-center gap-1 text-xs font-normal text-muted-foreground @panel-sm:inline-flex">
          <TransportIcon className="size-3" aria-hidden />
          {transportOf(server)}
        </span>
      </span>
      <span
        className={cn("block truncate text-xs leading-5 font-normal text-muted-foreground", server.type !== "builtin" && "font-mono")}
        title={endpointOf(server)}
      >
        {server.type === "builtin" ? (builtinOf(server.builtin)?.detail ?? endpointOf(server)) : endpointOf(server)}
      </span>
    </span>
  )
}

const STATUS_DOT_CLASS: Record<Health, string> = {
  connected: "bg-success",
  auth: "bg-warning",
  error: "bg-destructive",
  idle: "bg-muted-foreground/60",
}

/** The narrow list's line: the same mark and cell, the status as its dot (the
    word stays its label), and the row's menu beside it from the table. */
function McpMobileLine({ row }: { row: ServerRow }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="size-8 shrink-0 overflow-hidden rounded-lg">
        <McpMark server={row.server} />
      </span>
      <div className="min-w-0 flex-1">
        <McpServerCell row={row} />
      </div>
      <span
        role="img"
        aria-label={row.text}
        title={row.text}
        className={cn("size-2 shrink-0 rounded-full", STATUS_DOT_CLASS[row.health])}
      />
    </div>
  )
}

/** The open row: the facts the line cuts short, what the server offers (a
    link to its own page), and the same fix `below` shows on a closed row. */
function McpExpanded({
  row,
  settings,
  refresh,
}: {
  row: ServerRow
  settings: ServerSettings
  refresh: () => Promise<void>
}) {
  const { server, data } = row
  const info = data?.ok ? data.serverInfo : undefined
  return (
    <div className="space-y-3">
      <dl className="grid gap-x-6 gap-y-2 text-sm @panel-md:grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]">
        <div className="min-w-0">
          <dt className="text-xs font-medium text-muted-foreground">
            {server.type === "http" ? "URL" : server.type === "stdio" ? "Command" : "Purpose"}
          </dt>
          <dd className={cn("mt-0.5 break-all", server.type !== "builtin" && "font-mono text-xs")}>{endpointOf(server)}</dd>
        </div>
        {info && (
          <div className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">Reports as</dt>
            <dd className="mt-0.5">
              {info.name}
              {info.version ? ` ${info.version}` : ""}
            </dd>
          </div>
        )}
        {data?.ok && (
          <div className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">Listed</dt>
            <dd className="mt-0.5">{listedWhen(data)}</dd>
          </div>
        )}
      </dl>
      {!isThreadScoped(server) && <McpOffers row={row} />}
      <McpDetail row={row} settings={settings} refresh={refresh} />
    </div>
  )
}

/**
 * What this server advertises — tools, prompts and resources — as three
 * counts.
 *
 * Drawn without being asked for: a card that says only its command tells the
 * reader nothing about what a thread linking it actually gets. The counts are a
 * **link to the server's own page**, where each entry is drawn as the contract
 * it is. Before a listing exists the slot says why there is none rather than
 * drawing three zeros, which would read as a server that offers nothing.
 */
function McpOffers({ row }: { row: ServerRow }) {
  const { server, data } = row
  if (!data?.ok) {
    if (needsAttention(row)) return null
    return (
      <p className="rounded-xl border border-dashed px-3 py-2.5 text-xs text-muted-foreground">
        {row.fetching ? "Reading what it offers…" : "Not listed yet — Check connects and reads what it offers."}
      </p>
    )
  }
  const counts = [
    ["Tools", data.tools.length],
    ["Prompts", data.prompts.length],
    ["Resources", data.resources.length],
  ] as const
  return (
    <Link
      to={mcpDetailPath(server.id)}
      className="group/offers grid grid-cols-3 divide-x rounded-xl bg-muted/40 py-2 outline-none transition-colors hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50"
      aria-label={`${server.name} offers ${counts.map(([label, n]) => `${n} ${label.toLowerCase()}`).join(", ")} — open details`}
      title={`${data.serverInfo?.name ?? server.name} — ${listedWhen(data)}`}
    >
      {counts.map(([label, n]) => (
        <span key={label} className="min-w-0 px-3 text-center">
          <span className={cn("block text-lg leading-6 font-semibold tabular-nums", n === 0 && "text-muted-foreground/60")}>{n}</span>
          <span className="block truncate text-[11px] tracking-wide text-muted-foreground uppercase group-hover/offers:text-foreground">
            {label}
          </span>
        </span>
      ))}
    </Link>
  )
}

/** The failure, the OAuth state and the thread-scoped explanation — what a
    card has to say beyond its facts, with the fix beside it. */
function McpDetail({
  row,
  settings,
  refresh,
}: {
  row: ServerRow
  settings: ServerSettings
  refresh: () => Promise<void>
}) {
  const { server, data } = row
  const failure = row.readError ?? (data && !data.ok && !data.deferred ? data.error : undefined)
  return (
    <>
      {isThreadScoped(server) && <McpThreadScoped />}
      {server.type === "builtin" && server.builtin === "browser" && <BrowserMcpReadiness />}
      {server.type === "http" && server.auth === "oauth" && (
        <McpConnection server={server} settings={settings} refresh={refresh} />
      )}
      {row.health === "error" && failure && <ErrorNote error={inlineFromQuery(failure, "The last check failed")} />}
    </>
  )
}

/**
 * Why a thread-scoped built-in has no listing here.
 *
 * Its stdio server is synthesized at spawn from the *calling thread*: its env is
 * that thread's loopback URL (or, for the preview browser, the desktop panel it
 * drives). There is no such server behind a settings screen to connect to and
 * nothing to read, so the row explains the absence rather than drawing an
 * Offline dot and a Check that can only fail.
 */
function McpThreadScoped() {
  return (
    <p className="text-sm text-muted-foreground">
      Resolved at spawn, on the thread that links it — its connection is that thread's own, so there is
      nothing to connect to from Settings. Link it to a profile or a thread to give an agent its tools.
    </p>
  )
}

/**
 * What `builtin:browser` needs on the server, said where it is linked: the
 * row spawns chrome-devtools-mcp, and a missing or old binary means a thread
 * that links it gets no browser tools at all (a tool that cannot answer is not
 * advertised). Read off `GET /api/browser/status`; silent on a server older
 * than the swap, which does not report it.
 */
function BrowserMcpReadiness() {
  const { data } = useBrowserStatus()
  if (!data) return null
  if (!data.available) return <Notice tone="warn">No Chrome on this server: {data.reason}</Notice>
  const devtools = data.devtoolsMcp
  if (!devtools) return null
  if (devtools.available)
    return <p className="text-sm text-muted-foreground">Runs chrome-devtools-mcp {devtools.version} against Chrome {data.version}.</p>
  return (
    <Notice tone="warn">
      {devtools.reason}. Install it on the server with <code className="font-mono">{devtools.install}</code>
    </Notice>
  )
}

/**
 * Connect / Reconnect / Disconnect for an `http` row that demands OAuth, and
 * the pill saying which of those it is.
 *
 * Connect POSTs, then opens the authorization URL in a **popup** rather than
 * navigating: the settings page is where the answer has to land, and a full
 * navigation would lose whatever else was half-typed on it. The list is
 * re-read three ways — the popup's `message`, this window regaining `focus`,
 * and a 2s poll while one is open — because a popup blocked, a popup closed
 * by hand, and a flow finished after a tab switch on a phone each defeat
 * exactly one of the three.
 *
 * The error goes inline beside the row rather than into a toast: this is the
 * control the user just pressed, and every failure here (discovery refused,
 * registration refused, the exchange refused) is one they can act on.
 */
function McpConnection({
  server,
  settings,
  refresh,
}: {
  server: McpServerDef & { type: "http" }
  settings: ServerSettings
  refresh: () => Promise<void>
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<InlineError | null>(null)
  const popup = React.useRef<Window | null>(null)
  const [waiting, setWaiting] = React.useState(false)
  const state = server.authState?.kind === "oauth" ? server.authState : null
  const connected = state?.state === "connected"

  /* One effect for all three ways a finished flow is noticed. It runs only
     while a popup is out, so a settings page sitting open costs nothing. */
  React.useEffect(() => {
    if (!waiting) return
    let alive = true
    const done = () => {
      if (!alive) return
      setWaiting(false)
      void refresh()
    }
    const onMessage = (e: MessageEvent) => {
      if ((e.data as { source?: string } | null)?.source === "daedalus-mcp-oauth") done()
    }
    window.addEventListener("message", onMessage)
    window.addEventListener("focus", done)
    const timer = window.setInterval(() => {
      if (popup.current?.closed) done()
      else void refresh()
    }, 2000)
    return () => {
      alive = false
      window.removeEventListener("message", onMessage)
      window.removeEventListener("focus", done)
      window.clearInterval(timer)
    }
  }, [waiting, refresh])

  const connect = async () => {
    setBusy(true)
    setError(null)
    try {
      const { authorizeUrl } = await api<{ authorizeUrl: string }>(
        settings,
        `/api/mcp-servers/${server.id}/authorize`,
        { method: "POST" }
      )
      popup.current = window.open(authorizeUrl, "daedalus-mcp-oauth", "width=520,height=720")
      /* A blocked popup is not a failure to report — the URL is still good,
         so it is opened in a tab instead and the `focus` listener catches the
         return. */
      if (!popup.current) window.open(authorizeUrl, "_blank", "noopener")
      setWaiting(true)
    } catch (err) {
      setError(captureError(err, `Couldn't start authorization for ${server.name}`))
    } finally {
      setBusy(false)
    }
  }

  const disconnect = async () => {
    setBusy(true)
    setError(null)
    try {
      await api(settings, `/api/mcp-servers/${server.id}/authorize`, { method: "DELETE" })
      await refresh()
    } catch (err) {
      setError(captureError(err, `Couldn't disconnect ${server.name}`))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {error && <ErrorNote error={error} className="basis-full" />}
      <Badge variant={connected ? "secondary" : "destructive"} title={state?.error ?? undefined}>
        <KeyRoundIcon /> {authSummary(server.authState)}
      </Badge>
      <Button variant="outline" size="sm" className="pointer-coarse:h-11" disabled={busy || waiting} onClick={() => void connect()}>
        <PlugIcon data-icon="inline-start" /> {waiting ? "Waiting…" : connected ? "Reconnect" : "Connect"}
      </Button>
      {state && state.state !== "disconnected" && (
        <Button variant="ghost" size="sm" className="pointer-coarse:h-11" disabled={busy} onClick={() => void disconnect()} title="Revoke and forget these tokens">
          <UnplugIcon data-icon="inline-start" /> Disconnect
        </Button>
      )}
    </div>
  )
}

/**
 * The marketplace: search an MCP Registry and install what it lists.
 *
 * Install is deliberately **not** a POST from this page. A row lands in the
 * form, prefilled — because half of what a registry publishes is a
 * `{placeholder}` or a required API key, and a one-click install would write a
 * library row that cannot connect and say nothing about why. The form is where
 * a server is described in this app; browsing only fills it in.
 *
 * The search is the server's (`/api/mcp-registry`, a proxy — see
 * `mcp-registry.ts`), debounced here and aborted on the next keystroke, the
 * same bargain ⌘K's search destination makes. So the search box is the page's
 * and the table under it has none of its own: filtering the rows already
 * fetched would be a second, quieter search that disagrees with the first.
 */
export function McpBrowsePage() {
  const { settings } = useSettingsPage()
  const navigate = useNavigate()
  const meta = sectionMeta("mcp")
  const mcpServers = useMcpServers()
  const [query, setQuery] = React.useState("")
  const [source, setSource] = React.useState("official")
  const [picked, setSort] = React.useState<"match" | "popular" | null>(null)
  const [sources, setSources] = React.useState<RegistrySource[]>([])
  const [entries, setEntries] = React.useState<RegistryEntry[] | null>(null)
  const [cursor, setCursor] = React.useState<string | null>(null)
  const [more, setMore] = React.useState(false)
  const [error, setError] = React.useState<InlineError | null>(null)

  const fetchPage = React.useCallback(
    (cursorArg: string | null, signal: AbortSignal) =>
      api<RegistryPage>(
        settings,
        `/api/mcp-registry?q=${encodeURIComponent(query)}&source=${source}${cursorArg ? `&cursor=${encodeURIComponent(cursorArg)}` : ""}`,
        { signal }
      ),
    [settings, query, source]
  )

  React.useEffect(() => {
    const abort = new AbortController()
    const timer = window.setTimeout(() => {
      setEntries(null)
      setCursor(null)
      setError(null)
      fetchPage(null, abort.signal)
        .then((r) => {
          setEntries(r.entries)
          setCursor(r.nextCursor)
          setSources(r.sources ?? [])
        })
        .catch((err) => {
          if (abort.signal.aborted) return
          setError(captureError(err, "Couldn't search the MCP registry"))
          setEntries([])
        })
    }, 250)
    return () => {
      window.clearTimeout(timer)
      abort.abort()
    }
  }, [fetchPage])

  const loadMore = async () => {
    if (!cursor) return
    setMore(true)
    try {
      const r = await fetchPage(cursor, new AbortController().signal)
      setEntries((prev) => [...(prev ?? []), ...r.entries])
      setCursor(r.nextCursor)
    } catch (err) {
      setError(captureError(err, "Couldn't load more"))
    } finally {
      setMore(false)
    }
  }

  /* Trending: with nothing typed, the most-used come first unless the reader
     chose an order; a typed query is a search, so the source's own ranking. */
  const sort = picked ?? (query.trim() ? "match" : "popular")
  const rows = React.useMemo(() => {
    const all = entries ?? []
    return sort === "popular" ? [...all].sort((x, y) => (y.popularity ?? -1) - (x.popularity ?? -1)) : all
  }, [entries, sort])
  const f = useTableFilter(rows, {
    text: (e) => `${e.qualifiedName} ${e.description}`,
    placeholder: "Filter these results…",
    fields: [
      { id: "via", label: "Runs as", of: (e) => e.via, optionLabel: (v) => (v === "remote" ? "Remote (HTTP)" : v) },
      { id: "setup", label: "Setup", of: (e) => (e.needs.length ? "keys" : "ready"), optionLabel: (v) => (v === "keys" ? "Needs keys" : "Ready to run") },
    ],
  })
  const active = sources.find((x) => x.id === source)
  const hasPopularity = rows.some((e) => e.popularity != null)

  /* A name already in the library is the one fact this page knows that the
     registry does not — and installing a second copy under the same name is
     two servers the agent cannot tell apart. */
  const have = React.useMemo(() => new Set(mcpServers.map((s) => s.name)), [mcpServers])
  const navigateRef = React.useRef(navigate)
  navigateRef.current = navigate
  const install = React.useCallback(
    (entry: RegistryEntry) =>
      void navigateRef.current(settingsFormPath("mcp"), { state: { prefill: entry.server } }),
    []
  )

  const details = React.useCallback(
    (entry: RegistryEntry) =>
      void navigateRef.current(settingsFormPath("mcp", "browse/detail").replace("%2F", "/"), { state: { entry } }),
    []
  )

  const columns = React.useMemo<ColumnDef<RegistryEntry, unknown>[]>(
    () => [
      {
        id: "server",
        header: "Server",
        meta: { title: true, className: "min-w-56" },
        cell: ({ row }) => (
          <TitleCell
            title={
              <span className="flex items-center gap-1.5">
                {row.original.server.name}
                {row.original.verified && <BadgeCheckIcon className="size-3.5 text-primary" aria-label="Verified" />}
              </span>
            }
            subtitle={<span className="font-mono text-xs">{row.original.qualifiedName}</span>}
          />
        ),
      },
      {
        id: "about",
        header: "About",
        meta: { className: "hidden @panel-md:table-cell max-w-72 min-w-48" },
        cell: ({ row }) => (
          <span className="line-clamp-2 text-sm whitespace-normal text-muted-foreground">
            {row.original.description}
          </span>
        ),
      },
      {
        id: "via",
        header: "Runs as",
        cell: ({ row }) => <ViaCell entry={row.original} />,
      },
      {
        id: "popularity",
        header: "Used",
        meta: { className: "hidden @panel-lg:table-cell" },
        cell: ({ row }) => <PopularityCell entry={row.original} />,
      },
      {
        id: "needs",
        header: "Needs",
        meta: { className: "hidden @panel-lg:table-cell" },
        cell: ({ row }) =>
          row.original.needs.length > 0 ? (
            <span className="font-mono text-xs text-muted-foreground" title={row.original.needs.join(", ")}>
              {row.original.needs.join(", ")}
            </span>
          ) : (
            <span className="text-sm text-muted-foreground">—</span>
          ),
      },
      {
        id: "install",
        header: "",
        meta: { align: "end" },
        cell: ({ row }) => (
          <span className="flex items-center justify-end gap-2">
            {row.original.repositoryUrl && (
              <a
                href={row.original.repositoryUrl}
                target="_blank"
                rel="noreferrer"
                title="Open the source"
                aria-label={`Open ${row.original.server.name} source`}
                className="text-muted-foreground hover:text-foreground"
              >
                <ExternalLinkIcon className="size-4" />
              </a>
            )}
            {have.has(row.original.server.name) && <Badge variant="secondary">In library</Badge>}
            <Button type="button" variant="ghost" size="sm" className="pointer-coarse:h-11" onClick={() => details(row.original)}>
              Details
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="pointer-coarse:h-11"
              aria-label={`Install ${row.original.server.name}`}
              onClick={() => install(row.original)}
            >
              <PlusIcon data-icon="inline-start" /> Install
            </Button>
          </span>
        ),
      },
    ],
    [have, install, details]
  )

  const renderRow = React.useCallback(
    (entry: RegistryEntry) => (
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex min-w-0 items-center gap-3">
          <RegistryMark entry={entry} className="size-10" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 truncate text-sm font-medium">
              {entry.server.name}
              {entry.verified && <BadgeCheckIcon className="size-3.5 shrink-0 text-primary" aria-label="Verified" />}
            </div>
            <div className="truncate font-mono text-xs text-muted-foreground">{entry.qualifiedName}</div>
          </div>
        </div>
        <p className="line-clamp-3 text-sm text-muted-foreground">{entry.description}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          <ViaCell entry={entry} />
          <PopularityCell entry={entry} />
          {have.has(entry.server.name) && <Badge variant="secondary">In library</Badge>}
        </div>
        {entry.needs.length > 0 && (
          <p className="text-xs break-words text-muted-foreground">
            Needs: <span className="font-mono">{entry.needs.join(", ")}</span>
          </p>
        )}
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="grow pointer-coarse:h-11" aria-label={`Install ${entry.server.name}`} onClick={() => install(entry)}>
            <PlusIcon data-icon="inline-start" /> Install
          </Button>
          <Button type="button" variant="outline" className="pointer-coarse:h-11" onClick={() => details(entry)}>
            Details
          </Button>
          {entry.repositoryUrl && (
            <Button type="button" variant="outline" size="icon" className="pointer-coarse:size-11" aria-label="Open the source" render={<a href={entry.repositoryUrl} target="_blank" rel="noreferrer" />}>
              <ExternalLinkIcon />
            </Button>
          )}
        </div>
      </div>
    ),
    [have, install, details]
  )

  return (
    <>
      <FormPageHeader
        title="Browse MCP servers"
        description="Search public MCP sources. Installing opens the form prefilled — API keys and placeholders are yours to fill in."
        onBack={() => void navigate(settingsPath(meta.id))}
      />
      <PageForm onSubmit={(e) => e.preventDefault()}>
          <FormSection id="search" label="Search" hint={active?.hint ?? "Leave empty for the newest."}>
            <Segmented
              label="Source"
              value={source}
              onChange={setSource}
              options={(sources.length ? sources : [{ id: "official", label: "Official", hint: "" }]).map((x) => ({
                value: x.id,
                label: x.label,
              }))}
            />
            <InputGroup className="h-9 pointer-coarse:h-11">
              <InputGroupAddon>
                <SearchIcon />
              </InputGroupAddon>
              <InputGroupInput
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="github, postgres, figma…"
                aria-label="Search the MCP registry"
                autoFocus
              />
            </InputGroup>
            {hasPopularity && (
              <Segmented
                label="Order"
                value={sort}
                onChange={setSort}
                options={[
                  { value: "match", label: "Best match" },
                  { value: "popular", label: "Most used", icon: FlameIcon },
                ]}
              />
            )}
            <ErrorNote error={error} />
          </FormSection>
          <Section
            label={query.trim() ? "Results" : active?.id === "official" ? "Newest" : "Trending"}
            hint={entries ? `${f.rows.length} ${f.rows.length === 1 ? "result" : "results"}${cursor ? " so far" : ""}` : undefined}
          >
            <DataTable
              columns={columns}
              data={f.rows}
              getRowId={(e) => e.id}
              isLoading={entries === null}
              skeletonRows={5}
              mark={(e) => <RegistryMark entry={e} className="size-5" />}
              mobile={{ renderRow }}
              pageSize={50}
              emptyIcon={<meta.icon />}
              emptyMessage={query || f.narrowed ? undefined : "This source answered with nothing."}
              filtering={{ ...f.filtering, search: undefined }}
            />
            {cursor && (
              <Button type="button" variant="outline" className="mt-3 w-full pointer-coarse:h-11" loading={more} onClick={() => void loadMore()}>
                Load more
              </Button>
            )}
          </Section>
      </PageForm>
    </>
  )
}

/**
 * One registry result on a page of its own: what it is, how it would run, its
 * tools where the source publishes them, and its README. The entry travels as
 * route state (like Browse's prefill), so a reload lands back on Browse.
 * Tools are only ever *read from the source* — finding them any other way
 * would mean starting a stranger's server.
 */
export function McpRegistryDetailPage() {
  const { settings } = useSettingsPage()
  const navigate = useNavigate()
  const entry = (useLocation().state as { entry?: RegistryEntry } | null)?.entry ?? null
  const [detail, setDetail] = React.useState<RegistryDetail | null>(null)
  const [error, setError] = React.useState<InlineError | null>(null)
  const browse = settingsFormPath("mcp", "browse")

  React.useEffect(() => {
    if (!entry) return
    const abort = new AbortController()
    const q = new URLSearchParams({ source: entry.source, name: entry.qualifiedName, repo: entry.repositoryUrl ?? "" })
    api<RegistryDetail>(settings, `/api/mcp-registry/detail?${q}`, { signal: abort.signal })
      .then(setDetail)
      .catch((err) => {
        if (!abort.signal.aborted) {
          setError(captureError(err, "Couldn't load the details"))
          setDetail({ readme: null, tools: null })
        }
      })
    return () => abort.abort()
  }, [settings, entry])

  if (!entry) return <Navigate to={browse} replace />
  const server = entry.server
  const run = server.type === "http" ? server.url : [server.command, ...server.args].join(" ")
  return (
    <>
      <FormPageHeader
        title={server.name}
        description={entry.description}
        onBack={() => void navigate(browse)}
        meta={
          <>
            <RegistryMark entry={entry} className="size-5" />
            <ViaCell entry={entry} />
            <PopularityCell entry={entry} />
            {entry.verified && (
              <Badge variant="secondary">
                <BadgeCheckIcon /> Verified
              </Badge>
            )}
            {entry.repositoryUrl && (
              <a
                href={entry.repositoryUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 hover:text-foreground"
              >
                Source <ExternalLinkIcon className="size-3.5" />
              </a>
            )}
          </>
        }
        actions={
          <Button type="button" onClick={() => void navigate(settingsFormPath("mcp"), { state: { prefill: entry.server } })}>
            <PlusIcon data-icon="inline-start" /> Install
          </Button>
        }
      />
      {error && (
        <Section>
          <ErrorNote error={error} />
        </Section>
      )}
      <Group label="About" hint="What installing would add to your library.">
        <Row
          title={server.type === "http" ? "Endpoint" : "Command"}
          subtitle={<span className="font-mono text-xs break-all">{run}</span>}
        />
        {entry.needs.length > 0 && (
          <Row title="Needs" subtitle={<span className="font-mono text-xs break-all">{entry.needs.join(", ")}</span>} />
        )}
      </Group>
      <Section label="Tools" count={detail?.tools ? detail.tools.length : undefined}>
        {detail === null ? (
          <PickerSkeleton rows={3} />
        ) : detail.tools === null ? (
          <Empty>
            {entry.source === "smithery"
              ? "Smithery lists no tools for this server."
              : "This source does not publish a tool list. Install it, then Check it in the library to see exactly what it offers."}
          </Empty>
        ) : detail.tools.length === 0 ? (
          <Empty>This source lists no tools for this server.</Empty>
        ) : (
          <ul className={cn("divide-y", INSET)}>
            {detail.tools.map((t) => (
              <li key={t.name} className="px-3 py-2">
                <div className="font-mono text-sm font-medium">{t.name}</div>
                {t.description && <div className="line-clamp-2 text-sm text-muted-foreground">{t.description}</div>}
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section label="README">
        {detail === null ? (
          <SkeletonText lines={6} />
        ) : detail.readme ? (
          <div className="prose prose-sm max-w-none">
            <Markdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS}>
              {detail.readme}
            </Markdown>
          </div>
        ) : (
          <Empty>No README could be read from the source.</Empty>
        )}
      </Section>
    </>
  )
}

/** Transport badge, with the version where the source publishes one. */
function ViaCell({ entry }: { entry: RegistryEntry }) {
  return (
    <span className="flex items-center gap-1.5">
      <Badge variant="outline" className="font-normal">
        {entry.via === "remote" ? "HTTP" : entry.via}
      </Badge>
      {entry.version && <span className="text-sm text-muted-foreground">{entry.version}</span>}
    </span>
  )
}

/** Uses (Smithery) or weekly downloads (npm), compacted; nothing where the
    source publishes no figure. */
function PopularityCell({ entry }: { entry: RegistryEntry }) {
  if (entry.popularity == null) return <span className="text-sm text-muted-foreground">—</span>
  const unit = entry.source === "npm" ? "/wk" : " uses"
  return (
    <span className="text-sm text-muted-foreground">
      {new Intl.NumberFormat(undefined, { notation: "compact" }).format(entry.popularity)}
      {unit}
    </span>
  )
}

/** A registry row's mark: the publisher's logo where there is one, else the
    transport's glyph. */
function RegistryMark({ entry, className }: { entry: RegistryEntry; className?: string }) {
  const Fallback = entry.via === "remote" ? GlobeIcon : TerminalIcon
  return (
    <EntityIcon
      src={entry.logoUrl ?? undefined}
      className={className}
      fallback={<Fallback aria-hidden="true" className={cn("shrink-0 text-muted-foreground", className)} />}
    />
  )
}

export function McpImportPage() {
  const invalidate = useInvalidateCatalog()
  return <LibraryImportPage meta={sectionMeta("mcp")} kind="mcpServers" endpoint="/api/mcp-servers" noun="MCP server" refresh={() => invalidate("mcp-servers")} />
}

export function McpFormPage() {
  const { entryId } = useParams()
  const navigate = useNavigate()
  const { settings } = useSettingsPage()
  const invalidate = useInvalidateCatalog()
  const mcpServers = useMcpServers()
  const server = entryId === "new" ? null : mcpServers.find((item) => item.id === entryId)
  /* What Browse filled in. Route state and not a query string: it is a whole
     definition, it is single-use, and a reload landing on an empty form is
     exactly right — the registry row is still one click away. */
  const prefill = (useLocation().state as { prefill?: McpServerDef } | null)?.prefill ?? null
  // A built-in is not editable (see McpPage); a stale link lands on the list.
  if ((entryId !== "new" && !server) || server?.type === "builtin") {
    return <Navigate to={settingsPath("mcp")} replace />
  }
  return (
    <McpForm
      server={server ?? prefill}
      /* A prefilled form is creating, not editing: it has no id to PUT to. */
      creating={!server}
      settings={settings}
      onDone={async (saved) => {
        if (saved) await invalidate("mcp-servers")
        void navigate(settingsPath("mcp"))
      }}
    />
  )
}

function McpForm({
  server,
  creating = false,
  settings,
  onDone,
}: {
  server: McpServerDef | null
  /** True when `server` is a template to fill in rather than a stored row. */
  creating?: boolean
  settings: ServerSettings
  onDone: (saved: boolean) => void
}) {
  const [form, setForm] = React.useState(() => ({
    name: server?.name ?? "",
    logoUrl: server && server.type !== "builtin" ? server.logoUrl ?? "" : "",
    type: (server?.type === "http" ? "http" : "stdio") as "stdio" | "http",
    command: server?.type === "stdio" ? server.command : "",
    args: server?.type === "stdio" ? server.args.join("\n") : "",
    url: server?.type === "http" ? server.url : "",
    auth: (server?.type === "http" ? server.auth : "none") as "none" | "oauth",
    /* How the row authenticates: "auto" asks the server on save (probe), the
       other two are the person's word and the probe never overrides them. */
    authMode: (server?.type === "http" ? server.auth : "auto") as "auto" | "none" | "oauth",
    /* A pre-registered OAuth client, for authorization servers that publish
       no registration endpoint (Google Workspace MCP). The secret starts
       blank: blank on save keeps the stored one, exactly like a profile key. */
    oauthClientId: server?.type === "http" ? server.oauthClientId ?? "" : "",
    oauthClientSecret: "",
  }))
  /* The two lists the form owns, as rows rather than `NAME=value` text: a stdio
     server's env and an http server's headers. Both are `{name, value}` pairs on
     the wire, and both used to make a person spell the separator. */
  const [envRows, setEnvRows] = React.useState<KeyValueRow[]>(() =>
    rowsFromRecord(
      server?.type === "stdio" ? Object.fromEntries(server.env.map((e) => [e.name, e.value])) : undefined
    )
  )
  const [headerRows, setHeaderRows] = React.useState<KeyValueRow[]>(() =>
    rowsFromRecord(
      server?.type === "http" ? Object.fromEntries(server.headers.map((h) => [h.name, h.value])) : undefined
    )
  )
  const listProblem = React.useMemo(() => {
    const badEnv = envRows.some((r) => r.name.trim() && !ENV_KEY.test(r.name.trim()))
    const dupEnv = new Set(envRows.map((r) => r.name.trim().toLowerCase()).filter(Boolean)).size !==
      envRows.filter((r) => r.name.trim()).length
    const dupHeaders = new Set(headerRows.map((r) => r.name.trim().toLowerCase()).filter(Boolean)).size !==
      headerRows.filter((r) => r.name.trim()).length
    return badEnv || dupEnv || dupHeaders
  }, [envRows, headerRows])
  const { busy, error: saveError, run } = useAsyncAction()
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }))

  /* What the last probe said, so the form can report it in words rather than
     silently flipping a field the user cannot see. */
  const [probe, setProbe] = React.useState<McpAuthProbe | null>(null)
  const { busy: checking, error: checkError, run: check } = useAsyncAction()

  /** The header rows as the pair list the route takes. */
  const headerPairs = () => Object.entries(recordFromRows(headerRows)).map(([name, value]) => ({ name, value }))

  /** Ask the server how this URL authenticates and remember the answer.
      Returns what to store, so `save` can run the same probe and use it
      without waiting for a re-render. */
  const runProbe = async (): Promise<"none" | "oauth"> => {
    const answer = await api<McpAuthProbe>(settings, "/api/mcp-servers/probe", {
      method: "POST",
      body: JSON.stringify({ url: form.url, headers: headerPairs() }),
    })
    setProbe(answer)
    /* `unknown` deliberately keeps whatever the row already said: a 403 from a
       corporate proxy, or a host that is simply down, is not evidence either
       way, and flipping the row on it would silently un-advertise a server
       that works. */
    const next = answer.kind === "unknown" ? form.auth : answer.kind
    set({ auth: next })
    return next
  }

  const save = (e: React.FormEvent) => {
    e.preventDefault()
    /* Refused rather than silently collapsed: a duplicate header or a malformed
       variable name would be dropped by `recordFromRows`, and the row would say
       "saved" about something that is not there. */
    if (listProblem) {
      toast.error("Fix the list first", {
        description: "A name has to be corrected, or a duplicate removed, before this can be saved.",
      })
      return
    }
    void run("Couldn't save the MCP server", async () => {
      /* The probe runs on save for an HTTP row, which is what makes a server
         that answers 401 land in the library already marked `oauth` with
         Connect waiting on it. Best-effort: a probe that throws must not cost
         somebody the row they just typed. */
      let auth = form.auth
      if (form.type === "http" && form.authMode !== "auto") {
        auth = form.authMode
      } else if (form.type === "http") {
        try {
          auth = await runProbe()
        } catch {
          /* keep whatever the row said */
        }
      }
      const payload =
        form.type === "http"
          ? {
              type: "http",
              name: form.name,
              logoUrl: form.logoUrl.trim() || undefined,
              url: form.url,
              headers: headerPairs(),
              auth,
              ...(form.oauthClientId.trim() ? { oauthClientId: form.oauthClientId.trim(), oauthClientSecret: form.oauthClientSecret.trim() || undefined } : {}),
            }
          : {
              type: "stdio",
              name: form.name,
              logoUrl: form.logoUrl.trim() || undefined,
              command: form.command,
              args: lines(form.args),
              env: Object.entries(recordFromRows(envRows)).map(([name, value]) => ({ name, value })),
            }
      await saveLibraryEntry(settings, "/api/mcp-servers", creating ? undefined : server?.id, payload)
      onDone(true)
    })
  }

  return (
    <>
      <FormPageHeader
        title={server && !creating ? `Edit ${server.name}` : "New MCP server"}
        description="Define how projects connect to this MCP server."
        onBack={() => onDone(false)}
      />
      <PageForm onSubmit={save}>
      <FormShell
        sections={[
          { id: "identity", label: "Identity" },
          { id: "connection", label: form.type === "http" ? "Remote endpoint" : "Local process" },
        ]}
      >
      <FormSection id="identity" label="Identity" hint="What the agent calls it and how it is drawn.">
      <div className={FIELD_GRID}>
        <Field label="Name" hint="How the agent addresses the server.">
          <Input value={form.name} onChange={(e) => set({ name: e.target.value })} required />
        </Field>
        <Field label="Logo" hint="Paste an image URL or upload one. With none, the harness uses the server's own logo or favicon.">
          <div className="flex items-center gap-2">
            <EntityIcon
              src={form.logoUrl}
              className="size-8"
              fallback={<span className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground"><ImageIcon className="size-4" /></span>}
            />
            <Input
              type="url"
              value={form.logoUrl.startsWith("data:") ? "" : form.logoUrl}
              onChange={(e) => set({ logoUrl: e.target.value })}
              placeholder={form.logoUrl.startsWith("data:") ? "Uploaded image" : "https://example.com/logo.png"}
              className="min-w-0 flex-1 font-mono"
            />
            <LogoUpload value={form.logoUrl} onChange={(logoUrl) => set({ logoUrl })} />
          </div>
        </Field>
        <Field label="Transport">
          <Segmented
            label="Transport"
            value={form.type}
            onChange={(type) => set({ type })}
            options={[
              { value: "stdio", label: "stdio" },
              { value: "http", label: "HTTP" },
            ]}
          />
        </Field>
      </div>
      </FormSection>
      <FormSection
        id="connection"
        label={form.type === "http" ? "Remote endpoint" : "Local process"}
        hint={form.type === "http" ? "Where the server lives and how it is reached." : "What the server runs, on the machine the harness runs on."}
      >
      {form.type === "http" ? (
        <>
          <Field
            label="URL"
            hint="Check asks the server how it authenticates — a server that answers 401 is stored as OAuth and can be connected from the list."
          >
            <div className="flex flex-wrap items-start gap-2 @panel-sm:flex-nowrap">
              <Input
                value={form.url}
                onChange={(e) => set({ url: e.target.value, auth: "none" })}
                placeholder="https://mcp.example.com/mcp"
                className="min-w-0 flex-1 basis-full font-mono @panel-sm:basis-0"
                required
              />
              <Button
                type="button"
                variant="outline"
                className="pointer-coarse:h-11"
                disabled={!form.url}
                loading={checking}
                onClick={() => void check("Couldn't check the MCP server", async () => void (await runProbe()))}
              >
                <SearchCheckIcon data-icon="inline-start" /> Check
              </Button>
            </div>
          </Field>
          {probe && (
            <p className="-mt-2 text-sm text-muted-foreground">
              {probe.kind === "oauth"
                ? `Needs OAuth — ${probe.issuer}. Save, then Connect from the list.`
                : probe.kind === "none"
                  ? "Answers without authorization. Any headers below still travel."
                  : `Couldn't tell (${probe.status || "no response"}): ${probe.detail}`}
            </p>
          )}
          <ErrorNote error={checkError} />
          <Field label="Authentication" hint="Auto asks the server on save. Pick None for a server that takes a token in a header, OAuth for one you connect from the list.">
            <Segmented
              label="Authentication"
              value={form.authMode}
              onChange={(authMode) => set({ authMode, ...(authMode !== "auto" && { auth: authMode }) })}
              options={[
                { value: "auto", label: "Auto" },
                { value: "none", label: "None / headers" },
                { value: "oauth", label: "OAuth" },
              ]}
            />
          </Field>
          {(form.authMode === "oauth" || form.auth === "oauth") && (
            <>
              <Field
                label="OAuth client ID (optional)"
                hint="For servers whose provider won't register this app for you (Google Workspace MCP): create a Web OAuth client in the provider's console with the AI-agent option, add this server's /oauth/mcp/callback as a redirect URI, and paste its client ID here. Leave blank to register dynamically."
              >
                <Input
                  value={form.oauthClientId}
                  onChange={(e) => set({ oauthClientId: e.target.value })}
                  placeholder="….apps.googleusercontent.com"
                  className="font-mono"
                />
              </Field>
              <Field
                label="OAuth client secret"
                hint={
                  server?.type === "http" && server.hasOauthClient
                    ? "A secret is stored — leave blank to keep it, type to replace it. It is never shown."
                    : "Stored on the server only, never sent back to the browser."
                }
              >
                <Input
                  type="password"
                  value={form.oauthClientSecret}
                  onChange={(e) => set({ oauthClientSecret: e.target.value })}
                  className="font-mono"
                  autoComplete="off"
                />
              </Field>
            </>
          )}
          <Field label="Headers" hint="Sent with every request to this server. A token typed here is stored with the row.">
            <KeyValueRows
              rows={headerRows}
              onChange={setHeaderRows}
              addLabel="Add header"
              namePlaceholder="Authorization"
              valuePlaceholder="Bearer …"
            />
          </Field>
        </>
      ) : (
        <>
          <Field label="Command" hint="Runs on the server, spawned by the agent.">
            <Input
              value={form.command}
              onChange={(e) => set({ command: e.target.value })}
              placeholder="npx"
              className="font-mono"
              required
            />
          </Field>
          <Field label="Arguments" hint="One per line.">
            <Textarea
              value={form.args}
              onChange={(e) => set({ args: e.target.value })}
              rows={3}
              className="font-mono"
            />
          </Field>
          <Field label="Environment" hint="Passed to the server process. A value is filled in as written.">
            <KeyValueRows
              rows={envRows}
              onChange={setEnvRows}
              addLabel="Add variable"
              namePlaceholder="API_TOKEN"
              valuePlaceholder="…"
              nameValidator={(name) => ENV_KEY.test(name)}
              invalidHint="An environment name is letters, digits and underscores, and cannot start with a digit."
            />
          </Field>
        </>
      )}
      </FormSection>
      </FormShell>
      <FormActions busy={busy} onCancel={() => onDone(false)} error={saveError} />
      </PageForm>
    </>
  )
}
