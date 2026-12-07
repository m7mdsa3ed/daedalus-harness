import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime } from "../../src/signals/runtime.js";
import { validateDefinition } from "../../src/signals/validate.js";
import { schemaProblems } from "../../src/signals/settingsSchema.js";
import { externalEmitProblem } from "../../src/signals/events.js";
import { handleWebhook, hashToken, signBody, verifySignature, WebhookError } from "../../src/signals/webhooks.js";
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
});

test("manual inputSchema: problems name the field", () => {
  const schema = { type: "object", properties: { leadId: { type: "string" } }, required: ["leadId"] };
  assert.deepEqual(schemaProblems(schema, { leadId: "7" }), []);
  assert.match(schemaProblems(schema, {})[0], /^leadId: /);
  assert.deepEqual(schemaProblems(null, 42), []);
});
