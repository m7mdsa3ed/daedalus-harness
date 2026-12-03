import type { Hono } from "hono";
import {
  SearchProviderInputSchema,
  SEARCH_KIND_LABELS,
  deleteSearchProvider,
  listSearchProviders,
  saveSearchProvider,
  searchProviderById,
} from "../search-providers.js";
import { SEARCH_KINDS, kindRequiresKey, searchIsLocalOnly, testProvider, type SearchKind } from "../websearch.js";

/* ── The web-search backends (Settings › Web search) ──
   The stored rows the built-in `web-search` MCP server answers through. Read by
   the settings page; the spawn path reads the default row itself
   (`defaultSearchProvider`), so nothing here is on a thread's critical path.

   The key is never sent to a browser: a row says `hasKey`, and a blank `apiKey`
   on save means "keep the stored one". That is the same bargain every other
   credentialed row in the app makes, and it is why the form cannot round-trip
   the value it was never given. */

export function searchProviderRoutes(app: Hono): void {
  /* The kinds, their labels and their default hosts — so the form's Kind menu
     is the server's list and a new kind is one edit here, not a second one in
     the client. `requiresKey` is what the form marks a field mandatory on. */
  app.get("/api/search-providers/kinds", (c) =>
    c.json(
      SEARCH_KINDS.map((kind) => ({
        kind,
        label: SEARCH_KIND_LABELS[kind],
        requiresKey: kindRequiresKey(kind),
        /* Whether this kind's `/search` answers on the machine it points at.
           False for Firecrawl, whose Local build forwards search to its Cloud —
           the form says so instead of leaving an empty result list to explain
           it. */
        searchIsLocal: !searchIsLocalOnly(kind),
      })),
    ),
  );

  app.get("/api/search-providers", async (c) => c.json(await listSearchProviders()));

  app.post("/api/search-providers", async (c) => {
    const parsed = SearchProviderInputSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    try {
      return c.json(await saveSearchProvider(null, parsed.data), 201);
    } catch (err) {
      return c.json({ error: errText(err) }, 400);
    }
  });

  app.put("/api/search-providers/:id", async (c) => {
    const parsed = SearchProviderInputSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    try {
      return c.json(await saveSearchProvider(c.req.param("id"), parsed.data));
    } catch (err) {
      const message = errText(err);
      return c.json({ error: message }, message === "unknown provider" ? 404 : 400);
    }
  });

  app.delete("/api/search-providers/:id", async (c) =>
    (await deleteSearchProvider(c.req.param("id"))) ? c.json({ ok: true }) : c.json({ error: "not found" }, 404),
  );

  /* Check means *search now*: the stored row, its stored key, one real query.
     It answers with the hits or the provider's own words, and a failure is a
     200 with `error` set — a backend that ran and refused is a reading about
     the row, not a broken request (`mcp-check.ts` makes the same distinction). */
  app.post("/api/search-providers/:id/check", async (c) => {
    const provider = await searchProviderById(c.req.param("id"));
    if (!provider) return c.json({ error: "not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { query?: unknown };
    const query = typeof body.query === "string" ? body.query : "";
    const outcome = await testProvider(provider, query);
    return c.json({ hits: outcome.hits, error: outcome.error ?? null });
  });
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Kept so `SearchKind` is referenced by the module that validates it — the
    kinds list above is the only place the client learns the vocabulary. */
export type { SearchKind };
