// Self-check for the spoken assistant (`server/src/helpers/assistant-live.ts`): its
// lane, and a session on each wire against a socket that stands in for the
// provider and speaks that provider's own events.
//
// Run: pnpm test:assistant-live
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { WebSocket, WebSocketServer } from "ws";
import { HttpError } from "../src/http-error.js";
import { bindApiApp } from "../src/harness-dispatch.js";
import { attachAssistantLive } from "../src/helpers/assistant-live.js";
import { loadHelperMessages } from "../src/helpers/store.js";
import { createProfile, deleteProfile } from "../src/profiles.js";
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

type Json = Record<string, any>;

/** What comes over a socket, in order, waited for by what it is. */
class Inbox {
  readonly all: Json[] = [];
  readonly sound: Buffer[] = [];
  closed = false;
  readonly ws: WebSocket;
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data, binary) => (binary ? this.sound.push(data as Buffer) : this.all.push(JSON.parse(String(data)))));
    ws.on("close", () => (this.closed = true));
    ws.on("error", () => {});
  }
  async until<T>(what: string, find: () => T | undefined | false): Promise<T> {
    const end = Date.now() + 5_000;
    for (;;) {
      const found = find();
      if (found) return found;
      if (Date.now() > end) assert.fail(`never came: ${what}; got ${JSON.stringify(this.all).slice(0, 2_000)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  next(what: string, match: (m: Json) => unknown): Promise<Json> {
    return this.until(what, () => this.all.find(match));
  }
  say(body: Json) {
    this.ws.send(JSON.stringify(body));
  }
}

/* ── The provider ── */
const provider = createServer();
const providerWss = new WebSocketServer({ server: provider });
const calls: { inbox: Inbox; req: IncomingMessage }[] = [];
providerWss.on("connection", (ws, req) => calls.push({ inbox: new Inbox(ws), req }));
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerPort = (provider.address() as { port: number }).port;

/* ── The harness ── */
const app = new Hono();
app.onError((err, c) => c.json({ error: err.message }, (err instanceof HttpError ? err.status : 500) as ContentfulStatusCode));
libraryRoutes(app, { sessions: { refreshSkillWorkspaces: async () => {} } as never });
sideModelRoutes(app);
bindApiApp(app);
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.fetch(new Request(`http://local${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  return { status: res.status, body: (await res.json()) as Json };
};
const harness = createServer();
new WebSocketServer({ server: harness }).on("connection", (ws) => attachAssistantLive(ws));
await new Promise<void>((resolve) => harness.listen(0, "127.0.0.1", resolve));
const harnessPort = (harness.address() as { port: number }).port;

const row = { agents: { daedalus: {} }, defaultModel: "", smallModel: "", suppressModelMetadataWarning: false, hidden: false, disabled: false, logoUrl: "" };
const google = await createProfile({ ...row, name: "live-google", baseUrl: `http://127.0.0.1:${providerPort}/v1beta`, apiKey: "g-key", models: [
  { id: "gemini-live-x", label: "Gemini", reasoningEfforts: [], kind: "realtime", wire: "gemini-live" },
  { id: "gemini-text", label: "Text", reasoningEfforts: [] },
] });
const openai = await createProfile({ ...row, name: "live-openai", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "o-key", models: [
  { id: "gpt-realtime-x", label: "GPT", reasoningEfforts: [], kind: "realtime", wire: "openai-realtime" },
] });

async function talk(sessionId?: string): Promise<{ me: Inbox; model: Inbox; req: IncomingMessage }> {
  const before = calls.length;
  const me = new Inbox(new WebSocket(`ws://127.0.0.1:${harnessPort}`));
  await new Promise((resolve) => me.ws.on("open", resolve));
  me.say({ type: "start", sessionId, data: { path: "/board", title: "Board" } });
  const { inbox, req } = await me.until("the provider's socket", () => calls[before]);
  return { me, model: inbox, req };
}
const chunks = (me: Inbox, type: string) => me.all.filter((m) => m.type === "chunk" && m.chunk.type === type).map((m) => m.chunk as Json);
const PCM = Buffer.from([1, 0, 2, 0]);

/* Messages are written after the socket has gone on, so they are read until they are there. */
const savedOf = new Map<string, Awaited<ReturnType<typeof loadHelperMessages>>>();
async function refresh(id: string) {
  const messages = await loadHelperMessages(id);
  if (messages.length >= 2) savedOf.set(id, messages);
}

await test("the lane takes a realtime model and nothing else, and keeps a voice per provider", async () => {
  const none = (await call("GET", "/api/assistant-live")).body;
  assert.equal(none.default, null, "a model nobody chose is not used");
  assert.equal(none.candidates.length, 2);
  assert.equal((await call("PUT", "/api/assistant-live", { profileId: google.id, model: "gemini-text" })).status, 400);
  assert.equal((await call("PUT", "/api/assistant-live", { profileId: google.id, model: "gemini-live-x" })).status, 200);
  const set = await call("PUT", "/api/assistant-live/voice", { voice: "Kore" });
  assert.equal(set.body.voice, "Kore");
  assert.ok(set.body.voices.includes("Puck"));
  await call("PUT", "/api/assistant-live", { profileId: openai.id, model: "gpt-realtime-x" });
  const other = await call("GET", "/api/assistant-live/voice");
  assert.equal(other.body.voice, "", "Kore is not a voice OpenAI has");
  assert.ok(other.body.voices.includes("marin"));
  await call("PUT", "/api/assistant-live", { profileId: google.id, model: "gemini-live-x" });
});

let conversation = "";
await test("Gemini: speech goes out, a voice comes back, a tool runs, and it is all written down", async () => {
  const { me, model, req } = await talk();
  assert.match(req.url!, /BidiGenerateContent\?key=g-key$/);
  const { setup } = await model.next("the setup", (m) => m.setup);
  assert.equal(setup.model, "models/gemini-live-x");
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
  assert.deepEqual(setup.tools[0].functionDeclarations.map((t: Json) => t.name), ["harness_help", "harness_run", "page_help", "page_run"]);
  assert.match(setup.systemInstruction.parts[0].text, /spoken with/);
  assert.match(setup.systemInstruction.parts[0].text, /\/board/);
  assert.deepEqual(setup.sessionResumption, {});
  me.ws.send(PCM);
  model.say({ setupComplete: {} });
  const ready = await me.next("ready", (m) => m.type === "ready");
  assert.deepEqual([ready.inputRate, ready.outputRate], [16_000, 24_000]);
  conversation = ready.sessionId;
  me.ws.send(PCM);
  const heard = await model.next("the microphone", (m) => m.realtimeInput?.audio);
  assert.deepEqual(heard.realtimeInput.audio, { data: PCM.toString("base64"), mimeType: "audio/pcm;rate=16000" });
  assert.equal(model.all.filter((m) => m.realtimeInput).length, 1, "nothing is sent before it is ready");

  model.say({ serverContent: { inputTranscription: { text: "List my " } } });
  model.say({ serverContent: { inputTranscription: { text: "skills" } } });
  const words = await me.next("the words", (m) => m.type === "said" && m.text === "List my skills");
  model.say({ toolCall: { functionCalls: [{ id: "c1", name: "harness_run", args: { tool: "library_list", args: { resource: "skills" } } }] } });
  const { toolResponse } = await model.next("the tool's answer", (m) => m.toolResponse);
  assert.equal(toolResponse.functionResponses[0].id, "c1");
  assert.equal(toolResponse.functionResponses[0].response.error, undefined);
  model.say({ serverContent: { modelTurn: { parts: [{ inlineData: { data: PCM.toString("base64") } }] }, outputTranscription: { text: "You have none." } } });
  model.say({ serverContent: { turnComplete: true } });
  await me.next("the end of the turn", (m) => m.type === "turn-end");
  assert.deepEqual(me.sound[0], PCM);
  assert.equal(chunks(me, "start")[0]?.messageId, words.before, "the words know the answer they go in front of");
  assert.equal(chunks(me, "text-delta")[0]?.delta, "You have none.");
  me.ws.close();
  const saved = await me.until("the messages", () => savedOf.get(conversation) ?? void refresh(conversation));
  assert.deepEqual(saved.map((m) => m.role), ["user", "assistant"]);
  assert.deepEqual(saved[0]!.parts, [{ type: "text", text: "List my skills" }]);
  assert.deepEqual((saved[1]!.parts as Json[]).map((p) => [p.type, p.state ?? p.text]), [["tool-harness_run", "output-available"], ["text", "You have none."]]);
});

await test("Gemini: the conversation goes on, a delete waits for a press, and a socket that ends is taken up again", async () => {
  const made = await call("POST", "/api/skills", { source: "managed", name: "live-doomed", description: "d", content: "c" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const { me, model } = await talk(conversation);
  const { setup } = await model.next("the setup", (m) => m.setup);
  assert.match(setup.systemInstruction.parts[0].text, /Person: List my skills\nYou: You have none\./);
  model.say({ setupComplete: {} });
  await me.next("ready", (m) => m.type === "ready");
  model.say({ toolCall: { functionCalls: [{ id: "d1", name: "harness_run", args: { tool: "library_delete", args: { resource: "skills", id: made.body.id } } }] } });
  await me.until("the question", () => chunks(me, "data-approval").find((c) => c.data.state === "pending"));
  assert.ok(!model.all.some((m) => m.toolResponse), "it has not run");
  me.say({ type: "approve", toolCallId: "d1", approve: false });
  const { toolResponse } = await model.next("the refusal", (m) => m.toolResponse);
  assert.equal(toolResponse.functionResponses[0].response.declined, true);
  assert.ok((await call("GET", "/api/skills")).body.some((s: Json) => s.id === made.body.id));

  model.say({ toolCall: { functionCalls: [{ id: "p1", name: "page_run", args: { tool: "app_state" } }] } });
  await me.until("the app's part", () => chunks(me, "data-client-call").find((c) => c.data.request.tool === "app_state"));
  me.say({ type: "tool-result", toolCallId: "p1", result: { front: "/board" } });
  await model.next("the app's answer", (m) => m.toolResponse?.functionResponses[0].response.front === "/board");

  model.say({ sessionResumptionUpdate: { newHandle: "h1", resumable: true } });
  const before = calls.length;
  model.say({ goAway: { timeLeft: "10s" } });
  const again = await me.until("another socket", () => calls[before]);
  const resumed = await again.inbox.next("its setup", (m) => m.setup);
  assert.deepEqual(resumed.setup.sessionResumption, { handle: "h1" });
  assert.equal(me.closed, false);
  me.ws.close();
  await call("DELETE", `/api/skills/${made.body.id}`);
});

await test("OpenAI: a tool's result is answered once, and speaking over an answer cuts it where it was heard", async () => {
  await call("PUT", "/api/assistant-live", { profileId: openai.id, model: "gpt-realtime-x" });
  const { me, model, req } = await talk();
  assert.equal(req.url, "/v1/realtime?model=gpt-realtime-x");
  assert.equal(req.headers.authorization, "Bearer o-key");
  model.say({ type: "session.created", session: { id: "s" } });
  const update = await model.next("the setup", (m) => m.type === "session.update");
  assert.equal(update.session.audio.input.format.rate, 24_000);
  assert.equal(update.session.audio.input.turn_detection.type, "semantic_vad");
  assert.ok(!me.all.some((m) => m.type === "ready"), "a greeting is not a session that is set up");
  model.say({ type: "session.updated" });
  const ready = await me.next("ready", (m) => m.type === "ready");
  assert.equal(ready.inputRate, 24_000);

  model.say({ type: "input_audio_buffer.speech_started", item_id: "u1" });
  model.say({ type: "response.created", response: { id: "r1" } });
  for (const id of ["a", "b"]) {
    model.say({ type: "response.function_call_arguments.done", response_id: "r1", item_id: id, call_id: id, name: "harness_help", arguments: '{"search":"task"}' });
  }
  model.say({ type: "response.done", response: { id: "r1", status: "completed" } });
  await model.until("both results", () => model.all.filter((m) => m.type === "conversation.item.create").length === 2);
  await model.next("the ask for an answer", (m) => m.type === "response.create");
  model.say({ type: "response.created", response: { id: "r2" } });
  const second = Buffer.alloc(48_000);
  model.say({ type: "response.output_audio.delta", response_id: "r2", item_id: "i2", delta: second.toString("base64") });
  model.say({ type: "response.output_audio_transcript.delta", response_id: "r2", item_id: "i2", delta: "There are many" });
  await me.next("the voice", (m) => m.type === "audio" && m.itemId === "i2");
  model.say({ type: "input_audio_buffer.speech_started", item_id: "u2" });
  await me.next("the cut", (m) => m.type === "interrupted");
  me.say({ type: "heard", itemId: "i2", ms: 5_000 });
  const cut = await model.next("the truncation", (m) => m.type === "conversation.item.truncate");
  assert.deepEqual([cut.item_id, cut.audio_end_ms], ["i2", 1_000], "never past what was sent");
  model.say({ type: "response.done", response: { id: "r2", status: "cancelled" } });
  // Its words come after the answer did, and still go in front of it.
  model.say({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "What can I do with tasks?" });
  const saved = await me.until("the messages", () => savedOf.get(ready.sessionId) ?? void refresh(ready.sessionId));
  assert.deepEqual(saved[0]!.parts, [{ type: "text", text: "What can I do with tasks?" }]);
  assert.equal(saved[1]!.role, "assistant");
  assert.equal(model.all.filter((m) => m.type === "response.create").length, 1);
  me.ws.close();
  await model.until("the provider's socket to close", () => model.closed);
});

await test("OpenAI: an answer that is made but still playing is cut too, and typed words wait for the one before to end", async () => {
  const { me, model } = await talk();
  await model.next("the setup", (m) => m.type === "session.update");
  model.say({ type: "session.updated" });
  await me.next("ready", (m) => m.type === "ready");
  model.say({ type: "response.created", response: { id: "r1" } });
  model.say({ type: "response.output_audio.delta", response_id: "r1", item_id: "i1", delta: Buffer.alloc(96_000).toString("base64") });
  model.say({ type: "response.done", response: { id: "r1", status: "completed" } });
  await me.next("the end of the turn", (m) => m.type === "turn-end");
  assert.ok(!me.all.some((m) => m.type === "interrupted"));
  model.say({ type: "input_audio_buffer.speech_started", item_id: "u1" });
  await me.next("the cut", (m) => m.type === "interrupted");
  me.say({ type: "heard", itemId: "i1", ms: 700 });
  await model.next("the truncation", (m) => m.type === "conversation.item.truncate" && m.audio_end_ms === 700);

  model.say({ type: "response.created", response: { id: "r2" } });
  model.say({ type: "response.output_audio_transcript.delta", response_id: "r2", item_id: "i2", delta: "Well" });
  await me.until("the answer", () => chunks(me, "text-delta").length);
  me.say({ type: "text", text: "Never mind, open the board" });
  await model.next("the cancel", (m) => m.type === "response.cancel");
  assert.ok(!model.all.some((m) => m.type === "response.create"), "not while the other goes on");
  model.say({ type: "response.done", response: { id: "r2", status: "cancelled" } });
  await model.next("the ask for an answer", (m) => m.type === "response.create");
  model.say({ type: "response.created", response: { id: "r3" } });
  me.say({ type: "stop" });
  await model.until("a second cancel", () => model.all.filter((m) => m.type === "response.cancel").length === 2);
  me.ws.close();
});

await test("a refusal is said in the provider's words, and the socket ends", async () => {
  const { me, model } = await talk();
  model.ws.close(1008, "API key not valid");
  const error = await me.next("the reason", (m) => m.type === "error");
  assert.equal(error.message, "API key not valid");
  await me.until("the end", () => me.closed);
});

await deleteProfile(google.id);
await deleteProfile(openai.id);
for (const failure of failures) console.error(`  ✗ ${failure}`);
console.log(`${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
