// Self-check for the speech models that run on this machine: `local-speech.ts` (who
// starts, watches and stops the processes), the virtual profile they are offered as
// (`profiles.ts`), its place on the transcription lane, and the routes. The process is
// a stand-in that speaks the sidecar's protocol (one JSON line per event on stdout,
// the OpenAI route on a free port), so no Python, no model and no network are needed;
// the real one has its own tests in scripts/asr-sidecar/tests. Proves:
//   - the first recording starts a model, callers at once share one start, and it is
//     stopped when it has been idle;
//   - a second model stops the first, but never one that is reading;
//   - a caller that gives up leaves the start running, and one that waits too long is
//     told how far it is;
//   - a model that fails to start, or dies while it reads, says why and starts again;
//   - stopping kills a process that will not go, and nothing starts after shutdown;
//   - the child is given a token and none of this server's secrets;
//   - the profile cannot be edited, deleted or given a thread, comes after the user's
//     own on the lane, and is missing where nothing can be started.
// Run: pnpm test:local-speech
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

process.env.DAEDALUS_UV = process.execPath; // anything that exists: the real runner is never run here
const { appSettings, db, profiles: profilesTable } = await import("../src/db/index.js");
const { LocalSpeech, LOCAL_SPEECH_PROFILE_ID, localSpeech } = await import("../src/local-speech.js");
type Runner = ConstructorParameters<typeof LocalSpeech>[0];
const { createProfile, deleteProfile, duplicateProfile, exportProfile, getProfile, listProfiles, resolveProfileAgent, setProfileFlags } =
  await import("../src/profiles.js");
const { setSideDefault, sideCandidates, sideDefault } = await import("../src/side-models.js");
const { silentWav, transcribeAudio } = await import("../src/transcription.js");
const { localSpeechRoutes } = await import("../src/routes/local-speech.js");
const { transcriptionRoutes } = await import("../src/routes/transcription.js");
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (ok()) return;
    await sleep(10);
  }
  assert.fail(`never: ${what}`);
}

/* ── The stand-in ── */
const STUB = join(tmpdir(), `daedalus-speech-stub-${process.pid}.mjs`);
writeFileSync(
  STUB,
  `import { createServer } from "node:http";
const how = JSON.parse(process.argv[2]);
const say = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
process.stdin.resume().on("end", () => process.exit(0));
if (how.stubborn) process.on("SIGTERM", () => {});
if (how.fail) { console.error("Traceback"); console.error("OSError: no space left on device"); process.exit(1); }
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => {
    const body = Buffer.concat(chunks).toString("latin1");
    if (how.die) { console.error("Killed: out of memory"); process.exit(137); }
    if (req.headers.authorization !== "Bearer " + process.env.ASR_TOKEN) { res.writeHead(401).end("{}"); return; }
    if (how.refuse) { res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "no language 'xx'" } })); return; }
    setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: process.pid + " " + /name="model"\\\\r\\\\n\\\\r\\\\n([^\\\\r]+)/.exec(body)?.[1] + " " + /filename="([^"]+)"/.exec(body)?.[1] })); }, how.readMs ?? 0);
  });
});
say({ event: "download", file: "weights.bin", done: 45, total: 100 });
setTimeout(() => server.listen(0, "127.0.0.1", () => say({ event: "ready", port: server.address().port })), how.loadMs ?? 0);
`.replaceAll("\\\\", "\\"),
);
interface How {
  fail?: boolean;
  die?: boolean;
  refuse?: boolean;
  stubborn?: boolean;
  loadMs?: number;
  readMs?: number;
}
function rig(how: Record<string, How> = {}, timings: ConstructorParameters<typeof LocalSpeech>[1] = {}) {
  const children: ChildProcess[] = [];
  const started: string[] = [];
  const runner: Runner = {
    models: () => ["small", "large"].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1), description: "", engine: id })),
    unavailable: () => null,
    prepare: async () => {},
    start(model, token) {
      started.push(model.id);
      const child = spawn(process.execPath, [STUB, JSON.stringify(how[model.id] ?? {})], { env: { ASR_TOKEN: token }, stdio: ["pipe", "pipe", "pipe"] });
      children.push(child);
      return child;
    },
  };
  const speech = new LocalSpeech(runner, { idleMs: 60_000, killMs: 300, ...timings });
  const read = (id: string, signal?: AbortSignal) =>
    speech.use(id, signal, async (at) => {
      const form = new FormData();
      form.set("model", id);
      const res = await fetch(`${at.baseUrl}/audio/transcriptions`, { method: "POST", body: form, headers: { authorization: `Bearer ${at.token}` }, signal });
      return ((await res.json()) as { text: string }).text;
    });
  const state = (id: string) => speech.status().find((s) => s.id === id)!;
  const alive = () => children.filter((c) => c.exitCode === null && c.signalCode === null).length;
  return { speech, started, children, read, state, alive };
}

await test("recordings at once share one start, and an idle model is stopped", async () => {
  const r = rig({ small: { loadMs: 80 } }, { idleMs: 120 });
  assert.equal(r.state("small").state, "stopped");
  const texts = await Promise.all([r.read("small"), r.read("small"), r.read("small")]);
  assert.equal(new Set(texts).size, 1, "one process answered them all");
  assert.deepEqual(r.started, ["small"]);
  assert.equal(r.state("small").state, "ready");
  await sleep(60);
  await r.read("small");
  await sleep(80);
  assert.equal(r.alive(), 1, "a recording starts the idle time again");
  await until("stopped when idle", () => r.alive() === 0);
  assert.deepEqual([r.state("small").state, r.state("small").error], ["stopped", null]);
  await r.read("small");
  assert.deepEqual(r.started, ["small", "small"], "and the next recording starts it again");
  await r.speech.shutdown();
});

await test("another model takes the place of an idle one, never of one that is reading", async () => {
  const r = rig({ small: { readMs: 300 } });
  await r.read("small");
  await r.read("large");
  await until("the idle one is gone", () => r.alive() === 1);
  assert.equal(r.state("small").state, "stopped");
  const reading = r.read("small");
  await until("small is up", () => r.state("small").state === "ready");
  await r.read("large");
  assert.match(await reading, /small/);
  await until("one is left when both are done", () => r.alive() === 1);
  await sleep(50);
  assert.equal(r.alive(), 1);
  await r.speech.shutdown();
  assert.equal(r.alive(), 0);
});

await test("giving up leaves the start running, and waiting too long says how far it is", async () => {
  const r = rig({ small: { loadMs: 250 } }, { waitMs: 120 });
  const gone = new AbortController();
  const first = r.read("small", gone.signal);
  const second = r.read("small");
  setTimeout(() => gone.abort(), 20);
  await assert.rejects(first, { name: "AbortError" });
  await assert.rejects(second, (e: Error & { status?: number }) => e.status === 503 && /still being set up \(downloading weights\.bin, 45%\)/.test(e.message));
  await until("it came up all the same", () => r.state("small").state === "ready");
  assert.match(await r.read("small"), /small/);
  assert.deepEqual(r.started, ["small"]);
  await r.speech.shutdown();
});

await test("a failed start says why, and the next recording tries again", async () => {
  const how: How = { fail: true };
  const r = rig({ small: how });
  await assert.rejects(r.read("small"), (e: Error & { status?: number }) => e.status === 502 && /Small stopped \(exit 1\): OSError: no space left/.test(e.message));
  assert.match(r.state("small").error!, /no space left/);
  how.fail = false;
  assert.match(await r.read("small"), /small/);
  assert.equal(r.state("small").error, null);
  await r.speech.shutdown();
});

await test("a model that dies while it reads is said, and started again", async () => {
  const how: How = { die: true };
  const r = rig({ small: how });
  await assert.rejects(r.read("small"), (e: Error & { status?: number }) => e.status === 502 && /exit 137\): Killed: out of memory/.test(e.message));
  assert.equal(r.state("small").state, "stopped");
  how.die = false;
  assert.match(await r.read("small"), /small/);
  await r.speech.shutdown();
});

await test("stop ends a start and a process that will not go; nothing starts after shutdown", async () => {
  const r = rig({ small: { stubborn: true }, large: { loadMs: 5_000 } });
  await r.read("small");
  await r.speech.stop("small");
  await until("killed", () => r.alive() === 0);
  assert.equal(r.children[0].signalCode, "SIGKILL");
  const waiting = r.read("large");
  await until("large is starting", () => r.started.includes("large"));
  await r.speech.stop("large");
  await assert.rejects(waiting, /was stopped while it was starting/);
  assert.equal(r.state("large").error, null, "stopped on purpose is not a failure");
  await r.speech.shutdown();
  await assert.rejects(r.read("small"), { status: 503 } as never);
  assert.equal(r.alive(), 0);
  await assert.rejects(r.read("missing"), { status: 404 } as never);
});

await test("the child ends when this server does, however it ends", async () => {
  const r = rig({ small: { stubborn: true } });
  await r.read("small");
  r.children[0].stdin!.end();
  await until("it left by itself", () => r.alive() === 0);
  assert.equal(r.children[0].exitCode, 0);
});

/* ── The profile and the lane ── */

await test("the profile is virtual: listed for the lane, never stored, edited, deleted or given a thread", async () => {
  const profile = (await getProfile(LOCAL_SPEECH_PROFILE_ID))!;
  assert.deepEqual(profile.models.map((m) => [m.id, m.kind, m.wire]), [
    ["tinyasr", "transcription", "openai-transcriptions"],
    ["cohere-nano", "transcription", "openai-transcriptions"],
  ]);
  assert.deepEqual([profile.virtual, profile.baseUrl, profile.agents], [true, "", {}]);
  assert.equal(resolveProfileAgent(profile, "daedalus"), undefined);
  assert.equal(await setProfileFlags(profile.id, { disabled: true }), undefined);
  assert.equal(await deleteProfile(profile.id), false);
  assert.equal(await duplicateProfile(profile.id), undefined);
  assert.equal(await exportProfile(profile.id, true), undefined);
  assert.equal((await listProfiles([{ id: "daedalus" }])).some((p) => p.id === profile.id), false, "not among the profiles a thread is started from");
  for (const lane of ["completion", "decision", "assistant", "assistantLive"] as const) assert.deepEqual(await sideCandidates(lane), []);
});

await test("with nothing set up it answers the lane; the user's own model comes first; a pick of it holds", async () => {
  assert.deepEqual([(await sideDefault("transcription")).default?.model, (await sideDefault("transcription")).source], ["tinyasr", "fallback"]);
  const own = await createProfile({
    name: "mine",
    agents: { daedalus: {} },
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "",
    models: [{ id: "stt", label: "Mine", reasoningEfforts: [], kind: "transcription", wire: "openai-transcriptions" }],
    defaultModel: "",
    smallModel: "",
    suppressModelMetadataWarning: false,
    hidden: false,
    disabled: false,
    logoUrl: "",
  });
  assert.deepEqual((await sideCandidates("transcription")).map((c) => c.model), ["stt", "tinyasr", "cohere-nano"]);
  assert.equal((await sideDefault("transcription")).default?.model, "stt");
  const picked = await setSideDefault("transcription", { profileId: LOCAL_SPEECH_PROFILE_ID, model: "cohere-nano" });
  assert.deepEqual([picked.default?.profileName, picked.default?.model, picked.source], ["Local speech", "cohere-nano", "explicit"]);
  await assert.rejects(setSideDefault("transcription", { profileId: LOCAL_SPEECH_PROFILE_ID, model: "nope" }), /no model/);
  await db.delete(appSettings);
  await deleteProfile(own.id);
});

await test("where nothing can be started nothing is offered", async () => {
  const uv = process.env.DAEDALUS_UV;
  process.env.DAEDALUS_UV = "/nonexistent/uv";
  try {
    assert.equal((await sideDefault("transcription")).default, null, "so the browser's own recogniser is used");
    assert.match(localSpeech.unavailable()!, /needs uv/);
  } finally {
    process.env.DAEDALUS_UV = uv;
  }
});

await test("the call and the routes go through the model's process", async () => {
  const r = rig({ small: {}, large: { refuse: true } });
  const real = { use: localSpeech.use, status: localSpeech.status, start: localSpeech.start, stop: localSpeech.stop };
  const names: Record<string, string> = { tinyasr: "small", "cohere-nano": "large" };
  localSpeech.use = ((id, signal, call) => r.speech.use(names[id], signal, call)) as typeof localSpeech.use;
  localSpeech.status = () => r.speech.status();
  localSpeech.start = (id) => r.speech.start(id);
  localSpeech.stop = (id) => r.speech.stop(id);
  try {
    const profile = (await getProfile(LOCAL_SPEECH_PROFILE_ID))!;
    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
    assert.match((await transcribeAudio(profile, { model: "tinyasr", audio: webm })).text, /tinyasr audio\.webm$/, "webm goes as it is");
    await assert.rejects(transcribeAudio(profile, { model: "cohere-nano", audio: silentWav() }), (e: Error & { status?: number }) => e.status === 502 && /no language 'xx' \(400\)/.test(e.message));
    assert.equal(r.state("large").state, "ready", "a refusal is not a crash");

    const app = new Hono();
    app.onError((err, c) => c.json({ error: err.message }, ((err as { status?: number }).status ?? 500) as 400));
    localSpeechRoutes(app);
    transcriptionRoutes(app);
    const check = await app.request("/api/transcribe/check", { method: "POST" });
    assert.equal(((await check.json()) as { ok: boolean }).ok, true);
    const states = async (res: Response) => Object.fromEntries(((await res.json()) as { models: { id: string; state: string }[] }).models.map((m) => [m.id, m.state]));
    assert.equal((await states(await app.request("/api/local-speech/small/stop", { method: "POST" }))).small, "stopped");
    const start = await app.request("/api/local-speech/small/start", { method: "POST" });
    assert.equal(start.status, 202);
    await until("started by hand", () => r.state("small").state === "ready");
    assert.equal((await app.request("/api/local-speech/none/start", { method: "POST" })).status, 404);
  } finally {
    Object.assign(localSpeech, real);
    await r.speech.shutdown();
  }
});

console.log(`local-speech: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.error(`✗ ${failure}`);
process.exit(failures.length ? 1 : 0);
