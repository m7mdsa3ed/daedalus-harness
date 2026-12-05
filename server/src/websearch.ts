/*
 * The web-search backends the built-in `web-search` MCP server answers against.
 *
 * This is the *shared* half — the provider protocols, the API calls and the hit
 * formatting — and it is deliberately free of harness internals and free of
 * import-time side effects, because it is imported by two processes with two
 * different config sources:
 *
 *   - the MCP server subprocess (`websearch-mcp.ts`), which receives the
 *     backend's settings through `process.env` (the env the harness declared on
 *     the `McpServerStdio` entry at spawn), and
 *   - the harness itself, which needs `toMcpServerEnv` to build that env from a
 *     stored row (`search-providers.ts`) and `testProvider` to answer the
 *     Settings page's Check.
 *
 * Every function takes an explicit `env`/`SearchProvider` object rather than
 * reading ambient globals, so a caller can supply whatever source it owns.
 * Nothing here knows what the database is, and nothing here mutates process
 * state.
 *
 * There used to be one protocol here: the `/v1/search` + `/v1/web/fetch` pair a
 * gateway serves (9router, cc-cli's `webproxy.ts`). That is `kind: "custom"`
 * now — one branch beside the vendors' own APIs, so the MCP answers with no
 * gateway in front of it when the person would rather call Brave or Tavily or a
 * SearXNG instance directly.
 */

export const FETCH_CHAR_LIMIT = 15_000;
const TOOL_TIMEOUT_MS = 20_000;
const DEFAULT_SEARCH_COUNT = 10;
const MAX_SEARCH_COUNT = 50;

/** Name of the harness's own `web-search` MCP server, both as the agent sees it
    (`mcp__web-search__web_search`) and as the `McpServerStdio.name` key. */
export const WEB_SEARCH_SERVER_NAME = "web-search";

/** The kinds of backend a row may name. `custom` is the gateway pair above;
    the others are a vendor's own API, called directly. */
export const SEARCH_KINDS = ["custom", "searxng", "brave", "tavily", "firecrawl"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export const isSearchKind = (value: string): value is SearchKind =>
  (SEARCH_KINDS as readonly string[]).includes(value);

/** The env vars a spawned `web-search` MCP server reads. The harness maps a
    stored provider row onto these (see `toMcpServerEnv`). */
export const SEARCH_ENV_KEYS = [
  "WEB_SEARCH_KIND",
  "WEB_SEARCH_API_BASE_URL",
  "WEB_SEARCH_API_TOKEN",
  "WEB_SEARCH_MODEL",
  "WEB_FETCH_MODEL",
  "WEB_SEARCH_MAX_RESULTS",
] as const;

/** A backend as both processes see it: what a row is, minus the id and name. */
export interface SearchProvider {
  kind: SearchKind;
  /** Empty means the kind's default host (`defaultBaseUrl`). */
  baseUrl: string;
  apiKey: string;
  /** 0 means the kind's default. */
  maxResults: number;
  /** `custom` only: the model id its gateway serves for `/v1/search`. */
  searchModel?: string;
  /** `custom` only: the model id its gateway serves for `/v1/web/fetch`. */
  fetchModel?: string;
}

/** The host each kind defaults to when a row names none. `searxng` is the one
    with no sensible default — an instance is something somebody runs — so it
    falls back to the conventional local port and fails loudly if nothing is
    listening, which is the honest answer for a URL the person still has to
    fill in. */
export function defaultBaseUrl(kind: SearchKind): string {
  switch (kind) {
    case "searxng": return "http://localhost:8888";
    case "brave": return "https://api.search.brave.com/res/v1";
    case "tavily": return "https://api.tavily.com";
    /* Firecrawl Cloud's own host. A **local** instance (Firecrawl Local serves
       the same v2 API on :3002) is a base URL on the row — see the note on
       `firecrawl` in `searchRaw` for what each can answer. */
    case "firecrawl": return "https://api.firecrawl.dev";
    // A custom gateway is expected to be a local server; there is no public
    // one to default to, and an empty base is a configuration error the env
    // reader reports rather than a request against the wrong host.
    case "custom": return "";
  }
}

/** Whether the kind needs an API key to answer. `searxng` and `custom` are
    usually self-hosted and decide that themselves, so an empty key is not an
    error — the request simply carries no credential. */
export function kindRequiresKey(kind: SearchKind): boolean {
  return kind === "brave" || kind === "tavily" || kind === "firecrawl";
}

/** Whether a kind's `/search` answers on the machine it points at. Firecrawl is
    the one that depends: **Firecrawl Local** (the single binary on :3002) does
    not search locally — it forwards `/v2/search` to Firecrawl Cloud, keylessly
    and rate limited — while the self-hosted Docker stack searches on your own
    infrastructure (Google by default, or a SearXNG via `SEARXNG_ENDPOINT`).
    The client says so on the Kind menu rather than letting a person find out
    from an empty result list. */
export function searchIsLocalOnly(kind: SearchKind): boolean {
  return kind === "firecrawl";
}

/** The result count a kind should ask for. */
export function resultCount(provider: Pick<SearchProvider, "maxResults">): number {
  const n = provider.maxResults || DEFAULT_SEARCH_COUNT;
  return Math.max(1, Math.min(n, MAX_SEARCH_COUNT));
}

/** Read the env a spawned server expects into a `SearchProvider`. Throws on a
    missing base URL where the kind has no default — a misconfigured thread
    should say so, not silently come back empty. */
export function readSearchEnv(env: NodeJS.ProcessEnv): SearchProvider {
  const kind = env.WEB_SEARCH_KIND ?? "";
  if (!isSearchKind(kind)) {
    throw new Error(`web-search is missing or has an unknown kind: ${kind || "(unset)"}`);
  }
  const base = (env.WEB_SEARCH_API_BASE_URL || "").replace(/\/$/, "");
  if (!base && !defaultBaseUrl(kind)) {
    throw new Error("web-search is missing env: WEB_SEARCH_API_BASE_URL");
  }
  return {
    kind,
    baseUrl: base,
    apiKey: env.WEB_SEARCH_API_TOKEN ?? "",
    maxResults: Number(env.WEB_SEARCH_MAX_RESULTS) || 0,
    // `custom` only: its gateway routes `/v1/search` and `/v1/web/fetch` by
    // model id and answers 400 to a request that names none.
    ...(kind === "custom"
      ? { searchModel: env.WEB_SEARCH_MODEL ?? "", fetchModel: env.WEB_FETCH_MODEL ?? "" }
      : {}),
  };
}

/** The `McpServerStdio.env` pairs a spawned `web-search` server gets. Each key
    is in `SEARCH_ENV_KEYS`. The library row stores none of these — they are
    injected at spawn so a backend edit is live, never a stale cached token. */
export function toMcpServerEnv(cfg: {
  kind: SearchKind;
  baseUrl: string;
  apiKey: string;
  searchModel?: string;
  fetchModel?: string;
  maxResults?: number;
}): { name: string; value: string }[] {
  return [
    { name: "WEB_SEARCH_KIND", value: cfg.kind },
    { name: "WEB_SEARCH_API_BASE_URL", value: cfg.baseUrl },
    { name: "WEB_SEARCH_API_TOKEN", value: cfg.apiKey },
    { name: "WEB_SEARCH_MODEL", value: cfg.searchModel ?? "" },
    { name: "WEB_FETCH_MODEL", value: cfg.fetchModel ?? "" },
    { name: "WEB_SEARCH_MAX_RESULTS", value: String(cfg.maxResults ?? 0) },
  ];
}

export type Hit = { title: string; url: string; description: string };

/** A provider's answer, already normalised. `error` is a provider that
    answered with a failure it described in its own words. */
export type SearchOutcome = { hits: Hit[]; error?: string };

async function requestJson(
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: unknown },
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: init.method,
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.headers ?? {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(TOOL_TIMEOUT_MS),
  });
  if (!res.ok) {
    // A 4xx from a search API carries the reason in its body; the status alone
    // ("400") is what makes a bad query indistinguishable from a bad key.
    const detail = (await res.text().catch(() => "")).slice(0, 300).trim();
    throw new Error(`search API returned ${res.status}${detail ? `: ${detail}` : ""}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

const url = (provider: SearchProvider): string => provider.baseUrl || defaultBaseUrl(provider.kind);

/** Each kind's `/search` call, returning raw JSON. The shapes are the vendors'
    own; `toHits` reads every one of them. */
async function searchRaw(provider: SearchProvider, query: string): Promise<unknown> {
  const count = resultCount(provider);
  const base = url(provider);
  const auth: Record<string, string> = provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {};

  switch (provider.kind) {
    /* The gateway pair: `/v1/search` answers `{ results: [...] }`. */
    case "custom":
      return requestJson(`${base}/v1/search`, {
        method: "POST",
        headers: auth,
        body: { model: provider.searchModel ?? "", query, search_type: "web", max_results: count },
      });

    /* SearXNG answers `{ results: [{ title, url, content }] }`, at /search, and
       wants a format: json. An instance usually answers unauthenticated. */
    case "searxng":
      return requestJson(
        `${base}/search?q=${encodeURIComponent(query)}&format=json&language=auto&safesearch=0&categories=general`,
        { method: "GET", headers: auth },
      );

    /* Brave answers `{ web: { results: [{ title, url, description }] } }`. */
    case "brave":
      return requestJson(
        `${base}/web/search?q=${encodeURIComponent(query)}&count=${count}`,
        { method: "GET", headers: { "x-subscription-token": provider.apiKey, accept: "application/json" } },
      );

    /* Tavily's search is a POST and answers `{ results: [{ title, url,
       content }] }`. */
    case "tavily":
      return requestJson(`${base}/search`, {
        method: "POST",
        headers: auth,
        body: { api_key: provider.apiKey, query, max_results: count },
      });

    /* Firecrawl v2 answers `{ success, data: { web: [{ title, description, url,
       markdown }] } }` — `data.web`, not `web.results`, which is why
       `toHits` learned a fourth envelope. `sources: ["web"]` keeps it to the
       one kind of result the tool promises; `sources` also takes `news` and
       `images`, which come back under their own keys. */
    case "firecrawl":
      return requestJson(`${base}/v2/search`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: { query, limit: count, sources: ["web"] },
      });
  }
}

/** The list a provider's answer holds, whichever envelope it came in. Ordered
    so an *array* wins over an object at the same key: Firecrawl v2 puts an
    object at `data` whose `web` is the list, and a bare `data` test would
    hand `toHits` that object and read no results out of it. */
const itemsOf = (raw: unknown): unknown[] => {
  const r = raw as {
    results?: unknown;
    data?: unknown;
    web?: { results?: unknown };
  };
  const candidates = [
    r?.results,
    r?.web?.results,
    // Firecrawl v2: `data` is an object whose `web` is the list.
    (r?.data as { web?: unknown } | undefined)?.web,
    r?.data,
  ];
  return (candidates.find((c) => Array.isArray(c)) as unknown[]) ?? [];
};

export function toHits(raw: unknown): Hit[] {
  const items = itemsOf(raw);
  return (Array.isArray(items) ? items : []).map((h) => {
    const o = (h ?? {}) as Record<string, unknown>;
    return {
      title: String(o.title ?? o.name ?? ""),
      url: String(o.url ?? o.link ?? ""),
      description: stripTags(String(o.description ?? o.snippet ?? o.content ?? o.text ?? "")),
    };
  });
}

/** Search, returning the failure instead of throwing so the tool still answers
    and the agent can react. */
export async function searchProvider(provider: SearchProvider, query: string): Promise<SearchOutcome> {
  try {
    return { hits: toHits(await searchRaw(provider, query)) };
  } catch (err) {
    return { hits: [], error: (err as Error).message };
  }
}

/** Numbered title/url/snippet list — what a model reads best. */
export function formatHits(hits: Hit[]): string {
  if (hits.length === 0) return "No results.";
  return hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.description}`).join("\n\n");
}

/** Search, formatted for the model. Errors are folded into the returned text. */
export async function runSearch(provider: SearchProvider, query: string): Promise<string> {
  const { hits, error } = await searchProvider(provider, query);
  return error ? `Error: ${error}.` : formatHits(hits);
}

/** Strip HTML and decode the numeric/named entities a snippet is littered with,
    collapsing whitespace so the model gets readable prose, not markup. */
export function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    // Brave snippets are full of &#x27; and &#39; — decode numerics before the
    // named ones so &amp;#39; can't turn into a stray quote.
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const unwrapText = (v: unknown): string =>
  typeof v === "string"
    ? v
    : v && typeof v === "object"
      ? unwrapText((v as Record<string, unknown>).text ?? (v as Record<string, unknown>).content ?? (v as Record<string, unknown>).markdown)
      : "";

/** `custom`'s `/v1/web/fetch`: the gateway renders the page and answers
    `content`/`text`/`markdown`, sometimes nested as `{ format, text }`. */
async function fetchViaGateway(provider: SearchProvider, target: string, fetchModel: string | undefined): Promise<string> {
  const base = url(provider);
  const raw = await requestJson(`${base}/v1/web/fetch`, {
    method: "POST",
    headers: provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {},
    body: { model: fetchModel, url: target, format: "markdown" },
  });
  const o = raw as Record<string, unknown>;
  return (
    unwrapText(o.content) ||
    unwrapText(o.text) ||
    unwrapText(o.markdown) ||
    unwrapText((o.data as Record<string, unknown> | undefined)?.content)
  );
}

/** Firecrawl v2's scrape: `POST /v2/scrape` answers `{ success, data: {
    markdown, metadata: { title, statusCode } } }`. With `onlyMainContent` the
    markdown is the article and not the navigation, which is the whole reason to
    route a fetch through it. A page that came back at `statusCode` >= 400 is
    reported as such rather than returned as an empty document. */
async function fetchViaFirecrawl(provider: SearchProvider, target: string): Promise<string> {
  const raw = await requestJson(`${url(provider)}/v2/scrape`, {
    method: "POST",
    headers: { ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}) },
    body: { url: target, formats: ["markdown"], onlyMainContent: true },
  });
  const data = (raw as { data?: Record<string, unknown> }).data ?? {};
  const meta = (data.metadata ?? {}) as Record<string, unknown>;
  const status = Number(meta.statusCode ?? 200);
  if (status >= 400) throw new Error(`page returned ${status}`);
  const text = unwrapText(data.markdown) || unwrapText(data.html);
  if (!text) throw new Error("Firecrawl returned no content for this page");
  return text;
}

/** Read a page and return its prose. Brave, Tavily and SearXNG are fetched by
    the harness itself and reduced to text here — none of them offers a
    page-rendering endpoint, and adding a rendering dependency to a subprocess
    whose job is two tools is the wrong trade. `custom` keeps the gateway's
    fetch, and `firecrawl` gets its own scrape, because those are the two that
    render JavaScript. */
async function fetchDirect(target: string): Promise<string> {
  const res = await fetch(target, {
    headers: { "user-agent": "daedalus-web-fetch/1.0 (+harness)", accept: "text/html,text/plain;q=0.9,*/*;q=0.1" },
    redirect: "follow",
    signal: AbortSignal.timeout(TOOL_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`page returned ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  const body = await res.text();
  // Plain text and JSON are already readable; only markup needs stripping.
  if (!/html|xml/i.test(type)) return body.trim();
  return stripTags(
    body
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(nav|header|footer|aside|form|script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " "),
  );
}

/** Fetch a URL as readable text, truncated to `FETCH_CHAR_LIMIT`. */
export async function runFetch(provider: SearchProvider, target: string): Promise<string> {
  if (!/^https?:\/\//i.test(target)) return "Error: only http(s) URLs are supported.";
  try {
    const text =
      provider.kind === "custom"
        ? await fetchViaGateway(provider, target, provider.fetchModel)
        : provider.kind === "firecrawl"
          ? await fetchViaFirecrawl(provider, target)
          : await fetchDirect(target);
    return text.length > FETCH_CHAR_LIMIT ? text.slice(0, FETCH_CHAR_LIMIT) + "\n\n[truncated]" : text;
  } catch (err) {
    return `Error: ${(err as Error).message}.`;
  }
}

/** What Settings › Web search's Check runs: one real search against the row as
    saved, reporting either hits or the provider's own words. Not routed through
    `runSearch`, whose text formatting is the model's and not a form's. */
export async function testProvider(provider: SearchProvider, query: string): Promise<SearchOutcome> {
  return searchProvider(provider, query || "daedalus harness");
}
