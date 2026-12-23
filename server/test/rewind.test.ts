// A rewind cuts the journal at its turn and keeps everything before it.
//
// It used to clear the journal and refill it from `session/load`, which
// restates only the agent's own store — so every row the harness wrote itself
// went with it: the turn boundaries `rewindPoint`/`forkPoint` read (no earlier
// turn could be rewound or branched again) and the workflow cards the engine
// journals on the parent thread. Real Daedalus agent, fake model endpoint.
// Run: pnpm test:rewind
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Profile } from "../src/profiles.js";

const dataDir = process.env.DAEDALUS_DATA_DIR!;
const cwd = join(dataDir, "ws");
mkdirSync(cwd, { recursive: true });

/* An OpenAI-compatible endpoint that answers every request with one line. */
let answers = 0;
let lastPrompt = "";
const model = createServer((req, res) => {
  const body: Buffer[] = [];
  req.on("data", (chunk: Buffer) => body.push(chunk));
  req.on("end", () => {
    lastPrompt = Buffer.concat(body).toString("utf8");
    const n = ++answers;
    const chunk = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
    const base = { id: `c${n}`, object: "chat.completion.chunk", created: 1, model: "m" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: `answer ${n}` }, finish_reason: null }] }));
    res.write(chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
    res.end("data: [DONE]\n\n");
  });
});
await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
const port = (model.address() as AddressInfo).port;

const { SessionManager } = await import("../src/sessions.js");
const { db, schema } = await import("../src/db/index.js");
const { seedAgents } = await import("../src/registry.js");
const { createProfile } = await import("../src/profiles.js");
const { createProject } = await import("../src/projects.js");
const { AGENTS_SERVER_NAME } = await import("../src/workflows/types.js");
const { and, eq } = await import("drizzle-orm");

const profile: Profile = await createProfile({
  name: "test",
  agents: { daedalus: {} },
  baseUrl: `http://127.0.0.1:${port}/v1`,
  apiKey: "k",
  models: [{ id: "m", name: "m" }],
  defaultModel: "m",
  smallModel: "",
  logoUrl: "",
} as never);
const project = await createProject({ name: "ws", cwd, description: null } as never);
await seedAgents();

const manager = new SessionManager({}, 60);
await manager.ready;
/* The daedalus spawn names the harness `agents` server, which this process
   has no loopback to serve — stood in for, as prewarm-respawn does. */
const internals = manager as unknown as { serversFor: (...a: unknown[]) => Promise<{ mcpServers: unknown[] }> };
const serversFor = internals.serversFor.bind(manager);
internals.serversFor = async (...args) => {
  const servers = await serversFor(...args);
  servers.mcpServers.push({ name: AGENTS_SERVER_NAME, command: process.execPath, args: ["-e", "setInterval(()=>{},1e6)"], env: [] });
  return servers;
};

const thread = await manager.create(profile, "daedalus", project);
await thread.bridge!.ready;

async function turn(text: string, id = thread.id): Promise<string> {
  const reply = (await manager.prompt(id, text)) as { turnId?: string };
  assert.ok(reply.turnId, `"${text}" started a turn`);
  await manager.whenTurnSettled(id, reply.turnId);
  return reply.turnId;
}

async function rows(id = thread.id) {
  await (manager as unknown as { log: { flush(): Promise<void> } }).log.flush();
  return db
    .select({ seq: schema.sessionEvents.seq, kind: schema.sessionEvents.kind, payload: schema.sessionEvents.payload })
    .from(schema.sessionEvents)
    .where(and(eq(schema.sessionEvents.sessionId, id)))
    .orderBy(schema.sessionEvents.seq);
}

const t1 = await turn("one");
manager.emitOn(thread.id, {
  ev: "update",
  seq: 0,
  historyReplay: false,
  update: { sessionUpdate: "_daedalus/workflow_state", runId: "run-1", paused: false } as never,
});
const t2 = await turn("two");
const t3 = await turn("three");

const forkedFrom = thread.acpSessionId;

/* "both" with no file snapshot is refused whole: no repository here, so none
   was taken. The row must not be left naming a fork nothing was cut to. */
const before = (await rows()).length;
await assert.rejects(manager.rewind(thread.id, t3, "both"), /no file snapshot/);
assert.equal(thread.acpSessionId, forkedFrom, "a refused rewind leaves the conversation where it was");
await assert.rejects(manager.rewind(thread.id, t1, "both"), /no file snapshot/);
assert.equal(thread.acpSessionId, forkedFrom, "…at the first turn too, where it used to forget it");
assert.equal((await rows()).length, before, "…and the journal whole");

/* Another device with the thread open: told to rebuild, or it keeps drawing
   the discarded turns and reads the next ones as already folded. */
const heard: { ev: string; state?: string; kept?: boolean }[] = [];
thread.peers.add({ ws: { readyState: 1, bufferedAmount: 0, send: (line: string) => heard.push(JSON.parse(line)), close() {} }, pending: null } as never);
await manager.rewind(thread.id, t3, "conversation");
assert.notEqual(thread.acpSessionId, forkedFrom, "the conversation moved onto a fork");
assert.equal(thread.exited, false, "the rewound thread is live");

assert.deepEqual(
  heard.filter((e) => e.ev === "restart").map((e) => [e.state, e.kept]),
  [["started", false], ["ready", false]],
  "every attached device is told to rebuild",
);
thread.peers.clear();

const after = await rows();
const started = after.filter((r) => r.kind === "turn_started").map((r) => (r.payload as { turnId: string }).turnId);
assert.deepEqual(started, [t1, t2], "the turns before the cut keep their boundaries; the cut turn is gone");
assert.ok(
  after.some((r) => JSON.stringify(r.payload).includes("_daedalus/workflow_state")),
  "the workflow beat the harness journaled survives the rewind",
);
assert.ok(
  !after.some((r) => r.kind === "update" && (r.payload as { historyReplay?: boolean }).historyReplay),
  "the fork's load narration was not appended over the kept log",
);
assert.equal(new Set(after.map((r) => r.seq)).size, after.length, "no seq is written twice");

/* The boundaries that survived are real ones: an earlier turn can be rewound again. */
await manager.rewind(thread.id, t2, "conversation");
const again = (await rows()).filter((r) => r.kind === "turn_started").map((r) => (r.payload as { turnId: string }).turnId);
assert.deepEqual(again, [t1], "a second rewind cuts at an earlier turn");

/* And the thread still talks. */
await turn("four");

/* A branch's inherited turns are the load's narration, with no boundaries. Its
   own first turn is not the start of its conversation: rewinding it cuts back
   to what it inherited, where it used to start the agent over. */
const branch = await manager.fork(thread.id, t1);
const b1 = await turn("branch question", branch.id);
assert.ok(lastPrompt.includes("one"), "the branch carries the parent's first turn");
await manager.rewind(branch.id, b1, "conversation");
assert.ok(!(await rows(branch.id)).some((r) => JSON.stringify(r.payload).includes("branch question")), "the branch's turn is cut");
await turn("branch again", branch.id);
assert.ok(lastPrompt.includes("one") && lastPrompt.includes("branch again"), "the agent still holds the inherited conversation");
assert.ok(!lastPrompt.includes("branch question"), "…and not the discarded turn");

await manager.shutdown();
model.close();
console.log("rewind: ok");
process.exit(0);
