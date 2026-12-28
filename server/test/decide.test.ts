// Self-check for the decision lane's call and its choice — `server/src/decide.ts`
// and `server/src/side-models.ts` (docs/plans/persona-decision.md).
//
// A real local HTTP server stands in for a System One endpoint, which is the
// only way to assert the path (a versioned-root rule, not a blind append), the
// bearer, the exact body, and BOTH response envelopes the vendors write.
//
// Run: pnpm test:decide
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Hono } from "hono";
import { sideModelRoutes } from "../src/routes/side-models.js";
import sharp from "sharp";
import { putAttachment } from "../src/attachments.js";
import { factsKey } from "../src/classify/ahead.js";
import { MAX_PICTURES } from "../src/classify/images.js";
import { draftFacts, type DraftInput } from "../src/classify/index.js";
import { decide, decisionUrl, readDecision, readsImages, type DecisionWire } from "../src/decide.js";
import { HttpError } from "../src/http-error.js";
import { appSettings, db, profiles as profilesTable } from "../src/db/index.js";
import { createProfile, deleteProfile } from "../src/profiles.js";
import {
  DECISION_DEFAULTS,
  readDecisionThresholds,
  setDecisionThresholds,
  setSideDefault,
  sideCandidates,
} from "../src/side-models.js";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}\n    ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

interface Seen {
  url: string;
  authorization: string | null;
  googKey: string | null;
  body: Record<string, unknown>;
}
const seen: Seen[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    seen.push({
      url: req.url ?? "",
      authorization: (req.headers.authorization as string) ?? null,
      googKey: (req.headers["x-goog-api-key"] as string) ?? null,
      body: raw ? JSON.parse(raw) : {},
    });
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const questions = { persona: { type: "choice" as const, instructions: "which?", criteria: { a: "A", none: "None" } } };
await db.delete(appSettings);
await db.delete(profilesTable);

const base = (wire: DecisionWire | undefined, baseUrl = origin) => ({
  name: "stub",
  agents: { daedalus: {} },
  baseUrl,
  apiKey: "sk-test",
  defaultModel: "chat",
  smallModel: "",
  suppressModelMetadataWarning: false,
  hidden: false,
  disabled: false,
  logoUrl: "",
  models: [
    { id: "jev", label: "Jev", reasoningEfforts: [], kind: "decision" as const, ...(wire ? { wire } : {}) },
    { id: "chat", label: "Chat", reasoningEfforts: [] },
  ],
});

await test("decisionUrl: a versioned root takes the tail alone, any other gets the version", () => {
  assert.equal(decisionUrl("https://api.typesafe.ai", "systemone"), "https://api.typesafe.ai/v1/systemone");
  assert.equal(decisionUrl("https://api.typesafe.ai/", "systemone"), "https://api.typesafe.ai/v1/systemone");
  assert.equal(decisionUrl("http://localhost:20128/v1", "systemone"), "http://localhost:20128/v1/systemone");
  assert.equal(decisionUrl("http://localhost:20128/v1/", "systemone-gateway"), "http://localhost:20128/v1/decisions");
  // Each wire brings its own version for a bare origin; a beta or alpha root is a version too.
  const google = "https://generativelanguage.googleapis.com";
  assert.equal(decisionUrl(google, "gemini"), `${google}/v1beta/decisions`);
  assert.equal(decisionUrl(`${google}/v1beta/`, "gemini"), `${google}/v1beta/decisions`, "a /v1beta base is not doubled");
  assert.equal(decisionUrl(`${google}/v1alpha`, "gemini"), `${google}/v1alpha/decisions`);
  assert.equal(decisionUrl("http://gw/v1beta", "systemone-gateway"), "http://gw/v1beta/decisions");
  assert.equal(decisionUrl("http://gw/beta", "gemini"), "http://gw/beta/v1beta/decisions", "a path that only says beta is not a version");
});

await test("readDecision: the hosted envelope and the gateway's `answers` envelope", () => {
  const hosted = readDecision(
    { persona: { type: "choice", choice: { a: 0.8, none: 0.2 }, confidence: 0.8 }, model: "jev-1.13.0" },
    ["persona"],
    "jev",
  );
  assert.deepEqual(hosted.answers.persona, { choice: { a: 0.8, none: 0.2 }, confidence: 0.8 });
  assert.equal(hosted.model, "jev-1.13.0");
  const gateway = readDecision({ answers: { persona: { choice: { a: 0.7, none: 0.3 } } }, model: "jev-1.13-free" }, ["persona"], "oc/jev-1.13-free");
  assert.deepEqual(gateway.answers.persona, { choice: { a: 0.7, none: 0.3 } });

  // The gateway's real answer: the label in `choice`, the distribution in `probabilities`.
  const live = readDecision(
    { model: "jev-1.13-free", answers: { persona: { type: "choice", choice: "a", confidence: 0.98, probabilities: { none: 0.01, a: 0.99 } } } },
    ["persona"],
    "oc/jev-1.13-free",
  );
  assert.deepEqual(live.answers.persona, { choice: { none: 0.01, a: 0.99 }, confidence: 0.98 });
  assert.equal(gateway.model, "jev-1.13-free", "reports what answered, not what was asked");
  assert.equal(readDecision({ answers: { x: { noul: 0.81 } } }, ["x"], "m").answers.x?.probability, 0.81);
  assert.equal(readDecision({ persona: { choice: { a: 1 } } }, ["persona"], "asked").model, "asked", "no model in the body");
});

await test("readDecision: Gemini's typed answers - a score's levels are not a choice", () => {
  // Shapes from the Decisions API guide (aistudio.google.com/docs/decisions-api, 2026-11-11).
  const got = readDecision(
    {
      answers: {
        is_defect: { type: "noul", noul: 0.94, confidence: 0.94 },
        next_action: { type: "choice", choice: "human_escalation", probabilities: { human_escalation: 0.76, other: 0.24 }, confidence: 0.76 },
        churn_risk: { type: "score", score: 2.99, legend: { "0": "calm", "1": "angry" }, probabilities: { "0": 0.01, "1": 0.99 }, confidence: 0.99 },
      },
      usage: { total_input_tokens: 324, total_output_tokens: 0, total_tokens: 324 },
    },
    ["is_defect", "next_action", "churn_risk"],
    "gemini-decision-1",
  );
  assert.deepEqual(got.answers.is_defect, { probability: 0.94, confidence: 0.94 });
  assert.deepEqual(got.answers.next_action, { choice: { human_escalation: 0.76, other: 0.24 }, confidence: 0.76 });
  assert.deepEqual(got.answers.churn_risk, { score: 2.99, confidence: 0.99 }, "per-level probabilities stay out of `choice`");
  assert.equal(got.model, "gemini-decision-1", "Gemini names no model, so the asked one is reported");
  // An untyped answer keeps the old reading, so a gateway that omits `type` still parses.
  assert.deepEqual(readDecision({ answers: { x: { probabilities: { a: 0.6, b: 0.4 } } } }, ["x"], "m").answers.x, { choice: { a: 0.6, b: 0.4 } });
});

await test("readDecision: a blocked input is said as the block, not as garbage", () => {
  assert.throws(
    () => readDecision({ answers: {}, prompt_feedback: { block_reason: "safety", block_reason_message: "harmful" } }, ["persona"], "m"),
    (e) => e instanceof HttpError && e.status === 502 && e.message === "the provider blocked the input (safety): harmful",
  );
});

await test("readDecision: unreadable is a 502, not a pick", () => {
  for (const body of [null, "x", [], {}, { answers: {} }, { persona: { choice: {} } }, { persona: "a" }]) {
    assert.throws(() => readDecision(body, ["persona"], "m"), (e) => e instanceof HttpError && e.status === 502);
  }
});

await test("decide: posts the body to the wire's path with the bearer", async () => {
  const profile = await createProfile(base("systemone"));
  try {
    seen.length = 0;
    reply = { status: 200, body: { persona: { choice: { a: 0.9, none: 0.1 } }, model: "jev-1.13.0" } };
    const got = await decide(profile, { model: "jev", state: "Project: p\n\nhello", questions });
    assert.equal(seen[0]?.url, "/v1/systemone");
    assert.equal(seen[0]?.authorization, "Bearer sk-test");
    assert.deepEqual(seen[0]?.body, { model: "jev", state: "Project: p\n\nhello", questions });
    assert.equal(got.model, "jev-1.13.0");
    assert.deepEqual(got.answers.persona?.choice, { a: 0.9, none: 0.1 });
  } finally {
    await deleteProfile(profile.id);
  }
});

await test("decide: systemone-gateway takes /decisions, and a /v1 base is not doubled", async () => {
  const profile = await createProfile(base("systemone-gateway", `${origin}/v1`));
  try {
    seen.length = 0;
    reply = { status: 200, body: { answers: { persona: { choice: { a: 1 } } } } };
    await decide(profile, { model: "jev", state: "s", questions });
    assert.equal(seen[0]?.url, "/v1/decisions");
  } finally {
    await deleteProfile(profile.id);
  }
});

await test("decide: gemini posts `input` to /v1beta/decisions with x-goog-api-key and no bearer", async () => {
  const profile = await createProfile(base("gemini"));
  try {
    seen.length = 0;
    reply = { status: 200, body: { answers: { persona: { type: "choice", choice: "a", probabilities: { a: 0.9, none: 0.1 }, confidence: 0.9 } } } };
    const got = await decide(profile, { model: "jev", state: "Project: p\n\nhello", questions });
    assert.equal(seen[0]?.url, "/v1beta/decisions");
    assert.equal(seen[0]?.googKey, "sk-test");
    assert.equal(seen[0]?.authorization, null, "Google reads a bearer as an OAuth token and answers 401");
    assert.deepEqual(seen[0]?.body, { model: "jev", input: "Project: p\n\nhello", questions });
    assert.deepEqual(got.answers.persona?.choice, { a: 0.9, none: 0.1 });
    assert.equal(got.model, "jev");

    // A JSON state is one serialized text input, never content blocks keyed by its fields.
    seen.length = 0;
    await decide(profile, { model: "jev", state: { order: { id: "8821" } }, questions });
    assert.equal(seen[0]?.body.input, JSON.stringify({ order: { id: "8821" } }));
    assert.equal("state" in (seen[0]?.body ?? {}), false);
  } finally {
    await deleteProfile(profile.id);
  }
});

await test("decide: pictures go in the wire's own words, and only to a model that reads them", async () => {
  const image = { mimeType: "image/jpeg", data: "QUJD" };
  const withEyes = (wire: DecisionWire) => {
    const input = base(wire);
    return { ...input, models: input.models.map((m) => (m.id === "jev" ? { ...m, modalities: ["text", "image"] } : m)) };
  };
  const expected = {
    gemini: { input: [{ type: "text", text: "s" }, { type: "image", data: "QUJD", mime_type: "image/jpeg" }] },
    "systemone-gateway": { state: ["s", { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } }] },
  };
  reply = { status: 200, body: { answers: { persona: { type: "choice", choice: "a", probabilities: { a: 0.9, none: 0.1 } } } } };
  for (const [wire, body] of Object.entries(expected) as [DecisionWire, Record<string, unknown>][]) {
    const profile = await createProfile(withEyes(wire));
    try {
      seen.length = 0;
      await decide(profile, { model: "jev", state: "s", questions, images: [image] });
      assert.deepEqual(seen[0]?.body, { model: "jev", ...body, questions });
      seen.length = 0;
      await decide(profile, { model: "jev", state: "s", questions, images: [] });
      assert.deepEqual(seen[0]?.body, { model: "jev", [wire === "gemini" ? "input" : "state"]: "s", questions }, "none attached is the plain body");
    } finally {
      await deleteProfile(profile.id);
    }
  }
  // A wire with no place for one, and a row that does not say it reads them.
  for (const input of [withEyes("systemone"), base("gemini")]) {
    const profile = await createProfile(input);
    try {
      seen.length = 0;
      await assert.rejects(decide(profile, { model: "jev", state: "s", questions, images: [image] }), (e) => e instanceof HttpError && e.status === 400);
      assert.equal(seen.length, 0, "refused before anything is sent");
    } finally {
      await deleteProfile(profile.id);
    }
  }
  assert.equal(readsImages({ wire: "gemini", modalities: ["text", "image"] }), true);
  assert.equal(readsImages({ wire: "systemone", modalities: ["text", "image"] }), false);
  assert.equal(readsImages(undefined), false);
});

await test("draftFacts: the attached pictures are read small, in order, and name the answer they are about", async () => {
  const profile = await createProfile(base("gemini"));
  const png = (width: number) => sharp({ create: { width, height: 10, channels: 3, background: "red" } }).png().toBuffer();
  const attach = async (bytes: Buffer, mimeType: string) => (await putAttachment({ id: crypto.randomUUID(), name: "x", mimeType, bytes })).id;
  const draft = (attachmentIds: string[]) =>
    draftFacts({ profile, agentId: "daedalus", project: { id: "p", name: "p" }, personaId: null, text: "fix this", attachmentIds } as unknown as DraftInput);
  const warn = console.warn;
  console.warn = () => {};
  try {
    const [notes, broken] = [await attach(Buffer.from("hello"), "text/plain"), await attach(Buffer.from("nope"), "image/png")];
    const good = await Promise.all([20, 30, 40, 50].map(async (w) => await attach(await png(w), "image/png")));
    const widths = async (ids: string[]) =>
      await Promise.all((await (await draft(ids)).draft.pictures!()).map(async (p) => (await sharp(Buffer.from(p.data, "base64")).metadata()).width));
    assert.deepEqual(await widths([notes, good[0]!, broken]), [20], "what is not a picture, or not a readable one, is left out");
    assert.deepEqual(await widths([...good].reverse()), [50, 40, 30].slice(0, MAX_PICTURES), "the first few, as attached");
    assert.equal((await draft([notes])).draft.image, false);
    const key = async (ids: string[]) => factsKey((await draft(ids)).key);
    assert.equal(await key([good[0]!]), await key([good[0]!, notes]), "a text file is not one of the facts");
    assert.notEqual(await key([good[0]!]), await key([good[1]!]), "another picture is another question");
  } finally {
    console.warn = warn;
    await deleteProfile(profile.id);
  }
});

await test("decision images: off until turned on, and a choice says which model reads them", async () => {
  const app = new Hono();
  sideModelRoutes(app);
  const path = "/api/decision/images";
  const put = (body: unknown) => app.request(path, { method: "PUT", body: JSON.stringify(body) });
  assert.deepEqual(await (await app.request(path)).json(), { enabled: false });
  assert.deepEqual(await (await put({ enabled: true })).json(), { enabled: true });
  for (const body of [{}, { enabled: "yes" }, null]) assert.equal((await put(body)).status, 400);
  assert.deepEqual(await (await app.request(path)).json(), { enabled: true }, "a refusal stores nothing");
  await put({ enabled: false });
  const plain = base("gemini");
  const profile = await createProfile({ ...plain, models: plain.models.map((m) => ({ ...m, modalities: ["text", "image"] })) });
  const blind = await createProfile(base("gemini"));
  try {
    const candidates = await sideCandidates("decision");
    assert.equal(candidates.find((c) => c.profileId === profile.id)?.images, true);
    assert.equal("images" in candidates.find((c) => c.profileId === blind.id)!, false);
  } finally {
    await deleteProfile(profile.id);
    await deleteProfile(blind.id);
  }
});

await test("decide: refusals are configuration answers, a 429 is the provider's", async () => {
  const profile = await createProfile(base("systemone"));
  const noWire = await createProfile(base(undefined));
  try {
    const status = (p: Promise<unknown>) => p.then(() => 0, (e) => (e instanceof HttpError ? e.status : -1));
    assert.equal(await status(decide(profile, { model: "chat", state: "s", questions })), 400, "chat model");
    assert.equal(await status(decide(noWire, { model: "jev", state: "s", questions })), 400, "no wire");
    assert.equal(await status(decide(profile, { model: "nope", state: "s", questions })), 409, "unknown model");
    assert.equal(await status(decide(profile, { model: "jev", state: "", questions })), 400, "empty state");
    assert.equal(await status(decide(profile, { model: "jev", state: "s", questions: {} })), 400, "no questions");
    seen.length = 0;
    reply = { status: 429, body: "Free usage limit reached" };
    await assert.rejects(
      decide(profile, { model: "jev", state: "s", questions }),
      (e) => e instanceof HttpError && e.status === 502 && e.message.startsWith("429"),
    );
  } finally {
    await deleteProfile(profile.id);
    await deleteProfile(noWire.id);
  }
});

await test("side-models: the decision lane lists and stores every decision wire", async () => {
  const a = await createProfile({ ...base("systemone"), name: "a" });
  const b = await createProfile({ ...base("systemone-gateway"), name: "b" });
  const g = await createProfile({ ...base("gemini"), name: "g" });
  try {
    const candidates = await sideCandidates("decision");
    assert.ok(candidates.some((c) => c.profileId === a.id && c.model === "jev"));
    assert.ok(candidates.some((c) => c.profileId === b.id && c.model === "jev"), "systemone-gateway is a candidate");
    assert.ok(candidates.some((c) => c.profileId === g.id && c.model === "jev"), "gemini is a candidate");
    assert.equal((await setSideDefault("decision", { profileId: g.id, model: "jev" })).default?.profileId, g.id);
    assert.equal((await setSideDefault("decision", { profileId: b.id, model: "jev" })).default?.profileId, b.id);
    await assert.rejects(setSideDefault("decision", { profileId: a.id, model: "chat" }), (e) => e instanceof HttpError && e.status === 400);
    await assert.rejects(setSideDefault("completion", { profileId: a.id, model: "jev" }), (e) => e instanceof HttpError && e.status === 400);
  } finally {
    await setSideDefault("decision", null);
    await deleteProfile(a.id);
    await deleteProfile(b.id);
    await deleteProfile(g.id);
  }
});

await test("side-models: each question's thresholds default, store, merge and refuse", async () => {
  assert.deepEqual(await readDecisionThresholds("persona"), DECISION_DEFAULTS.persona);
  assert.deepEqual(await readDecisionThresholds("model"), DECISION_DEFAULTS.model);
  assert.deepEqual(await setDecisionThresholds("persona", { margin: 0.3 }), { minProbability: 0.5, margin: 0.3 });
  assert.deepEqual(await readDecisionThresholds("persona"), { minProbability: 0.5, margin: 0.3 });
  assert.deepEqual(await readDecisionThresholds("model"), DECISION_DEFAULTS.model, "one question's numbers are not the other's");
  await assert.rejects(setDecisionThresholds("model", { minProbability: 1.5 }), (e) => e instanceof HttpError && e.status === 400);
  await assert.rejects(setDecisionThresholds("persona", { margin: Number.NaN }), (e) => e instanceof HttpError && e.status === 400);
  assert.equal((await readDecisionThresholds("persona")).margin, 0.3, "a refusal stores nothing");
  await setDecisionThresholds("persona", DECISION_DEFAULTS.persona);
});

await test("long commands: the switch and the wait default, store apart, and refuse what is out of range", async () => {
  const app = new Hono();
  sideModelRoutes(app);
  const path = "/api/decision/long-commands";
  const read = async () => await (await app.request(path)).json();
  const put = (body: unknown) => app.request(path, { method: "PUT", body: JSON.stringify(body) });
  assert.deepEqual(await read(), { enabled: true, afterMs: 60_000 });
  assert.deepEqual(await (await put({ afterMs: 30_000 })).json(), { enabled: true, afterMs: 30_000 });
  assert.deepEqual(await (await put({ enabled: false })).json(), { enabled: false, afterMs: 30_000 });
  for (const afterMs of [9_999, 600_001, 30_000.5, "60000"]) assert.equal((await put({ afterMs })).status, 400);
  assert.deepEqual(await read(), { enabled: false, afterMs: 30_000 }, "a refusal stores nothing");
  await put({ enabled: true, afterMs: 60_000 });
});

server.close();
if (failures.length) {
  console.error(`decide: ${failures.length} failed, ${passed} passed\n\n${failures.join("\n\n")}`);
  process.exit(1);
}
console.log(`decide: ${passed} passed`);
process.exit(0);
