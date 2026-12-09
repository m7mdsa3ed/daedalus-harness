import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime } from "../../src/signals/runtime.js";
import { validateDefinition } from "../../src/signals/validate.js";
import { schemaProblems } from "../../src/signals/settingsSchema.js";
import { externalEmitProblem } from "../../src/signals/events.js";
import { handleWebhook, hashToken, signBody, signTimestampedBody, validationChallengeAnswer, verifySignature, verifyTimestampedSignature, WebhookError } from "../../src/signals/webhooks.js";
import { SIGNAL_TEMPLATES } from "../../src/signals/templates.js";
import type { SignalDefinition } from "../../src/signals/types.js";
import { unused } from "./helpers/harness.js";

/** Webhook and manual-input triggers (mawared docs/signal-engine-v2-plan.md, WS8). */

const SECRET = "s3cret-s3cret-s3cret";

const HOOKED: SignalDefinition = {
  nodes: [
    { id: "answer", type: "respond", config: { value: "={ order: input.orderId }" } },
    { id: "wait", type: "wait.event", config: { event: "webhook.order", timeoutMinutes: 60 } },
    { id: "seen", type: "set", config: { ops: [{ path: "signalled", value: "=event.status" }] } },
    { id: "end", type: "end", config: {} },
  ],
  edges: [
    { id: "a", source: "answer", target: "wait" },
    { id: "b", source: "wait", target: "seen" },
    { id: "c", source: "seen", target: "end" },
    { id: "d", source: "wait", sourcePort: "timeout", target: "end" },
  ],
  triggers: [
    {
      id: "order",
      type: "webhook",
      auth: "hmac",
      payloadSchema: { type: "object", properties: { id: { type: "string" }, status: { type: "string" } }, required: ["id"] },
      subject: { type: "order", id: "=body.id" },
      input: { orderId: "=body.id" },
      onExisting: "signal",
      sync: true,
    },
  ],
};

function setup(definition: SignalDefinition = HOOKED, settings: Record<string, unknown> = {}) {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "orders", name: "orders", status: "active", settings, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition, settings });
  const runtime = new SignalRuntime(store, { callTool: unused, generate: unused, classify: unused, http: unused }, () => 1_000_000);
  return { store, runtime };
}

async function post(ctx: ReturnType<typeof setup>, body: unknown, opts: { secret?: string; trigger?: string; raw?: string; stored?: string | null } = {}) {
  const raw = Buffer.from(opts.raw ?? JSON.stringify(body));
  const signal = (await ctx.store.getSignal("1"))!;
  const version = (await ctx.store.getVersion("v1"))!;
  return handleWebhook({
    runtime: ctx.runtime,
    signal,
    version,
    triggerId: opts.trigger ?? "order",
    rawBody: raw,
    credential: { signature: signBody(opts.secret ?? SECRET, raw), stored: { tokenHash: null, hmacSecret: opts.stored === undefined ? SECRET : opts.stored } },
    headers: {},
  });
}

const status = (p: Promise<unknown>) =>
  p.then(
    () => 0,
    (err: unknown) => (err instanceof WebhookError ? err.status : -1),
  );

test("signatures: HMAC-SHA256 of the raw body, with or without the sha256= prefix", () => {
  const sig = signBody(SECRET, "{}");
  assert.equal(verifySignature(SECRET, "{}", sig), true);
  assert.equal(verifySignature(SECRET, "{}", sig.slice(7)), true);
  assert.equal(verifySignature(SECRET, "{ }", sig), false, "any byte change fails");
  assert.equal(verifySignature("another-secret-xx", "{}", sig), false);
  assert.equal(verifySignature(SECRET, "{}", undefined), false);
  assert.equal(verifySignature(SECRET, "{}", "sha256=zz"), false);
});

test("webhook: starts a run for the subject and answers with its response; refuses bad requests", async () => {
  const ctx = setup();
  const res = await post(ctx, { id: "A1" });
  assert.equal(res.status, "started");
  assert.deepEqual(res.response, { order: "A1" });
  const inst = (await ctx.store.getInstance(res.instanceId!))!;
  assert.deepEqual([inst.subjectType, inst.subjectId], ["order", "A1"]);
  assert.deepEqual(inst.context.input, { orderId: "A1" });

  assert.equal(await status(post(ctx, { id: "A2" }, { secret: "wrong-secret-wrong" })), 404, "a bad signature reads as no such webhook");
  assert.equal(await status(post(ctx, { status: "paid" })), 422, "schema: id is required");
  assert.equal(await status(post(ctx, null, { raw: "not json" })), 400);
  assert.equal(await status(post(ctx, { id: "A3" }, { trigger: "nope" })), 404);
  assert.equal(await status(post(ctx, { id: "A4" }, { stored: null })), 404, "no secret minted: the webhook does not answer");
});

test("webhook: onExisting signal wakes the subject's run with webhook.<id>", async () => {
  const ctx = setup();
  const first = await post(ctx, { id: "B1" });
  const second = await post(ctx, { id: "B1", status: "paid" });
  assert.equal(second.status, "signalled");
  assert.equal(second.instanceId, first.instanceId);
  await ctx.runtime.tick(10);
  const inst = (await ctx.store.getInstance(first.instanceId!))!;
  assert.equal(inst.status, "completed");
  assert.equal(inst.state.signalled, "paid");
});

test("webhook: skip leaves the active run alone; paused signals refuse", async () => {
  const skip: SignalDefinition = { ...HOOKED, triggers: [{ ...(HOOKED.triggers[0] as Extract<SignalDefinition["triggers"][number], { type: "webhook" }>), onExisting: "skip", sync: false }] };
  const ctx = setup(skip);
  const first = await post(ctx, { id: "C1" });
  assert.equal(first.response, undefined, "not sync: no response");
  const again = await post(ctx, { id: "C1" });
  assert.deepEqual([again.status, again.instanceId], ["skipped", first.instanceId]);
  const paused = setup(skip);
  const wf = (await paused.store.getSignal("1"))!;
  wf.status = "paused";
  const raw = Buffer.from(JSON.stringify({ id: "C2" }));
  assert.equal(
    await status(
      handleWebhook({
        runtime: paused.runtime,
        signal: wf,
        version: (await paused.store.getVersion("v1"))!,
        triggerId: "order",
        rawBody: raw,
        credential: { signature: signBody(SECRET, raw), stored: { tokenHash: null, hmacSecret: SECRET } },
        headers: {},
      }),
    ),
    409,
  );
});

test("webhook: a token trigger takes its bearer token, compared against the stored hash", async () => {
  const tokenDef: SignalDefinition = { ...HOOKED, triggers: [{ ...(HOOKED.triggers[0] as Extract<SignalDefinition["triggers"][number], { type: "webhook" }>), auth: "token" }] };
  const ctx = setup(tokenDef);
  const signal = (await ctx.store.getSignal("1"))!;
  const version = (await ctx.store.getVersion("v1"))!;
  const send = (token: string, id: string) =>
    handleWebhook({ runtime: ctx.runtime, signal, version, triggerId: "order", rawBody: Buffer.from(JSON.stringify({ id })), credential: { token, stored: { tokenHash: hashToken("tok-123"), hmacSecret: null } }, headers: {} });
  assert.equal((await send("tok-123", "T1")).status, "started");
  assert.equal(await status(send("tok-999", "T2")), 404);
});

test("webhook signals are platform events: the public events API cannot forge them", () => {
  assert.match(externalEmitProblem("webhook.order", {}) ?? "", /platform event/);
});

test("validation: webhook triggers need a subject and a URL-safe id; auth is token or hmac; manual inputSchema is checked", () => {
  const base: SignalDefinition = { nodes: [{ id: "end", type: "end", config: {} }], edges: [], triggers: [] };
  const errors = (triggers: unknown[]) => validateDefinition({ ...base, triggers: triggers as SignalDefinition["triggers"] }).filter((i) => i.level === "error").map((i) => i.message);
  assert.deepEqual(errors([HOOKED.triggers[0]]), []);
  const bad = errors([{ id: "has space", type: "webhook", auth: "basic", subject: { type: "order", id: "" } }]);
  assert.ok(bad.some((m) => /token or hmac/.test(m)));
  assert.ok(bad.some((m) => /needs a subject/.test(m)));
  assert.ok(bad.some((m) => /URL/.test(m)));
  assert.ok(errors([{ id: "m", type: "manual", inputSchema: [] }]).some((m) => /inputSchema must be a JSON Schema object/.test(m)));
  const hooked = HOOKED.triggers[0] as Extract<SignalDefinition["triggers"][number], { type: "webhook" }>;
  assert.ok(errors([{ ...hooked, signature: "sideways" }]).some((m) => /signature is body or timestamp-body/.test(m)));
  assert.ok(errors([{ ...hooked, signature: "timestamp-body", auth: "token" }]).some((m) => /timestamp-body signature needs auth hmac/.test(m)));
  assert.ok(errors([{ ...hooked, validationChallenge: { whenEvent: "x" } }]).some((m) => /needs whenEvent, tokenField and responseField/.test(m)));
  assert.ok(errors([{ ...hooked, auth: "token", validationChallenge: { whenEvent: "x", tokenField: "plainToken", responseField: "encryptedToken" } }]).some((m) => /validation challenge needs auth hmac/.test(m)));
  assert.deepEqual(errors([{ ...hooked, signature: "timestamp-body", validationChallenge: { whenEvent: "endpoint.url_validation", tokenField: "plainToken", responseField: "encryptedToken" } }]), [], "the timestamped + challenge pairing validates");
});

test("signatures: the timestamp-body scheme signs v0:{timestamp}:{body}", () => {
  const sig = signTimestampedBody(SECRET, "{}", "1700000000");
  assert.equal(verifyTimestampedSignature(SECRET, "{}", sig, "1700000000"), true);
  assert.equal(verifyTimestampedSignature(SECRET, "{}", sig.slice(3), "1700000000"), true, "bare hex is accepted too");
  assert.equal(verifyTimestampedSignature(SECRET, "{ }", sig, "1700000000"), false, "the body is inside the signed string");
  assert.equal(verifyTimestampedSignature(SECRET, "{}", sig, "1700000001"), false, "and so is the timestamp");
  assert.equal(verifyTimestampedSignature(SECRET, "{}", sig, null), false, "no timestamp, no verification");
  assert.equal(verifyTimestampedSignature("another-secret-xx", "{}", sig, "1700000000"), false);
});

test("webhook: a timestamp-body trigger verifies Zoom's signature shape and refuses the plain-body one", async () => {
  const trigger = HOOKED.triggers[0] as Extract<SignalDefinition["triggers"][number], { type: "webhook" }>;
  const zoomed: SignalDefinition = { ...HOOKED, triggers: [{ ...trigger, signature: "timestamp-body", sync: false }] };
  const ctx = setup(zoomed);
  const signal = (await ctx.store.getSignal("1"))!;
  const version = (await ctx.store.getVersion("v1"))!;
  const ts = "1700000000";
  const send = (signature: string | null, id: string, at = ts) =>
    handleWebhook({ runtime: ctx.runtime, signal, version, triggerId: "order", rawBody: Buffer.from(JSON.stringify({ id })), credential: { signature, timestamp: at, stored: { tokenHash: null, hmacSecret: SECRET } }, headers: {} });
  const raw = Buffer.from(JSON.stringify({ id: "Z1" }));
  assert.equal((await send(signTimestampedBody(SECRET, raw, ts), "Z1")).status, "started");
  assert.equal(await status(send(signBody(SECRET, raw), "Z1")), 404, "a bare-body signature does not satisfy a timestamp-body trigger");
  assert.equal(await status(send(signTimestampedBody(SECRET, raw, ts), "Z1", "1700009999")), 404, "a replayed signature under a different timestamp fails");
  assert.equal(await status(send(null, "Z1")), 404, "no signature, no run");
});

test("webhook: a validation challenge answers the handshake and starts nothing", async () => {
  const challenge = { whenEvent: "endpoint.url_validation", tokenField: "plainToken", responseField: "encryptedToken" };
  const notChallenge = Buffer.from(JSON.stringify({ event: "chat_message.sent", payload: { object: { message: "hi" } } }));
  // Zoom nests the token (`payload.plainToken`); the answer echoes it at the
  // top level and signs it — that proof is the whole handshake.
  const top = Buffer.from(JSON.stringify({ event: "endpoint.url_validation", event_ts: 1654503849680, payload: { plainToken: "qgg8vlvZRS6UYooatFL8Aw" } }));
  const answer = validationChallengeAnswer(challenge, SECRET, top);
  assert.equal(answer?.plainToken, "qgg8vlvZRS6UYooatFL8Aw");
  assert.match(answer?.encryptedToken ?? "", /^[0-9a-f]{64}$/);
  assert.equal(validationChallengeAnswer(challenge, SECRET, notChallenge), null, "a non-challenge event is not answered here");
  assert.throws(() => validationChallengeAnswer(challenge, null, top), (err: unknown) => err instanceof WebhookError && err.status === 404, "no minted secret: the handshake is refused like an unknown webhook");
  assert.throws(() => validationChallengeAnswer(challenge, SECRET, Buffer.from(JSON.stringify({ event: "endpoint.url_validation" }))), (err: unknown) => err instanceof WebhookError && err.status === 400, "a challenge with no token is a bad request, named");

  const trigger = HOOKED.triggers[0] as Extract<SignalDefinition["triggers"][number], { type: "webhook" }>;
  const challenged: SignalDefinition = { ...HOOKED, triggers: [{ ...trigger, validationChallenge: challenge }] };
  const ctx = setup(challenged);
  const instancesBefore = ctx.store.instances.size;
  const signal = (await ctx.store.getSignal("1"))!;
  const version = (await ctx.store.getVersion("v1"))!;
  const res = await handleWebhook({ runtime: ctx.runtime, signal, version, triggerId: "order", rawBody: top, credential: { stored: { tokenHash: null, hmacSecret: SECRET } }, headers: {} });
  assert.equal(res.status, "challenge");
  assert.equal(res.instanceId, null);
  assert.equal((res.response as Record<string, string>).plainToken, "qgg8vlvZRS6UYooatFL8Aw");
  assert.equal(ctx.store.instances.size, instancesBefore, "the handshake starts no run");
});

test("template zoom-team-chat: a signed Zoom message starts a per-channel run and the script step parses it", async () => {
  const template = SIGNAL_TEMPLATES.find((t) => t.slug === "zoom-team-chat")!;
  assert.ok(template, "the template ships");
  const ctx = setup(template.definition);
  const signal = (await ctx.store.getSignal("1"))!;
  const version = (await ctx.store.getVersion("v1"))!;
  const zoomBody = {
    event: "chat_message.sent",
    event_ts: 1700000000000,
    payload: {
      account_id: "acct-1",
      operator: "boss@example.com",
      operator_id: "user-9",
      object: {
        id: "msg-42",
        type: "to_channel",
        date_time: "2023-11-14T22:13:20Z",
        timestamp: 1700000000,
        session_id: "sess-1",
        channel_id: "chan-7",
        channel_name: "general",
        message: "deploy is green",
      },
    },
  };
  const raw = Buffer.from(JSON.stringify(zoomBody));
  const ts = "1700000000";
  const res = await handleWebhook({
    runtime: ctx.runtime,
    signal,
    version,
    triggerId: "zoom-chat",
    rawBody: raw,
    credential: { signature: signTimestampedBody(SECRET, raw, ts), timestamp: ts, stored: { tokenHash: null, hmacSecret: SECRET } },
    headers: {},
  });
  assert.equal(res.status, "started");
  const inst = (await ctx.store.getInstance(res.instanceId!))!;
  assert.deepEqual([inst.subjectType, inst.subjectId], ["zoom-channel", "chan-7"], "one run per channel, straight from the body");
  await ctx.runtime.tick(5);
  const parsed = inst.context.last as { text?: string; channelName?: string; sender?: string; action?: string } | null;
  assert.equal(parsed?.text, "deploy is green", "the script step normalized the Zoom body");
  assert.equal(parsed?.channelName, "general");
  assert.equal(parsed?.sender, "boss@example.com");
  assert.equal(parsed?.action, "sent");
  // The same message, unsigned, is refused — and starts nothing new.
  const before = ctx.store.instances.size;
  assert.equal(
    await status(handleWebhook({ runtime: ctx.runtime, signal, version, triggerId: "zoom-chat", rawBody: raw, credential: { stored: { tokenHash: null, hmacSecret: SECRET } }, headers: {} })),
    404,
  );
  assert.equal(ctx.store.instances.size, before);
});

test("manual inputSchema: problems name the field", () => {
  const schema = { type: "object", properties: { leadId: { type: "string" } }, required: ["leadId"] };
  assert.deepEqual(schemaProblems(schema, { leadId: "7" }), []);
  assert.match(schemaProblems(schema, {})[0], /^leadId: /);
  assert.deepEqual(schemaProblems(null, 42), []);
});
