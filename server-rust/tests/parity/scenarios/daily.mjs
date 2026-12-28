/** What is around a thread: the library, the board, what a person keeps, and the models a server asks for itself. */
import { fileURLToPath } from "node:url";
import { overHttp } from "../mcp-server.mjs";
import { model } from "../web.mjs";
import { expect, gated } from "./common.mjs";

const NOTES = fileURLToPath(new URL("../mcp-server.mjs", import.meta.url));
const json = (value) => `${JSON.stringify(value)}\n`;

/** One kind of row, from the first to the last thing that can be done with it. */
async function kept(t, path, first, then, { wrong = { ...first, name: "" }, gone = 404 } = {}) {
  await t.get(path);
  const made = await t.post(path, first);
  await t.refused(400, "POST", path, wrong);
  await t.put(`${path}/${made.id}`, then);
  await t.refused(404, "PUT", `${path}/nothing`, then);
  await t.get(path);
  await t.del(`${path}/${made.id}`);
  await t.refused(gone, "DELETE", `${path}/${made.id}`);
  await t.get(path);
  return made;
}

export const daily = [
  {
    name: "library",
    run: async (t) => {
      const home = `${t.root}/home`;
      // What the runtimes on this machine already have, to be brought in.
      t.write(`${home}/.claude.json`, json({ mcpServers: { theirs: { type: "stdio", command: "npx", args: ["x"], env: { KEY: "v" } }, far: { type: "http", url: "https://mcp.example.com/mcp", headers: { "x-key": "k" } } }, projects: { "/there": { mcpServers: { local: { command: "y" } } } } }));
      t.write(`${home}/.claude/skills/knit/SKILL.md`, "---\nname: knit\ndescription: Knits\n---\nKnit.\n");
      t.write(`${home}/.claude/commands/greet.md`, "---\ndescription: Greets\nargument-hint: who\n---\nHello $ARGUMENTS\n");
      t.write(`${home}/.codex/config.toml`, '[mcp_servers.codexs]\ncommand = "node"\nargs = ["y.js"]\nenv = { A = "1" }\n');
      await t.get("/api/import");
      const stdio = { type: "stdio", name: "notes", command: "node", args: ["n.mjs"], env: [{ name: "A", value: "1" }] };
      const http = { type: "http", name: "far", url: "https://mcp.example.com/mcp", headers: [{ name: "x-key", value: "k" }], oauthClientId: "me", oauthClientSecret: "hush" };
      await kept(t, "/api/mcp-servers", stdio, { ...stdio, name: "renamed", args: [] });
      // A secret left blank is the one already there.
      await kept(t, "/api/mcp-servers", http, { ...http, oauthClientSecret: "", url: "https://mcp.example.com/other" });
      await kept(t, "/api/commands", { name: "ship", description: "Ships", content: "Ship $ARGUMENTS\n" }, { name: "send", description: "Sends", argumentHint: "what", content: "Send\n" }, { wrong: { name: "no spaces", description: "x", content: "x" } });
      await kept(t, "/api/personas", { name: "Critic", prompt: "Find fault." }, { name: "Critic", description: "Finds fault", prompt: "Find more fault.", sortOrder: -5 });
      await kept(t, "/api/skills", { source: "managed", name: "tidy", description: "Tidies", content: "Tidy.\n" }, { source: "managed", name: "tidy", description: "Tidier", content: "Tidy up.\n", files: [{ path: "a/how.md", content: "Slowly.\n" }] }, { wrong: { source: "managed", name: "x", description: "x", content: "x", files: [{ path: "../out", content: "x" }] } });

      await t.post("/api/mcp-servers", { type: "stdio", name: "theirs", command: "npx" });
      const outside = await t.post("/api/skills", { source: "external", name: "knit", description: "Knits", path: `${home}/.claude/skills/knit` });
      const gone = await t.post("/api/skills", { source: "external", name: "gone", path: `${home}/nowhere` });
      const own = await t.post("/api/skills", { source: "managed", name: "own", description: "Mine", content: "Body.\n", files: [{ path: "x.md", content: "X" }] });
      for (const { id } of [outside, gone, own]) await t.get(`/api/skills/${id}/content`);
      await t.refused(404, "GET", "/api/skills/nothing/content");
      await t.post("/api/skills/check", { name: "x", description: "y", content: "z" });
      await t.post("/api/skills/check", {});
      await t.get("/api/import");
      await t.post("/api/mcp-servers/builtin/harness");
      await t.post("/api/mcp-servers/builtin/harness");
      await t.refused(404, "POST", "/api/mcp-servers/builtin/nonsense");
      await t.get("/api/mcp-servers");
      await t.call("GET", "/api/mcp-registry?q=notes");
      await t.call("GET", "/api/mcp-registry/detail?name=x");
    },
  },
  {
    // What a server offers, as the settings page and the composer read it.
    name: "mcp",
    agent: {},
    run: async (t) => {
      const web = await t.web(overHttp);
      const add = (row) => t.post("/api/mcp-servers", row);
      const near = await add({ type: "stdio", name: "near", command: "node", args: [NOTES] });
      await t.refused(400, "GET", `/api/mcp-servers/${near.id}/catalog`);
      const project = await t.project();
      const far = await add({ type: "http", name: "far", url: `${web.url}/mcp`, headers: [{ name: "x-key", value: "k" }] });
      const ends = await add({ type: "stdio", name: "ends", command: "bash", args: ["-c", "echo not today >&2; exit 3"] });
      for (const { id } of [near, far, ends]) {
        await t.get(`/api/mcp-servers/${id}/catalog`);
        await t.post(`/api/mcp-servers/${id}/check`);
        await t.get(`/api/mcp-servers/${id}/catalog`);
      }
      for (const kind of ["knowledge", "plan", "web-search"]) await t.post(`/api/mcp-servers/${(await t.post(`/api/mcp-servers/builtin/${kind}`)).id}/check`);
      await t.refused(404, "GET", "/api/mcp-servers/nothing/catalog");
      await t.post("/api/mcp-servers/probe", { url: `${web.url}/mcp`, headers: [{ name: "x-key", value: "k" }] });
      await t.post("/api/mcp-servers/probe", { url: `${web.url}/mcp?gone`.replace("/mcp", "") });
      await t.refused(400, "POST", "/api/mcp-servers/probe", { url: "not a url" });

      const { id } = await t.thread(project, undefined, { mcpServerIds: [near.id, far.id, ends.id] });
      await t.get(`/api/sessions/${id}/mcp`);
      const invoke = (server, body) => t.call("POST", `/api/sessions/${id}/mcp/${server}/invoke`, body);
      for (const { id: server } of [near, far]) {
        await invoke(server, { kind: "prompt", name: "review", args: { day: "monday" } });
        await invoke(server, { kind: "prompt", name: "review" });
        await invoke(server, { kind: "resource", name: "notes://tuesday" });
        await invoke(server, { kind: "resource", name: "notes://never" });
      }
      await invoke(near.id, { kind: "tool", name: "add" });
      await invoke(near.id, { kind: "prompt" });
      await invoke("nothing", { kind: "prompt", name: "review" });
      const complete = (server, query) => t.call("GET", `/api/sessions/${id}/mcp/${server}/complete?${new URLSearchParams(query)}`);
      await complete(near.id, { template: "notes://{day}", argument: "day", value: "m" });
      await complete(far.id, { template: "notes://{day}", argument: "day" });
      await complete(near.id, { template: "notes://{day}" });
      await t.refused(404, "GET", `/api/sessions/${t.uuid()}/mcp`);
    },
  },
  {
    // A server that wants a person to sign in. The agent is only ever given an address of the harness.
    name: "sign-in",
    agent: {
      prompt: async (turn) => {
        const far = await turn.mcp("far");
        await far.ask("tools/list");
        await far.call("add", { a: 1, b: 2 });
        turn.say("Used it. ");
      },
    },
    run: async (t) => {
      let good = "access-1";
      let given = 0;
      const web = await t.web((it) => {
        const [path] = it.path.split("?");
        if (path === "/mcp") return it.headers.authorization === `Bearer ${good}` ? overHttp(it) : { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${web.url}/.well-known/oauth-protected-resource/mcp"` }, body: { error: "sign in" } };
        if (path === "/.well-known/oauth-protected-resource/mcp") return { body: { resource: `${web.url}/mcp`, authorization_servers: [web.url], scopes_supported: ["read", "write"] } };
        if (path === "/.well-known/oauth-authorization-server")
          return { body: { issuer: web.url, authorization_endpoint: `${web.url}/authorize`, token_endpoint: `${web.url}/token`, registration_endpoint: `${web.url}/register`, revocation_endpoint: `${web.url}/revoke`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] } };
        if (path === "/register") return { status: 201, body: { ...it.body, client_id: "client-1" } };
        if (path === "/token" && it.body.code === "bad") return { status: 400, body: { error: "invalid_grant", error_description: "No such code" } };
        if (path === "/token") return { body: { access_token: `access-${++given}`, refresh_token: `refresh-${given}`, token_type: "Bearer", expires_in: 3600, scope: "read write" } };
        if (path === "/revoke") return { body: {} };
      });
      const project = await t.project();
      await t.post("/api/mcp-servers/probe", { url: `${web.url}/mcp` });
      const { id } = await t.post("/api/mcp-servers", { type: "http", name: "far", url: `${web.url}/mcp`, auth: "oauth" });
      const row = `/api/mcp-servers/${id}`;
      await t.post(`${row}/check`);
      const start = async () => {
        const { authorizeUrl } = await t.post(`${row}/authorize`);
        const query = new URL(authorizeUrl).searchParams;
        t.called(query.get("state"), "state");
        t.called(query.get("code_challenge"), "challenge");
        return query.get("state");
      };
      const back = (query) => t.call("GET", `/oauth/mcp/callback?${new URLSearchParams(query)}`, undefined, { token: null });
      await back({ state: await start(), error: "access_denied", error_description: "Not <you>" });
      await back({ state: await start(), code: "bad" });
      await back({ state: "made-up", code: "good" });
      const state = await start();
      await back({ state, code: "good" });
      await back({ state, code: "good" });
      for (const { path, body } of web.asked) if (path === "/token" && body.code_verifier) t.called(body.code_verifier, "verifier");
      await t.get("/api/mcp-servers");
      await t.post(`${row}/check`);
      const thread = await t.thread(project, undefined, { mcpServerIds: [id] });
      const ws = await t.open(thread.id);
      await ws.prompt("Use it");
      await ws.ended();
      // The one it had is no longer good, and there is another to be had for it.
      good = "access-2";
      await ws.prompt("Use it again");
      await ws.ended(2);
      // And then none is.
      good = "nothing it can get";
      await t.call("POST", `${row}/check`);
      await t.get("/api/mcp-servers");
      await t.del(`${row}/authorize`);
      await t.refused(404, "DELETE", "/api/mcp-servers/nothing/authorize");
      await t.refused(404, "POST", "/api/mcp-servers/nothing/authorize");
      await t.call("GET", `/mx/wrong/${id}`, undefined, { token: null });
      await t.get("/api/mcp-servers");
    },
  },
  {
    // The harness's own servers, used by the agent they were given to.
    name: "own-servers",
    agent: {
      prompt: async (turn, words) => {
        const use = async (name, calls) => {
          const server = await turn.mcp(name);
          await server.ask("tools/list");
          for (const [tool, args] of calls) await server.call(tool, args);
          server.close();
        };
        if (words === "plan")
          await use("plan", [
            ["plan_get"],
            ["plan_step", { index: 1, status: "completed" }],
            ["plan_set", { title: "Fix the cart", markdown: "## Why\nIt is broken.", todos: [{ text: "Look" }, { text: "Fix", status: "in_progress" }] }],
            ["plan_step", { index: 1, status: "completed", note: "Looked" }],
            ["plan_step", { index: 9, status: "completed" }],
            ["plan_set", { todos: [{ text: "Late" }], expectedRev: "old" }],
            ["plan_note", { body: "Nearly there." }],
            ["plan_get"],
          ]);
        if (words === "keep")
          await use("knowledge", [
            ["knowledge_add", { title: "Prices", content: "All in euros.", tags: ["money"] }],
            ["knowledge_search", { query: "EUROS" }],
            ["knowledge_search", { query: "yen" }],
            ["knowledge_list"],
            ["knowledge_delete", { id: "nothing" }],
          ]);
        if (words === "tell") await use("inbox", [["inbox_post", { kind: "finding", text: "The cart is empty" }], ["inbox_post", { kind: "blocker", text: "Which currency?" }], ["inbox_post", { kind: "question", text: "Not mine to ask" }]]);
        if (words === "search") await use("web-search", [["web_search", { query: "carts" }], ["web_fetch", { url: "https://example.com/cart" }]]);
        if (words === "manage")
          await use("harness", [
            ["harness_help"],
            ["harness_help", { search: "tag" }],
            ["harness_help", { tool: "tasks_create" }],
            ["harness_run", { tool: "projects_list" }],
            ["harness_run", { tool: "tasks_create", args: { title: "Made by the agent" } }],
            ["harness_run", { tool: "tasks_create", args: {} }],
            ["harness_run", { tool: "no_such_thing" }],
          ]);
        if (words === "agents") await use("agents", [["agent_list"], ["list_workflows"], ["agent_status", { id: "nothing" }]]);
        turn.say(`Did ${words.split("\n")[0]}. `);
      },
    },
    run: async (t) => {
      const web = await t.web(({ path, body }) => (path === "/v1/search" ? { body: { results: [{ title: "A <b>cart</b>", url: "https://example.com/cart", snippet: `For ${body.query} &amp; more` }] } } : { status: 500, body: "the fetcher is down" }));
      await t.post("/api/search-providers", { name: "Mine", kind: "custom", baseUrl: web.url, apiKey: "s-key", searchModel: "s1", fetchModel: "f1", isDefault: true });
      const ids = [];
      for (const kind of ["plan", "knowledge", "inbox", "web-search", "harness", "agents"]) ids.push((await t.post(`/api/mcp-servers/builtin/${kind}`)).id);
      const project = await t.project();
      const { id } = await t.thread(project, undefined, { mcpServerIds: ids });
      const ws = await t.open(id);
      for (const [n, words] of ["plan", "keep", "tell", "search", "manage", "agents"].entries()) {
        await ws.prompt(words);
        await ws.ended(n + 1);
      }
      await t.rest();
      // And the same things from the person's side.
      const plan = `/api/sessions/${id}/plan`;
      const { plan: held } = await t.get(plan).then((p) => (p.plan ? p : { plan: p }));
      await t.put(plan, { todos: [{ text: "Fix", status: "completed" }, { text: "Ship" }], expectedRev: held.rev });
      await t.put(plan, { todos: [{ text: "Too late" }], expectedRev: held.rev });
      await t.post(`${plan}/step`, { index: 2, status: "completed", note: "Shipped" });
      await t.post(`${plan}/notes`, { body: "Thank you" });
      await t.refused(400, "PUT", plan, { todos: [] });
      await t.refused(400, "POST", `${plan}/step`, { status: "completed" });
      await t.refused(404, "GET", `/api/sessions/${t.uuid()}/plan`);
      const inbox = `/api/sessions/${id}/inbox`;
      await t.get(inbox);
      await t.refused(400, "POST", inbox, { kind: "finding", text: "Not mine to say" });
      await t.post(inbox, { kind: "question", text: "Is it done?" });
      await ws.ended(7);
      await t.get(inbox);
      await t.get("/api/notifications");
      await t.get("/api/websearch/usage");
      await t.get("/api/tasks");
      const bare = await t.thread(project);
      await t.refused(409, "POST", `/api/sessions/${bare.id}/inbox`, { kind: "question", text: "Anyone?" });
      await t.get(`/api/sessions/${bare.id}/plan`);
      await t.call("GET", `/hm/wrong/${id}/api/projects`, undefined, { token: null });
    },
  },
  {
    // Handing work on: another thread does it, and this one is told how it went.
    name: "delegate",
    agent: {
      prompt: async (turn, words) => {
        if (words.startsWith("Count")) {
          await turn.tool("k1", { title: "List", kind: "read", output: "a.txt" });
          return void turn.say("There is one file. ");
        }
        if (words.startsWith("Wait")) {
          await turn.gate("counted");
          return void turn.say("That took a while. ");
        }
        if (words.startsWith("Fail")) throw Object.assign(new Error("No such model"), { code: -32000 });
        if (words.includes("task-notification")) return void turn.say("Read the notice. ");
        const agents = await turn.mcp("agents");
        if (words === "now") {
          await agents.call("agent", { prompt: "Count the files", description: "Count" });
          await agents.call("agent", { prompt: "Fail at it", description: "Fail" });
        }
        if (words === "later") await agents.call("agent", { prompt: "Wait for it", description: "Wait", waitSec: 1 });
        agents.close();
        turn.say(`Handed on: ${words}. `);
      },
    },
    run: async (t) => {
      const project = await t.project("shop", { "a.txt": "a\n" });
      const { id } = await t.thread(project);
      const ws = await t.open(id);
      await ws.prompt("now");
      await ws.ended();
      await t.rest();
      await t.get(`/api/sessions/${id}/workflows`);
      await ws.prompt("later");
      await ws.ended(2);
      t.let("counted");
      // The run outlives the turn, and its end is said in one of its own.
      await ws.ended(3);
      await t.rest();
      await t.get("/api/sessions");
      await t.get(`/api/sessions/${id}/replay`);
      await t.get(`/api/sessions/${id}/workflows`);
    },
  },
  {
    name: "preferences",
    run: async (t) => {
      const project = await t.project();
      const rule = await kept(t, "/api/rules", { title: "Always", content: "Say please.", projectId: null }, { title: "Always", content: "Say thanks." }, { wrong: { title: "", content: "" } });
      await t.post("/api/rules", { title: "Here", content: "Use tabs.", projectId: project.id });
      await t.get(`/api/rules/project/${project.id}`);
      await t.refused(404, "GET", "/api/rules/project/nowhere");
      expect("a rule", rule.id);
      await kept(t, "/api/thread-tags", { title: "Mine", icon: "star" }, { title: "Ours", description: "Both of us" }, { wrong: { title: "" } });
      await t.put("/api/thread-tags/done", { title: "Finished" });
      await t.call("DELETE", "/api/thread-tags/done");
      await kept(t, "/api/model-roles", { label: "Reader", description: "Reads" }, { label: "Skimmer" }, { wrong: { label: "" } });
      await t.put("/api/model-roles", [{ id: "one", label: "One" }, { label: "Two", description: "The second" }]);
      await kept(t, "/api/themes", { id: "dusk", name: "Dusk", light: { "--background": "#eee" }, dark: {} }, { name: "Dawn", base: { "--radius": "4px" } }, { wrong: { id: "", name: "" } });
      await t.get("/api/settings/journal-retention");
      await t.put("/api/settings/journal-retention", { days: 0 });
      await t.refused(400, "PUT", "/api/settings/journal-retention", { days: 1.5 });
      await t.get("/api/settings/journal-retention");

      const history = "/api/composer-history";
      for (const text of ["first", "second", "first"]) await t.post(history, { text, sessionId: "a thread", threadTitle: "Named" });
      const { items } = await t.get(history);
      await t.get(`${history}?limit=1`);
      await t.refused(400, "POST", history, { text: "" });
      await t.call("POST", history, { text: "   " });
      await t.del(`${history}?id=${items[0].id}`);
      await t.del(history);
      await t.get(history);

      const push = "/api/push/register";
      await t.get("/api/push/config");
      const devices = (count) => t.until(`${count} devices`, async () => (await t.stored()).pushTokens.length === count);
      await t.post(push, { token: "a-device" });
      await devices(1);
      await t.refused(400, "POST", push, {});
      await t.del(push, { token: "a-device" });
      await devices(0);
      await t.post("/api/notifications/read", {});
      await t.del("/api/notifications");

      await t.get("/api/search-providers/kinds");
      const web = await t.web(({ path }) => (path.startsWith("/search") ? { body: { results: [{ title: "One", url: "https://example.com", content: "It is" }] } } : undefined));
      const provider = { name: "Sear", kind: "searxng", baseUrl: web.url, apiKey: "k", maxResults: 3 };
      const { id } = await t.post("/api/search-providers", provider);
      await t.post(`/api/search-providers/${id}/check`, { query: "a b&c" });
      await t.put(`/api/search-providers/${id}`, { ...provider, apiKey: "", baseUrl: `${web.url}/gone`, isDefault: true });
      await t.post(`/api/search-providers/${id}/check`, { query: "x" });
      await t.refused(400, "POST", "/api/search-providers", { name: "x", kind: "brave" });
      await t.refused(400, "POST", "/api/search-providers", { name: "x", kind: "altavista" });
      await t.refused(404, "PUT", "/api/search-providers/nothing", provider);
      await t.get("/api/search-providers");
      await t.get("/api/health");
      await t.del(`/api/search-providers/${id}`);
      await t.refused(404, "DELETE", `/api/search-providers/${id}`);

      for (const path of ["/api/usage/calls?groupBy=model", "/api/usage/timeline?bucket=day&offset=120", "/api/quota/claude-code", "/api/quota", "/api/websearch/usage"]) await t.call("GET", path);
      for (const path of ["/api/usage/calls?groupBy=mood", "/api/usage/timeline?bucket=year", "/api/usage/timeline?offset=9999", "/api/quota/nobody", "/api/quota/profile/nobody"]) await t.call("GET", path);
      for (const url of ["", "not a url", `${web.url}/search`, "https://example.com/page"]) {
        await t.call("GET", `/api/link-preview?url=${encodeURIComponent(url)}`);
        await t.call("GET", `/api/image?url=${encodeURIComponent(url)}`);
      }
      const facts = `/api/projects/${project.id}/knowledge`;
      const fact = await t.post(facts, { title: "Prices", content: "All in euros.", tags: ["money"] });
      await t.refused(400, "POST", facts, { title: "", content: "" });
      await t.refused(404, "POST", "/api/projects/nowhere/knowledge", { title: "x", content: "x" });
      await t.get(facts);
      await t.get("/api/knowledge");
      await t.del(`${facts}/${fact.id}`);
      await t.refused(404, "DELETE", `${facts}/${fact.id}`);
    },
  },
  {
    name: "boards",
    run: async (t) => {
      const project = await t.project();
      const { boards } = await t.get("/api/boards");
      const work = await t.post("/api/boards", { name: "Work", key: "WRK", projectId: project.id, statuses: ["Now", "Later"] });
      await t.refused(400, "POST", "/api/boards", { name: "Again", key: "WRK" });
      await t.refused(400, "POST", "/api/boards", { name: "" });
      await t.patch(`/api/boards/${work.id}`, { name: "Labour", customFields: [{ name: "Size", type: "select", options: ["S", "L"] }] });
      await t.refused(400, "PATCH", `/api/boards/${work.id}`, {});
      await t.refused(404, "PATCH", "/api/boards/nothing", { name: "x" });
      const [now, later] = await t.get(`/api/boards/${work.id}/statuses`);
      const over = await t.post(`/api/boards/${work.id}/statuses`, { name: "Over", category: "done", wipLimit: 3 });
      await t.post(`/api/boards/${work.id}/statuses/reorder`, { ids: [over.id, now.id, later.id] });
      await t.patch(`/api/statuses/${over.id}`, { name: "Finished", wipLimit: null });
      await t.refused(404, "PATCH", "/api/statuses/nothing", { name: "x" });
      const list = await t.post(`/api/boards/${work.id}/lists`, { name: "Front", group: "Areas" });
      const back = await t.post(`/api/boards/${work.id}/lists`, { name: "Back" });
      await t.post(`/api/boards/${work.id}/lists/reorder`, { ids: [back.id, list.id] });
      await t.patch(`/api/lists/${back.id}`, { collapsed: true });
      const view = await t.post(`/api/boards/${work.id}/views`, { name: "Mine", kind: "table", config: { groupBy: "priority" } }).catch(() => t.post(`/api/boards/${work.id}/views`, { name: "Mine", kind: "list" }));
      await t.patch(`/api/views/${view.id}`, { name: "Ours" });
      const sprint = await t.post(`/api/boards/${work.id}/sprints`, { name: "One", goal: "Ship", startAt: 1767323045000, endAt: 1767927845000 });

      const make = (title, more = {}) => t.post("/api/tasks", { title, boardId: work.id, statusId: now.id, ...more });
      const cart = await make("Fix the cart", { description: "It is **empty**.", listId: list.id, type: "bug", priority: "high", labels: ["shop"], assignees: ["me", "you"], estimate: 3, dueAt: 1767927845000, checklist: [{ text: "Look" }, { text: "Fix", done: true }] });
      const part = await make("A part of it", { parentId: cart.id, sprintId: sprint.id });
      const other = await make("Something else", { listId: back.id, sprintId: sprint.id });
      await t.post("/api/tasks", { title: "Where it falls" });
      await t.refused(400, "POST", "/api/tasks", { title: " " });
      await t.call("POST", "/api/tasks", { title: "Nowhere", boardId: "nothing" });
      await t.call("POST", "/api/tasks", { title: "Wrong column", boardId: work.id, statusId: "nothing" });
      await t.patch(`/api/tasks/${cart.id}`, { statusId: later.id, priority: "low", description: null });
      await t.call("PATCH", `/api/tasks/${cart.id}`, { parentId: part.id });
      await t.refused(404, "PATCH", "/api/tasks/nothing", { title: "x" });
      const said = await t.post(`/api/tasks/${cart.id}/comments`, { body: "Is it?" });
      await t.patch(`/api/comments/${said.id}`, { body: "It is." });
      await t.refused(400, "POST", `/api/tasks/${cart.id}/comments`, { body: "" });
      const link = await t.post(`/api/tasks/${cart.id}/links`, { toId: other.id, kind: "blocks" });
      await t.call("POST", `/api/tasks/${cart.id}/links`, { toId: other.id, kind: "blocks" });
      await t.call("POST", `/api/tasks/${cart.id}/links`, { toId: cart.id });
      await t.get(`/api/tasks/${cart.id}`);
      await t.get(`/api/tasks/${other.id}`);
      await t.refused(404, "GET", "/api/tasks/nothing");
      await t.get("/api/tasks/by-key/wrk-1");
      await t.refused(404, "GET", "/api/tasks/by-key/WRK-99");
      await t.post("/api/tasks/mention-context", { text: "Look at @WRK-1, @wrk-2 and @WRK-99" });
      await t.post("/api/tasks/reorder", { board: work.id, entries: [{ id: other.id, statusId: over.id, order: 0 }, { id: part.id, statusId: now.id, order: 0 }] });
      await t.refused(400, "POST", "/api/tasks/reorder", { entries: [{}] });
      await t.post("/api/tasks/bulk", { ids: [part.id, other.id, "nothing"], patch: { priority: "urgent", labels: ["both"] } });
      await t.post(`/api/sprints/${sprint.id}/start`);
      await t.call("POST", `/api/sprints/${(await t.post(`/api/boards/${work.id}/sprints`, { name: "Two" })).id}/start`);
      await t.patch(`/api/sprints/${sprint.id}`, { goal: null });
      await t.post(`/api/sprints/${sprint.id}/complete`, { moveTo: "next" });
      await t.refused(404, "DELETE", "/api/sprints/nothing");
      await t.get(`/api/tasks?board=${work.id}`);
      await t.del(`/api/statuses/${now.id}?moveTo=${later.id}`);
      await t.del(`/api/lists/${list.id}`);
      await t.del(`/api/views/${view.id}`);
      await t.del(`/api/links/${link.id}`);
      await t.del(`/api/comments/${said.id}`);
      await t.del(`/api/tasks/${cart.id}`);
      await t.refused(404, "DELETE", `/api/tasks/${cart.id}`);
      await t.get("/api/tasks");
      await t.del(`/api/boards/${work.id}`);
      await t.call("DELETE", `/api/boards/${boards[0].id}`);
      await t.get("/api/boards");
    },
  },
  {
    // A thread that was begun on a card, and says there how it went.
    name: "on-a-task",
    agent: gated,
    run: async (t) => {
      const project = await t.project();
      const task = await t.post("/api/tasks", { title: "Fix the cart", description: "It is empty.", checklist: [{ text: "Look" }] });
      const { id } = await t.thread(project, undefined, { taskId: task.id });
      const ws = await t.open(id);
      await ws.prompt("one");
      await t.until("the card to move", async () => (await t.look(`/api/tasks/${task.id}`)).task.statusId !== task.statusId);
      t.let("one");
      await ws.ended();
      await t.get(`/api/tasks/${task.id}`);
      const { statuses } = await t.get("/api/boards");
      await t.patch(`/api/tasks/${task.id}`, { statusId: statuses.find((s) => s.category === "done").id });
      await t.get(`/api/sessions?ids=${id}`);
      await t.get(`/api/sessions/${id}/plan`);
    },
  },
  {
    // Words in old conversations.
    name: "transcripts",
    agent: { prompt: (turn, words) => turn.say(`An answer about ${words}, with the word marmalade in it.`) },
    run: async (t) => {
      const project = await t.project();
      const threads = [];
      for (const [title, words] of [["Breakfast", "toast and honey"], ["Lunch", "soup"]]) {
        const { id } = await t.thread(project, undefined, { title });
        const ws = await t.open(id);
        await ws.prompt(words);
        await ws.ended();
        threads.push(id);
      }
      await t.rest();
      for (const q of ["honey", "HONEY", "toast honey", "\"and honey\"", "hon", "soup OR", "nothing like it", "(", "", "a*"]) await t.get(`/api/search?q=${encodeURIComponent(q)}`);
      await t.get("/api/search?q=marmalade");
      await t.get("/api/search?q=marmalade&limit=1");
      await t.get(`/api/search?q=marmalade&session=${threads[1]}`);
      await t.del(`/api/sessions/${threads[0]}`);
      await t.asked("session/archive");
      await t.rest();
      await t.get("/api/search?q=honey");
    },
  },
  {
    name: "backup",
    agent: gated,
    run: async (t) => {
      const project = await t.project("shop", { "a.txt": "a\n" });
      const profile = await t.profile();
      await t.post("/api/skills", { source: "managed", name: "tidy", description: "Tidies", content: "Tidy.\n" });
      await t.post("/api/rules", { title: "Always", content: "Say please.", projectId: null });
      await t.post("/api/tasks", { title: "Fix the cart" });
      const { id } = await t.thread(project, undefined, { profileId: profile.id, model: "m1" });
      const ws = await t.open(id);
      await ws.prompt("one");
      t.let("one");
      await ws.ended();
      await t.rest();
      const whole = await t.stored();
      const blanked = await t.get("/api/backup");
      expect("no key in a backup without secrets", !JSON.stringify(blanked).includes("sk-parity"));
      await t.get("/api/backup?journals=0&secrets=1");
      await t.refused(401, "GET", "/api/backup?token=parity-token", undefined, { token: null });

      await t.put(`/api/profiles/${profile.id}`, { name: "Changed", agents: { daedalus: {} }, baseUrl: "http://127.0.0.1:9/v2", models: [] });
      await t.post("/api/tasks", { title: "Not in the backup" });
      // Laid over what is here, a key that was left out is the one that is here.
      await t.post("/api/backup/import", blanked);
      await t.get("/api/profiles");
      await t.get("/api/tasks");
      await t.post("/api/backup/import?mode=replace", whole);
      await t.get("/api/tasks");
      await t.get("/api/sessions");
      await t.get(`/api/sessions/${id}/replay`);
      await t.refused(400, "POST", "/api/backup/import", { format: "something else" });
      // The thread is taken up again from what was brought back.
      await t.post(`/api/sessions/${id}/respawn`);
      const again = await t.open(id);
      await again.prompt("two");
      t.let("two");
      await again.until("the second turn to end", (e) => e.ev === "turn_ended" && e.promptText === "two");
    },
  },
  {
    // The models a server asks for itself: to finish a line, to hear a recording, to decide.
    name: "lanes",
    run: async (t) => {
      const web = await t.web(({ path, body }) => {
        if (path === "/v1/models") return { body: { data: [{ id: "chat-1", display_name: "Chat One" }, { id: "chat-1" }, { id: "claude-opus-4" }] } };
        if (path === "/v1/chat/completions") return { body: { id: "c", model: "served", choices: [{ index: 0, message: { role: "assistant", content: "Yes." }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } } };
        if (path === "/v1/completions") return body.prompt.includes("fail") ? { status: 429, body: { error: { message: "slow down" } } } : { body: { model: "fim-1", choices: [{ text: " status\n" }] } };
        if (path === "/v1/audio/transcriptions") return { body: { text: "Fix the cart.", language: "english", duration: 1.5 } };
        if (path === "/v1/systemone") return { body: { model: "d-1", persona: { choice: { Critic: 0.9 } } } };
      });
      const models = [{ id: "chat-1", label: "Chat", routable: true }, { id: "fim-1", label: "Fim", kind: "completion", wire: "openai-completions" }, { id: "hear-1", label: "Hear", kind: "transcription", wire: "openai-transcriptions" }, { id: "d-1", label: "Decide", kind: "decision", wire: "systemone" }];
      const lanes = ["/api/fim", "/api/decision", "/api/transcription", "/api/assistant-model"];
      for (const lane of lanes) await t.get(lane);
      await t.call("POST", "/api/fim", { prompt: "git" });
      const profile = await t.profile({ baseUrl: `${web.url}/v1`, models, defaultModel: "chat-1", headers: [{ name: "x-team", value: "shop" }] });
      for (const lane of lanes) {
        const { candidates } = await t.get(lane);
        await t.put(lane, { profileId: profile.id, model: candidates[0].model });
        await t.refused(400, "PUT", lane, { model: "x" });
        await t.call("PUT", lane, { profileId: profile.id, model: "not there" });
      }
      await t.del("/api/fim");
      await t.post("/api/fim", { prompt: "git", suffix: "", context: "We talk of git." });
      await t.post("/api/fim", { profileId: profile.id, model: "fim-1", prompt: "ls", maxTokens: 5, stop: ["."] });
      await t.call("POST", "/api/fim", { prompt: "fail" });
      await t.refused(413, "POST", "/api/fim", { prompt: "x".repeat(9000) });
      await t.refused(400, "POST", "/api/fim", {});
      const wav = Buffer.concat([Buffer.from("RIFF$\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0", "latin1"), Buffer.alloc(300, 1)]);
      await t.post("/api/transcribe?language=en", wav, { headers: { "content-type": "audio/wav" } });
      await t.call("POST", "/api/transcribe", Buffer.alloc(0), { headers: { "content-type": "audio/wav" } });
      await t.call("POST", `/api/transcribe?profileId=${profile.id}&model=chat-1`, wav, { headers: { "content-type": "audio/wav" } });
      await t.post("/api/transcribe/check");
      for (const question of ["persona", "model", "project"]) {
        await t.get(`/api/decision/${question}`);
        await t.put(`/api/decision/${question}`, { minProbability: 0.6, margin: 0.2 });
      }
      await t.get("/api/decision/routing");
      await t.put("/api/decision/routing", { combine: false, questions: { model: { profileId: profile.id, model: "d-1" } } });
      await t.get("/api/decision/prompt");
      await t.get("/api/decision/persona/prompt");

      const project = await t.project();
      const id = t.uuid();
      const { key } = await t.post("/api/classify", { id, profileId: profile.id, projectId: project.id, text: "Find what is wrong with the cart" });
      t.called(key, "key");
      await t.get(`/api/classify/${id}/project?key=${key}&wait=2000`);
      await t.del(`/api/classify/${id}`);
      await t.refused(400, "POST", "/api/classify", {});
      const at = `/api/profiles/${profile.id}`;
      await t.post(`${at}/fetch-models`);
      await t.call("POST", `${at}/fetch-models`, { baseUrl: `${web.url}/nowhere` });
      await t.post(`${at}/test-model`, { model: "chat-1", maxOutputTokens: 50 });
      await t.refused(502, "POST", `${at}/test-model`, { model: "chat-1", baseUrl: `${web.url}/nowhere` });
      await t.refused(400, "POST", `${at}/test-model`, { model: "fim-1" });
      for (const lane of lanes) await t.del(lane);
    },
  },
  {
    // What a thread starts on may be read off its first message, where nobody chose.
    name: "decisions",
    agent: {},
    run: async (t) => {
      const web = await t.web(({ body }) => {
        if (body.state.includes("broken")) return { status: 500, body: "no" };
        const sure = body.state.includes("unsure") ? 0.4 : 0.9;
        const answer = ({ type, criteria }) => {
          // Whether what was said last is a question to the reader.
          if (type === "noul") return { type, noul: body.state.endsWith("?") ? 0.95 : 0.1 };
          const [label] = Object.entries(criteria).find(([, words]) => /Debugger|Two|Experiments/.test(words)) ?? ["none"];
          return { type: "choice", choice: label, probabilities: { [label]: sure, none: 1 - sure } };
        };
        return { body: { model: "d-1", answers: Object.fromEntries(Object.entries(body.questions).map(([name, question]) => [name, answer(question)])) } };
      });
      const models = [{ id: "m1", label: "One", routable: true, description: "Fast" }, { id: "m2", label: "Two", routable: true, description: "Two is thorough" }, { id: "d-1", label: "Decide", kind: "decision", wire: "systemone" }];
      const profile = await t.profile({ baseUrl: `${web.url}/v1`, models });
      const shop = await t.project();
      const lab = await t.project("lab", { "README.md": "# Lab\nExperiments.\n" });
      const body = { profileId: profile.id, agentId: "daedalus", projectId: shop.id };
      const id = t.uuid();
      const text = "The experiment stopped working";
      const { key } = await t.post("/api/classify", { ...body, id, text });
      t.called(key, "key");
      const { suggestion } = await t.get(`/api/classify/${id}/project?key=${key}&wait=5000`);
      expect("the other project to be suggested", suggestion?.projectId === lab.id);
      // Asked while it was being written, so sending it asks nothing more.
      const starts = () => web.asked.filter((it) => it.body.questions.persona).length;
      let told = 0;
      // Nobody watches, so each is over when a notice says so. What that notice is called was asked for as well.
      const start = async (words, more) => {
        const made = await t.post("/api/sessions", { ...body, id: t.uuid(), prompt: { text: words }, ...more });
        told += 1;
        await t.until("the notice of its end", async () => (await t.look("/api/notifications")).items.length === told);
        await t.rest();
        return (await t.get(`/api/sessions?ids=${made.id}`))[0];
      };
      const row = await start(text, { id });
      expect("one question for it", starts() === 1);
      expect("what was decided", row.model === "m2" && row.personaId === "builtin:debugger");
      await start("Never asked about ahead, and is it blue?");
      await start("I am unsure about all of it");
      await start("The decider itself is broken");
      await start("Chosen by hand this time", { handPicked: ["persona", "model"], model: "m1" });
      await start("Too short");
      await t.get("/api/notifications");
    },
  },
  {
    // Short conversations with a model that are no thread's: a message sharpened, a commit named, the assistant.
    name: "ai-helpers",
    agent: {},
    run: async (t) => {
      const waits = Promise.withResolvers();
      const web = await t.web(
        model([
          { text: "Please fix the cart." },
          { text: "Please fix the cart, again." },
          { status: 401, body: { error: { message: "bad key" } } },
          { text: "Please fix it." },
          { text: "Fix the cart total" },
          { text: "`fix/cart-total`\n" },
          { text: JSON.stringify({ commits: [{ message: "Fix the total", paths: ["a.txt", "not-there.txt"] }] }) },
          { calls: [{ id: "call-1", name: "harness_run", input: { tool: "projects_list" } }] },
          { text: "You have one project." },
          { calls: [{ id: "call-2", name: "harness_run", input: { tool: "projects_delete", args: { id: "nothing" } } }] },
          { text: "It was not there." },
          { calls: [{ id: "call-3", name: "page_run", input: { tool: "dock_open", args: { panel: "git" } } }] },
          { text: "It is open." },
          { text: "Never said.", after: waits.promise },
        ]),
      );
      const shop = await t.project("shop", { "a.txt": "a\n" }, { git: true });
      const profile = await t.profile({ baseUrl: `${web.url}/v1` });
      const enhance = (body) => t.call("POST", "/api/enhance", body);
      await enhance({ text: "fix cart", profileId: profile.id });
      await enhance({ text: "fix cart", profileId: profile.id, kind: "task", model: "m2" });
      await enhance({ text: "fix cart", profileId: profile.id });
      const { id } = await t.thread(shop, undefined, { profileId: profile.id, model: "m1" });
      await t.call("POST", `/api/sessions/${id}/enhance`, { text: "fix it" });
      await t.call("POST", `/api/sessions/${id}/enhance`, {});
      await enhance({ text: "", profileId: profile.id });
      await enhance({ text: "x", profileId: "nobody" });
      t.write(`${shop.cwd}/a.txt`, "a\nb\n");
      t.write(`${shop.cwd}/new.txt`, "new\n");
      const draft = (what, body) => t.call("POST", `/api/projects/${shop.id}/git/${what}`, { profileId: profile.id, ...body });
      await draft("draft-message", { draft: "cart" });
      await draft("draft-message", { kind: "branch" });
      await draft("draft-plan");

      await t.get("/api/helpers");
      await t.refused(404, "POST", "/api/helpers/nobody/sessions", {});
      const { session } = await t.post("/api/helpers/assistant/sessions", { scope: "", profileId: profile.id });
      const at = `/api/helper-sessions/${session.id}`;
      let n = 0;
      const say = (text) => t.call("POST", `${at}/messages`, { message: { id: `mine-${++n}`, role: "user", parts: [{ type: "text", text }] }, data: { path: "/board" } });
      await say("What do I have?");
      // One that has to be allowed, and one the app has to do. Both are asked in the answer itself, so it is read as it comes.
      const waiting = async (text, type, answer) => {
        const before = web.asked.length;
        const said = say(text);
        await t.until("the model to be asked", () => web.asked.length > before);
        const live = await t.follow(`${at}/stream`);
        await live.until(type, (piece) => piece.type === type);
        await answer();
        await said;
        await live.ended();
      };
      await waiting("Delete it", "data-approval", () => t.post(`${at}/approve`, { toolCallId: "call-2", approve: true }));
      await waiting("Open git", "data-client-call", () => t.post(`${at}/tool-result`, { toolCallId: "call-3", result: { opened: true } }));
      await t.refused(404, "POST", `${at}/approve`, { toolCallId: "call-9", approve: true });
      await t.refused(400, "POST", `${at}/tool-result`, {});
      const stopped = say("Think for long");
      await t.until("the last question", () => web.asked.length === 14);
      await t.post(`${at}/cancel`);
      waits.resolve();
      await stopped;
      await t.get(at);
      await t.get("/api/helpers/assistant/sessions");
      await t.refused(400, "POST", `${at}/messages`, {});
      await t.del(at);
      await t.refused(404, "GET", at);
    },
  },
];
