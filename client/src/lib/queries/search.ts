/* ── Web-search backends (Settings › Web search) ──
   The stored backends the built-in `web-search` MCP server answers through. Read
   by the settings page; the spawn path reads the default row on the server
   (`defaultSearchProvider`), so nothing here is on a thread's critical path.

   A row never carries its key — only `hasKey` — so the form cannot round-trip a
   value it was never given, and a blank `apiKey` on save means "keep the
   stored one". */
import { api } from "@/lib/settings"
import { scope } from "./keys"
import { useApiMutation, useApiQuery } from "./helpers"
import { useServer } from "@/lib/server-context"
import type { ServerSettings } from "@/lib/settings"

export type SearchKind = "custom" | "searxng" | "brave" | "tavily" | "firecrawl"

export interface SearchProvider {
  id: string
  name: string
  kind: SearchKind
  /** Empty when the kind's default host is in use — `defaultBaseUrl` is that host. */
  baseUrl: string
  defaultBaseUrl: string
  hasKey: boolean
  maxResults: number
  isDefault: boolean
  /** `custom` only. */
  searchModel: string
  /** `custom` only. */
  fetchModel: string
}

export interface SearchProviderInput {
  name: string
  kind: SearchKind
  apiKey: string
  baseUrl: string
  maxResults: number
  isDefault: boolean
  searchModel: string
  fetchModel: string
}

/** The kind's label and whether it needs a key — the server's list, so a new
    kind is one edit on the server and none here. */
export interface SearchKindInfo {
  kind: SearchKind
  label: string
  requiresKey: boolean
  /** Whether this kind searches on the machine it points at. False for
      Firecrawl, whose Local build forwards `/v2/search` to Firecrawl Cloud. */
  searchIsLocal: boolean
}

export interface SearchCheck {
  /** The provider's own words when it answered with a failure. */
  error: string | null
  hits: { title: string; url: string; description: string }[]
}

export const searchProvidersKey = (s: ServerSettings) => scope(s).concat(["search-providers"])
export const searchKindsKey = (s: ServerSettings) => scope(s).concat(["search-providers", "kinds"])

export const useSearchProviders = () =>
  useApiQuery<SearchProvider[]>(searchProvidersKey(useServer()), "/api/search-providers")

export const useSearchKinds = () =>
  useApiQuery<SearchKindInfo[]>(searchKindsKey(useServer()), "/api/search-providers/kinds")

/** The backend a spawn would use: the default, else the only row. */
export const defaultSearchProvider = (
  rows: readonly SearchProvider[] | undefined,
): SearchProvider | undefined => rows?.find((r) => r.isDefault) ?? rows?.[0]

export const useSaveSearchProvider = () =>
  useApiMutation<{ id: string | null } & SearchProviderInput, SearchProvider>(
    [searchProvidersKey(useServer())],
    (settings, { id, ...body }) =>
      api(settings, id ? `/api/search-providers/${id}` : "/api/search-providers", {
        method: id ? "PUT" : "POST",
        body: JSON.stringify(body),
      }),
  )

export const useDeleteSearchProvider = () =>
  useApiMutation<string, unknown>([searchProvidersKey(useServer())], (settings, id) =>
    api(settings, `/api/search-providers/${id}`, { method: "DELETE" }),
  )

/** Check means *search now*: the stored row, its stored key, one real query.
    Not a cache-keyed mutation — its answer is about one row at one moment, and
    storing it would make a fixed key look broken. */
export const useCheckSearchProvider = () =>
  useApiMutation<{ id: string; query: string }, SearchCheck>(
    [],
    (settings, { id, query }) =>
      api(settings, `/api/search-providers/${id}/check`, {
        method: "POST",
        body: JSON.stringify({ query }),
      }),
  )
