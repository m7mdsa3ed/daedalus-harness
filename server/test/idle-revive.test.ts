// The idle sweep leaves a thread that is being revived alone.
//
// `detachedAt` was only written when a socket came or went, so a thread nobody had
// open for longer than the idle limit kept that old time through its revive: live
// again (`exited: false`), no peer yet, and long past the limit. A sweep landing
// between the spawn and the client's socket retired the agent the send had just
// asked for, and the send failed with the sweep's own "Nobody had this thread open".
// Run: pnpm test:idle-revive
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Profile } from "../src/profiles.js";

const cwd = join(process.env.DAEDALUS_DATA_DIR!, "ws");
mkdirSync(cwd, { recursive: true });

const { SessionManager } = await import("../src/sessions.js");
const { seedAgents } = await import("../src/registry.js");
const { createProfile } = await import("../src/profiles.js");
const { createProject } = await import("../src/projects.js");

const MINUTE = 60_000;
const profile: Profile = await createProfile({ name: "test", agents: { daedalus: {} }, baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", models: [], defaultModel: "", smallModel: "", logoUrl: "" } as never);
const project = await createProject({ name: "ws", cwd, description: null } as never);
await seedAgents();

const manager = new SessionManager({}, 30);
await manager.ready;

const thread = await manager.create(profile, "daedalus", project);
await thread.bridge!.ready;

// Nobody has had it open for longer than the limit: the sweep takes it.
thread.detachedAt = Date.now() - 45 * MINUTE;
manager.sweepIdle();
assert.equal(thread.exited, true, "an idle thread is retired");

// A send revives it. The sweep runs while the agent is still starting...
const revived = manager.respawn(thread.id, profile, "daedalus", project).then(
  () => null,
  (error: unknown) => error,
);
while (thread.exited || !thread.bridge) await new Promise((resolve) => setImmediate(resolve));
manager.sweepIdle();
assert.equal(await revived, null, "the sweep does not stop an agent that is being revived");

// ...and again after it is up, before the client's socket has arrived.
manager.sweepIdle();
assert.equal(thread.exited, false, "nor one whose client has not attached yet");

// The limit still holds, counted from the revive.
manager.sweepIdle(Date.now() + 31 * MINUTE);
assert.equal(thread.exited, true, "a revived thread nobody opens is retired after the limit");

await manager.shutdown();
console.log("idle-revive: ok");
process.exit(0);
