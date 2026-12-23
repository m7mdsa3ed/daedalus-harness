/**
 * The terminal UI, end to end: the debug binary in tmux against a scripted
 * provider.
 *
 *   node tests/tui/run.mjs [name...]
 */
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { open } from "./tmux.mjs";

const call = (id, name, input) => ({ id, name, input });
const bash = (id, command, more = {}) => call(id, "bash", { command, ...more });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const said = (t, n) => t.provider.requests[n].body.messages;
const ready = "What should be done?";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const TESTS = {
  async "a permission is given, given for good, and refused"() {
    const t = await open([
      { calls: [bash("1", "touch one")] },
      { calls: [bash("2", "touch two")] },
      { calls: [call("3", "write_file", { path: "three.txt", content: "x\n" })] },
      { text: "that is all" },
    ]);
    await t.see(ready);
    t.type("go");
    t.keys("Enter");
    await t.see("touch one");
    await t.see("Allow this?");
    t.keys("a");
    // The second runs unasked, so what is asked about next is the file.
    await t.see("Allow this? Write three.txt");
    t.keys("Down", "Down", "Enter");
    await t.see("that is all");
    await t.see("✗ Write three.txt");
    assert.ok(existsSync(join(t.cwd, "two")) && !existsSync(join(t.cwd, "three.txt")));
    return t;
  },

  async "a message into a running turn is read by it, and a queued one waits"() {
    const t = await open([{ calls: [bash("1", "sleep 1.5")] }, { text: "read both" }, { text: "and the queued one" }], { args: ["-y"] });
    await t.see("Bypass permissions");
    t.type("start");
    t.keys("Enter");
    await t.see("● sleep 1.5".slice(2));
    t.type("steered");
    t.keys("Enter");
    t.type("later on");
    t.keys("Tab");
    await t.see("↳ later on");
    await t.see("and the queued one");
    assert.equal(said(t, 1).at(-1).content, "steered");
    assert.equal(said(t, 2).at(-1).content, "later on");
    return t;
  },

  async "escape stops the turn and gives the queue back"() {
    const t = await open([{ calls: [bash("1", "sleep 30")] }, { text: "still here" }], { args: ["-y"] });
    await t.see("Bypass");
    t.type("start");
    t.keys("Enter");
    await t.see("sleep 30");
    await t.see("esc: stop");
    t.type("for later");
    t.keys("Tab");
    await t.see("↳ for later");
    t.keys("Escape");
    await t.see("· Stopped");
    await t.see("› for later");
    await t.see("○ sleep 30").catch(() => t.see("✗ sleep 30"));
    t.keys("Enter");
    await t.see("still here");
    return t;
  },

  async "a failed turn is held, and goes on with another model"() {
    const t = await open([
      { calls: [bash("1", "echo once")] },
      { status: 400, body: { error: { message: "that model is gone" } } },
      { text: "answered after all" },
    ], { args: ["-y"] });
    await t.see("Bypass");
    t.type("go");
    t.keys("Enter");
    await t.see("that model is gone");
    await t.see("enter: try again");
    t.type("/model");
    t.keys("Enter");
    await t.see("type to narrow");
    t.type("two");
    t.keys("Enter");
    await t.unsee("type to narrow");
    await t.see(/\n {2}model-two/);
    t.keys("Enter");
    await t.see("answered after all");
    assert.deepEqual(t.provider.requests.map((r) => r.body.model), ["model-one", "model-one", "model-two"]);
    return t;
  },

  async "a retry is counted down and can be had now"() {
    const t = await open([{ status: 503, body: { error: { message: "too busy" } }, headers: { "retry-after": "60" } }, { text: "made it" }]);
    await t.see(ready);
    t.type("go");
    t.keys("Enter");
    await t.see("too busy");
    await t.see(/again in \d+s \(1 of 4\)/);
    t.keys("Enter");
    await t.see("made it");
    return t;
  },

  async "a turn is paused at its next step"() {
    const t = await open([{ calls: [bash("1", "sleep 0.8")] }, { text: "went on" }], { args: ["-y"] });
    await t.see("Bypass");
    t.type("go");
    t.keys("Enter");
    await t.see("esc: stop");
    t.keys("C-p");
    await t.see("‖ Paused");
    await sleep(1200);
    assert.equal(t.provider.requests.length, 1);
    t.keys("C-p");
    await t.see("went on");
    return t;
  },

  async "questions are asked one at a time"() {
    const t = await open([
      {
        calls: [
          call("1", "ask_user", {
            questions: [
              { question: "Which colour?", options: [{ label: "Red", description: "a warm one" }, { label: "Blue" }] },
              { question: "What for?" },
            ],
          }),
        ],
      },
      { text: "noted" },
      { calls: [call("2", "ask_user", { questions: [{ question: "Sure?" }] })] },
      { text: "never mind" },
    ]);
    await t.see(ready);
    t.type("go");
    t.keys("Enter");
    await t.see(/Which colour\?\s+1 of 2/);
    await t.see("a warm one");
    t.keys("Down", "Enter");
    await t.see(/What for\?\s+2 of 2/);
    t.type("the door");
    t.keys("Enter");
    await t.see("noted");
    assert.match(said(t, 1).at(-1).content, /Blue[\s\S]*the door/);
    t.type("again");
    t.keys("Enter");
    await t.see("Sure?");
    t.keys("Escape");
    await t.see("never mind");
    return t;
  },

  async "modes, settings and effort"() {
    const t = await open([{ text: "ok" }]);
    await t.see(ready);
    t.keys("BTab");
    await t.see("── Accept edits");
    t.type("/mode");
    t.keys("Enter");
    await t.see("What runs without asking");
    t.keys("Down", "Down", "Enter");
    await t.see("── Plan mode");
    t.type("/settings");
    t.keys("Enter");
    await t.see("Auto-compact");
    t.type("auto");
    t.keys("Enter");
    t.type("/settings");
    t.keys("Enter");
    await t.see(/Auto-compact\s+off/);
    t.keys("Escape");
    t.type("/effort high");
    t.keys("Enter");
    await t.see("model-one · high");
    t.type("go");
    t.keys("Enter");
    await t.see("ok");
    assert.equal(t.provider.requests[0].body.reasoning_effort, "high");
    return t;
  },

  async "a session is left, found again and deleted"() {
    const t = await open([{ thinking: "hm ", text: "first answer", calls: [bash("1", "echo out")] }, { text: "over" }, { text: "second answer" }, { text: "third answer" }], { args: ["-y"] });
    await t.see("Bypass");
    t.type("the first one");
    t.keys("Enter");
    await t.see("over");
    t.type("/new");
    t.keys("Enter");
    await t.unsee("over");
    await t.see("directory");
    t.type("the second one");
    t.keys("Enter");
    await t.see("second answer");
    t.type("/resume");
    t.keys("Enter");
    await t.see("Sessions in this directory");
    t.type("first");
    t.keys("Enter");
    const back = await t.see("first answer");
    assert.match(back, /▌ the first one[\s\S]*● echo out[\s\S]*over/);
    t.type("go on");
    t.keys("Enter");
    await t.see("third answer");
    assert.equal(said(t, 3).filter((m) => m.role === "user").length, 2);
    t.type("/resume");
    t.keys("Enter");
    await t.see("Sessions in this directory");
    t.type("second");
    t.keys("C-d");
    await t.see("again to delete");
    t.keys("C-d");
    await t.see("nothing here");
    t.keys("Escape");
    // Up goes back through what this session was sent.
    t.keys("Up");
    await t.see("› go on");
    t.keys("Up");
    await t.see("› the first one");
    return t;
  },

  async "a session left in the middle of a turn says nothing in the next"() {
    const t = await open([{ calls: [bash("1", "sleep 30")] }, { text: "a new day" }], { args: ["-y"] });
    await t.see("Bypass");
    t.type("start");
    t.keys("Enter");
    await t.see("sleep 30");
    t.type("/new");
    t.keys("Enter");
    await t.see("directory");
    await sleep(500);
    assert.ok(!t.screen().includes("Stopped"));
    t.type("hello");
    t.keys("Enter");
    await t.see("a new day");
    return t;
  },

  async "a goal, and the runtime's own commands"() {
    const t = await open([
      { text: "started" },
      { calls: [call("1", "update_goal", { status: "complete", reason: "it is green" })] },
      { text: "finished" },
      { text: "fixed it" },
    ], { files: { ".claude/commands/fix.md": "---\ndescription: Fix a thing\n---\nFix $ARGUMENTS now.\n" } });
    await t.see(ready);
    t.type("/go");
    await t.see("Set a goal");
    t.keys("Tab");
    t.type("make it green");
    t.keys("Enter");
    await t.see("finished");
    await t.see("goal complete: make it green");
    t.type("/fi");
    await t.see("Fix a thing");
    t.keys("Tab");
    t.type("the lamp");
    t.keys("Enter");
    await t.see("fixed it");
    assert.match(said(t, 3).at(-1).content, /Fix the lamp now/);
    return t;
  },

  async "a subagent has a row of its own"() {
    const t = await open([
      { when: (b) => b.messages[1].content === "delegate", calls: [call("1", "task", { description: "Look around", prompt: "LOOK" })] },
      { when: (b) => b.messages[1].content === "LOOK", calls: [bash("2", "echo looking")] },
      { when: (b) => b.messages[1].content === "LOOK", text: "Nothing there." },
      { when: (b) => b.messages[1].content === "delegate", text: "it found nothing" },
    ], { args: ["-y"] });
    await t.see("Bypass");
    t.type("delegate");
    t.keys("Enter");
    const seen = await t.see("it found nothing");
    assert.match(seen, /◆ Look around {2}model-one[\s\S]*│ ● echo looking[\s\S]*│ Nothing there\./);
    return t;
  },

  async "the conversation is compacted"() {
    const t = await open([{ text: "a long story" }, { text: "They told a story." }, { text: "after it" }]);
    await t.see(ready);
    t.type("go");
    t.keys("Enter");
    await t.see("a long story");
    await t.unsee("Working");
    t.type("/compact");
    t.keys("Enter");
    await t.see("◇ Conversation compacted");
    t.keys("C-o");
    await t.see("│ They told a story.");
    t.type("next");
    t.keys("Enter");
    await t.see("after it");
    assert.match(said(t, 2)[1].content, /Summary of the conversation/);
    return t;
  },

  async "a job goes on in the background, wakes the model, and is stopped"() {
    const t = await open([
      { calls: [bash("1", "sleep 3; echo built")] },
      { text: "waiting for it" },
      { text: "I see it is built" },
      { calls: [bash("2", "echo up; sleep 60", { description: "Serve" })] },
      { text: "serving" },
    ], { args: ["-y"] });
    await t.see("Bypass");
    t.type("build");
    t.keys("Enter");
    await t.see("echo built");
    t.type("/background");
    t.keys("Enter");
    await t.see("waiting for it");
    await t.see("1 job");
    await t.see("I see it is built");
    await t.see("exited 0");
    t.type("serve");
    t.keys("Enter");
    await t.see(/Serve/);
    t.type("/background");
    t.keys("Enter");
    await t.see("serving");
    await t.see("1 job");
    t.type("/jobs");
    t.keys("Enter");
    await t.see(/Serve\s+up/);
    t.keys("Enter");
    await t.unsee("1 job");
    return t;
  },

  async "an image is attached and a file is found"() {
    const t = await open([{ text: "a dot" }], { files: { "deep/in/here.txt": "x" } });
    writeFileSync(join(t.cwd, "dot.png"), PNG);
    await t.see(ready);
    t.type("what is @dot");
    await t.see("❯ dot.png");
    t.keys("Tab");
    t.type("and @here");
    await t.see("❯ deep/in/here.txt");
    t.keys("Tab", "Enter");
    await t.see("a dot");
    const parts = said(t, 0).at(-1).content;
    assert.match(parts[0].text, /what is @dot.png and @deep\/in\/here.txt/);
    assert.equal(parts[1].type, "image_url");
    return t;
  },

  async "a long answer scrolls, and every size fits"() {
    const t = await open([{ text: Array.from({ length: 60 }, (_, i) => `- item ${i + 1}`).join("\n") }, { text: "more" }]);
    await t.see(ready);
    t.type("list");
    t.keys("Enter");
    await t.see("item 60");
    t.keys("PageUp");
    await t.see(/↓ \d+ more/);
    await t.unsee("item 60");
    t.resize(50, 16);
    await sleep(300);
    t.keys("PageDown", "PageDown", "PageDown", "PageDown", "PageDown", "PageDown", "PageDown", "PageDown");
    await t.see("item 60");
    t.resize(30, 8);
    await t.see("item 60");
    t.resize(12, 4);
    await t.see("Too small");
    t.resize(120, 40);
    await t.see("item 60");
    return t;
  },

  async "several lines, and the ways out"() {
    const t = await open([{ text: "two lines" }]);
    await t.see(ready);
    t.type("one");
    t.keys("M-Enter");
    t.type("two");
    await t.see(/› one\s*\n {2}two/);
    t.keys("Enter");
    await t.see("two lines");
    assert.equal(said(t, 0).at(-1).content, "one\ntwo");
    t.type("half a thought");
    t.keys("C-c");
    await t.see(ready);
    t.keys("C-c");
    await t.see("ctrl+c again to leave");
    t.keys("C-c");
    const left = await t.see("left 0");
    assert.match(left, /resume: daedalus -r [0-9a-f-]{36}/);
    return t;
  },

  async "a session is continued from the command line"() {
    const first = await open([{ text: "remember me" }]);
    await first.see(ready);
    first.type("hello");
    first.keys("Enter");
    await first.see("remember me");
    await first.unsee("Working");
    first.keys("C-d");
    const id = (await first.see("left 0")).match(/-r ([0-9a-f-]{36})/)[1];
    const t = await open([{ text: "I do" }], { args: ["-r", id], home: first.home });
    await t.see("remember me");
    t.type("do you?");
    t.keys("Enter");
    await t.see("I do");
    const none = await open([], { args: ["-r", "nope"], home: first.home });
    await none.see("Resource not found");
    await none.see(ready);
    await none.close();
    await first.close();
    return t;
  },
};

const wanted = process.argv.slice(2);
let failed = 0;
for (const [name, test] of Object.entries(TESTS)) {
  if (wanted.length && !wanted.some((w) => name.includes(w))) continue;
  try {
    const t = await test();
    // Whatever was tested, it still leaves when it is asked to.
    await t.close();
    console.log(`ok    ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL  ${name}\n${err.message}\n${(err.stack ?? "").split("\n").filter((l) => l.includes("run.mjs")).slice(0, 2).join("\n")}`);
  }
}
console.log(failed ? `${failed} failed` : "all well");
process.exit(failed ? 1 : 0);
