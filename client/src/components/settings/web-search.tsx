import * as React from "react"
import { Navigate, useNavigate, useParams } from "react-router"
import { captureError, type InlineError } from "@/lib/errors"
import { cn } from "@/lib/utils"
import {
  defaultSearchProvider,
  useCheckSearchProvider,
  useDeleteSearchProvider,
  useSaveSearchProvider,
  useSearchKinds,
  useSearchProviders,
  type SearchCheck,
  type SearchKind,
  type SearchProvider,
} from "@/lib/queries"
import { Check, Globe, Pencil, Plus, Trash2 } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { ErrorNote } from "@/components/error-note"
import { Notice } from "@/components/notice"
import { Empty } from "@/components/empty"
import { GroupRowsSkeleton } from "@/components/ui/skeletons"
import { useConfirm } from "@/components/confirm-dialog"
import {
  Field,
  FormActions,
  FormPageHeader,
  Group,
  PageForm,
  PageHeader,
  ROW_CONTROL,
  Row,
  Section,
  StatStrip,
  StatusBadge,
} from "./primitives"
import { SettingsList, type ListAction, type ListColumn } from "./list"
import { sectionMeta } from "./sections"
import { settingsFormPath, settingsPath } from "@/lib/router"

/* ── Settings › Web search ──
   The backends the harness's own `web-search` MCP server answers through. This
   replaced a single block in `data/config.json`: the MCP server speaks each
   vendor's API itself now, so there is nothing to point at a gateway unless the
   person wants one — and that is a kind here like any other.

   The key is never drawn back. A saved row says "Key stored" and the form's key
   field starts empty, where empty means keep. */

const KIND_MARK: Record<SearchKind, typeof Globe> = {
  brave: Globe,
  tavily: Globe,
  searxng: Globe,
  firecrawl: Globe,
  custom: Globe,
}

/* What each kind is, in one line — the form's Kind menu explains a choice
   before it is made, because "custom gateway" is not self-evident. */
const KIND_BLURB: Record<SearchKind, string> = {
  brave: "Brave's own Search API, called directly. Needs a subscription token.",
  tavily: "Tavily's search API, called directly. Needs an API key.",
  searxng: "A SearXNG instance you run — usually no key. Its JSON output must be enabled.",
  firecrawl: "Firecrawl's v2 API — /v2/search and /v2/scrape. The best page renderer of the five, so web_fetch gets clean markdown. Firecrawl Local on :3002 serves the same API, but forwards search to Firecrawl Cloud.",
  custom: "A gateway that serves /v1/search and /v1/web/fetch — 9router, or cc-cli's webproxy. It renders pages for web_fetch; the others are fetched by the harness.",
}

const kindLabel = (kinds: { kind: SearchKind; label: string }[] | undefined, kind: SearchKind) =>
  kinds?.find((k) => k.kind === kind)?.label ?? kind

/** Mirrors `defaultBaseUrl` in `server/src/websearch.ts`, for the placeholder
    before a saved row can answer with its own. `custom` has none on purpose —
    a gateway is a URL somebody supplies. */
const defaultHostOf = (kind: SearchKind): string =>
  kind === "searxng" ? "http://localhost:8888"
    : kind === "brave" ? "https://api.search.brave.com/res/v1"
      : kind === "tavily" ? "https://api.tavily.com"
        : kind === "firecrawl" ? "https://api.firecrawl.dev"
          : ""

export function WebSearchPage() {
  const meta = sectionMeta("web-search")
  const navigate = useNavigate()
  const { data: rows, error: loadError, isLoading } = useSearchProviders()
  const { data: kinds } = useSearchKinds()
  const remove = useDeleteSearchProvider()
  const [removeError, setRemoveError] = React.useState<InlineError | null>(null)
  const confirm = useConfirm()

  const edit = (id: string) => void navigate(settingsFormPath("web-search", id))

  const removeRow = React.useCallback(
    async (row: SearchProvider) => {
      const ok = await confirm({
        title: `Remove ${row.name}?`,
        description: "Threads linked to the web-search server fall back to the default backend, or stop advertising the tools when none is left.",
        confirmLabel: "Remove",
        destructive: true,
      })
      if (!ok) return
      remove.mutate(row.id, { onError: (err) => setRemoveError(captureError(err, `Couldn't remove ${row.name}`)) })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [remove.mutate, confirm],
  )

  const columns = React.useMemo<ListColumn<SearchProvider>[]>(
    () => [
      { id: "name", title: true, header: "Backend", cell: (row) => <span className="font-medium">{row.name}</span> },
      {
        id: "kind",
        header: "Kind",
        secondary: true,
        cell: (row) => <span className="text-sm text-muted-foreground">{kindLabel(kinds, row.kind)}</span>,
      },
      {
        id: "host",
        header: "Host",
        secondary: true,
        cell: (row) => (
          <span className="block max-w-64 truncate font-mono text-sm text-muted-foreground">
            {row.baseUrl || row.defaultBaseUrl || "—"}
          </span>
        ),
      },
      {
        id: "status",
        header: "Status",
        align: "end",
        cell: (row) => (
          <span className="inline-flex flex-wrap items-center justify-end gap-1.5">
            <StatusBadge tone={row.hasKey || row.kind === "searxng" || row.kind === "custom" ? "ok" : "warn"}>
              {row.hasKey ? "Key stored" : "No key"}
            </StatusBadge>
            {row.isDefault && <StatusBadge tone="info">Default</StatusBadge>}
          </span>
        ),
      },
    ],
    [kinds],
  )

  const actions = React.useMemo<ListAction<SearchProvider>[]>(
    () => [
      { id: "edit", label: "Edit", icon: <Pencil />, onClick: (row) => edit(row.id), position: "left" },
      { id: "remove", label: "Remove", icon: <Trash2 />, tone: "danger", disabled: () => remove.isPending, onClick: (row) => void removeRow(row) },
    ],
    [removeRow, remove.isPending],
  )

  const chosen = defaultSearchProvider(rows)

  return (
    <>
      <PageHeader
        meta={meta}
        action={
          <Button onClick={() => edit("new")} disabled={isLoading}>
            <Plus /> Add backend
          </Button>
        }
      />
      {!loadError && (
        <StatStrip
          stats={[
            { label: "Threads search through", value: chosen ? chosen.name : "Nothing configured", loading: isLoading },
            { label: "Backends", value: String(rows?.length ?? 0), loading: isLoading },
          ]}
        />
      )}
      {loadError && (
        <Section>
          <ErrorNote error={captureError(loadError, "Couldn't load the web-search backends")} />
        </Section>
      )}
      {removeError && (
        <Section>
          <ErrorNote error={removeError} />
        </Section>
      )}
      {!isLoading && rows?.length === 0 && (
        <Section>
          <Notice tone="neutral">
            No search backend yet. Add one to turn on the harness's web-search server — until then,
            threads linked to it are given no web tools at all rather than tools that cannot answer.
          </Notice>
        </Section>
      )}
      {(rows || isLoading) && (
        <Section>
          <SettingsList
            columns={columns}
            rows={rows ?? []}
            loading={isLoading}
            rowId={(row) => row.id}
            actions={actions}
            mark={() => <Globe className="size-4 text-muted-foreground" />}
            onRowClick={(row) => edit(row.id)}
            emptyIcon={Globe}
            emptyText="No search backends."
            search={{
              placeholder: "Search backends…",
              matches: (row, n) => `${row.name} ${row.kind} ${row.baseUrl}`.toLowerCase().includes(n),
            }}
          />
        </Section>
      )}
      <Group label="How it works">
        <Row
          title="The harness calls the provider itself"
          subtitle="There is no gateway in the middle unless you pick the custom kind. Brave, Tavily and SearXNG are called on their own APIs."
        />
        <Row
          title="Keys never leave the server"
          subtitle="The MCP server gets its backend's settings through its own environment at spawn, and the app is only ever told whether a key is stored."
        />
        <Row
          title="Changes reach the next spawn"
          subtitle="A thread spawns its web-search server fresh, so an edit here is live on the next message, revive or reload — not on a turn already running."
        />
      </Group>
    </>
  )
}

/* ── One backend, as a page of its own ── */

export function WebSearchFormPage() {
  const { entryId } = useParams()
  const navigate = useNavigate()
  const { data: rows, isLoading, error } = useSearchProviders()
  const isNew = entryId === "new"
  const row = isNew ? undefined : rows?.find((r) => r.id === entryId)
  const back = () => void navigate(settingsPath("web-search"))

  if (!isNew && isLoading) {
    return (
      <>
        <FormPageHeader title="Web search backend" description="Loading…" onBack={back} />
        <GroupRowsSkeleton rows={5} />
      </>
    )
  }
  if (error) return <ErrorNote error={captureError(error, "Couldn't load the web-search backends")} />
  // A row that is neither new nor found is a stale link, not a form to fill in.
  if (!isNew && !row) return <Navigate to={settingsPath("web-search")} replace />

  return <WebSearchForm row={row} isFirst={(rows?.length ?? 0) === 0} onDone={back} />
}

type Draft = {
  name: string
  kind: SearchKind
  apiKey: string
  baseUrl: string
  maxResults: number
  isDefault: boolean
  searchModel: string
  fetchModel: string
}

function WebSearchForm({ row, isFirst, onDone }: { row: SearchProvider | undefined; isFirst: boolean; onDone: () => void }) {
  const { data: kinds } = useSearchKinds()
  const save = useSaveSearchProvider()
  const check = useCheckSearchProvider()
  const [saveError, setSaveError] = React.useState<InlineError | null>(null)
  const [result, setResult] = React.useState<SearchCheck | null>(null)
  const [draft, setDraft] = React.useState<Draft>(() => ({
    name: row?.name ?? "",
    kind: row?.kind ?? "brave",
    apiKey: "",
    baseUrl: row?.baseUrl ?? "",
    maxResults: row?.maxResults ?? 0,
    isDefault: row?.isDefault ?? isFirst,
    searchModel: row?.searchModel ?? "",
    fetchModel: row?.fetchModel ?? "",
  }))
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }))

  const info = kinds?.find((k) => k.kind === draft.kind)
  const requiresKey = info?.requiresKey ?? false
  /* The server owns each kind's default host (`defaultBaseUrl`); this copy is
     only the placeholder before a row exists, and it had already drifted from
     the server's table once. */
  const defaultHost = defaultHostOf(draft.kind)
  const searchIsLocal = info?.searchIsLocal ?? true
  const control = ROW_CONTROL

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaveError(null)
    try {
      await save.mutateAsync({ id: row?.id ?? null, ...draft })
      onDone()
    } catch (err) {
      setSaveError(captureError(err, "Couldn't save the search backend"))
    }
  }

  /* Check runs against what is *saved*, not the draft — the token the server
     holds is the one it checks with, and a form change that has not been saved
     is not what a thread would use either. */
  const runCheck = async () => {
    if (!row) return
    setResult(null)
    try {
      setResult(await check.mutateAsync({ id: row.id, query: "daedalus agent harness" }))
    } catch (err) {
      setResult({ error: err instanceof Error ? err.message : String(err), hits: [] })
    }
  }

  return (
    <>
      <FormPageHeader
        title={row ? row.name : "New search backend"}
        description="Where the harness's web-search and web-fetch tools get their answers."
        onBack={onDone}
      />
      <PageForm onSubmit={submit}>
        <Group>
          <Row title="Name" subtitle="What this backend is called in the list.">
            <Input
              className={cn(control, "pointer-coarse:h-11")}
              value={draft.name}
              required
              onChange={(e) => set({ name: e.target.value })}
            />
          </Row>
          <Row title="Kind" subtitle={KIND_BLURB[draft.kind]}>
            <div className={control}>
              <Select value={draft.kind} onValueChange={(v) => set({ kind: v as SearchKind })}>
                <SelectTrigger aria-label="Backend kind">
                  <SelectValue>{kindLabel(kinds, draft.kind)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(kinds ?? []).map((k) => (
                    <SelectItem key={k.kind} value={k.kind}>
                      {k.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </Row>
          {/* Firecrawl Local is the case worth saying out loud: it serves the v2
              API on :3002 but forwards /v2/search to Firecrawl Cloud, so a base
              URL of localhost does not keep a search on the box. */}
          {!searchIsLocal && (
            <Field label="Where search runs">
              <Notice tone="warn">
                On Firecrawl Local (the single binary on :3002) <code>/v2/search</code> is
                forwarded to Firecrawl Cloud, keylessly and rate limited — the page fetch
                (<code>/v2/scrape</code>) stays on your machine. Only the self-hosted Docker
                stack searches locally. Set <code>FIRECRAWL_CLOUD=off</code> and search stops
                working altogether.
              </Notice>
            </Field>
          )}
          <Row
            title={requiresKey ? "API key" : "API key (optional)"}
            subtitle={
              row?.hasKey
                ? "Stored — leave empty to keep it."
                : requiresKey
                  ? `${kindLabel(kinds, draft.kind)} will not answer without one.`
                  : "A self-hosted instance usually needs none."
            }
          >
            <Input
              type="password"
              autoComplete="off"
              className={cn(control, "pointer-coarse:h-11")}
              value={draft.apiKey}
              required={requiresKey && !row?.hasKey}
              onChange={(e) => set({ apiKey: e.target.value })}
            />
          </Row>
          <Row title="Base URL" subtitle={defaultHost ? `${defaultHost} unless you run your own.` : "Where the gateway listens."}>
            <Input
              className={cn(control, "pointer-coarse:h-11 font-mono")}
              value={draft.baseUrl}
              placeholder={defaultHost}
              onChange={(e) => set({ baseUrl: e.target.value })}
            />
          </Row>
          <Row title="Results per search" subtitle="0 uses the default — ten.">
            <Input
              type="number"
              min={0}
              max={50}
              className={cn(control, "pointer-coarse:h-11")}
              value={draft.maxResults}
              onChange={(e) => set({ maxResults: Number(e.target.value) || 0 })}
            />
          </Row>

          {draft.kind === "custom" && (
            <>
              <Row title="Search model" subtitle="The model id the gateway serves for /v1/search. Empty uses search-combo.">
                <Input
                  className={cn(control, "pointer-coarse:h-11 font-mono")}
                  value={draft.searchModel}
                  placeholder="search-combo"
                  onChange={(e) => set({ searchModel: e.target.value })}
                />
              </Row>
              <Row title="Fetch model" subtitle="The model id the gateway serves for /v1/web/fetch. Empty uses fetch-combo.">
                <Input
                  className={cn(control, "pointer-coarse:h-11 font-mono")}
                  value={draft.fetchModel}
                  placeholder="fetch-combo"
                  onChange={(e) => set({ fetchModel: e.target.value })}
                />
              </Row>
            </>
          )}

          <Row
            title="Use for search"
            subtitle={isFirst && !row ? "The first backend saved is the default." : "The backend every thread's web-search server answers with."}
          >
            {draft.isDefault && <StatusBadge tone="info">Default</StatusBadge>}
            <Switch
              checked={draft.isDefault}
              disabled={draft.isDefault && isFirst && !row}
              onCheckedChange={(on) => set({ isDefault: on })}
              aria-label="Use this backend for search"
            />
          </Row>
        </Group>

        {row && (
          <Group label="Check">
            <Row
              title="Run a search"
              subtitle="Uses the settings as saved — save first if you have just changed them."
            >
              <Button type="button" variant="secondary" onClick={() => void runCheck()} disabled={check.isPending}>
                <Check /> {check.isPending ? "Searching…" : "Check"}
              </Button>
            </Row>
            {result && (
              <Field label="Result">
                {result.error ? (
                  <ErrorNote error={captureError(new Error(result.error), "The search backend refused the request")} />
                ) : result.hits.length === 0 ? (
                  <Notice tone="neutral">The provider answered, but with no results.</Notice>
                ) : (
                  <div className="space-y-2 text-sm">
                    <div className="text-muted-foreground">{result.hits.length} result(s)</div>
                    {result.hits.slice(0, 3).map((h) => (
                      <div key={h.url} className="space-y-0.5">
                        <div className="font-medium">{h.title || h.url}</div>
                        <div className="truncate font-mono text-xs text-muted-foreground">{h.url}</div>
                      </div>
                    ))}
                  </div>
                )}
              </Field>
            )}
          </Group>
        )}

        <FormActions busy={save.isPending} onCancel={onDone} error={saveError} />
      </PageForm>
    </>
  )
}
