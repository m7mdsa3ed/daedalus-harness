import { randomUUID } from "node:crypto";
import { asc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { appSettings, db, searchProviders as searchProvidersTable } from "./db/index.js";
import { readWebSearch, type WebSearchConfig } from "./config.js";
import {
  SEARCH_KINDS,
  defaultBaseUrl,
  kindRequiresKey,
  type SearchKind,
  type SearchProvider,
} from "./websearch.js";

/**
 * The web-search backends, stored — the half of `websearch.ts` that knows the
 * database.
 *
 * A row is what the person configured; `SearchProvider` is what the MCP server
 * is told at spawn. The mapping is one function (`toProvider`) and it is the
 * only place the two shapes are allowed to differ: a row carries an id, a name,
 * a default flag and a created/updated stamp that mean nothing to a subprocess
 * whose whole configuration is six env vars.
 *
 * This used to be one block in `data/config.json`. `migrateLegacyConfig` writes
 * that block in as a `custom` row on the first boot that finds it, so an
 * install that was working before this existed keeps working — search does not
 * silently stop because the setting it used moved house.
 */

export const SEARCH_KIND_LABELS: Record<SearchKind, string> = {
  brave: "Brave Search",
  tavily: "Tavily",
  searxng: "SearXNG",
  firecrawl: "Firecrawl",
  custom: "Custom gateway (9router, cc-cli)",
};

/** A backend as the browser sees it: everything but the key. */
export interface SearchProviderView {
  id: string;
  name: string;
  kind: SearchKind;
  /** Empty when the kind's default host is in use; the client shows that. */
  baseUrl: string;
  /** The host that `baseUrl` empty falls back to — so the form can show it. */
  defaultBaseUrl: string;
  hasKey: boolean;
  maxResults: number;
  isDefault: boolean;
  searchModel: string;
  fetchModel: string;
}

export const SearchProviderInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  kind: z.enum(SEARCH_KINDS),
  /** Empty keeps the stored key — it is never shown back, so the form cannot
      round-trip it. */
  apiKey: z.string().trim().default(""),
  baseUrl: z.string().trim().default(""),
  maxResults: z.number().int().min(0).max(50).default(0),
  isDefault: z.boolean().default(false),
  /** `custom` only. Trimmed to "" for every other kind on save. */
  searchModel: z.string().trim().default(""),
  fetchModel: z.string().trim().default(""),
});
export type SearchProviderInput = z.infer<typeof SearchProviderInputSchema>;

const view = (row: typeof searchProvidersTable.$inferSelect, defaultSearch: string, defaultFetch: string): SearchProviderView => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  baseUrl: row.baseUrl,
  defaultBaseUrl: defaultBaseUrl(row.kind),
  hasKey: row.apiKey !== "",
  maxResults: row.maxResults,
  isDefault: row.isDefault,
  searchModel: row.kind === "custom" ? row.searchModel || defaultSearch : "",
  fetchModel: row.kind === "custom" ? row.fetchModel || defaultFetch : "",
});

/* `custom` asks its gateway which model serves search and which serves fetch.
   The values came from config.json before this table, and they have defaults
   there too (`search-combo`/`fetch-combo` are what 9router names them), so a
   row that leaves them empty keeps answering on an install that already had a
   working block. */
const legacyModels = (legacy: WebSearchConfig | undefined) => ({
  search: legacy?.searchModel || "search-combo",
  fetch: legacy?.fetchModel || "fetch-combo",
});

export async function listSearchProviders(): Promise<SearchProviderView[]> {
  const legacy = legacyModels(readWebSearch());
  const rows = await db.select().from(searchProvidersTable).orderBy(asc(searchProvidersTable.createdAt));
  return rows.map((r) => view(r, legacy.search, legacy.fetch));
}

/** The backend a spawn uses: the default row, else the only one. Undefined when
    nothing is configured — which is what makes the library row resolve to
    nothing rather than advertising a tool that cannot answer. */
export async function defaultSearchProvider(): Promise<(SearchProvider & { id: string; name: string }) | undefined> {
  const legacy = legacyModels(readWebSearch());
  const rows = await db.select().from(searchProvidersTable).orderBy(asc(searchProvidersTable.createdAt));
  const row = rows.find((r) => r.isDefault) ?? rows[0];
  if (!row) return undefined;
  return { id: row.id, name: row.name, ...providerOfRow(row, legacy.search, legacy.fetch) };
}

/** A stored row as the provider the MCP server speaks to. Reads the row, not a
    view: a view is the browser's shape and deliberately carries no key, and this
    is the one caller that needs one. The custom model ids keep the legacy
    defaults when the row names none, so a served-migrated install answers as it
    did before. */
function providerOfRow(
  row: typeof searchProvidersTable.$inferSelect,
  defaultSearch: string,
  defaultFetch: string,
): SearchProvider {
  return {
    kind: row.kind,
    baseUrl: row.baseUrl,
    apiKey: row.apiKey,
    maxResults: row.maxResults,
    searchModel: row.kind === "custom" ? row.searchModel || defaultSearch : undefined,
    fetchModel: row.kind === "custom" ? row.fetchModel || defaultFetch : undefined,
  };
}

/** Save a row. The key is kept when the form leaves it blank (it is never sent
    back), and the first row saved is the default whatever it asked — the same
    bargain `saveVoiceProvider` makes, and for the same reason: with one backend
    there is no other candidate. */
export async function saveSearchProvider(id: string | null, input: SearchProviderInput): Promise<SearchProviderView> {
  if (kindRequiresKey(input.kind) && !input.apiKey && !(id && (await rowById(id))?.apiKey)) {
    throw new Error(`${SEARCH_KIND_LABELS[input.kind]} needs an API key`);
  }
  const existing = id ? await rowById(id) : undefined;
  if (id && !existing) throw new Error("unknown provider");

  const count = (await db.select().from(searchProvidersTable)).length;
  /* The first row saved is the default whatever it asked. A sole *existing* row
     cannot stop being it — with one backend there is no other candidate to fall
     back to — which is the update case, not a second row arriving. Asking for
     it on any other save takes it from whoever holds it. */
  const isDefault = input.isDefault || count === 0 || (count === 1 && existing !== undefined);
  const now = Date.now();
  const row = {
    id: existing?.id ?? randomUUID(),
    name: input.name,
    kind: input.kind,
    baseUrl: input.baseUrl,
    apiKey: input.apiKey || existing?.apiKey || "",
    maxResults: input.maxResults,
    isDefault: isDefault || (existing?.isDefault ?? false),
    searchModel: input.searchModel,
    fetchModel: input.fetchModel,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const saved = await db.transaction(async (tx) => {
    if (row.isDefault) await tx.update(searchProvidersTable).set({ isDefault: false });
    return (await tx
      .insert(searchProvidersTable)
      .values(row)
      /* The upsert's `set` carries no `apiKey`: a row whose key came from
         `existing` already holds the right one, and Drizzle cannot say "keep
         the column" for a value it is also inserting. */
      .onConflictDoUpdate({ target: searchProvidersTable.id, set: { ...row, apiKey: existing?.apiKey || row.apiKey } })
      .returning())[0];
  });
  const legacy = legacyModels(readWebSearch());
  return view(saved, legacy.search, legacy.fetch);
}

/** Remove a row; if it was the default, the oldest survivor takes over so a
    spawn never has to cope with rows that exist and no default among them. */
export async function deleteSearchProvider(id: string): Promise<boolean> {
  const gone = await db.delete(searchProvidersTable).where(eq(searchProvidersTable.id, id)).returning();
  if (!gone.length) return false;
  if (gone[0].isDefault) {
    const [next] = await db.select().from(searchProvidersTable).orderBy(asc(searchProvidersTable.createdAt)).limit(1);
    if (next) await db.update(searchProvidersTable).set({ isDefault: true }).where(eq(searchProvidersTable.id, next.id));
  }
  return true;
}

/** Re-read one row with its key — the save path and the Check. */
async function rowById(id: string) {
  return (await db.select().from(searchProvidersTable).where(eq(searchProvidersTable.id, id)))[0];
}

/** The Check: one real search with the row as stored, its key included. */
export async function searchProviderById(id: string): Promise<SearchProvider | undefined> {
  const row = await rowById(id);
  if (!row) return undefined;
  return {
    kind: row.kind,
    baseUrl: row.baseUrl,
    apiKey: row.apiKey,
    maxResults: row.maxResults,
    searchModel: row.searchModel,
    fetchModel: row.fetchModel,
  };
}

/**
 * Write `data/config.json`'s old `webSearch` block in as a `custom` row, once.
 *
 * Runs at boot, behind a one-time flag rather than a check for an empty table —
 * that is what keeps a person who deletes the migrated backend from being
 * handed it back on the next restart. The block in the file is what a *fresh*
 * migration reads, not a thing this re-applies, and the file is left where it
 * is: it is bootstrap, and a downgrade still finds the config it wrote.
 */
const MIGRATED_KEY = "searchProviders.legacyMigrated";

export async function migrateLegacyConfig(): Promise<void> {
  /* A one-time flag, not "is the table empty": a person who deletes the
     migrated backend is not handed it back on the next restart, which is what
     an emptiness test does and what makes a config block undeletable. */
  if ((await db.select().from(appSettings).where(eq(appSettings.key, MIGRATED_KEY)).limit(1))[0]) return;
  const legacy = readWebSearch();
  if (!legacy?.searchApiBaseUrl) return;
  const now = Date.now();
  try {
    /* One transaction: the flag is what makes this once, so a row without it
       would be a migration that runs again on the next boot. */
    await db.transaction(async (tx) => {
      await tx.insert(searchProvidersTable).values({
        id: randomUUID(),
        name: "Custom gateway",
        kind: "custom",
        baseUrl: legacy.searchApiBaseUrl,
        apiKey: legacy.searchApiToken ?? "",
        maxResults: 10,
        isDefault: true,
        searchModel: legacy.searchModel ?? "",
        fetchModel: legacy.fetchModel ?? "",
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(appSettings).values({ key: MIGRATED_KEY, value: "1" }).onConflictDoNothing();
    });
    console.log("[websearch] migrated data/config.json webSearch into a search provider row");
  } catch (err) {
    // A boot that cannot write this must not fail: search is one feature, and
    // the file it came from still holds the same settings.
    console.error("[websearch] could not migrate the legacy webSearch block:", err);
  }
}
