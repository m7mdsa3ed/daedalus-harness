// Self-check for the voice assistant helper (`server/src/helpers/assistant.ts`,
// docs/plans/voice-assistant.md): its lane, its two catalog tools dispatching
// in-process into the real routes, and the approval gate a destructive
// operation waits on.
//
// A local HTTP server stands in for an OpenAI-compatible chat endpoint and
// answers a scripted sequence of streamed replies — a tool call, then text —
// so the loop, the dispatch and the gate run exactly as they do in production.
//
// Run: pnpm test:assistant
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { HttpError } from "../src/http-error.js";
import { appSettings, db } from "../src/db/index.js";
import { eq } from "drizzle-orm";
import { bindApiApp } from "../src/harness-dispatch.js";
import { buildHarnessRequest, findHarnessTool, HARNESS_TOOLS } from "../src/harness-tools.js";
import { createProfile, deleteProfile } from "../src/profiles.js";
import { aiHelperRoutes } from "../src/routes/ai-helpers.js";
import { libraryRoutes } from "../src/routes/library.js";
import { sideModelRoutes } from "../src/routes/side-models.js";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push(`${name}\n    ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

/* ── The provider stand-in ──
   Each request takes the next scripted reply and streams it as chat-completion
   chunks. `requests` keeps the bodies, so a test can read what the model saw. */
type Reply = { tool: { name: string; args: unknown } } | { text: string };
const script: Reply[] = [];
const requests: Array<{ model: string; messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function: { name: string } }> }> = [];

const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

const provider = createServer(async (req, res) => {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  requests.push(JSON.parse(Buffer.concat(parts).toString("utf8")));
  const next = script.shift() ?? { text: "Nothing left to say." };
  res.setHeader("content-type", "text/event-stream");
  if ("tool" in next) {
    res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: next.tool.name, arguments: JSON.stringify(next.tool.args) } }] }));
    res.write(chunk({}, "tool_calls"));
  } else {
    res.write(chunk({ role: "assistant", content: next.text }));
    res.write(chunk({}, "stop"));
  }
  res.end("data: [DONE]\n\n");
});
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
const port = (provider.address() as { port: number }).port;

/* ── The app: the real routes the assistant dispatches into ── */
const app = new Hono();
app.onError((err, c) => c.json({ error: err.message }, (err instanceof HttpError ? err.status : 500) as ContentfulStatusCode));
libraryRoutes(app, { sessions: {} as never });
sideModelRoutes(app);
aiHelperRoutes(app);
bindApiApp(app);

const json = (method: string, body: unknown) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const call = (path: string, init?: RequestInit) => app.fetch(new Request(`http://local${path}`, init));

const profile = await createProfile({
  name: "assistant-chat",
  agents: { daedalus: {} },
  baseUrl: `http://127.0.0.1:${port}/v1`,
  apiKey: "sk-assistant",
  models: [
    { id: "chat-small", label: "Chat small", reasoningEfforts: [] },
    { id: "chat-next", label: "Chat next", reasoningEfforts: [] },
    { id: "fim-only", label: "FIM", reasoningEfforts: [], kind: "completion", wire: "openai-completions" },
  ],
  defaultModel: "chat-small",
  smallModel: "",
  suppressModelMetadataWarning: false,
  hidden: false,
  disabled: false,
  logoUrl: "",
});

/** Send one message and read the turn's UI stream to its end. `onChunk` may act
    mid-turn (an approval answer), because the run is detached from this read. */
async function turn(sessionId: string, text: string, onChunk?: (c: Record<string, unknown>) => void | Promise<void>) {
  const res = await call(
    `/api/helper-sessions/${sessionId}/messages`,
    json("POST", { message: { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }, data: { path: "/board" } }),
  );
  if (res.status !== 200) assert.fail(`turn answered ${res.status}: ${await res.text()}`);
  const chunks: Array<Record<string, unknown>> = [];
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let at: number;
    while ((at = buffer.indexOf("\n\n")) !== -1) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 2);
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
      chunks.push(parsed);
      await onChunk?.(parsed);
    }
  }
  return chunks;
}

const textOf = (chunks: Array<Record<string, unknown>>) =>
  chunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("");
const outputOf = (chunks: Array<Record<string, unknown>>) =>
  chunks.find((c) => c.type === "tool-output-available")?.output as Record<string, unknown> | undefined;

await test("every DELETE in the catalog is destructive, so the gate cannot miss one", () => {
  const missing = HARNESS_TOOLS.filter((t) => t.method === "DELETE" && !t.destructive).map((t) => t.name);
  assert.deepEqual(missing, []);
});

await test("buildHarnessRequest splits flat args into path, query and body", () => {
  const del = buildHarnessRequest(findHarnessTool("library_delete")!, { resource: "commands", id: "a b" });
  assert.deepEqual(del, { path: "/api/commands/a%20b", method: "DELETE", body: "{}" });
  const create = buildHarnessRequest(findHarnessTool("library_create")!, { resource: "commands", name: "x" });
  assert.equal(create.path, "/api/commands");
  assert.deepEqual(JSON.parse(create.body!), { name: "x" });
});

await test("the assistant lane offers chat models only, and is refused a completion model", async () => {
  const lane = (await (await call("/api/assistant-model")).json()) as { candidates: Array<{ model: string }> };
  assert.deepEqual(lane.candidates.filter((c) => c.model === "fim-only"), []);
  assert.ok(lane.candidates.some((c) => c.model === "chat-small"));
  const refused = await call("/api/assistant-model", json("PUT", { profileId: profile.id, model: "fim-only" }));
  assert.equal(refused.status, 400);
  const saved = await call("/api/assistant-model", json("PUT", { profileId: profile.id, model: "chat-small" }));
  assert.equal(saved.status, 200);
});

let sessionId = "";
let commandId = "";

await test("a request runs an operation through the real route and answers in words", async () => {
  const opened = await call("/api/helpers/assistant/sessions", json("POST", { scope: "assistant" }));
  assert.equal(opened.status, 201);
  sessionId = ((await opened.json()) as { session: { id: string } }).session.id;

  script.push(
    { tool: { name: "harness_run", args: { tool: "library_create", args: { resource: "commands", name: "standup-voice", description: "d", content: "c" } } } },
    { text: "Created the standup-voice command." },
  );
  const chunks = await turn(sessionId, "make a command called standup voice");
  assert.equal(textOf(chunks), "Created the standup-voice command.");
  const output = outputOf(chunks) as { id?: string; name?: string };
  assert.equal(output?.name, "standup-voice");
  commandId = output.id!;

  /* What the model was given: the two catalog tools plus the ui tools, and the
     tab in front as context in the system prompt. */
  const first = requests.at(-2)!;
  assert.deepEqual(first.tools!.map((t) => t.function.name).sort(), ["harness_help", "harness_run", "page_help", "page_run"]);
  assert.match(String(first.messages[0]!.content), /The tab in front shows \/board/);
});

await test("a destructive operation waits, and a denial leaves the row and tells the model", async () => {
  script.push({ tool: { name: "harness_run", args: { tool: "library_delete", args: { resource: "commands", id: commandId } } } }, { text: "Left it alone." });
  const seen: string[] = [];
  const chunks = await turn(sessionId, "delete it", async (c) => {
    if (c.type !== "data-approval") return;
    const data = c.data as { state: string; toolCallId: string; title: string };
    seen.push(data.state);
    if (data.state === "pending") {
      assert.equal(data.title, 'Delete a library row: "standup-voice" (resource: commands)');
      const res = await call(`/api/helper-sessions/${sessionId}/approve`, json("POST", { toolCallId: data.toolCallId, approve: false }));
      assert.equal(res.status, 200);
    }
  });
  assert.deepEqual(seen, ["pending", "denied"]);
  assert.equal((outputOf(chunks) as { declined?: boolean }).declined, true);
  const list = (await (await call("/api/commands")).json()) as Array<{ id: string }> | { items?: Array<{ id: string }> };
  const rows = Array.isArray(list) ? list : (list.items ?? []);
  assert.ok(JSON.stringify(rows).includes(commandId), "the command is still there");
});

await test("an approval runs it, and a second answer finds nothing waiting", async () => {
  script.push({ tool: { name: "harness_run", args: { tool: "library_delete", args: { resource: "commands", id: commandId } } } }, { text: "Deleted." });
  let callId = "";
  const chunks = await turn(sessionId, "delete it, yes", async (c) => {
    const data = c.data as { state: string; toolCallId: string } | undefined;
    if (c.type === "data-approval" && data?.state === "pending") {
      callId = data.toolCallId;
      await call(`/api/helper-sessions/${sessionId}/approve`, json("POST", { toolCallId: callId, approve: true }));
    }
  });
  assert.equal(textOf(chunks), "Deleted.");
  assert.notEqual((outputOf(chunks) as { declined?: boolean }).declined, true);
  const again = await call(`/api/helper-sessions/${sessionId}/approve`, json("POST", { toolCallId: callId, approve: true }));
  assert.equal(again.status, 404);
  const list = await (await call("/api/commands")).text();
  assert.ok(!list.includes(commandId), "the command is gone");
});

await test("a page tool runs in the app and its answer reaches the model", async () => {
  script.push({ tool: { name: "page_run", args: { tool: "dock_tabs", args: {} } } }, { text: "You have two tabs." });
  let request: unknown;
  let callId = "";
  const chunks = await turn(sessionId, "what tabs are open", async (c) => {
    const data = c.data as { state: string; toolCallId: string; request: unknown } | undefined;
    if (c.type !== "data-client-call" || data?.state !== "pending") return;
    request = data.request;
    callId = data.toolCallId;
    const res = await call(`/api/helper-sessions/${sessionId}/tool-result`, json("POST", { toolCallId: callId, result: [{ id: "a" }, { id: "b" }] }));
    assert.equal(res.status, 200);
  });
  assert.deepEqual(request, { kind: "run", tool: "dock_tabs", args: {} });
  assert.deepEqual(outputOf(chunks), [{ id: "a" }, { id: "b" }]);
  /* The model's next request carried the app's answer as the tool result. */
  assert.match(JSON.stringify(requests.at(-1)!.messages), /\[\{\\"id\\":\\"a\\"\}/);
  const again = await call(`/api/helper-sessions/${sessionId}/tool-result`, json("POST", { toolCallId: callId, result: 1 }));
  assert.equal(again.status, 404);
});

await test("an app error is the tool's error, and a bad page tool name never reaches the app", async () => {
  script.push(
    { tool: { name: "page_run", args: { tool: "dock_tab", args: { action: "close", id: "zz" } } } },
    { tool: { name: "page_run", args: { tool: "../evil", args: {} } } },
    { text: "That tab is not open." },
  );
  let asked = 0;
  const chunks = await turn(sessionId, "close tab zz", async (c) => {
    const data = c.data as { state: string; toolCallId: string } | undefined;
    if (c.type !== "data-client-call" || data?.state !== "pending") return;
    asked += 1;
    await call(`/api/helper-sessions/${sessionId}/tool-result`, json("POST", { toolCallId: data.toolCallId, error: "no tab zz" }));
  });
  assert.equal(asked, 1, "only the valid name was sent to the app");
  const errors = chunks.filter((c) => c.type === "tool-output-error").map((c) => c.errorText);
  assert.deepEqual(errors, ["no tab zz", "tool must be a page tool name from page_help"]);
});

await test("a conversation answers with the model that is set now, not the one it started on", async () => {
  assert.equal(requests.at(-1)!.model, "chat-small");
  await call("/api/assistant-model", json("PUT", { profileId: profile.id, model: "chat-next" }));
  script.push({ text: "Still here." });
  assert.equal(textOf(await turn(sessionId, "are you there")), "Still here.");
  assert.equal(requests.at(-1)!.model, "chat-next");
  const { session } = (await (await call(`/api/helper-sessions/${sessionId}`)).json()) as { session: { model: string } };
  assert.equal(session.model, "chat-next", "the row names the pair that answered");
});

await call(`/api/helper-sessions/${sessionId}`, { method: "DELETE" });
await db.delete(appSettings).where(eq(appSettings.key, "assistant"));
await deleteProfile(profile.id);
provider.close();

console.log(`\nassistant: ${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const failure of failures) console.error(`\n  ✗ ${failure}`);
  process.exit(1);
}
process.exit(0);
