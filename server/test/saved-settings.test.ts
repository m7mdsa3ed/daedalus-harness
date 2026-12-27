// What a person picked survives whatever happens to the agent process.
//
// A revive that failed left a dead bridge on the session, and the next one read the
// thread's settings off it instead of off the row: a thread in plan mode came back in
// the default one. The same failure dropped the picks waiting for the next turn and
// kept half of them. An option only one model has was forgotten when the model moved.
// Run: pnpm test:saved-settings
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { ThreadEvent } from "../src/protocol.js";
import { AGENT, installAgentRow, profileInput, release, steer } from "./fixtures/options-agent.js";

const cwd = join(process.env.DAEDALUS_DATA_DIR!, "ws");
mkdirSync(cwd, { recursive: true });

const { db, sessions } = await import("../src/db/index.js");
const { SessionManager } = await import("../src/sessions.js");
const { createProfile } = await import("../src/profiles.js");
const { createProject } = await import("../src/projects.js");
await installAgentRow();
const profile = await createProfile(profileInput("http://127.0.0.1:9/v1"));
const project = await createProject({ name: "ws", cwd, description: null } as never);

const manager = new SessionManager({}, 60);
await manager.ready;
const notices: string[] = [];
const internals = manager as unknown as {
  emit: (session: unknown, event: ThreadEvent, ...rest: unknown[]) => void;
  persist: (session: unknown) => Promise<void>;
};
const emit = internals.emit.bind(manager);
internals.emit = (session, event, ...rest) => {
  if (event.ev === "config_notice") notices.push(event.text);
  emit(session, event, ...rest);
};

type Thread = Awaited<ReturnType<typeof manager.create>>;
const make = (options: Record<string, string | boolean>, modeId?: string): Promise<Thread> =>
  manager.create(profile, AGENT, project, undefined, undefined, undefined, options, undefined, modeId ? { modeId } : {});
const revive = async (thread: Thread): Promise<void> => {
  await manager.respawn(thread.id, profile, AGENT, project, thread.model || undefined);
};
const failRevive = async (thread: Thread): Promise<void> => {
  steer("crash");
  await assert.rejects(revive(thread));
  release("crash");
};
const row = async (thread: Thread) => {
  await internals.persist(thread); // behind every write the change queued
  return (await db.select().from(sessions).where(eq(sessions.id, thread.id)))[0]!;
};
const running = (thread: Thread): Record<string, string | boolean | undefined> => ({
  mode: thread.bridge!.modes?.currentModeId,
  ...Object.fromEntries(thread.bridge!.configOptions.map((o) => [o.id, o.currentValue])),
});

// ---- a revive that fails, then one that works ----
const thread = await make({ x: "b" }, "plan");
assert.deepEqual(running(thread), { mode: "plan", model: "plain", x: "b" });
manager.retire(thread);
await failRevive(thread);
assert.deepEqual([(await row(thread)).modeId, (await row(thread)).configChoices], ["plan", { x: "b" }], "a failed revive leaves the row alone");
await revive(thread);
assert.deepEqual(running(thread), { mode: "plan", model: "plain", x: "b" }, "the revive after it puts every setting back");
assert.equal((await row(thread)).modeId, "plan");

// ---- a process that dies while its settings are being put back ----
manager.retire(thread);
steer("setDelay", 60_000);
const stuck = manager.respawn(thread.id, profile, AGENT, project).then(() => "up", () => "failed");
while (!thread.bridge?.modes) await new Promise((resolve) => setTimeout(resolve, 20));
await new Promise((resolve) => setTimeout(resolve, 200));
assert.equal((await row(thread)).modeId, "plan", "the agent's defaults never reach the row on the way up");
thread.proc!.kill("SIGKILL");
assert.equal(await stuck, "failed");
release("setDelay");
assert.deepEqual([(await row(thread)).modeId, (await row(thread)).configChoices], ["plan", { x: "b" }]);
await revive(thread);
assert.deepEqual(running(thread), { mode: "plan", model: "plain", x: "b" });

// ---- picks waiting for the next turn ----
manager.retire(thread);
manager.stagePick(thread.id, { modeId: "default", options: { x: "a" } });
await manager.applyConfig(thread.id, { profile, agentId: AGENT, project, suggestKinds: ["files"], helperModels: [{ role: "r", model: "m" }] });
const before = { suggest: thread.suggestKinds, helpers: thread.helperModels };
await failRevive(thread);
assert.deepEqual({ suggest: thread.suggestKinds, helpers: thread.helperModels }, before, "nothing of the patch sticks");
assert.deepEqual(thread.stagedConfig?.options, { x: "a" }, "the whole patch still waits");
assert.equal(thread.stagedConfig?.modeId, "default");
assert.deepEqual(thread.stagedConfig?.suggestKinds, ["files"]);
await revive(thread);
assert.equal(thread.stagedConfig, null);
assert.deepEqual(running(thread), { mode: "default", model: "plain", x: "a" }, "and the revive that works takes it");
assert.deepEqual(thread.suggestKinds, ["files"]);

// "Apply now" that does not come up moves nothing either.
steer("crash");
await assert.rejects(manager.applyConfig(thread.id, { profile, agentId: AGENT, project, suggestKinds: ["prompts"] }, { defer: false }));
release("crash");
assert.deepEqual(thread.suggestKinds, ["files"]);
await revive(thread);

// ---- an option only one model has ----
await thread.bridge!.setConfigOption("model", "deep");
await thread.bridge!.setConfigOption("deepOnly", "on");
await thread.bridge!.setConfigOption("model", "plain");
await thread.bridge!.setConfigOption("x", "b");
assert.deepEqual((await row(thread)).configChoices, { x: "b", deepOnly: "on" }, "it is remembered while it is out of sight");
await thread.bridge!.setConfigOption("model", "deep");
assert.deepEqual(running(thread), { mode: "default", model: "deep", x: "b", deepOnly: "on" }, "and is itself again when it returns");
await thread.bridge!.setConfigOption("model", "plain");
await revive(thread);
manager.retire(thread);
await revive(thread);
await thread.bridge!.setConfigOption("model", "deep");
assert.equal(running(thread).deepOnly, "on", "across a restart and a revive too");
await thread.bridge!.setConfigOption("deepOnly", "off");
assert.equal((await row(thread)).configChoices.deepOnly, "off", "a change to it is still a change");

// ---- a saved setting the agent will not take is said, once ----
await thread.bridge!.setMode("plan");
manager.retire(thread);
steer("noPlan");
steer("refuse", "x");
notices.length = 0;
await revive(thread);
assert.equal(notices.filter((text) => text.includes('saved mode "plan" was not applied')).length, 1, notices.join("\n"));
assert.equal(notices.filter((text) => text.includes("was refused by the agent: not that one")).length, 1, notices.join("\n"));
manager.retire(thread);
notices.length = 0;
await revive(thread);
assert.deepEqual(notices, [], "the row moved to what the agent runs on, so there is nothing left to say");
notices.length = 0;
const draft = await make({}, "plan");
assert.equal(notices.length, 1, "a new thread says it too");
assert.equal((await row(draft)).modeId, "default");
release("noPlan");
release("refuse");

await manager.shutdown();
console.log("saved-settings: ok");
process.exit(0);
