// Self-check for the harness's own `web-search` MCP server: linked through a
// `builtin` library row that stores nothing, and synthesized at spawn from the
// stored backend rows. The pieces worth proving:
//   - toMcpServerEnv maps a provider row onto the stdio env vars.
//   - websearchServer() returns null when no backend is configured, and the
//     synthesized stdio def (node + path to the MCP server file + live env)
//     when one is.
//   - the library gate: a thread gets the server only when a builtin row is
//     linked, and a linked row resolves to nothing while no backend exists — a
//     tool that cannot answer is not advertised.
//   - the default rule: the first row saved is the default, and deleting the
//     default hands it to the oldest survivor.
//   - the legacy config.json block becomes a `custom` row, once, and a deleted
//     migrated row is not handed back on the next boot.
//   - the kinds' default hosts and key requirements.
// Run: pnpm test:websearch
import "./require-temp-data.js";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DATA = process.env.DAEDALUS_DATA_DIR!;
// A stale config.json from a previous run would flip the "unconfigured"
// assertion, so start clean the way workspace-fs.test.ts does.
rmSync(DATA, { recursive: true, force: true });
mkdirSync(DATA, { recursive: true });

const { websearchServer, mcpServersFor } = await import("../src/sessions.js");
const { mcpServers } = await import("../src/library.js");
const { toMcpServerEnv, readSearchEnv, SEARCH_ENV_KEYS, WEB_SEARCH_SERVER_NAME, defaultBaseUrl, kindRequiresKey, toHits, searchIsLocalOnly } =
  await import("../src/websearch.js");
const { saveSearchProvider, deleteSearchProvider, listSearchProviders, defaultSearchProvider, migrateLegacyConfig } =
  await import("../src/search-providers.js");
/* The suite shares ONE scratch database and runs one file at a time, so a row
   left by an earlier run would make "the first row saved is the default" a lie.
   The tables this file owns are emptied here, the way the others do it. */
const { appSettings, db, searchProviders: searchProvidersTable } = await import("../src/db/index.js");
await db.delete(searchProvidersTable);
await db.delete(appSettings);

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}\n    ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

function writeConfig(webSearch?: Record<string, string>) {
  writeFileSync(
    join(DATA, "config.json"),
    JSON.stringify({
      token: "x",
      host: "127.0.0.1",
      port: 8799,
      sessionIdleMinutes: 30,
      ...(webSearch ? { webSearch } : {}),
    }),
  );
}

const base = {
  name: "Brave",
  kind: "brave" as const,
  apiKey: "brave-key",
  baseUrl: "",
  maxResults: 10,
  isDefault: false,
  searchModel: "",
  fetchModel: "",
};

await test("toMcpServerEnv maps a provider to the env vars", () => {
  const pairs = toMcpServerEnv({
    kind: "custom",
    baseUrl: "http://localhost:20128",
    apiKey: "secret",
    searchModel: "search-combo",
    fetchModel: "fetch-combo",
    maxResults: 7,
  });
  assert.deepEqual(pairs.map((p) => p.name), [...SEARCH_ENV_KEYS]);
  assert.deepEqual(Object.fromEntries(pairs.map((p) => [p.name, p.value])), {
    WEB_SEARCH_KIND: "custom",
    WEB_SEARCH_API_BASE_URL: "http://localhost:20128",
    WEB_SEARCH_API_TOKEN: "secret",
    WEB_SEARCH_MODEL: "search-combo",
    WEB_FETCH_MODEL: "fetch-combo",
    WEB_SEARCH_MAX_RESULTS: "7",
  });
});

await test("readSearchEnv reads back what toMcpServerEnv wrote, model ids included", () => {
  /* The spawned server reads its backend from this env. Dropping the model ids
     here sent `model: ""` to a custom gateway, which answers 400 "Missing
     required field: provider (or model)" to every search and fetch. */
  const cfg = {
    kind: "custom" as const,
    baseUrl: "http://localhost:20128",
    apiKey: "secret",
    searchModel: "search-combo",
    fetchModel: "fetch-combo",
    maxResults: 7,
  };
  const env = Object.fromEntries(toMcpServerEnv(cfg).map((p) => [p.name, p.value]));
  assert.deepEqual(readSearchEnv(env), cfg);
  const brave = readSearchEnv({ ...env, WEB_SEARCH_KIND: "brave" });
  assert.equal(brave.searchModel, undefined, "only custom carries model ids");
});

await test("kinds carry a default host, and only the vendors demand a key", () => {
  assert.equal(defaultBaseUrl("brave"), "https://api.search.brave.com/res/v1");
  assert.equal(defaultBaseUrl("tavily"), "https://api.tavily.com");
  assert.equal(defaultBaseUrl("custom"), "", "a gateway has no public default");
  assert.equal(kindRequiresKey("brave"), true);
  assert.equal(kindRequiresKey("tavily"), true);
  assert.equal(kindRequiresKey("searxng"), false);
  assert.equal(kindRequiresKey("custom"), false);
});

await test("firecrawl's v2 answers parse: data.web for search, data.markdown for a page", () => {
  /* Both shapes are the ones in Firecrawl's v2 reference — `data.web[]` for
     /v2/search and `data.markdown` for /v2/scrape. Firecrawl Local serves the
     same API on :3002, so one parser covers both builds. */
  const hits = toHits({
    success: true,
    data: {
      web: [
        { title: "Firecrawl Local", description: "One Rust binary", url: "https://docs.firecrawl.dev/quickstarts/firecrawl-local" },
        { title: "Self-hosting", description: "Docker Compose", url: "https://docs.firecrawl.dev/self-host" },
      ],
    },
    warning: "",
  });
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, "Firecrawl Local");
  assert.equal(hits[0].url, "https://docs.firecrawl.dev/quickstarts/firecrawl-local");
  assert.equal(hits[0].description, "One Rust binary");
  assert.equal(defaultBaseUrl("firecrawl"), "https://api.firecrawl.dev");
  assert.equal(kindRequiresKey("firecrawl"), true, "Firecrawl Cloud needs a key");
  assert.equal(searchIsLocalOnly("firecrawl"), true, "its /search may leave the machine");
  assert.equal(searchIsLocalOnly("brave"), false);
});

await test("no backend -> null, and a linked row resolves to nothing", async () => {
  writeConfig();
  assert.equal(await websearchServer(), null);
  const row = await mcpServers.ensureBuiltin("web-search");
  const project = { id: "p1" };
  assert.deepEqual((await mcpServersFor({ mcpServerIds: [row.id] }, project)).servers, []);
});

await test("a configured backend -> stdio def with its live env", async () => {
  const saved = await saveSearchProvider(null, base);
  const server = await websearchServer();
  assert.ok(server, "synthesized");
  assert.equal(server.name, WEB_SEARCH_SERVER_NAME);
  assert.equal(server.command, process.execPath);
  // Under tsx (how the tests run) the script is the .ts beside the module and
  // node is handed tsx's CLI to run it; built, it is the bare dist .js.
  const script = (server.args as string[]).at(-1)!;
  assert.match(script, /websearch-mcp\.(ts|js)$/);
  assert.ok(existsSync(script), `MCP server script exists: ${script}`);
  assert.deepEqual(Object.fromEntries(server.env.map((e) => [e.name, e.value])), {
    WEB_SEARCH_KIND: "brave",
    WEB_SEARCH_API_BASE_URL: "",
    WEB_SEARCH_API_TOKEN: "brave-key",
    WEB_SEARCH_MODEL: "",
    WEB_FETCH_MODEL: "",
    WEB_SEARCH_MAX_RESULTS: "10",
  });
  assert.equal(saved.isDefault, true, "the first row saved is the default");
});

await test("the first row is the default; a second only by asking", async () => {
  /* The suite shares one database, so a row from an earlier run would already
     be here and this save would not be the first one. Clear, like the block at
     the top of the file. */
  await db.delete(searchProvidersTable);
  const first = await saveSearchProvider(null, base);
  assert.equal(first.isDefault, true, "the first row saved is the default whatever it asked");
  const second = await saveSearchProvider(null, { ...base, name: "Tavily", kind: "tavily", apiKey: "tavily-key" });
  assert.equal(second.isDefault, false, "a second row is not the default unless it asks");
  const chosen = await defaultSearchProvider();
  assert.equal(chosen?.name, "Brave");

  const promoted = await saveSearchProvider(second.id, {
    ...base, name: "Tavily", kind: "tavily", apiKey: "", isDefault: true,
  });
  assert.equal(promoted.isDefault, true);
  assert.equal(promoted.hasKey, true, "a blank key keeps the stored one");
  assert.equal((await defaultSearchProvider())?.name, "Tavily");
  assert.equal((await listSearchProviders()).filter((r) => r.isDefault).length, 1, "one default, never two");
});

await test("deleting the default hands it to the oldest survivor", async () => {
  const chosen = await defaultSearchProvider();
  assert.ok(chosen);
  assert.equal(await deleteSearchProvider(chosen.id), true);
  const rows = await listSearchProviders();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].isDefault, true, "a spawn never sees rows with no default among them");
});

await test("a vendor kind refuses a save with no key", async () => {
  await assert.rejects(
    () => saveSearchProvider(null, { ...base, name: "No key", apiKey: "" }),
    /needs an API key/,
  );
});

await test("legacy config.json becomes a custom row, once, and is not resurrected", async () => {
  // Only one row is left from the tests above; take it out so migration has a
  // clean table to write into.
  for (const row of await listSearchProviders()) await deleteSearchProvider(row.id);
  assert.equal((await listSearchProviders()).length, 0);

  writeConfig({
    searchApiBaseUrl: "http://server:20128",
    searchApiToken: "server-token",
    searchModel: "server-search",
    fetchModel: "server-fetch",
  });
  await migrateLegacyConfig();
  const rows = await listSearchProviders();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "custom");
  assert.equal(rows[0].baseUrl, "http://server:20128");
  assert.equal(rows[0].hasKey, true);
  assert.equal(rows[0].searchModel, "server-search");
  assert.equal(rows[0].isDefault, true);

  // A second boot with the row still there writes nothing more.
  await migrateLegacyConfig();
  assert.equal((await listSearchProviders()).length, 1, "idempotent");

  // And a person who deletes it is not handed it back.
  await deleteSearchProvider(rows[0].id);
  await migrateLegacyConfig();
  assert.equal((await listSearchProviders()).length, 0, "a deleted migration stays deleted");
});

await test("builtin rows store nothing (ensureBuiltin stays a handle)", async () => {
  const first = await mcpServers.ensureBuiltin("web-search");
  const second = await mcpServers.ensureBuiltin("web-search");
  assert.equal(first.id, second.id);
  assert.equal(first.id, "builtin:web-search");
  assert.ok(!("command" in first) && !("env" in first), "no command or env on the row");
});

if (failures.length) {
  console.error("websearch.test.ts FAILED\n" + failures.join("\n\n"));
  process.exit(1);
}
console.log(`websearch: ${passed} passed`);
