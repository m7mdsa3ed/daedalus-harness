/** What a client asks before anything runs: the server itself, its agents, profiles, projects and the events socket. */
import { expect } from "./common.mjs";

export const base = [
  {
    name: "health",
    run: async (t) => {
      await t.get("/api/health");
      await t.get("/api/health", { token: null });
      await t.get("/api/health", { token: "wrong" });
      await t.get("/api/health?token=parity-token", { token: null });
      const { features } = await t.get("/api/meta");
      if (!features.includes("serverEvents")) throw new Error("no features");
      await t.refused(401, "GET", "/api/meta", undefined, { token: null });
      await t.refused(401, "GET", "/api/projects", undefined, { token: "wrong" });
      await t.get("/api/projects?token=parity-token", { token: null });
      await t.refused(404, "GET", "/api/nothing-here");
      await t.refused(404, "GET", "/nothing-here", undefined, { token: null });
      await t.refused(400, "POST", "/api/projects", "{not json");
      // A page on another origin asks first.
      await t.fine("OPTIONS", "/api/projects", undefined, { token: null, headers: { origin: "https://app.example.com", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
      await t.get("/api/projects", { headers: { origin: "https://app.example.com" } });
    },
  },
  {
    name: "agents",
    run: async (t) => {
      const agents = await t.get("/api/agents");
      const codex = agents.find((a) => a.id === "codex");
      await t.get("/api/agents/status");
      await t.put("/api/agents/codex", { ...codex, name: "Mine", command: "/bin/echo", args: ["a", "{cwd}"], env: { ...codex.env, EXTRA: "1" } });
      const own = agents.find((a) => a.id === "daedalus");
      await t.put("/api/agents/daedalus", { ...own, behaviorValues: { DAEDALUS_AGENT_HOLD_ON_ERROR: false, NOT_ONE: true } });
      await t.refused(400, "PUT", "/api/agents/codex", { name: "", command: "x" });
      await t.refused(400, "PUT", "/api/agents/codex", { name: "x", command: "x", env: { "1BAD": "x" } });
      await t.refused(404, "PUT", "/api/agents/nobody", { name: "x", command: "x" });
      await t.get("/api/agents");
      await t.get("/api/agents/status?refresh=1");
      await t.post("/api/agents/codex/reset");
      await t.post("/api/agents/daedalus/reset");
      await t.refused(404, "POST", "/api/agents/nobody/reset");
      await t.refused(409, "DELETE", "/api/agents/codex");
      await t.refused(404, "DELETE", "/api/agents/nobody");
      await t.refused(400, "POST", "/api/agents", {});
      await t.call("GET", "/api/acp-registry");
      await t.call("POST", "/api/agents", { registryId: "some-agent" });
      await t.refused(404, "POST", "/api/agents/nobody/install");
      await t.refused(400, "POST", "/api/agents/codex/login", {});
      await t.refused(404, "POST", "/api/agents/nobody/login", { methodId: "x" });
      await t.get("/api/agents");
    },
  },
  {
    // Signing a runtime in, by the ways it says it has.
    name: "sign-in-agent",
    agent: {
      on: {
        initialize: (params, usual) => {
          const answer = usual(params);
          answer.agentCapabilities.auth = { status: {} };
          answer.authMethods = [
            { id: "browser", name: "Browser", description: "Opens a page" },
            { id: "terminal", name: "Terminal", type: "terminal", args: ["--login"], env: { WHO: "you" } },
            { id: "key", name: "A key", _meta: { "api-key": {} } },
          ];
          return answer;
        },
        "auth/status": () => ({ state: "unauthenticated", accounts: [{ label: "Work", active: true, email: "me@example.com" }, { nonsense: true }] }),
        authenticate: async ({ methodId }, _, { id, out, ask }) => {
          void ask("elicitation/create", { mode: "url", requestId: id, elicitationId: "e1", url: "https://example.com/device", message: `Code 1234 for ${methodId}` });
          await new Promise((r) => setTimeout(r, 100));
          out({ method: "elicitation/complete", params: { elicitationId: "e1" } });
          return {};
        },
      },
    },
    run: async (t) => {
      const at = "/api/agents/daedalus";
      await t.get("/api/agents/status?refresh=1");
      const said = await t.post(`${at}/authenticate`, { methodId: "browser" });
      expect("to be signed in", said.at(-1).ok);
      await t.refused(400, "POST", `${at}/authenticate`, { methodId: "terminal" });
      await t.refused(400, "POST", `${at}/authenticate`, { methodId: "key" });
      await t.refused(400, "POST", `${at}/authenticate`, {});
      const { id } = await t.post(`${at}/login`, { methodId: "terminal" });
      await t.refused(409, "POST", `${at}/login`, { methodId: "terminal" });
      const ws = await t.socket("/terminal", { terminalId: id, projectId: "setup" });
      await ws.shows("Code? ");
      ws.tell({ t: "data", data: "4321\r" });
      await ws.until("the program to end", (e) => e.t === "exit");
      await t.get("/api/agents/status?refresh=1");
    },
  },
  {
    name: "profiles",
    run: async (t) => {
      await t.get("/api/profiles");
      const made = await t.post("/api/profiles", {
        name: "Gateway",
        agents: { daedalus: { protocol: "anthropic" }, codex: { baseUrl: "http://127.0.0.1:9/codex" } },
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "sk-secret",
        models: [
          { id: "big", label: "Big", contextWindow: 200000, maxOutputTokens: 8000, reasoningEfforts: ["low", "high"], pricing: { input: 3, output: 15 }, group: "Mine" },
          { id: "small", label: "Small", peak: { windows: "Mon-Fri 01:00-04:00 UTC", multiplier: 3 } },
        ],
        defaultModel: "big",
        smallModel: "small",
      });
      if (JSON.stringify(made).includes("sk-secret")) throw new Error("the key was sent out");
      await t.refused(400, "POST", "/api/profiles", { name: "", agents: {} });
      await t.refused(400, "POST", "/api/profiles", { name: "x", agents: { codex: {} }, models: [{ id: "m" }], baseUrl: 4 });
      // A blank key keeps the stored one.
      await t.put(`/api/profiles/${made.id}`, { name: "Renamed", agents: { daedalus: {} }, baseUrl: "http://127.0.0.1:9/v2", apiKey: "", models: [{ id: "big", label: "Big", reasoningEfforts: [] }], defaultModel: "big" });
      await t.refused(404, "PUT", "/api/profiles/nobody", { name: "x", agents: { daedalus: {} } });
      await t.patch(`/api/profiles/${made.id}`, { hidden: true, smallModel: "big" });
      await t.patch(`/api/profiles/${made.id}`, { hidden: false, disabled: true });
      await t.post(`/api/profiles/${made.id}/models`, { id: "added", label: "Added" });
      await t.post(`/api/profiles/${made.id}/models`, { id: "added", label: "Added again" });
      const copy = await t.post(`/api/profiles/${made.id}/duplicate`);
      await t.get(`/api/profiles/${made.id}/sync-export`);
      const { profile: exported } = { profile: null, ...(await t.get(`/api/profiles/${made.id}/sync-export?secrets=1`)) };
      // As another server's copy of it, which is kept up to date from there.
      const sync = { profile: exported ?? { name: "Theirs", agents: { daedalus: {} } }, includeSecrets: true };
      await t.call("PUT", "/api/profiles/sync:theirs/sync", sync);
      await t.call("PUT", "/api/profiles/sync:theirs/sync", { ...sync, includeSecrets: false });
      await t.refused(400, "PUT", `/api/profiles/${made.id}/sync`, sync);
      await t.get("/api/profiles");
      await t.del(`/api/profiles/${copy.id}`);
      await t.refused(404, "DELETE", `/api/profiles/${copy.id}`);
      await t.get("/api/profiles");
      // models.dev cannot be reached from here, and says so.
      await t.get("/api/profile-presets");
      await t.call("GET", "/api/models-dev/providers");
      await t.call("GET", "/api/models-dev/search?q=opus");
    },
  },
  {
    name: "projects",
    run: async (t) => {
      await t.get("/api/projects");
      const shop = await t.project("shop", { "README.md": "# Shop\n" });
      const lab = await t.post("/api/projects", { name: "Lab", cwd: `${t.root}/work/made/for/it`, description: "Where things are tried", logoUrl: "https://example.com/logo.png" });
      await t.refused(400, "POST", "/api/projects", { name: "" });
      const templates = await t.get("/api/project-templates");
      await t.post("/api/projects", { name: "From a template", cwd: `${t.root}/work/scaffold`, template: templates[0].id });
      await t.call("POST", "/api/projects", { name: "Not empty", cwd: `${t.root}/work/scaffold`, template: templates[0].id });
      await t.call("POST", "/api/projects", { name: "No such template", cwd: `${t.root}/work/none`, template: "nope" });
      await t.put(`/api/projects/${shop.id}`, { name: "Shop front", cwd: shop.cwd, description: "Sells" });
      await t.refused(404, "PUT", "/api/projects/nobody", { name: "x", cwd: "/tmp" });
      await t.patch(`/api/projects/${shop.id}/defaults`, { agentId: "daedalus", profileId: "default:daedalus", effort: "high", suggestKinds: ["files"], uiGroups: [] });
      await t.patch(`/api/projects/${shop.id}/defaults`, { model: "m2", configChoices: { search: false } });
      await t.post("/api/projects/reorder", { ids: [lab.id, shop.id] });
      await t.get("/api/projects");
      await t.get(`/api/projects/${shop.id}/stats`);
      await t.get(`/api/fs/list?path=${encodeURIComponent(`${t.root}/work`)}`);
      await t.call("GET", `/api/fs/list?path=${encodeURIComponent(`${t.root}/not/there`)}`);
      await t.del(`/api/projects/${lab.id}`);
      await t.refused(404, "DELETE", `/api/projects/${lab.id}`);
      await t.get("/api/projects");
    },
  },
  {
    name: "spaces",
    run: async (t) => {
      const [first] = await t.get("/api/spaces");
      const work = await t.post("/api/spaces", { name: "Work" });
      await t.refused(400, "POST", "/api/spaces", { name: "" });
      await t.put(`/api/spaces/${work.id}`, { name: "Office" });
      await t.refused(404, "PUT", "/api/spaces/nobody", { name: "x" });
      const both = await t.project("both", {}, { spaceIds: [first.id, work.id] });
      await t.project("one", {}, { spaceIds: [work.id] });
      await t.get(`/api/projects?spaceId=${work.id}`);
      await t.get(`/api/projects?spaceId=${first.id}`);
      await t.put(`/api/projects/${both.id}`, { name: "both", cwd: both.cwd, spaceIds: [work.id] });
      await t.call("DELETE", `/api/spaces/${work.id}`);
      await t.call("DELETE", `/api/spaces/${first.id}`);
      await t.get("/api/spaces");
      await t.get("/api/projects");
    },
  },
  {
    name: "events",
    agent: {},
    run: async (t) => {
      await t.upgrade("/events");
      await t.upgrade("/events?token=wrong");
      await t.upgrade("/nothing?token=parity-token");
      const project = await t.project();
      const events = await t.events();
      events.tell("ping");
      await events.until("a pong", (e) => e.ev === "pong");
      const { id } = await t.thread(project);
      await events.until("the thread", (e) => e.ev === "thread_status" && e.id === id);
      const ws = await t.open(id);
      await ws.prompt("Hello");
      await ws.ended();
      await events.until("the thread to rest", (e) => e.ev === "thread_status" && !e.status.promptActive, 2);
      await t.patch(`/api/sessions/${id}`, { title: "Renamed" });
      await t.rest();
      await t.del(`/api/sessions/${id}`);
      await events.until("the thread to be gone", (e) => e.ev === "thread_gone");
      await t.asked("session/archive");
      const again = await t.events();
      await again.until("a second hello", (e) => e.ev === "hello");
    },
  },
];
