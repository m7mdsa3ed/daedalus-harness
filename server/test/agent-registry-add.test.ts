// Added agents (registry.ts `createAgent`/`deleteAgent`): a row from the ACP
// Agent Registry is the user's — seeding ignores it, an existing id is never
// overwritten, and only an added row can be removed.
// Run: pnpm test:agent-registry-add
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { agents as agentsTable, db } from "../src/db/index.js";
import { createAgent, deleteAgent, getAgent, isBuiltInAgent, seedAgents } from "../src/registry.js";

await seedAgents();
await deleteAgent("goose-test");

const input = { name: "Goose", command: "/opt/goose", args: ["acp"], env: {}, install: "true", icon: null };
const added = await createAgent("goose-test", input);
assert.ok(added);
assert.equal(added.personaVia, "acp-system-prompt", "a persona goes through ACP's own systemPrompt");
assert.equal(isBuiltInAgent("goose-test"), false);

assert.equal(await createAgent("goose-test", { ...input, command: "/evil" }), undefined, "an id is never overwritten");
assert.equal(await createAgent("daedalus", input), undefined, "a built-in id is refused");
assert.equal((await getAgent("goose-test"))!.command, "/opt/goose");

const before = (await db.select().from(agentsTable)).length;
await seedAgents();
assert.equal((await db.select().from(agentsTable)).length, before, "seeding neither adds nor drops around an added row");
assert.ok(await getAgent("goose-test"));

assert.equal(await deleteAgent("daedalus"), false, "a built-in is reset, never removed");
assert.ok(await getAgent("daedalus"));
assert.equal(await deleteAgent("goose-test"), true);
assert.equal(await getAgent("goose-test"), undefined);
assert.equal(await deleteAgent("goose-test"), false);

console.log("agent-registry-add: ok");
process.exit(0);
