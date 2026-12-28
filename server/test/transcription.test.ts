// Self-check for the transcription side lane — phase 1 of
// docs/plans/dictation-providers.md: `transcription.ts` (the call),
// `routes/transcription.ts` (`POST /api/transcribe`, `/check`) and the lane's
// row in `side-models.ts` (`/api/transcription`). Against a local stub of
// OpenAI's `POST {base}/audio/transcriptions`, the shape Cohere Transcribe 2
// under vLLM, Cohere's API, Groq and OpenAI all answer. Proves:
//   - the lane offers only kind "transcription" models with a wire it speaks,
//     falls back to the first, and refuses a pick of anything else;
//   - the call sends model/language/file to the profile's host with its key
//     and its own headers, and answers the text;
//   - a profile with no key never borrows OPENAI_API_KEY;
//   - a provider refusal comes back in its own words as a 502;
//   - silence (empty text) is an empty transcript, not an error;
//   - a chat model, a model with no wire, an empty or oversize recording are
//     refused before any request;
//   - a webm recording reaches a non-OpenAI host as ogg when ffmpeg exists,
//     and is sent as-is when it does not;
//   - the gemini-interactions wire: path, x-goog-api-key, the recording inline
//     and unconverted, `store: false`, no borrowed key, refusals and silence;
//   - the routes: lane GET/PUT/DELETE, /api/transcribe with a raw body and a
//     named candidate, 413, 409 with nothing to call, /check.
// Run: pnpm test:transcription
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";

// The models on this machine are candidates too where uv is installed (test/local-speech.test.ts).
process.env.DAEDALUS_UV = "/nonexistent/uv";
const { appSettings, db, profiles: profilesTable } = await import("../src/db/index.js");
const { createProfile, deleteProfile } = await import("../src/profiles.js");
const { sideDefault, setSideDefault } = await import("../src/side-models.js");
const { transcribeAudio, remuxWebmToOgg, isWebm, silentWav, MAX_TRANSCRIBE_BYTES } = await import(
  "../src/transcription.js"
);
const { transcriptionRoutes } = await import("../src/routes/transcription.js");
const { sideModelRoutes } = await import("../src/routes/side-models.js");
await db.delete(appSettings);
await db.delete(profilesTable);

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}\n    ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

/* ── The stub ──
   Parses just enough multipart to read the fields and the file's type and
   first bytes. `reply` decides each answer; `seen` keeps every request. */
interface Seen {
  path: string;
  headers: IncomingMessage["headers"];
  fields: Record<string, string>;
  fileType: string;
  fileName: string;
  fileHead: Uint8Array;
  /** The body of a JSON request (the Gemini wire). */
  json?: Record<string, unknown>;
}
const seen: Seen[] = [];
const OK = () => ({ status: 200, body: { text: "hello world" } as unknown });
let reply: (s: Seen) => { status: number; body: unknown } = OK;

function parseMultipart(req: IncomingMessage, body: Buffer): Omit<Seen, "path" | "headers"> {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(req.headers["content-type"] ?? "");
  const sep = Buffer.from(`--${boundary?.[1] ?? boundary?.[2]}`);
  const fields: Record<string, string> = {};
  let fileType = "";
  let fileName = "";
  let fileHead = new Uint8Array();
  let start = body.indexOf(sep);
  while (start !== -1) {
    const next = body.indexOf(sep, start + sep.length);
    if (next === -1) break;
    const part = body.subarray(start + sep.length + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, split).toString();
    const content = part.subarray(split + 4);
    const name = /name="([^"]+)"/.exec(head)?.[1] ?? "";
    const filename = /filename="([^"]*)"/.exec(head)?.[1];
    if (filename !== undefined) {
      fileName = filename;
      fileType = /Content-Type:\s*(\S+)/i.exec(head)?.[1] ?? "";
      fileHead = new Uint8Array(content.subarray(0, 8));
    } else fields[name] = content.toString();
    start = next;
  }
  return { fields, fileType, fileName, fileHead };
}

const stub = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const s: Seen = { path: req.url ?? "", headers: req.headers, ...parseMultipart(req, Buffer.concat(chunks)) };
    if (req.headers["content-type"]?.includes("application/json")) s.json = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(s);
    const { status, body } = reply(s);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
const STUB = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/v1`;

const profileInput = (name: string, extra: Partial<Parameters<typeof createProfile>[0]> = {}) => ({
  name,
  agents: { daedalus: {} },
  baseUrl: STUB,
  apiKey: "sk-stt",
  models: [
    { id: "cohere", label: "Cohere Transcribe 2 Nano", reasoningEfforts: [], kind: "transcription" as const, wire: "openai-transcriptions" as const },
    { id: "chat-1", label: "Chat 1", reasoningEfforts: [] },
    { id: "no-wire", label: "Transcription with no wire", reasoningEfforts: [], kind: "transcription" as const },
    { id: "fim", label: "FIM", reasoningEfforts: [], kind: "completion" as const, wire: "openai-completions" as const },
  ],
  defaultModel: "chat-1",
  smallModel: "",
  suppressModelMetadataWarning: false,
  hidden: false,
  disabled: false,
  logoUrl: "",
  ...extra,
});

const nano = await createProfile(
  profileInput("cohere-local", { headers: [{ name: "x-route", value: "asr" }] } as never),
);
const wav = silentWav(0.1);
const wavBody = Buffer.from(wav);

await test("the lane offers only transcription models with the wire, and falls back to the first", async () => {
  const lane = await sideDefault("transcription");
  assert.equal(lane.source, "fallback");
  assert.deepEqual(lane.default && { profileId: lane.default.profileId, model: lane.default.model }, {
    profileId: nano.id,
    model: "cohere",
  });
});

await test("a pick of a chat, wireless or completion model is refused", async () => {
  await assert.rejects(setSideDefault("transcription", { profileId: nano.id, model: "chat-1" }), /not a transcription model/);
  await assert.rejects(setSideDefault("transcription", { profileId: nano.id, model: "no-wire" }), /openai-transcriptions/);
  await assert.rejects(setSideDefault("transcription", { profileId: nano.id, model: "fim" }), /not a transcription model/);
});

await test("the call sends model, language and file with the profile's key and headers", async () => {
  seen.length = 0;
  const out = await transcribeAudio(nano, { model: "cohere", audio: wav, language: "de" });
  assert.equal(out.text, "hello world");
  assert.equal(seen.length, 1);
  const s = seen[0];
  assert.equal(s.path, "/v1/audio/transcriptions");
  assert.equal(s.headers.authorization, "Bearer sk-stt");
  assert.equal(s.headers["x-route"], "asr");
  assert.equal(s.fields.model, "cohere");
  assert.equal(s.fields.language, "de");
  assert.equal(s.fields.response_format, "json", "compatible servers get plain json");
  assert.equal(s.fileType, "audio/wav");
  assert.equal(s.fileName, "audio.wav");
});

await test("no language means none is sent, so the model detects", async () => {
  seen.length = 0;
  await transcribeAudio(nano, { model: "cohere", audio: wav });
  assert.equal(seen[0].fields.language, undefined);
});

await test("a profile with no key never borrows OPENAI_API_KEY", async () => {
  const keyless = await createProfile(profileInput("keyless", { apiKey: "" }));
  const before = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "operator-openai-key";
  try {
    seen.length = 0;
    await transcribeAudio(keyless, { model: "cohere", audio: wav });
    assert.notEqual(seen[0].headers.authorization, "Bearer operator-openai-key");
  } finally {
    if (before === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = before;
    await deleteProfile(keyless.id);
  }
});

await test("a provider refusal is a 502 in the provider's words", async () => {
  reply = () => ({ status: 429, body: { error: { message: "rate limited, slow down" } } });
  try {
    await assert.rejects(transcribeAudio(nano, { model: "cohere", audio: wav }), (err: Error & { status?: number }) => {
      assert.equal(err.status, 502);
      assert.match(err.message, /rate limited, slow down/);
      assert.match(err.message, /429/);
      return true;
    });
  } finally {
    reply = OK;
  }
});

await test("silence is an empty transcript, not an error", async () => {
  reply = () => ({ status: 200, body: { text: "" } });
  try {
    assert.equal((await transcribeAudio(nano, { model: "cohere", audio: wav })).text, "");
  } finally {
    reply = OK;
  }
});

await test("what this lane cannot call is refused before any request", async () => {
  seen.length = 0;
  const status = (n: number) => (e: Error & { status?: number }) => e.status === n;
  await assert.rejects(transcribeAudio(nano, { model: "chat-1", audio: wav }), status(400));
  await assert.rejects(transcribeAudio(nano, { model: "no-wire", audio: wav }), status(400));
  await assert.rejects(transcribeAudio(nano, { model: "missing", audio: wav }), status(409));
  await assert.rejects(transcribeAudio(nano, { model: "cohere", audio: new Uint8Array() }), status(400));
  await assert.rejects(
    transcribeAudio(nano, { model: "cohere", audio: new Uint8Array(MAX_TRANSCRIBE_BYTES + 1) }),
    status(413),
  );
  assert.equal(seen.length, 0);
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
/* A real webm/opus clip, made by the ffmpeg under test — skipped without it. */
const webm = hasFfmpeg
  ? new Uint8Array(
      spawnSync(
        "ffmpeg",
        ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", "-c:a", "libopus", "-f", "webm", "pipe:1"],
        { maxBuffer: 1 << 24 },
      ).stdout,
    )
  : new Uint8Array();

await test("webm reaches a non-OpenAI host as ogg (ffmpeg present)", async () => {
  if (!hasFfmpeg) return console.log("  skip: ffmpeg not installed");
  assert.equal(isWebm(webm), true);
  seen.length = 0;
  await transcribeAudio(nano, { model: "cohere", audio: webm });
  assert.equal(seen[0].fileType, "audio/ogg");
  assert.equal(Buffer.from(seen[0].fileHead.subarray(0, 4)).toString(), "OggS");
});

await test("without ffmpeg the recording is sent as it is", async () => {
  assert.equal(await remuxWebmToOgg(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), "/nonexistent/ffmpeg"), undefined);
});

await test("gemini: the recording goes inline to /v1beta/interactions and is not kept", async () => {
  const models = [
    { id: "gemini-transcribe-1", label: "Gemini", reasoningEfforts: [], kind: "transcription" as const, wire: "gemini-interactions" as const },
  ];
  const origin = STUB.replace(/\/v1$/, "");
  const make = (name: string, baseUrl: string, apiKey: string) =>
    createProfile(profileInput(name, { baseUrl, apiKey, models, defaultModel: "", headers: [{ name: "x-route", value: "g" }] } as never));
  const bare = await make("gemini", origin, "g-key");
  const versioned = await make("gemini-versioned", `${origin}/v1beta/`, "");
  const before = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "operator-google-key";
  const answer = (text: string) => () => ({
    status: 200,
    body: { status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text }] }] },
  });
  try {
    await setSideDefault("transcription", { profileId: bare.id, model: "gemini-transcribe-1" });
    seen.length = 0;
    reply = answer("hello gemini");
    const audio = hasFfmpeg ? webm : wav;
    const out = await transcribeAudio(bare, { model: "gemini-transcribe-1", audio, language: "ar" });
    assert.equal(out.text, "hello gemini");
    const s = seen[0];
    assert.equal(s.path, "/v1beta/interactions");
    assert.equal(s.headers["x-goog-api-key"], "g-key");
    assert.equal(s.headers["x-route"], "g");
    assert.deepEqual(s.json, {
      model: "gemini-transcribe-1",
      input: [{ type: "audio", data: Buffer.from(audio).toString("base64"), mime_type: hasFfmpeg ? "audio/webm" : "audio/wav" }],
      generation_config: { transcription_config: { language_codes: ["ar"] } },
      store: false,
    });

    reply = answer("");
    assert.equal((await transcribeAudio(versioned, { model: "gemini-transcribe-1", audio: wav })).text, "", "silence");
    assert.equal(seen[1].path, "/v1beta/interactions", "a versioned base is not doubled");
    assert.notEqual(seen[1].headers["x-goog-api-key"], "operator-google-key");
    assert.equal((seen[1].json as { generation_config?: unknown }).generation_config, undefined, "no language, so it detects");

    reply = () => ({ status: 400, body: { error: { code: 400, message: "API key not valid", status: "INVALID_ARGUMENT" } } });
    await assert.rejects(transcribeAudio(bare, { model: "gemini-transcribe-1", audio: wav }), (err: Error & { status?: number }) => {
      assert.equal(err.status, 502);
      assert.match(err.message, /API key not valid \(400\)/);
      return true;
    });
  } finally {
    reply = OK;
    if (before === undefined) delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    else process.env.GOOGLE_GENERATIVE_AI_API_KEY = before;
    await db.delete(appSettings);
    await deleteProfile(bare.id);
    await deleteProfile(versioned.id);
  }
});

await test("routes: the lane's choice, a raw-body transcribe, a candidate, 413 and check", async () => {
  const app = new Hono();
  app.onError((err, c) => c.json({ error: err.message }, ((err as { status?: number }).status ?? 500) as 400));
  sideModelRoutes(app);
  transcriptionRoutes(app);

  const lane = (await (await app.request("/api/transcription")).json()) as { candidates: { model: string }[] };
  assert.deepEqual(lane.candidates.map((c) => c.model), ["cohere"]);
  const put = await app.request("/api/transcription", {
    method: "PUT",
    body: JSON.stringify({ profileId: nano.id, model: "cohere" }),
  });
  assert.equal(((await put.json()) as { source: string }).source, "explicit");

  seen.length = 0;
  const res = await app.request("/api/transcribe?language=en", {
    method: "POST",
    headers: { "content-type": "audio/wav" },
    body: wavBody,
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { text: string; profileId: string; model: string };
  assert.deepEqual([body.text, body.profileId, body.model], ["hello world", nano.id, "cohere"]);
  assert.equal(seen[0].fields.language, "en");

  const half = await app.request(`/api/transcribe?profileId=${nano.id}`, { method: "POST", body: wavBody });
  assert.equal(half.status, 400, "a profile without a model is a mistake, not a guess");
  const wrong = await app.request(`/api/transcribe?profileId=${nano.id}&model=chat-1`, { method: "POST", body: wavBody });
  assert.equal(wrong.status, 400);

  const big = await app.request("/api/transcribe", {
    method: "POST",
    headers: { "content-length": String(MAX_TRANSCRIBE_BYTES + 1) },
    body: wavBody,
  });
  assert.equal(big.status, 413);

  const check = (await (await app.request("/api/transcribe/check", { method: "POST" })).json()) as { ok: boolean };
  assert.equal(check.ok, true);
  reply = () => ({ status: 401, body: { error: { message: "bad key" } } });
  const refused = (await (await app.request("/api/transcribe/check", { method: "POST" })).json()) as {
    ok: boolean;
    error: string;
  };
  reply = OK;
  assert.equal(refused.ok, false);
  assert.match(refused.error, /bad key/);

  assert.equal((await app.request("/api/transcription", { method: "DELETE" })).status, 200);
  await deleteProfile(nano.id);
  const none = await app.request("/api/transcribe", { method: "POST", body: wavBody });
  assert.equal(none.status, 409, "nothing to call is a configuration answer");
});

stub.close();
await db.delete(appSettings);
await db.delete(profilesTable);
if (failures.length) {
  console.error(`transcription: ${failures.length} failed, ${passed} passed\n\n${failures.join("\n\n")}`);
  process.exit(1);
}
console.log(`transcription: ${passed} passed`);
process.exit(0);
