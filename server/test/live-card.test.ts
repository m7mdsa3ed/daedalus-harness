// The live card (src/live-card.ts): what it says, when it is said, and which
// devices it reaches. The tokens are in scratch Postgres (require-temp-data.ts);
// nothing is sent to Firebase. Run: pnpm test:live-card
import "./require-temp-data.js";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { LiveCard, liveCard, type LiveProgress, type LiveThread } from "../src/live-card.js";

const { closeDb, db, pushTokens } = await import("../src/db/index.js");
const { Push } = await import("../src/push.js");
const { ServerEvents } = await import("../src/server-events.js");
after(() => closeDb());

const thread = (id: string, over: Partial<LiveThread["status"]> = {}): LiveThread => ({
  id,
  title: `Thread ${id}`,
  status: { promptActive: true, backgroundActive: false, waiting: false, held: false, ...over },
});

test("one thread says its step, and how many are done", () => {
  assert.equal(liveCard([], null), null);
  assert.deepEqual(liveCard([thread("a")], { name: "Step", done: 2, total: 5, current: "Write the test" }), {
    title: "Step 2/5", body: "Thread a\nWrite the test", short: "2/5", path: "/t/a", progress: { done: 2, total: 5 },
  });
  assert.equal(liveCard([thread("a")], { name: "Deploy", done: 1, total: 3 })!.title, "Deploy 1/3");
});

test("a list that is all ticked, or empty, is not progress", () => {
  for (const progress of [null, { name: "Step", done: 0, total: 0 }, { name: "Step", done: 8, total: 8 }]) {
    const card = liveCard([thread("a")], progress)!;
    assert.deepEqual([card.title, card.body, card.progress], ["Working", "Thread a", null]);
  }
  assert.equal(liveCard([thread("a", { promptActive: false, backgroundActive: true })], null)!.title, "Working in the background");
});

test("a thread that waits for the reader says so before its steps", () => {
  const progress = { name: "Step", done: 1, total: 2 };
  assert.equal(liveCard([thread("a", { waiting: true })], progress)!.title, "Needs you");
  assert.equal(liveCard([thread("a", { held: true })], progress)!.title, "Stopped at an error");
});

test("several are a number, and name the one that is stuck", () => {
  const card = liveCard([thread("a"), thread("b")], null)!;
  assert.deepEqual([card.title, card.body, card.short, card.path], ["2 threads working", "Thread a, Thread b", "2", "/"]);
  assert.equal(liveCard([thread("a"), thread("b", { waiting: true })], null)!.body, "Needs you: Thread b");
  assert.equal(liveCard([thread("a", { held: true }), thread("b", { waiting: true })], null)!.body, "2 need you");
});

test("it is said on change only, again on a beat, and to nobody when none asked", async () => {
  let threads = [thread("a")];
  let progress: LiveProgress | null = null;
  let wanted = false;
  const sent: string[] = [];
  const card = new LiveCard({ wanted: async () => wanted, threads: () => threads, progress: async () => progress, send: async (s) => void sent.push(s), gapMs: 5, beatMs: 60 });
  await card.flush();
  assert.equal(sent.length, 0);
  wanted = true;
  await card.flush();
  await card.flush();
  assert.equal(sent.length, 1);
  progress = { name: "Step", done: 1, total: 2 };
  for (let i = 0; i < 5; i++) card.changed();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, 2);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(sent.length, 3);
  assert.equal(sent[2], sent[1]);
  threads = [];
  await card.flush();
  assert.equal(sent.at(-1), "");
  const said = sent.length;
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(sent.length, said);
  card.asked();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, said + 1);
  card.stop();
});

test("a send that failed is tried again on the next change", async () => {
  const sent: string[] = [];
  let broken = true;
  const card = new LiveCard({ wanted: async () => true, threads: () => [thread("a")], progress: async () => null, send: async (s) => { if (broken) throw new Error("offline"); sent.push(s); } });
  await assert.rejects(card.flush());
  broken = false;
  await card.flush();
  assert.equal(sent.length, 1);
  card.stop();
});

test("only a phone that asked is sent the card, and a browser never is", async () => {
  await db.delete(pushTokens);
  const push = new Push({ serviceAccountPath: "none", webConfig: {}, vapidKey: "" } as never);
  const out: { tokens: string[]; data: Record<string, string> }[] = [];
  (push as unknown as { messaging: unknown }).messaging = {
    sendEachForMulticast: async (m: (typeof out)[number]) => {
      out.push(m);
      return { responses: m.tokens.map(() => ({ success: false, error: { code: "messaging/invalid-argument", message: "too long" } })) };
    },
  };
  await push.registerToken("browser");
  assert.equal(await push.wantsLive(), false);
  await push.registerToken("phone");
  await push.registerToken("phone", true);
  assert.equal(await push.wantsLive(), true);
  const error = console.error;
  console.error = () => {};
  await push.sendLive("{}");
  console.error = error;
  assert.deepEqual(out[0]!.tokens, ["phone"]);
  assert.equal(out[0]!.data.event, "liveCard");
  assert.equal(await push.wantsLive(), true, "a refused message is not a dead phone");
});

test("the card hears of a change with no socket open", () => {
  const events = new ServerEvents();
  let heard = 0;
  events.onMoved = () => heard++;
  events.markDirty("a");
  events.invalidate({ key: "tasks" });
  assert.equal(heard, 2);
});
