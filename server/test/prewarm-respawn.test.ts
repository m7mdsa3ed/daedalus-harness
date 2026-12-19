// A thread whose first process was a claimed prewarm can be respawned.
//
// `takePrewarmed` used to leave the claimed connection in `SessionManager.adopting`,
// which `start` reads at the top of the *next* spawn — so the first respawn
// (an "Apply now" on a staged MCP link, a model change, a restart) was built on
// the connection its own `close` had just killed, and failed with the close reason
// ("respawning", a 500 on POST /config). The revive after it worked, because
// reading the entry had spent it.
// Run: pnpm test:prewarm-respawn
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Profile } from "../src/profiles.js";

const dataDir = process.env.DAEDALUS_DATA_DIR!;
const cwd = join(dataDir, "ws");
mkdirSync(cwd, { recursive: true });

const { SessionManager } = await import("../src/sessions.js");
const { db } = await import("../src/db/index.js");
const { seedAgents } = await import("../src/registry.js");
const { prewarm } = await import("../src/prewarm.js");
const { mcpServers } = await import("../src/library.js");
const { createProfile } = await import("../src/profiles.js");
const { createProject } = await import("../src/projects.js");
const { AGENTS_SERVER_NAME } = await import("../src/workflows/types.js");
void db;

const profile: Profile = await createProfile({ name: "test", agents: { daedalus: {} }, baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", models: [], defaultModel: "", smallModel: "", logoUrl: "" } as never);
const project = await createProject({ name: "ws", cwd, description: null } as never);
await seedAgents();
await mcpServers.ensureBuiltin("harness");

const manager = new SessionManager({}, 60);
await manager.ready;

/* A draft is warmed under the spawn the thread will have, and the daedalus agent's
   spawn names the harness `agents` server — which this process has no loopback to
   serve, so it is stood in for. Without it the warm spec and the thread's differ,
   the claim is refused, and the bug's precondition (a *claimed* process) is absent. */
const internals = manager as unknown as { serversFor: (...a: unknown[]) => Promise<{ mcpServers: unknown[] }>; adopting: Map<string, unknown> };
const serversFor = internals.serversFor.bind(manager);
internals.serversFor = async (...args) => {
  const servers = await serversFor(...args);
  servers.mcpServers.push({ name: AGENTS_SERVER_NAME, command: process.execPath, args: ["-e", "setInterval(()=>{},1e6)"], env: [] });
  return servers;
};

const draft = "11111111-2222-3333-4444-555555555555";
await prewarm(profile, "daedalus", project, { sessionId: draft });
const thread = await manager.create(profile, "daedalus", project, undefined, undefined, draft);
await thread.bridge!.ready;
const firstBridge = thread.bridge;
assert.equal(internals.adopting.size, 0, "a claimed prewarm leaves nothing behind for the next spawn to find");

manager.stageLinks(thread.id, "mcpServerIds", ["builtin:harness"]);
await manager.approveStaged(thread.id);
assert.notEqual(thread.bridge, firstBridge, "the thread was respawned");
assert.equal(thread.exited, false, "…and the new process is up");
assert.deepEqual(thread.links.mcpServerIds, ["builtin:harness"], "…on the link that was staged");

await manager.shutdown();
console.log("prewarm-respawn: ok");
process.exit(0);
