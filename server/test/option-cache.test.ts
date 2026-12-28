// What an agent offers is remembered until something changes it, and no longer.
//
// A probe takes seconds. One that was running when the profile was saved, the cache
// cleared or Refresh pressed used to file its old answer over the empty place, where it
// stood for a day; a slow model list cost the whole answer; a profile's helper models
// were dropped on the way into its project; and no other device was told of any of it.
// Run: pnpm test:option-cache
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AGENT, agentRow, installAgentRow, profileInput, release, spawns, steer } from "./fixtures/options-agent.js";

const cwd = join(process.env.DAEDALUS_DATA_DIR!, "ws");
mkdirSync(cwd, { recursive: true });

const { agentOptions, db } = await import("../src/db/index.js");
const { serverEvents } = await import("../src/server-events.js");
const { createProfile, deleteProfile, updateProfile } = await import("../src/profiles.js");
const { createProject, ProjectDefaultsPatchSchema, setProjectDefaults } = await import("../src/projects.js");
const { getAgent, updateAgent } = await import("../src/registry.js");
const { installAgent } = await import("../src/agent-status.js");
const { clearProbeCache, probeAgentOptions } = await import("../src/probe.js");
await installAgentRow();
await db.delete(agentOptions);

const hints: string[] = [];
const invalidate = serverEvents.invalidate.bind(serverEvents);
serverEvents.invalidate = (hint) => {
  hints.push(hint.key);
  invalidate(hint);
};
const said = (): string[] => [...new Set(hints.splice(0))].sort();

let profile = await createProfile(profileInput("http://old"));
const project = await createProject({ name: "ws", cwd, description: null } as never);
assert.deepEqual(said(), ["catalog"], "a new row is said to every device");

type Answer = Awaited<ReturnType<typeof probeAgentOptions>>;
const tag = (answer: Answer) => answer.configOptions.find((o) => o.id === "x")!.name;
const ask = (options = {}) => probeAgentOptions(profile, AGENT, project, options);
const rows = async () => (await db.select().from(agentOptions)).length;
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const spawned = async (run: () => Promise<unknown>): Promise<number> => {
  const before = spawns();
  await run();
  return spawns() - before;
};

// ---- asked once, and two askers share it ----
assert.equal(await spawned(() => Promise.all([ask(), ask()])), 1);
assert.equal(await spawned(ask), 0);

// ---- a save while a probe is out ----
steer("newDelay", 1000);
await clearProbeCache();
let out = ask();
await later(400);
said();
const stale = profile;
profile = (await updateProfile(profile.id, profileInput("http://new")))!;
assert.deepEqual(said(), ["agentOptions", "catalog"]);
const overtaken = await out;
assert.equal(tag(overtaken), "X from http://old");
assert.ok(overtaken.expiresAt! <= Date.now(), "who asked is told it is already due for another");
assert.equal(await rows(), 0, "and it is not kept");
assert.equal(tag(await ask()), "X from http://new");
// A request that read the profile just before the save asks after it.
await probeAgentOptions(stale, AGENT, project);
assert.equal(tag(await ask()), "X from http://new");

// ---- clear, and refresh, while one is out ----
await clearProbeCache();
out = ask();
await later(400);
await clearProbeCache();
await out;
assert.equal(await rows(), 0, "a cleared cache stays clear");
assert.equal(await spawned(async () => {
  const older = ask();
  await later(300);
  await Promise.all([older, ask({ refresh: true }), ask({ refresh: true }), ask()]);
}), 2, "a refresh asks again, and whoever comes after shares that one");
assert.equal(await rows(), 1);

// ---- an agent edited, or upgraded ----
out = ask({ refresh: true });
await later(400);
await updateAgent(AGENT, agentRow());
await out;
assert.equal(await rows(), 0);
release("newDelay");
await ask();
said();
const agent = (await getAgent(AGENT))!;
assert.equal((await installAgent({ ...agent, install: "true" })).ok, true);
assert.equal(await rows(), 0, "an install is another binary behind the same command");
assert.deepEqual(said(), ["agentOptions"]);
await ask();
assert.equal((await installAgent({ ...agent, install: "false" })).ok, false);
assert.equal(await rows(), 1, "one that failed changed nothing");

// ---- a long model list, and a slow one ----
steer("models", 45);
const long = await ask({ refresh: true });
assert.equal(Object.keys(long.byModel).length, 40);
assert.deepEqual(long.unswept, ["m40", "m41", "m42", "m43", "m44"]);
steer("setDelay", 300);
const slow = await ask({ refresh: true, sweepMs: 2000 });
const swept = Object.keys(slow.byModel).length;
assert.ok(swept > 0 && swept < 10, `${swept} models in the time there was`);
assert.equal(slow.unswept!.length, 45 - swept);
assert.equal(slow.modes!.availableModes.length, 2, "the rest of the answer is whole");
assert.equal(await spawned(ask), 0, "and it is kept");
release("models");
release("setDelay");

// ---- a deleted profile takes its answers with it ----
await deleteProfile(profile.id);
assert.equal(await rows(), 0);

// ---- helper models are a project's to remember ----
said();
const patch = ProjectDefaultsPatchSchema.parse({ helperModels: [{ role: "review", model: "m1" }] });
const saved = await setProjectDefaults(project.id, patch);
assert.deepEqual(saved!.defaults!.helperModels, [{ role: "review", model: "m1" }]);
assert.deepEqual(said(), ["catalog"]);
assert.deepEqual((await setProjectDefaults(project.id, { effort: "high" }))!.defaults!.helperModels, [{ role: "review", model: "m1" }], "a pick of something else leaves them");
assert.deepEqual((await setProjectDefaults(project.id, { helperModels: [] }))!.defaults!.helperModels, []);

console.log("option-cache: ok");
process.exit(0);
