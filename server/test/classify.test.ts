/**
 * First-message classification on the decision lane, without a model or a
 * database: the persona and the model questions, the one call they share, and
 * the ahead-of-send cache.
 *
 *     pnpm test:classify   (from server/)
 *
 * The decision call is a stub: the point is what the harness does with whatever
 * comes back — a label that clears the threshold and the margin is a pick,
 * everything else (the escape, an unknown label, a near tie, a 429, a timeout,
 * a throw) is no pick, said with a reason.
 */
import assert from "node:assert/strict";
import sharp from "sharp";
import { createAheadCache, factsKey, type AheadFacts } from "../src/classify/ahead.js";
import { questionGate, typedText, worthClassifying } from "../src/classify/gate.js";
import { MAX_PICTURE_SIDE, shrinkPicture } from "../src/classify/images.js";
import { judgeChoice, type DecisionThresholds } from "../src/classify/judge.js";
import { KEEP_LABEL, cannotTake, modelCandidates, modelQuestion } from "../src/classify/model.js";
import { NONE_LABEL, PERSONA_WORDS, personaQuestion } from "../src/classify/persona.js";
import { STAY_LABEL, describeProject, projectQuestion, readmeHead } from "../src/classify/project.js";
import { classifyFirstMessage, classifyState, type DraftFacts, type PipelineDeps } from "../src/classify/pipeline.js";
import { NEEDS_INPUT_MIN, classifyTurnEnd, closingLine, readableProse, type TurnEndDeps } from "../src/classify/turn-end.js";
import { BACKGROUND_MIN, classifyLongCommand, commandLabel, type LongCommandDeps } from "../src/classify/long-command.js";
import { CommandWatch } from "../src/command-watch.js";
import type { ModelDef } from "../src/db/index.js";
import type { DecisionCall, DecisionResult } from "../src/decide.js";
import { HttpError } from "../src/http-error.js";
import { personaSwitchBlock } from "../src/personas.js";
import type { Profile } from "../src/profiles.js";
import type { SessionUpdate } from "../src/protocol.js";
import { DECISION_DEFAULTS } from "../src/side-models.js";

const personas = [
  { id: "code-reviewer", name: "Code reviewer", description: "Reviews diffs for bugs" },
  { id: "writer", name: "Writer", description: "" },
];
const models: ModelDef[] = [
  { id: "small", label: "Small", reasoningEfforts: [], routable: true, routeCriteria: "one-line questions and lookups", contextWindow: 32_000 },
  { id: "big", label: "Big", reasoningEfforts: ["high"], routable: true, routeCriteria: "multi-file refactors and design questions", modalities: ["text", "image"] },
  { id: "plain", label: "Plain", reasoningEfforts: [] },
  { id: "judge", label: "Judge", reasoningEfforts: [], kind: "decision", wire: "systemone", routable: true },
];
const profile = { id: "p", baseUrl: "http://x", defaultModel: "plain", models } as unknown as Profile;

/* ── The prefilter and the per-question gate ── */
for (const text of ["!ls -la", "/review the diff", "@src/a.ts", "@a.ts @b.ts", "ok", "   thanks   "]) {
  assert.equal(worthClassifying(text), false, text);
}
assert.equal(worthClassifying("review this diff for race conditions"), true);
const gate = { name: "persona", globalSwitch: undefined, projectSwitch: true, handPicked: undefined, draftValue: null, projectValue: null };
assert.equal(questionGate(gate), null);
assert.equal(questionGate({ ...gate, projectSwitch: false })?.silent, true, "their switch is quiet");
assert.equal(questionGate({ ...gate, globalSwitch: false })?.reason, "turned off", "global off wins");
assert.equal(questionGate({ ...gate, draftValue: "writer" })?.reason, "persona picked by hand", "an older client falls back to the default comparison");
assert.equal(questionGate({ ...gate, draftValue: "writer", projectValue: "writer" }), null);
// A client that names its hand-picks is believed both ways.
assert.equal(questionGate({ ...gate, handPicked: ["persona"], draftValue: "writer", projectValue: "writer" })?.silent, true);
assert.equal(questionGate({ ...gate, handPicked: [], draftValue: "writer", projectValue: null }), null, "a value that came with the project is not a hand pick");

/* ── The typed text: the send's expansion is not what was typed ── */
assert.equal(typedText("fix it please\n\n<tasks>\nx\n<task key=\"A-1\">\nbody\n</task>\n</tasks>"), "fix it please");
assert.equal(typedText("look\n\n<context>\nc\n</context>\n\n<tasks>\nt\n</tasks>"), "look", "both blocks, either order");
assert.equal(typedText("a <context> in the words stays"), "a <context> in the words stays");

/* ── The judge, shared ── */
const t: DecisionThresholds = { minProbability: 0.5, margin: 0.15 };
const labels = personas.map((p) => ({ id: p.id, name: p.name }));
const judge = (choice: Record<string, number> | undefined, th = t) => judgeChoice(choice, labels, "jev", th, PERSONA_WORDS);
const reason = (v: ReturnType<typeof judge>) => (v.picked === null ? v.reason : "");
assert.deepEqual(judge({ "code-reviewer": 0.8, none: 0.2 }), {
  picked: "code-reviewer",
  probability: 0.8,
  model: "jev",
  reason: "80% match for your first message; next was no persona at 20%",
});
assert.match(reason(judge({ "code-reviewer": 0.3, writer: 0.2, none: 0.5 })), /no persona fits \(none 50%\)/);
assert.match(reason(judge({ "code-reviewer": 0.45, writer: 0.1, none: 0.4 })), /Code reviewer 45%, under the 50% minimum/);
assert.match(reason(judge({ "code-reviewer": 0.52, writer: 0.46, none: 0.02 })), /too close to Writer 46%/);
assert.match(reason(judge({ "security-auditor": 0.9, none: 0.1 })), /unknown persona \(security-auditor\)/);
assert.match(reason(judge(undefined)), /no scores/);
assert.equal(judge({ "code-reviewer": 0.52, writer: 0.46 }, { minProbability: 0.5, margin: 0.05 }).picked, "code-reviewer");

/* ── The questions ── */
const pq = personaQuestion(personas);
assert.equal((pq.criteria as Record<string, string>)["code-reviewer"], "Code reviewer — Reviews diffs for bugs");
assert.ok((pq.criteria as Record<string, string>)[NONE_LABEL]);
assert.equal(Object.keys(personaQuestion([{ id: "none", name: "N", description: "" }]).criteria as object).length, 1);
const mq = modelQuestion(models.slice(0, 2), "Plain");
assert.equal((mq.criteria as Record<string, string>).big, "Big - multi-file refactors and design questions");
assert.match((mq.criteria as Record<string, string>)[KEEP_LABEL]!, /^Keep Plain/);
assert.ok(classifyState("harness", "x".repeat(5000)).length < 2100);

/* ── Who may be a model label ── */
const short = { chars: 40, image: false };
const found = modelCandidates(profile, "plain", short);
assert.ok("labels" in found);
assert.deepEqual(found.labels.map((l) => l.id), ["small", "big"], "only routable chat models; a decision model never is");
const fromBig = modelCandidates(profile, "big", short);
assert.ok("labels" in fromBig && fromBig.labels.every((l) => l.id !== "big"), "the current model is `keep`, not a label");
assert.equal(cannotTake(models[0]!, { chars: 40, image: true }), null, "a model that says nothing about images is not assumed blind");
assert.equal(cannotTake({ ...models[0]!, modalities: ["text"] }, { chars: 40, image: true }), "reads no images");
assert.equal(cannotTake(models[0]!, { chars: 4 * 20_000, image: false }), "too small a window");
assert.deepEqual(modelCandidates({ models: [models[0]!] }, "small", short), { none: "there is no other routable model to choose from" });

/* ── The pipeline: one call, both questions ── */
const base: DraftFacts = {
  profile,
  projectName: "harness",
  projectDefaults: { personaId: "", model: "", classifyPersona: true, classifyModel: true },
  globalSwitches: {},
  draftPersonaId: null,
  draftModel: "",
  text: "refactor the session manager across these four files",
  image: false,
};
const calls: DecisionCall[] = [];
const deps = (answers: DecisionResult["answers"] | Error): PipelineDeps => ({
  call: async (_p: Profile, call: DecisionCall): Promise<DecisionResult> => {
    calls.push(call);
    if (answers instanceof Error) throw answers;
    return { answers, model: "jev-1.13.0" };
  },
  lane: async () => ({ profile, model: "judge" }),
  combine: async () => true,
  images: async () => false,
  personas: async () => personas,
  thresholds: async (name) => DECISION_DEFAULTS[name],
});

calls.length = 0;
const both = await classifyFirstMessage(base, {}, deps({
  persona: { choice: { "code-reviewer": 0.1, writer: 0.05, none: 0.85 } },
  model: { choice: { big: 0.85, small: 0.05, keep: 0.1 } },
}));
assert.equal(calls.length, 1, "one decision call for every question");
assert.deepEqual(Object.keys(calls[0]!.questions).sort(), ["model", "persona"]);
assert.equal(both.model.picked, "big");
assert.equal(both.model.from, "Plain", "the line says what the pick replaced");
assert.match(both.model.said ?? "", /^Big — 85% match/);
assert.equal(both.persona.picked, null);
assert.match(both.persona.said ?? "", /^kept — no persona fits/);

// The model question is stricter by default: a lead the persona would take is a tie here.
const close = await classifyFirstMessage(base, {}, deps({ persona: { choice: { none: 1 } }, model: { choice: { big: 0.55, keep: 0.45 } } }));
assert.equal(close.model.picked, null);
assert.match(close.model.said ?? "", /under the 60% minimum/);

// A profile nobody opted in to routing is never asked, and says nothing.
calls.length = 0;
const optedOut = await classifyFirstMessage(
  { ...base, profile: { ...profile, models: [models[2]!] } as Profile },
  {},
  deps({ persona: { choice: { writer: 0.9, none: 0.1 } } }),
);
assert.deepEqual(Object.keys(calls[0]!.questions), ["persona"]);
assert.deepEqual(optedOut.model, { picked: null, said: null });
assert.equal(optedOut.persona.picked, "writer");

// A model picked by hand is left alone, quietly; the persona is still asked.
calls.length = 0;
const byHand = await classifyFirstMessage({ ...base, handPicked: ["model"], draftModel: "small" }, {}, deps({ persona: { choice: { none: 1 } } }));
assert.deepEqual(Object.keys(calls[0]!.questions), ["persona"]);
assert.equal(byHand.model.said, null);

// Nothing open: no call at all.
calls.length = 0;
await classifyFirstMessage({ ...base, globalSwitches: { persona: false, model: false } }, {}, deps({}));
assert.equal(calls.length, 0);

// The message's own gate is shared and said once per open question.
calls.length = 0;
const shell = await classifyFirstMessage({ ...base, text: "!ls -la" }, {}, deps({}));
assert.equal(calls.length, 0);
assert.equal(shell.persona.said, "not classified — it is a shell command");
assert.equal(shell.model.said, "not classified — it is a shell command");

// An image the routable models cannot read narrows the labels before the call.
calls.length = 0;
await classifyFirstMessage(
  { ...base, image: true, profile: { ...profile, models: [{ ...models[0]!, modalities: ["text"] }, models[1]!, models[2]!] } as Profile },
  {},
  deps({ persona: { choice: { none: 1 } }, model: { choice: { keep: 1 } } }),
);
assert.deepEqual(Object.keys(calls[0]!.questions.model!.criteria as object).sort(), ["big", "keep"]);

// No decision model: said, never a fallback.
const noLane = await classifyFirstMessage(base, {}, { ...deps({}), lane: async () => null });
assert.match(noLane.model.said ?? "", /no decision model is available/);

// Failures are per question, with a reason, never a throw.
const refused = await classifyFirstMessage(base, {}, deps(new HttpError("429: Free usage limit reached", 502)));
assert.match(refused.persona.said ?? "", /the decision model failed \(429/);
assert.match(refused.model.said ?? "", /the decision model failed \(429/);
const timedOut = await classifyFirstMessage(base, {}, deps(Object.assign(new Error("t"), { name: "TimeoutError" })));
assert.match(timedOut.model.said ?? "", /timed out/);
const logged: unknown[] = [];
const error = console.error;
console.error = (...a: unknown[]) => void logged.push(a);
const bug = await classifyFirstMessage(base, {}, deps(new TypeError("boom")));
console.error = error;
assert.match(bug.persona.said ?? "", /internal error/);
assert.equal(logged.length, 1, "a bug of our own is logged");

/* ── Each question on its own decision model ── */
const judgeB = { ...profile, id: "q" } as Profile;
const routed = (lane: PipelineDeps["lane"], combine: boolean): PipelineDeps => ({
  ...deps({ persona: { choice: { writer: 0.9, none: 0.1 } }, model: { choice: { big: 0.9, keep: 0.1 } } }),
  call: async (p, call) => {
    calls.push({ ...call, model: `${p.id}/${call.model}` });
    const all = { persona: { choice: { writer: 0.9, none: 0.1 } }, model: { choice: { big: 0.9, keep: 0.1 } } };
    return { answers: Object.fromEntries(Object.keys(call.questions).map((k) => [k, all[k as keyof typeof all]])), model: call.model };
  },
  lane,
  combine: async () => combine,
});
// An override puts its question on another model: two calls, each answered.
calls.length = 0;
const split = await classifyFirstMessage(
  base,
  {},
  routed(async (q) => (q === "model" ? { profile: judgeB, model: "strong" } : { profile, model: "judge" }), true),
);
assert.deepEqual(calls.map((c) => [c.model, Object.keys(c.questions)]).sort(), [["p/judge", ["persona"]], ["q/strong", ["model"]]]);
assert.equal(split.persona.picked, "writer");
assert.equal(split.model.picked, "big");
// Combining off: one call per question even on one model.
calls.length = 0;
await classifyFirstMessage(base, {}, routed(async () => ({ profile, model: "judge" }), false));
assert.equal(calls.length, 2, "uncombined, each question is its own call");
assert.ok(calls.every((c) => Object.keys(c.questions).length === 1));
// One question with no model at all is said; the other is still asked.
calls.length = 0;
const partial = await classifyFirstMessage(base, {}, routed(async (q) => (q === "model" ? null : { profile, model: "judge" }), true));
assert.match(partial.model.said ?? "", /no decision model is available/);
assert.equal(partial.persona.picked, "writer");
assert.equal(calls.length, 1);

/* ── The pictures attached to it ── */
const eyes = {
  ...profile,
  id: "eyes",
  models: [...models, { id: "seer", label: "Seer", reasoningEfforts: [], kind: "decision", wire: "gemini", modalities: ["text", "image"] }],
} as Profile;
const picture = { mimeType: "image/jpeg", data: "AAAA" };
let shrunk = 0;
const shot: DraftFacts = { ...base, image: true, pictures: async () => (shrunk++, [picture]) };
const seeing = (on = true, lane: PipelineDeps["lane"] = async () => ({ profile: eyes, model: "seer" })): PipelineDeps => ({
  ...deps({ persona: { choice: { writer: 0.9, none: 0.1 } }, model: { choice: { big: 0.9, keep: 0.1 } } }),
  images: async () => on,
  lane,
});
const ask = async (facts: DraftFacts, using: PipelineDeps) => {
  calls.length = 0;
  shrunk = 0;
  return await classifyFirstMessage(facts, {}, using);
};

await ask(shot, seeing());
assert.deepEqual(calls[0]!.images, [picture]);
assert.equal(shrunk, 1, "made small once for every question");
// The switch is off, or the model reads no images: the call is the one it always was.
for (const using of [seeing(false), seeing(true, async () => ({ profile, model: "judge" }))]) {
  await ask(shot, using);
  assert.equal("images" in calls[0]!, false);
  assert.equal(calls[0]!.state, classifyState("harness", base.text));
  assert.equal(shrunk, 0, "nothing is read that will not be sent");
}
// Too few words, or none, are asked about when the picture is shown.
for (const text of ["fix this", "", "@src/a.ts"]) {
  const got = await ask({ ...shot, text }, seeing());
  assert.equal(got.persona.picked, "writer", JSON.stringify(text));
}
await ask({ ...shot, text: "" }, seeing());
assert.match(String(calls[0]!.state), /No words/);
// And only then: every way it is not shown leaves them as they were.
for (const [why, facts, using] of [
  ["off", shot, seeing(false)],
  ["a text-only model", shot, seeing(true, async () => ({ profile, model: "judge" }))],
  ["no model at all", shot, seeing(true, async () => null)],
  ["a picture that cannot be read", { ...shot, pictures: async () => [] }, seeing()],
] as const) {
  const few = await ask({ ...facts, text: "fix this" }, using);
  assert.equal(few.persona.said, "not classified — the message is too short", why);
  const none = await ask({ ...facts, text: "" }, using);
  assert.deepEqual(none.persona, { picked: null, said: null }, why);
  assert.equal(calls.length, 0, why);
}
for (const text of ["/review", "!ls"]) {
  await ask({ ...shot, text }, seeing());
  assert.deepEqual([calls.length, Number(shrunk)], [0, 0], `${text} stays a command`);
}
// Two models, one of which reads images: only it is sent them, and only it can go on few words.
const mixed = seeing(true, async (q) => (q === "persona" ? { profile: eyes, model: "seer" } : { profile, model: "judge" }));
await ask(shot, mixed);
assert.deepEqual(calls.map((c) => [c.model, c.images?.length ?? 0]).sort(), [["judge", 0], ["seer", 1]]);
const half = await ask({ ...shot, text: "fix this" }, mixed);
assert.equal(half.persona.picked, "writer");
assert.match(half.model.said ?? "", /too short/);
// Making them small is paid for out of the call's own time.
await classifyFirstMessage({ ...shot, pictures: async () => (await new Promise((r) => setTimeout(r, 40)), [picture]) }, { timeoutMs: 1_000 }, seeing());
assert.ok(calls.at(-1)!.timeoutMs! <= 965, String(calls.at(-1)!.timeoutMs));

const wide = await sharp({ create: { width: 3000, height: 1500, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
  .withExif({ IFD0: { Copyright: "secret-place" } })
  .png()
  .toBuffer();
const small = await shrinkPicture(wide);
const smallBytes = Buffer.from(small.data, "base64");
const seen = await sharp(smallBytes).metadata();
assert.deepEqual([small.mimeType, seen.format, seen.width, seen.height], ["image/jpeg", "jpeg", MAX_PICTURE_SIDE, MAX_PICTURE_SIDE / 2]);
assert.ok(!seen.exif && !smallBytes.includes("secret-place"), "what a photo says about itself stays here");
assert.ok((await sharp(smallBytes).stats()).channels.every((c) => c.mean > 250), "nothing behind it reads as white, not black");
const tiny = await shrinkPicture(await sharp({ create: { width: 40, height: 20, channels: 3, background: "red" } }).png().toBuffer());
assert.equal((await sharp(Buffer.from(tiny.data, "base64")).metadata()).width, 40, "a small one is not made larger");
await assert.rejects(shrinkPicture(Buffer.from("not a picture")));

/* ── Ahead of the send ── */
const facts: AheadFacts = { profileId: "p", agentId: "a", projectId: "j", draftModel: "", draftPersonaId: null, text: "hello there world", images: [] };
assert.equal(factsKey(facts), factsKey({ ...facts, text: "  hello there world  " }), "whitespace at the ends is not a different message");
assert.notEqual(factsKey(facts), factsKey({ ...facts, draftModel: "big" }));
assert.notEqual(factsKey(facts), factsKey({ ...facts, images: ["one"] }));
assert.notEqual(factsKey({ ...facts, images: ["one"] }), factsKey({ ...facts, images: ["two"] }), "another picture is another message");

const answer = (tag: string) => ({
  persona: { picked: tag, said: tag },
  model: { picked: null, said: null },
  project: { picked: null, said: null },
});
const cache = createAheadCache({ graceMs: 30, ttlMs: 60_000, cap: 4 });
let runs = 0;
cache.ask("d1", facts, async () => (runs++, answer("ahead")));
cache.ask("d1", facts, async () => (runs++, answer("twice")));
assert.equal(runs, 1, "the same facts are asked once");
await new Promise((r) => setTimeout(r, 5));
let inlined = 0;
const inline = async () => (inlined++, answer("inline"));
assert.equal((await cache.take("d1", facts, inline)).persona.picked, "ahead", "a settled answer is read, not re-asked");
assert.equal(inlined, 0);
assert.equal((await cache.take("d1", facts, inline)).persona.picked, "inline", "an answer is single-use");

// Different words at send: the held answer is never handed over.
cache.ask("d2", facts, async () => answer("stale"));
assert.equal((await cache.take("d2", { ...facts, text: "a different message entirely" }, inline)).persona.picked, "inline");

// A newer ask stops the older call.
let aborted = false;
cache.ask("d3", facts, (signal) => new Promise((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(answer("x")); })));
cache.ask("d3", { ...facts, text: "the words moved on since" }, async () => answer("newer"));
assert.equal(aborted, true);

// Still answering at send: a bounded grace, then the call is stopped.
const slow = createAheadCache({ graceMs: 20, ttlMs: 60_000, cap: 4 });
let stopped = false;
slow.ask("d4", facts, (signal) => new Promise((resolve) => signal.addEventListener("abort", () => { stopped = true; resolve(answer("stopped")); })));
const started = Date.now();
assert.equal((await slow.take("d4", facts, inline)).persona.picked, "stopped");
assert.ok(stopped && Date.now() - started < 1_000, "the grace is bounded");

// The cap evicts the oldest draft.
const capped = createAheadCache({ graceMs: 20, ttlMs: 60_000, cap: 2 });
capped.ask("a", facts, async () => answer("a"));
capped.ask("b", facts, async () => answer("b"));
capped.ask("c", facts, async () => answer("c"));
assert.equal(capped.size(), 2);

// A peek reads without taking: the send still finds the answer after it.
const peeking = createAheadCache({ graceMs: 20, ttlMs: 60_000, cap: 4 });
peeking.ask("p1", facts, async () => answer("held"));
assert.equal((await peeking.peek("p1", factsKey(facts), 50))?.persona.picked, "held");
assert.equal(await peeking.peek("p1", factsKey({ ...facts, text: "other words entirely" }), 0), null, "a peek about other words finds nothing");
assert.equal((await peeking.take("p1", facts, inline)).persona.picked, "held");
const pending = createAheadCache({ graceMs: 20, ttlMs: 60_000, cap: 4 });
pending.ask("p2", facts, () => new Promise(() => {}));
assert.equal(await pending.peek("p2", factsKey(facts), 10), null, "an answer not back yet is no suggestion");

/* ── The project question: suggested, never applied ── */
assert.equal(describeProject({ name: "api", description: "  Billing service  " }), "Billing service", "the reader's words win");
assert.equal(
  describeProject({ name: "api", folder: "billing-api", readme: "Invoices and refunds", titles: ["Fix refund rounding"] }),
  "folder billing-api. Invoices and refunds. recent threads: Fix refund rounding",
);
assert.equal(describeProject({ name: "api", folder: "api" }), "", "a project with nothing else is its name alone");
assert.equal(readmeHead("# Title\n\n> **Bold** `code`\n<!-- hidden -->\n- item"), "Title Bold code item");
const pjq = projectQuestion([{ id: "billing", name: "Billing", criteria: "invoices" }, { id: "docs", name: "Docs", criteria: "" }], "Harness");
assert.equal((pjq.criteria as Record<string, string>).billing, "Billing - invoices");
assert.equal((pjq.criteria as Record<string, string>).docs, "Docs");
assert.match((pjq.criteria as Record<string, string>)[STAY_LABEL]!, /^Stay in Harness/);

const elsewhere = { currentName: "Harness", candidates: [{ id: "billing", name: "Billing", criteria: "invoices and refunds" }] };
calls.length = 0;
const suggested = await classifyFirstMessage(
  { ...base, projects: elsewhere },
  {},
  deps({ persona: { choice: { none: 1 } }, model: { choice: { keep: 1 } }, project: { choice: { billing: 0.9, stay: 0.1 } } }),
);
assert.equal(calls.length, 1, "the project rides the same one call");
assert.deepEqual(Object.keys(calls[0]!.questions).sort(), ["model", "persona", "project"]);
assert.equal(suggested.project.picked, "billing");
assert.equal(suggested.project.probability, 0.9, "the chip's tooltip has the number");
assert.equal(suggested.project.from, "Harness");
// Staying is the escape, and a close second to staying is no pick.
const stays = await classifyFirstMessage({ ...base, projects: elsewhere }, {}, deps({ persona: { choice: { none: 1 } }, project: { choice: { billing: 0.4, stay: 0.6 } } }));
assert.match(stays.project.said ?? "", /the current project fits/);
const near = await classifyFirstMessage({ ...base, projects: elsewhere }, {}, deps({ persona: { choice: { none: 1 } }, project: { choice: { billing: 0.68, stay: 0.32 } } }));
assert.equal(near.project.picked, "billing", "0.68 clears 0.65 and leads by 0.36");
const tie = await classifyFirstMessage({ ...base, projects: elsewhere }, {}, deps({ persona: { choice: { none: 1 } }, project: { choice: { billing: 0.6, stay: 0.4 } } }));
assert.equal(tie.project.picked, null, "the project question is the strictest");
// Not asked: by the send (no candidates passed), by hand, turned off, or with nowhere else to go.
for (const facts2 of [
  base,
  { ...base, projects: elsewhere, handPicked: ["project"] },
  { ...base, projects: elsewhere, globalSwitches: { project: false } },
  { ...base, projects: { currentName: "Harness", candidates: [] } },
]) {
  calls.length = 0;
  const got = await classifyFirstMessage(facts2, {}, deps({ persona: { choice: { none: 1 } } }));
  assert.ok(!calls[0] || !("project" in calls[0].questions), "the project question is left out");
  assert.deepEqual(got.project, { picked: null, said: null }, "and says nothing");
}

/* A mid-thread persona change rides the next prompt. The client folds it out
   of the bubble by these exact delimiters (`dropPersonaSwitch`). */
for (const block of [personaSwitchBlock({ name: "Writer", prompt: "  Write plainly.  " }), personaSwitchBlock(null)]) {
  assert.ok(block.startsWith("\n\n<persona>\n") && block.endsWith("\n</persona>"), block);
}

/* ── A turn's end: did it close on a question to the reader? ── */
assert.equal(readableProse("Done.\n\n```suggest-prompts\nShould I add tests?\n```"), "Done.", "a trailer of prompts is not a question");
assert.equal(readableProse("See:\n\n```ts\nconst a = 1\n```\n\nWhich one?"), "See:\n\nWhich one?");
assert.equal(readableProse("Look\n```openui-lang\nroot = Stack([])"), "Look", "an unclosed fence runs to the end");
assert.equal(closingLine("Fixed the bug.\n\nShould I also   migrate\nthe rows?"), "Should I also migrate the rows?");
assert.ok(closingLine("x".repeat(400)).startsWith("..."), "a long line keeps its end, where the ask is");
assert.equal(closingLine("x".repeat(400)).length, 160);

const turnCalls: DecisionCall[] = [];
const turnDeps = (answer: DecisionResult["answers"][string] | Error, lane = true): TurnEndDeps => ({
  lane: async () => (lane ? { profile, model: "judge" } : null),
  call: async (_p, call) => {
    turnCalls.push(call);
    if (answer instanceof Error) throw answer;
    return { answers: { needsInput: answer }, model: "judge" };
  },
});
const asks = await classifyTurnEnd("Found two candidates.\n\nShould I rename both?", turnDeps({ probability: 0.92 }));
assert.equal(asks.needsInput, true);
assert.ok(asks.needsInput && asks.line === "Should I rename both?", "the notification line is the question");
assert.equal(turnCalls[0]!.questions.needsInput?.type, "noul", "one noul question");
assert.match(String(turnCalls[0]!.state), /Should I rename both\?/);
assert.equal((await classifyTurnEnd("Done.", turnDeps({ probability: NEEDS_INPUT_MIN - 0.01 }))).needsInput, false, "under the minimum is finished");
turnCalls.length = 0;
for (const empty of [undefined, "", "```suggest-prompts\nRun the tests?\n```"]) {
  const got = await classifyTurnEnd(empty, turnDeps({ probability: 1 }));
  assert.equal(got.needsInput, false);
}
assert.equal(turnCalls.length, 0, "nothing to read costs no call");
const turnNoLane = await classifyTurnEnd("Which one?", turnDeps({ probability: 1 }, false));
assert.ok(!turnNoLane.needsInput && !turnNoLane.failed, "no lane is the ordinary state, not a failure");
const turnRefused = await classifyTurnEnd("Which one?", turnDeps(new HttpError("429", 502)));
assert.ok(!turnRefused.needsInput && turnRefused.failed, "a refusal is the plain notice, flagged");
const garbage = await classifyTurnEnd("Which one?", turnDeps({ score: 3 }));
assert.ok(!garbage.needsInput && garbage.failed, "an answer with no probability is no verdict");

/* ── A command that has run for a minute: does it have to be waited for? ── */
const longCalls: DecisionCall[] = [];
const longDeps = (answer: DecisionResult["answers"][string] | Error, lane = true): LongCommandDeps => ({
  lane: async () => (lane ? { profile, model: "judge" } : null),
  call: async (_p, call) => {
    longCalls.push(call);
    if (answer instanceof Error) throw answer;
    return { answers: { background: answer }, model: "judge" };
  },
});
const devServer = { command: "pnpm dev", description: "Start the dev server", ranMs: 90_000 };
assert.equal((await classifyLongCommand(devServer, longDeps({ probability: BACKGROUND_MIN }))).background, true);
assert.equal(longCalls[0]!.questions.background?.type, "noul", "one noul question");
assert.match(String(longCalls[0]!.state), /90 seconds[\s\S]*Start the dev server[\s\S]*pnpm dev/);
const mustWait = await classifyLongCommand(devServer, longDeps({ probability: BACKGROUND_MIN - 0.01 }));
assert.ok(!mustWait.background && !mustWait.failed, "under the minimum nobody is told");
longCalls.length = 0;
const longNoLane = await classifyLongCommand(devServer, longDeps({ probability: 1 }, false));
assert.ok(!longNoLane.background && !longNoLane.failed && longCalls.length === 0, "no lane is no call");
for (const broken of [new HttpError("429", 502), { score: 3 }]) {
  const got = await classifyLongCommand(devServer, longDeps(broken));
  assert.ok(!got.background && got.failed, "a refusal or an unreadable answer is no advice, flagged");
}
assert.equal(commandLabel(devServer), "Start the dev server");
assert.equal(commandLabel({ command: "make \\\n  all" }), "make \\ all");
assert.equal(commandLabel({ command: "x".repeat(400) }).length, 120);

const told: { id: string; command: string; running: () => boolean }[] = [];
const watch = new CommandWatch((c, running) => told.push({ id: c.toolCallId, command: c.command, running }), async () => 20);
const say = (toolCallId: string, more: Record<string, unknown>) =>
  watch.onUpdate({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", ...more } as SessionUpdate);
const movable = { _meta: { daedalus: { canBackground: true } } };
const pause = () => new Promise((r) => setTimeout(r, 60));
for (const id of ["stays", "ends", "unmarked"]) say(id, { rawInput: { command: `run ${id}` } });
say("stays", movable);
say("stays", movable);
say("ends", movable);
say("ends", { status: "completed" });
await pause();
assert.deepEqual(told.map((t) => [t.id, t.command]), [["stays", "run stays"]], "only a marked command that still runs, once");
assert.equal(told[0]!.running(), true);
say("stays", { status: "completed" });
assert.equal(told[0]!.running(), false, "a command that ended while the model was asked is not offered");
say("cleared", { rawInput: { command: "run cleared" }, ...movable });
watch.clear();
await pause();
assert.equal(told.length, 1, "the turn's end stops the clock");

console.log("classify: ok");
