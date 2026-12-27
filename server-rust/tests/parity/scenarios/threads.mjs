/**
 * The thread loop: an agent's process, its conversation, the journal of it, and what a person does to a running turn.
 *
 * Whatever two things could happen in either order is held apart with a gate, so that an order which differs is a
 * server's doing.
 */
import { expect, gated, text } from "./common.mjs";

/** A thread that has been opened before anything was said in it. */
async function idle(t, more) {
  const project = await t.project("shop", { "a.txt": "one\ntwo\n" });
  const { id } = await t.thread(project, undefined, more);
  return { project, id, ws: await t.open(id) };
}

/** Call the model at the address the runtime was given for it, and say what came back. */
async function throughGateway(turn, calls) {
  const [url] = /http:..127\.0\.0\.1:\d+\/gw\/[^"\\]+/.exec(JSON.stringify([process.env, turn.session.meta]));
  for (const [path, body] of calls) {
    const res = await fetch(url + path, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "what it was started with", authorization: "Bearer what it was started with", "anthropic-version": "2023-06-01" }, body: JSON.stringify(body) });
    turn.update({ sessionUpdate: "agent_message_chunk", content: text(`${path} ${res.status} ${JSON.stringify(Object.fromEntries([...res.headers].filter(([name]) => /^(content-type|retry-after|x-)/.test(name))))} ${await res.text()}\n`) });
  }
}

/** A runtime that does not offer these. */
const without = (...abilities) => ({
  initialize: (params, usual) => {
    const answer = usual(params);
    for (const ability of abilities) delete answer.agentCapabilities.sessionCapabilities[ability];
    return answer;
  },
});

export const threads = [
  {
    name: "turn",
    agent: {
      prompt: async (turn, words) => {
        await turn.gate("watched");
        turn.think("Let me look at it. ");
        await turn.tool("c1", { title: "Read a.txt", kind: "read", name: "read_file", rawInput: { path: "a.txt" }, output: "one\ntwo\n" });
        turn.say(`You said: ${words}. That is all.`);
        return { usage: { inputTokens: 1000, outputTokens: 50, totalTokens: 1050, cachedReadTokens: 400 } };
      },
    },
    run: async (t) => {
      const project = await t.project("shop", { "a.txt": "one\ntwo\n" });
      const { id } = await t.thread(project, "Read the file");
      const ws = await t.open(id);
      t.let("watched");
      await ws.ended();
      await ws.prompt("And again");
      await ws.ended(2);
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
      await t.get(`/api/sessions?ids=${id}`);
      await t.get("/api/sessions");
      await t.get("/api/sessions/page");
      await t.get(`/api/sessions/${id}/stderr`);
      await t.get(`/api/sessions/${id}/calls`);
      await t.refused(404, "GET", `/api/sessions/${t.uuid()}/replay`);
      await t.get("/api/notifications");
    },
  },
  {
    name: "create",
    agent: {
      on: {
        "session/new": (params, usual, { spawn }) => {
          if (spawn === 1) throw Object.assign(new Error("The account has no credit left"), { code: -32000 });
          return usual(params);
        },
      },
    },
    run: async (t) => {
      const project = await t.project();
      const body = { profileId: "default:daedalus", agentId: "daedalus", projectId: project.id };
      await t.refused(404, "POST", "/api/sessions", { ...body, profileId: "nobody" });
      await t.refused(404, "POST", "/api/sessions", { ...body, agentId: "nobody" });
      await t.refused(404, "POST", "/api/sessions", { ...body, projectId: "nowhere" });
      await t.refused(400, "POST", "/api/sessions", { ...body, id: "not-a-uuid" });
      await t.refused(400, "POST", "/api/sessions", { ...body, helperModels: "x" });
      await t.refused(404, "POST", "/api/sessions", { ...body, taskId: "nothing" });
      // The runtime turns the first one down, and leaves nothing behind.
      const id = t.uuid();
      await t.refused(500, "POST", "/api/sessions", { ...body, id });
      await t.get("/api/sessions");
      await t.post("/api/sessions", { ...body, id, title: "Named by hand", modeId: "plan", configChoices: { effort: "high", search: false, nonsense: "x" }, suggestKinds: ["files", "bogus"], uiGroups: ["text"], askProfiles: { codex: { profileId: "default:codex" } } });
      // The answer to a create that was lost is asked for again, and is the same thread.
      await t.post("/api/sessions", { ...body, id });
      await t.get("/api/sessions");
      await t.post("/api/sessions", { ...body, prompt: { text: "" } });
      const missing = { name: "Gone", command: "/no/such/runtime", args: [], env: {} };
      await t.put("/api/agents/codex", missing);
      await t.refused(424, "POST", "/api/sessions", { ...body, profileId: "default:codex", agentId: "codex" });
    },
  },
  {
    name: "updates",
    agent: {
      prompt: async (turn, words) => {
        await turn.gate(words);
        turn.update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review it", input: { hint: "what" } }, { name: "init", description: "Begin" }] });
        turn.update({ sessionUpdate: "session_info_update", title: "Named by the agent", updatedAt: "2026-01-02T03:04:05Z", _meta: { own: { kept: true } } });
        turn.update({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
        turn.update({ sessionUpdate: "current_mode_update", currentModeId: "one it never offered" });
        turn.update({ sessionUpdate: "plan", entries: [{ content: "Look", priority: "high", status: "completed" }, { content: "Fix", priority: "medium", status: "in_progress" }] });
        turn.update({ sessionUpdate: "plan_update", plan: { type: "markdown", planId: "p1", content: "# The plan\n" } });
        turn.update({ sessionUpdate: "plan_update", plan: { type: "items", planId: "p2", entries: [] } });
        turn.update({ sessionUpdate: "plan_removed", planId: "p1" });
        turn.update({ sessionUpdate: "notice", severity: "warning", title: "Mind the gap", description: "It is wide" });
        turn.update({ sessionUpdate: "compaction_update", compactionId: "k1", status: "in_progress" });
        turn.update({ sessionUpdate: "compaction_summary_chunk", compactionId: "k1", content: text("What came before") });
        turn.update({ sessionUpdate: "compaction_update", compactionId: "k1", status: "completed", summary: [text("What came before")] });
        turn.update({ sessionUpdate: "agent_message_chunk", content: text("No id on this one. ") });
        turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" } });
        turn.update({ sessionUpdate: "agent_message_chunk", messageId: "x1", content: { type: "resource_link", uri: "file:///a.txt", name: "a.txt" } });
        turn.update({ sessionUpdate: "agent_message_chunk", messageId: "x1", content: text("Lines\nand \"quotes\" and \u00e9\u4e16\u{1f600}. ") });
        turn.update({ sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit a.txt", kind: "edit", status: "pending", locations: [{ path: `${turn.session.cwd}/a.txt`, line: 2 }], content: [{ type: "diff", path: "a.txt", oldText: "two", newText: "2" }], rawInput: { path: "a.txt", nested: { deep: [1, 2.5, null, true] } } });
        turn.update({ sessionUpdate: "tool_call_update", toolCallId: "e1", status: "in_progress", _meta: { terminal_output_delta: { data: "10%\r" } } });
        turn.update({ sessionUpdate: "tool_call_update", toolCallId: "e1", _meta: { terminal_output_delta: { data: "100%\n" } } });
        turn.update({ sessionUpdate: "tool_call_update", toolCallId: "e1", status: "failed", rawOutput: { error: "no" } });
        turn.update({ sessionUpdate: "usage_update", used: 1200, size: 200000, cost: { amount: 0.0125, currency: "USD" } });
        turn.update({ sessionUpdate: "async_task_spawned", asyncTaskId: "t1", taskType: "shell", description: "A build" });
        turn.update({ sessionUpdate: "_daedalus/model_call", call: { callId: "k", at: 1, who: "turn", step: 1, model: "m1", source: "acp", billed: { inputTokens: 100, outputTokens: 5, totalTokens: 105 }, costUsd: 0.5 } });
        turn.say("The end.");
        return { usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, thoughtTokens: null }, _meta: { jetbrains: { air: { sessionFailure: { id: "f1", revision: 1, category: "quota", severity: "warning", title: "Nearly out", actions: ["retry"] } } } } };
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      await ws.prompt("go");
      t.let("go");
      await ws.ended();
      await t.rest();
      await t.open(id);
      await t.get(`/api/sessions/${id}/replay`);
      await t.get(`/api/sessions/${id}/calls`);
      await t.get(`/api/sessions?ids=${id}`);
      await t.get("/api/usage/calls");
    },
  },
  {
    // What a careful runtime never sends. The thread has to live through all of it.
    name: "odd",
    agent: {
      on: {
        initialize: (params, usual, { out }) => {
          process.stdout.write("\nnot json at all\n{\"half\": \n");
          out({ method: "_vendor/hello", params: { a: 1 } });
          return usual(params);
        },
      },
      prompt: async (turn, words) => {
        await turn.gate(words);
        turn.update({ sessionUpdate: "_vendor/thing", anything: { goes: [1, "two"] } });
        turn.update({ sessionUpdate: "agent_message_chunk" });
        turn.update({ sessionUpdate: "tool_call", toolCallId: 5 });
        turn.update({ sessionUpdate: "agent_message_chunk", messageId: "z", content: text("A nul \u0000 inside. ") });
        turn.update({ sessionUpdate: "tool_call_update", toolCallId: "never announced", status: "completed" });
        await turn.notify("session/nonsense", { x: 1 });
        await turn.request("fs/read_text_file", { path: "/etc/hostname" }).catch((err) => turn.say(`Refused: ${err.message}`));
        await turn.request("terminal/create", { command: "ls" }).catch((err) => turn.say(`Refused: ${err.message}`));
        turn.say("Still here.");
        throw Object.assign(new Error("The model is overloaded"), { code: -32603, data: { status: 529 } });
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      await ws.prompt("go");
      t.let("go");
      await ws.ended();
      // Neither of these is answered.
      ws.tell({ id: 0, cmd: "no_such_command" });
      ws.tell("not json");
      await ws.fine({ cmd: "ping" });
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
      await t.get(`/api/sessions?ids=${id}`);
    },
  },
  {
    name: "queue",
    agent: gated,
    run: async (t) => {
      const { id, ws } = await idle(t);
      await ws.prompt("one");
      const two = await ws.prompt("two");
      expect("the second message to wait", two.queued);
      const three = await ws.fine({ cmd: "queue_add", text: "three" });
      const four = await ws.fine({ cmd: "queue_add", text: "four" });
      await ws.queued("two", "three", "four");
      await ws.fine({ cmd: "queue_update", itemId: three.itemId, text: "three, changed" });
      await ws.queued("two", "three, changed", "four");
      await ws.fine({ cmd: "queue_reorder", ids: [four.itemId, two.itemId, three.itemId] });
      await ws.queued("four", "two", "three, changed");
      await t.open(id);
      await ws.fine({ cmd: "queue_remove", itemId: three.itemId });
      await ws.queued("four", "two");
      await ws.refused({ cmd: "queue_update", itemId: three.itemId, text: "too late" });
      await ws.refused({ cmd: "queue_steer", itemId: three.itemId });
      for (const [i, gate] of ["one", "four", "two"].entries()) {
        t.let(gate);
        await ws.ended(i + 1);
      }
      await ws.refused({ cmd: "queue_send_now" });
      // Added to a thread at rest, it goes at once.
      await ws.fine({ cmd: "queue_add", text: "five" });
      await ws.fine({ cmd: "queue_add", text: "six" });
      await ws.fine({ cmd: "queue_add", text: "seven" });
      await ws.queued("six", "seven");
      await ws.fine({ cmd: "queue_clear" });
      await ws.queued();
      await ws.fine({ cmd: "queue_add", text: "eight" });
      await ws.fine({ cmd: "queue_add", text: "nine" });
      await ws.fine({ cmd: "queue_send_now" });
      t.let("eight");
      await ws.ended(5);
    },
  },
  {
    name: "steer",
    agent: {
      prompt: async (turn, words) => {
        // Words that join a running turn are answered at once: the turn they join is the one that ends.
        if (words.startsWith("also")) return;
        await turn.tool("c1", { title: "Run", kind: "execute", rawInput: { command: "make" }, during: () => turn.gate("made"), output: "ok" });
        turn.say("Read both. ");
        await turn.gate("said");
      },
    },
    run: async (t) => {
      const { ws } = await idle(t);
      await ws.prompt("make it");
      await ws.until("the call", (e) => e.update?.status === "in_progress");
      const joined = await ws.prompt("also this", { steer: true, steerDelayMs: 0 });
      expect("the words to join the turn", joined.turnId && joined.deferred);
      const later = await ws.prompt("also that", { steer: true, steerDelayMs: 60_000 });
      await ws.fine({ cmd: "queue_remove", itemId: later.itemId });
      const row = await ws.fine({ cmd: "queue_add", text: "also from the queue" });
      await ws.fine({ cmd: "queue_steer", itemId: row.itemId });
      await t.rest();
      t.let("made");
      await ws.until("the steers to be drawn", (e) => e.ev === "turn_started", 2);
      t.let("said");
      await ws.ended();
    },
  },
  {
    name: "steering-door",
    agent: {
      on: {
        initialize: (params, usual) => ({ ...usual(params), _meta: { steering: { supported: true } } }),
        "_session/steering": ({ prompt }, _, { sessions, update }) => {
          const [s] = sessions.values();
          if (prompt[0].text === "too late") return { outcome: "promptRequired" };
          update(s, { sessionUpdate: "user_message_chunk", messageId: "st", content: prompt[0] });
          return { outcome: "steered" };
        },
      },
      prompt: async (turn, words) => {
        if (words === "too late") return;
        await turn.gate(words);
        turn.say("Done. ");
      },
    },
    run: async (t) => {
      const { ws } = await idle(t);
      await ws.prompt("begin");
      await ws.prompt("this as well", { steer: true, steerDelayMs: 0 });
      await ws.prompt("too late", { steer: true, steerDelayMs: 0 });
      await t.rest();
      t.let("begin");
      await ws.ended();
    },
  },
  {
    name: "cancel",
    agent: {
      prompt: async (turn, words) => {
        // A runtime may take its time over stopping.
        await turn.gate(words).catch(async (stopped) => {
          await turn.hold(`${words} stops`);
          throw stopped;
        });
        turn.say(`Did ${words}. `);
      },
    },
    run: async (t) => {
      const { ws } = await idle(t);
      await ws.fine({ cmd: "cancel" });
      await ws.prompt("one");
      await ws.fine({ cmd: "cancel" });
      t.let("one stops");
      await ws.ended();
      await ws.prompt("two");
      await ws.prompt("three");
      await ws.prompt("four");
      const { reclaimed } = await ws.fine({ cmd: "cancel", reclaim: true });
      expect("the newest message back", reclaimed?.text === "four");
      await ws.queued("three");
      t.let("two stops");
      // What is left goes on after a stop.
      t.let("three");
      await ws.ended(3);
      await ws.fine({ cmd: "cancel", reclaim: true });
    },
  },
  {
    name: "permission",
    agent: {
      prompt: async (turn, words) => {
        const answer = await turn.permission(words, { title: `Run ${words}`, content: [{ type: "content", content: text("make all") }] });
        turn.say(`It was ${answer}. `);
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      const other = await t.open(id);
      const events = await t.events();
      const asked = (n) => ws.until(`question ${n}`, (e) => e.ev === "permission", n);
      await ws.prompt("first");
      const first = await asked(1);
      await t.get("/api/pending");
      await t.get(`/api/sessions?ids=${id}`);
      // A device that comes while it waits is told of it too.
      const late = await t.open(id);
      await late.until("the open question", (e) => e.ev === "permission");
      other.tell({ cmd: "answer_permission", requestId: first.requestId, response: { outcome: { outcome: "selected", optionId: "yes" } } });
      await ws.ended();
      await t.refused(409, "POST", `/api/sessions/${id}/pending/${first.requestId}`, { optionId: "yes" });
      await ws.prompt("second");
      const second = await asked(2);
      await t.refused(400, "POST", `/api/sessions/${id}/pending/${second.requestId}`, { optionId: "maybe" });
      await t.refused(400, "POST", `/api/sessions/${id}/pending/${second.requestId}`, {});
      await t.post(`/api/sessions/${id}/pending/${second.requestId}`, { optionId: "no" });
      await ws.ended(2);
      await ws.prompt("third");
      await asked(3);
      await ws.fine({ cmd: "cancel" });
      await ws.ended(3);
      await t.get("/api/pending");
      await events.until("the hint", (e) => e.ev === "invalidate" && e.hints.some((h) => h.key === "pending"));
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
    },
  },
  {
    name: "questions",
    agent: {
      prompt: async (turn, words) => {
        const form = { mode: "form", message: "Which one?", requestedSchema: { type: "object", properties: { colour: { type: "string", title: "Colour", enum: ["red", "blue"] }, sure: { type: "boolean" } }, required: ["colour"] } };
        const page = { mode: "url", message: "Sign in", elicitationId: "el-1", toolCallId: "el-1", url: "https://example.com/login" };
        const waiting = turn.elicit(words === "page" ? page : { ...form, toolCallId: "q1" });
        if (words === "page") {
          await turn.gate("signed in");
          turn.tell("elicitation/complete", { elicitationId: "el-1" });
        }
        turn.say(`Answered ${JSON.stringify(await waiting)}. `);
      },
    },
    run: async (t) => {
      const { ws } = await idle(t);
      const asked = (n) => ws.until(`question ${n}`, (e) => e.ev === "elicitation", n);
      const answer = (requestId, response) => ws.tell({ cmd: "answer_elicitation", requestId, response });
      await ws.prompt("form");
      answer((await asked(1)).requestId, { action: "accept", content: { colour: "red", sure: true } });
      await ws.ended();
      await ws.prompt("form again");
      await t.get("/api/pending");
      answer((await asked(2)).requestId, { action: "decline" });
      await ws.ended(2);
      await ws.prompt("page");
      await asked(3);
      t.let("signed in");
      await ws.ended(3);
    },
  },
  {
    name: "settings",
    agent: gated,
    run: async (t) => {
      const { id, ws } = await idle(t);
      const other = await t.open(id);
      await ws.fine({ cmd: "set_mode", modeId: "plan" });
      await ws.fine({ cmd: "set_config_option", configId: "effort", value: "high" });
      await ws.fine({ cmd: "set_config_option", configId: "search", value: false });
      await ws.prompt("one");
      // In a running turn it is said where it happened.
      await ws.fine({ cmd: "set_mode", modeId: "acceptEdits" });
      await other.fine({ cmd: "set_config_option", configId: "effort", value: "low" });
      t.let("one");
      await ws.ended();
      await t.get(`/api/sessions?ids=${id}`);
      await t.post(`/api/sessions/${id}/config`, { pick: { modeId: "default", options: { effort: "medium" } } });
      await t.open(id);
      await t.post(`/api/sessions/${id}/config`, { cancelStaged: true });
      await t.post(`/api/sessions/${id}/config`, { pick: { modeId: "plan" } });
      await t.post(`/api/sessions/${id}/config`, { applyStaged: true });
      await t.post(`/api/sessions/${id}/config`, { pick: { options: { search: true } } });
      await ws.prompt("two");
      t.let("two");
      await ws.ended(2);
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
      await t.get(`/api/sessions?ids=${id}`);
    },
  },
  {
    name: "restarted",
    agent: {
      ...gated,
      on: {
        initialize: (params, usual, { spawn }) => {
          if (spawn === 4) throw new Error("The licence has run out");
          return usual(params);
        },
      },
    },
    run: async (t) => {
      const both = { agents: { daedalus: {}, codex: {} } };
      const first = await t.profile(both);
      const second = await t.profile({ ...both, name: "Second", baseUrl: "http://127.0.0.1:9/other" });
      const { id, ws } = await idle(t, { profileId: first.id, model: "m1", effort: "low" });
      const config = (body) => t.post(`/api/sessions/${id}/config`, body);
      const settled = (n) => ws.until(`restart ${n}`, (e) => e.ev === "restart" && e.state !== "started", n);
      await ws.fine({ cmd: "set_mode", modeId: "plan" });
      await ws.prompt("one");
      t.let("one");
      await ws.ended();
      // Another provider is picked now, and taken by the next message.
      await config({ profileId: second.id, model: "m2" });
      await t.get(`/api/sessions?ids=${id}`);
      await ws.prompt("two");
      t.let("two");
      await ws.ended(2);
      await t.rest();
      // What a runtime is told only as it starts costs the process.
      await config({ suggestKinds: ["replies"], uiGroups: [] });
      await ws.prompt("three");
      t.let("three");
      await ws.ended(3);
      await t.rest();
      await config({ profileId: first.id, model: "m1", helperModels: [{ role: "explore", model: "m2" }], defer: false, follow: true });
      await settled(2);
      await t.rest();
      await config({ uiGroups: ["text"], defer: false, follow: true });
      expect("the new process to fail", (await settled(3)).state === "failed");
      await t.rest();
      await t.refused(404, "POST", `/api/sessions/${id}/config`, { profileId: "nobody" });
      await t.refused(404, "POST", `/api/sessions/${id}/config`, { agentId: "opencode" });
      await t.refused(400, "POST", `/api/sessions/${id}/config`, { helperModels: 5 });
      await t.refused(404, "POST", `/api/sessions/${t.uuid()}/config`, {});
      // Another runtime knows nothing of the conversation.
      await t.seat("codex");
      await config({ agentId: "codex" });
      await t.open(id);
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
      await t.get(`/api/sessions?ids=${id}`);
    },
  },
  {
    name: "crash",
    agent: {
      prompt: async (turn, words) => {
        await turn.gate(words);
        turn.say("Working on it. ");
        if (words === "break") {
          turn.update({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Run", kind: "execute", status: "in_progress" });
          await turn.sleep(50);
          turn.crash("Error: ENOSPC: no space left on device\n    at write (disk.js:1:1)", 3);
        }
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      const events = await t.events();
      await ws.prompt("fine");
      t.let("fine");
      await ws.ended();
      await ws.prompt("break");
      await ws.prompt("waits behind it");
      t.let("break");
      await ws.ended(2);
      await t.rest();
      await t.get(`/api/sessions/${id}/stderr`);
      await t.get(`/api/sessions?ids=${id}`);
      await t.get(`/api/sessions/${id}/replay`);
      const after = await t.open(id);
      await after.ask({ cmd: "set_mode", modeId: "plan" });
      await t.post(`/api/sessions/${id}/respawn`);
      const back = await t.open(id);
      t.let("waits behind it");
      t.let("again");
      await back.ask({ cmd: "prompt", text: "again" });
      await t.until("the thread to rest", async () => !(await t.look(`/api/sessions?ids=${id}`))[0].promptActive);
      await events.until("the thread to be gone and back", (e) => e.ev === "thread_status" && e.status.exited);
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
    },
  },
  {
    // Coming back to a conversation: the runtime can take it up again, or has to tell it all, or has lost it.
    name: "resume",
    agent: gated,
    run: async (t) => {
      const { id, ws } = await idle(t);
      await ws.prompt("one");
      t.let("one");
      await ws.ended();
      await t.rest();
      // Somebody else already has it up: answered as it is.
      await t.post(`/api/sessions/${id}/respawn`);
      await t.server.restart();
      await t.get(`/api/sessions?ids=${id}`);
      await t.get(`/api/sessions/${id}/replay`);
      const old = await t.open(id);
      await old.ask({ cmd: "prompt", text: "to nobody" });
      await t.post(`/api/sessions/${id}/respawn`);
      const back = await t.open(id);
      await back.prompt("two");
      t.let("two");
      await back.until("the second turn to end", (e) => e.ev === "turn_ended" && e.promptText === "two");
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
    },
  },
  {
    name: "load",
    agent: { ...gated, on: without("resume") },
    run: async (t) => {
      const profile = await t.profile();
      const { id, ws } = await idle(t, { profileId: profile.id, model: "m1" });
      await ws.prompt("one");
      t.let("one");
      await ws.ended();
      await t.rest();
      await t.post(`/api/sessions/${id}/config`, { model: "m2", effort: "high", uiGroups: [], defer: false, follow: true });
      await ws.until("the new process", (e) => e.ev === "restart" && e.state === "ready");
      await t.rest();
      await t.server.restart();
      await t.post(`/api/sessions/${id}/respawn`);
      await t.open(id);
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
    },
  },
  {
    name: "lost",
    agent: {
      ...gated,
      on: {
        ...without("resume"),
        "session/load": (params, usual, { spawn }) => {
          if (spawn === 2) throw Object.assign(new Error(`Session not found: ${params.sessionId}`), { code: -32002, data: { sessionId: params.sessionId } });
          if (spawn === 3) throw new Error("the store is locked");
          return usual(params);
        },
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      await ws.prompt("one");
      t.let("one");
      await ws.ended();
      for (let n = 0; n < 3; n++) {
        await t.server.restart();
        await t.post(`/api/sessions/${id}/respawn`);
        await t.open(id);
        await t.rest();
        await t.get(`/api/sessions?ids=${id}`);
      }
    },
  },
  {
    name: "rewind",
    agent: gated,
    run: async (t) => {
      const project = await t.project("shop", { "a.txt": "one\n" }, { git: true });
      const { id } = await t.thread(project);
      const ws = await t.open(id);
      const turns = [];
      for (const [i, words] of ["one", "two", "three"].entries()) {
        turns.push((await ws.prompt(words)).turnId);
        await t.until("the snapshot of the files", () => ws.events.some((e) => e.ev === "turn_changes" && e.turn.turnId === turns[i]));
        // A line longer each time: `server/` can miss an edit that keeps a file's size within the second it was committed in.
        t.write(`${project.cwd}/a.txt`, "line\n".repeat(i + 2));
        t.write(`${project.cwd}/${words}.txt`, "new\n");
        t.let(words);
        await ws.ended(i + 1);
        await ws.until("what the turn changed", (e) => e.ev === "turn_changes" && e.turn.ended && e.turn.turnId === turns[i]);
      }
      await t.get(`/api/sessions/${id}/changes`);
      await t.get(`/api/sessions/${id}/changes/files?scope=turn:${turns[1]}`);
      await t.get(`/api/sessions/${id}/changes/patch?scope=turn:${turns[1]}`);
      await t.get(`/api/sessions/${id}/changes/files?scope=uncommitted`);
      await t.get(`/api/sessions/${id}/changes/files?scope=thread`);
      await t.get(`/api/sessions/${id}/changes/file?scope=turn:${turns[1]}&path=a.txt&side=before`);
      await t.get(`/api/sessions/${id}/changes/file?scope=turn:${turns[1]}&path=a.txt`);
      await t.refused(400, "GET", `/api/sessions/${id}/changes/files?scope=what`);
      const branch = await t.post(`/api/sessions/${id}/fork`, { turnId: turns[1], id: t.uuid() });
      await t.open(branch.id);
      await t.refused(404, "POST", `/api/sessions/${id}/fork`, { turnId: "no such turn" });
      await t.refused(400, "POST", `/api/sessions/${id}/rewind`, { turnId: turns[2] });
      await t.refused(404, "POST", `/api/sessions/${id}/rewind`, { turnId: "no such turn", scope: "both" });
      await t.post(`/api/sessions/${id}/rewind`, { turnId: turns[2], scope: "both" });
      await t.open(id);
      await t.post(`/api/sessions/${id}/turn-changes/${turns[1]}/revert`);
      await t.post(`/api/sessions/${id}/rewind`, { turnId: turns[0], scope: "conversation" });
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
      await t.get("/api/sessions");
    },
  },
  {
    // A device that was away asks for what it has not seen.
    name: "cursor",
    agent: {
      prompt: async (turn, words) => {
        turn.say("One two three four five six seven eight. ");
        await turn.gate(words);
        turn.say("Nine ten eleven twelve.");
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      await ws.prompt("a");
      await ws.until("the first half", (e) => e.update?.content?.text === "eight. ");
      // In the middle of a run of words that is still being said.
      await t.open(id, { cursor: 5 });
      await t.open(id, { cursor: 5, batch: 0 });
      t.let("a");
      await ws.ended();
      await t.rest();
      // The run has been put together since, and that place is gone.
      await t.open(id, { cursor: 5 });
      const { cursor } = await ws.until("the bracket", (e) => e.ev === "caught_up");
      await t.open(id, { cursor });
      await t.open(id, { cursor: 9999 });
      await t.get(`/api/sessions/${id}/replay?cursor=7`);
      await t.get(`/api/sessions/${id}/replay?cursor=nonsense`);
    },
  },
  {
    name: "window",
    agent: {
      prompt: async (turn, words) => {
        await turn.tool(`c-${words}`, { title: `Read ${words}`, kind: "read", rawInput: { path: words }, output: "x".repeat(3000) });
        turn.say(`${"Some words about it. ".repeat(60)}${words}.`);
        return { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      for (let n = 1; n <= 80; n++) {
        await ws.prompt(`message ${n}`);
        await ws.ended(n);
      }
      await t.rest();
      const { attached } = await t.get(`/api/sessions/${id}/replay?window=1`);
      expect("a part of the thread", attached.from > 0 && attached.window);
      await t.open(id, { window: 1 });
      let page = attached;
      while (page.from > 0) page = await t.get(`/api/sessions/${id}/earlier?before=${page.from}`);
      await t.get(`/api/sessions/${id}/earlier?before=${attached.from}&through=3`);
      await t.refused(400, "GET", `/api/sessions/${id}/earlier?before=0`);
      await t.refused(400, "GET", `/api/sessions/${id}/earlier`);
      await t.get(`/api/sessions/${id}/replay`);
    },
  },
  {
    name: "rows",
    agent: gated,
    run: async (t) => {
      const { project, id, ws } = await idle(t);
      const { id: other } = await t.thread(project, undefined, { title: "The other one" });
      const events = await t.events();
      const change = (body) => t.patch(`/api/sessions/${id}`, body);
      await change({ title: "  Renamed  " });
      await t.refused(400, "PATCH", `/api/sessions/${id}`, { title: "  " });
      await t.refused(400, "PATCH", `/api/sessions/${id}`, {});
      await t.refused(404, "PATCH", `/api/sessions/${t.uuid()}`, { title: "x" });
      await change({ pinned: true });
      await change({ hidden: true });
      await t.get("/api/sessions/page");
      await change({ hidden: false });
      await change({ notify: false });
      await change({ notify: null });
      const tag = await t.post("/api/thread-tags", { title: "Mine", description: "Kept", icon: "star" });
      await change({ tags: [tag.id, "done"] });
      await t.refused(400, "PATCH", `/api/sessions/${id}`, { tags: "x" });
      await change({ askProfiles: { codex: { profileId: "default:codex" } } });
      await t.refused(400, "PATCH", `/api/sessions/${id}`, { askProfiles: { codex: { profileId: "default:codex", model: "not one of its" } } });
      await ws.prompt("busy");
      await t.refused(409, "PATCH", `/api/sessions/${id}`, { closed: true });
      t.let("busy");
      await ws.ended();
      await t.rest();
      await change({ closed: true });
      await ws.gone();
      await t.until("the thread to be let go", async () => !(await t.look(`/api/sessions?ids=${id}`))[0].attached);
      await t.get("/api/sessions/page");
      await change({ closed: false });
      await t.get("/api/sessions/page?limit=1");
      await t.get("/api/sessions/page?limit=1&offset=1");
      const again = await t.open(id);
      await t.del(`/api/sessions/${id}`);
      await again.gone();
      await t.asked("session/archive");
      await t.refused(409, "POST", `/api/sessions/${id}/respawn`, {});
      await t.refused(409, "GET", `/api/sessions/${id}/replay`);
      await t.get("/api/sessions");
      await t.get("/api/sessions?deleted=1");
      await t.get("/api/sessions/page");
      await t.post(`/api/sessions/${id}/restore`);
      await t.asked("session/unarchive");
      await t.get(`/api/sessions/${id}/replay`);
      await t.del(`/api/sessions/${other}?purge=1`);
      await t.refused(404, "DELETE", `/api/sessions/${other}`);
      await t.refused(404, "POST", `/api/sessions/${other}/restore`);
      await t.get("/api/sessions?deleted=1");
      await events.until("the thread to be gone", (e) => e.ev === "thread_gone");
    },
  },
  {
    name: "holds",
    agent: {
      on: {
        "_daedalus/session/pause": () => ({ paused: true }),
        "_daedalus/session/resume": () => ({ paused: false }),
        "_daedalus/session/retry_now": () => ({ woken: true }),
        "_daedalus/session/compact": () => ({ compacted: false, deferred: true, turnActive: true }),
      },
      prompt: async (turn, words) => {
        await turn.gate(`${words} begins`);
        if (words === "retry") {
          await turn.notify("_daedalus/session/retry", { attempt: 1, of: 3, delayMs: 5000, message: "429: slow down", detail: "try later" });
          await turn.gate("retried");
          await turn.notify("_daedalus/session/retry", { attempt: null });
        }
        if (words === "fail") {
          await turn.notify("_daedalus/session/paused", { paused: true, reason: "error", message: "402: no credit", detail: "top up" });
          await turn.gate("paid");
          await turn.notify("_daedalus/session/paused", { paused: false });
        }
        await turn.gate(`${words} ends`);
        turn.say("Done. ");
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      const events = await t.events();
      await ws.prompt("pause");
      t.let("pause begins");
      await ws.fine({ cmd: "pause" });
      await t.open(id);
      await ws.fine({ cmd: "resume" });
      await ws.fine({ cmd: "compact" });
      t.let("pause ends");
      await ws.ended();
      await ws.prompt("retry");
      t.let("retry begins");
      await ws.until("the retry", (e) => e.ev === "retry" && e.retry);
      await t.open(id);
      await ws.fine({ cmd: "retry_now" });
      t.let("retried");
      t.let("retry ends");
      await ws.ended(2);
      await ws.prompt("fail");
      t.let("fail begins");
      await ws.until("the hold", (e) => e.ev === "paused" && e.reason === "error");
      await t.open(id);
      await t.get(`/api/sessions?ids=${id}`);
      await events.until("the hold on the list", (e) => e.ev === "thread_status" && e.status.held);
      await ws.fine({ cmd: "resume" });
      t.let("paid");
      t.let("fail ends");
      await ws.ended(3);
    },
  },
  {
    name: "shells",
    agent: {
      on: {
        "_daedalus/session/background_command": () => ({ moved: true }),
        "_daedalus/session/kill_shell": ({ jobId }) => ({ stopped: jobId === "shell-1" }),
      },
      prompt: async (turn, words) => {
        const job = { id: "shell-1", command: "make all", description: "Build it", startedAt: 1_767_323_045_000, toolCallId: "c1" };
        if (words.includes("task-notification")) return void turn.say("Read the notice. ");
        turn.update({ sessionUpdate: "tool_call", toolCallId: "c1", title: "make all", kind: "execute", status: "in_progress", _meta: { daedalus: { canBackground: true } } });
        await turn.gate("moved");
        await turn.notify("_daedalus/session/background_shell", { running: 1, jobs: [{ ...job, tail: "10%" }, { id: "half a row" }] });
        turn.update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: "moved to the background" });
        void turn.gate("built").then(() => turn.notify("_daedalus/session/background_shell", { running: 0, jobs: [], notice: "<task-notification>\n<summary>shell-1 completed</summary>\n</task-notification>" }));
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      const events = await t.events();
      await ws.prompt("build");
      await ws.until("the command", (e) => e.update?._meta?.daedalus?.canBackground);
      await ws.fine({ cmd: "background_command", toolCallId: "c1" });
      t.let("moved");
      await ws.ended();
      await t.open(id);
      await events.until("work with no turn", (e) => e.ev === "thread_status" && e.status.backgroundActive && !e.status.promptActive);
      await ws.fine({ cmd: "kill_shell", jobId: "shell-1" });
      await ws.fine({ cmd: "kill_shell", jobId: "shell-9" });
      t.let("built");
      await ws.ended(2);
    },
  },
  {
    name: "goal",
    agent: {
      on: { "_session/goal": () => ({}) },
      prompt: async (turn, words) => {
        const goal = (status, more) => turn.update({ sessionUpdate: "session_info_update", _meta: { jetbrains: { air: { goal: status && { version: 1, controlMethod: "_session/goal", objective: "Ship it", status, iterations: 1, tokensUsed: 100, timeUsedSeconds: 3, createdAt: 1_767_323_045, ...more } } } } });
        if (words === "/goal Ship it") {
          goal("active");
          await turn.gate("set");
          goal("paused", { lastReason: "waiting", tokenBudget: 5000 });
        } else if (words === "/goal clear") goal(null);
        turn.say(`Heard ${words}. `);
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      await ws.refused({ cmd: "goal", action: "set", objective: " " });
      await ws.refused({ cmd: "goal", action: "set", objective: "Pause" });
      await ws.refused({ cmd: "goal", action: "dance" });
      await ws.fine({ cmd: "goal", action: "set", objective: "Ship it" });
      await ws.until("the goal", (e) => e.ev === "goal" && e.goal?.status === "active");
      await ws.fine({ cmd: "goal", action: "pause" });
      t.let("set");
      await ws.ended();
      await t.open(id);
      await ws.fine({ cmd: "goal", action: "resume" });
      await ws.ended(2);
      await ws.fine({ cmd: "goal", action: "clear" });
      await ws.ended(3);
      await t.get(`/api/sessions?ids=${id}`);
    },
  },
  {
    name: "children",
    agent: {
      prompt: async (turn, words) => {
        await turn.gate(words);
        const child = (body) => turn.updateOf("child-1", body);
        turn.update({ sessionUpdate: "subagent_update", sessionId: "child-1", title: "Reviewer", description: "Look for bugs", capabilities: { cancel: {} }, state: { state: "running" }, cwd: "/tmp", additionalDirectories: [], _meta: { daedalus: { prompt: "Look closely" } } });
        child({ sessionUpdate: "agent_message_chunk", messageId: "k1", content: text("I am looking. ") });
        child({ sessionUpdate: "tool_call", toolCallId: "k-c1", title: "Read", kind: "read", status: "completed" });
        child({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
        await turn.gate("looked");
        turn.update({ sessionUpdate: "_daedalus/subagent_usage", subagentSessionId: "child-1", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } });
        turn.update({ sessionUpdate: "subagent_update", sessionId: "child-1", state: { state: "idle", stopReason: "end_turn" } });
        // The shape the older adapters say it in.
        turn.update({ sessionUpdate: "subagent_spawned", subagentSessionId: "child-2", name: "Old", task: "The old way", prompt: "All of it", capabilities: { cancel: true } });
        turn.update({ sessionUpdate: "subagent_state_update", subagentSessionId: "child-2", state: "disconnected" });
        turn.say("Both are back. ");
      },
    },
    run: async (t) => {
      const { id, ws } = await idle(t);
      await ws.prompt("go");
      t.let("go");
      await ws.until("the child to work", (e) => e.update?.toolCallId === "k-c1");
      await t.post(`/api/sessions/${id}/subagents/child-1/cancel`);
      await t.call("POST", `/api/sessions/${id}/subagents/nobody/cancel`);
      t.let("looked");
      await ws.ended();
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
    },
  },
  {
    name: "prewarm",
    agent: gated,
    run: async (t) => {
      const project = await t.project();
      const id = t.uuid();
      const body = { id, profileId: "default:daedalus", projectId: project.id };
      await t.refused(400, "POST", "/api/prewarm", {});
      await t.refused(400, "POST", "/api/prewarm", { ...body, id: "x" });
      await t.refused(404, "POST", "/api/prewarm", { ...body, projectId: "nowhere" });
      await t.post("/api/prewarm", body);
      await t.asked("initialize");
      // The process that was warmed is the one the thread gets.
      const ws = await t.open((await t.thread(project, "Hello", { id })).id);
      t.let("Hello");
      await ws.ended();
      const other = t.uuid();
      await t.post("/api/prewarm", { ...body, id: other });
      await t.asked("initialize", 2);
      await t.del(`/api/prewarm/${other}`);
      await t.del(`/api/prewarm/${other}`);
      // Warmed for another model, it is no use.
      const third = t.uuid();
      const profile = await t.profile();
      await t.post("/api/prewarm", { ...body, id: third, profileId: profile.id, model: "m1" });
      await t.asked("initialize", 3);
      await t.thread(project, undefined, { id: third, profileId: profile.id, model: "m2" });
    },
  },
  {
    name: "options",
    agent: {},
    run: async (t) => {
      const project = await t.project();
      const ask = (path = "") => t.post(`/api/profiles/default:daedalus/options${path}`, { projectId: project.id });
      await ask();
      await ask();
      await ask("?refresh=1");
      await t.del("/api/agent-options");
      await ask();
      await t.refused(404, "POST", "/api/profiles/default:daedalus/options", { projectId: "nowhere" });
      await t.refused(404, "POST", "/api/profiles/nobody/options", { projectId: project.id });
      await t.get("/api/agents/status?refresh=1");
    },
  },
  {
    name: "import",
    agent: {
      on: {
        "session/list": ({ cursor }) =>
          cursor
            ? { sessions: [{ sessionId: "old-3", cwd: "/elsewhere", title: null, updatedAt: "2026-01-01T00:00:00Z" }] }
            : { sessions: [{ sessionId: "old-1", cwd: "/here", title: "Fix the cart", updatedAt: "2026-01-03T00:00:00Z" }, { sessionId: "old-2", cwd: "/here", title: "Untitled", updatedAt: null, _meta: { archived: true } }], nextCursor: "more" },
        "session/load": ({ sessionId }, _, { out }) => {
          out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "user_message_chunk", messageId: "o1", content: text("Fix the cart") } } });
          out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "o2", content: text("It is fixed.") } } });
          return {};
        },
      },
    },
    run: async (t) => {
      const project = await t.project();
      const body = { profileId: "default:daedalus", projectId: project.id };
      await t.post("/api/sessions/importable", body);
      await t.post("/api/sessions/importable", { ...body, archived: "only" });
      const entry = { acpSessionId: "old-1", projectId: project.id, title: "Fix the cart", updatedAt: "2026-01-03T00:00:00Z" };
      const { created } = await t.post("/api/sessions/import", { ...body, sessions: [entry, entry, { acpSessionId: "old-3", projectId: "nowhere" }, {}] });
      await t.post("/api/sessions/import", { ...body, sessions: [entry] });
      await t.refused(400, "POST", "/api/sessions/import", { ...body, sessions: [] });
      await t.get("/api/sessions");
      await t.post(`/api/sessions/${created[0].id}/respawn`);
      await t.open(created[0].id);
      await t.rest();
      await t.get(`/api/sessions/${created[0].id}/replay`);
    },
  },
  {
    name: "attachments",
    agent: {},
    run: async (t) => {
      const { id, ws } = await idle(t);
      const send = (name, type, bytes) => t.post("/api/attachments", bytes, { headers: { "x-attachment-id": t.uuid(), "x-filename": encodeURIComponent(name), "content-type": type } });
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
      const picture = await send("a picture.png", "image/png", png);
      const note = await send("notes \u00e9.txt", "text/plain", Buffer.from("remember the milk\n"));
      const blob = await send("data.bin", "application/octet-stream", Buffer.from([0, 1, 2, 255]));
      const spare = await send("spare.txt", "text/plain", Buffer.from("not sent"));
      await t.refused(400, "POST", "/api/attachments", png);
      await t.get(`/api/attachments/${picture.id}`);
      await t.get(`/api/attachments/${note.id}`);
      await ws.prompt("Look at these, and at @a.txt", { attachmentIds: [picture.id, note.id, blob.id, "nothing"] });
      await ws.ended();
      await ws.prompt("The same as paths", { attachmentIds: [picture.id], forceLink: true });
      await ws.ended(2);
      await t.refused(409, "DELETE", `/api/attachments/${picture.id}`);
      await t.del(`/api/attachments/${spare.id}`);
      await t.refused(404, "GET", `/api/attachments/${spare.id}`);
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
    },
  },
  {
    // A runtime whose threads live in one process, and that has no pause but a hook it calls between two steps.
    name: "shared",
    row: "claude-code",
    agent: {
      on: {
        initialize: (params, usual) => {
          const answer = usual(params);
          delete answer.agentCapabilities._meta["daedalus/pause"];
          return answer;
        },
      },
      prompt: async (turn, words) => {
        await turn.gate(words);
        const [{ hooks }] = turn.session.meta.claudeCode.options.settings.hooks.PostToolBatch;
        const said = await fetch(hooks[0].url, { method: "POST", body: "{}" });
        turn.say(`Did ${words}, and the hook said ${said.status} ${await said.text()}. `);
      },
    },
    run: async (t) => {
      const project = await t.project();
      const profile = await t.profile();
      const first = await t.thread(project, undefined, { profileId: profile.id, model: "m1" });
      const second = await t.thread(project, undefined, { profileId: profile.id, model: "m2" });
      const [one, two] = [await t.open(first.id), await t.open(second.id)];
      await one.prompt("one");
      await two.prompt("two");
      await one.fine({ cmd: "pause" });
      t.let("one");
      t.let("two");
      await two.ended();
      await t.rest();
      expect("the paused thread to wait", !one.events.some((e) => e.ev === "turn_ended"));
      await one.fine({ cmd: "resume" });
      await one.ended();
      await t.post(`/api/sessions/${first.id}/config`, { model: "m2" });
      await one.prompt("three");
      t.let("three");
      await one.ended(2);
      await t.del(`/api/sessions/${second.id}`);
      await t.asked("session/archive");
      await t.rest();
      await t.get("/api/sessions?deleted=1");
    },
  },
  {
    // Where a runtime's calls to its model go: through the harness, to whichever provider the thread is on by then.
    name: "gateway",
    row: "claude-code",
    agent: { prompt: (turn) => throughGateway(turn, [["/v1/messages", { model: "m1", stream: true, messages: ["hello"] }], ["/v1/messages", { model: "m1", messages: ["hello"] }], ["/v1/messages/count_tokens?beta=true", { model: "m1", messages: [] }], ["/v1/messages", { model: "m1", messages: ["fail"] }], ["/v1/gone", {}]]) },
    run: async (t) => {
      const web = await t.web(({ path, body }) => {
        if (path.includes("count_tokens")) return { body: { input_tokens: 12 } };
        if (!path.endsWith("/messages")) return;
        if (body.messages[0] === "fail") return { status: 529, headers: { "retry-after": "7", "x-request-id": "abc" }, body: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } };
        if (body.stream) return { body: ['event: message_start\ndata: {"type":"message_start"}\n\n', 'event: message_stop\ndata: {"type":"message_stop"}\n\n'] };
        // In another provider's shape, which is put right on the way.
        return { body: { id: "chatcmpl-1", object: "chat.completion", model: "served", choices: [{ index: 0, message: { role: "assistant", content: "Hello.", tool_calls: [{ id: "c1", type: "function", function: { name: "look", arguments: '{"at":"it"}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } } };
      });
      const project = await t.project();
      const first = await t.profile({ baseUrl: `${web.url}/first`, headers: [{ name: "x-team", value: "shop" }] });
      const second = await t.profile({ name: "Second", baseUrl: `${web.url}/second/`, apiKey: "sk-second" });
      const { id } = await t.thread(project, undefined, { profileId: first.id, model: "m1" });
      const ws = await t.open(id);
      await ws.prompt("ask");
      await ws.ended();
      await t.post(`/api/sessions/${id}/config`, { profileId: second.id, model: "m2" });
      await ws.prompt("ask again");
      await ws.ended(2);
      await t.call("POST", `/gw/wrong/s/${id}/claude-code/v1/messages`, {}, { token: null });
    },
  },
  {
    // The other wire: tools in groups go out one by one, and a call of one comes back to its group.
    name: "gateway-responses",
    row: "codex",
    agent: {
      prompt: (turn) => {
        const tools = [{ type: "namespace", name: "mcp__notes", description: "Notes", tools: [{ type: "function", name: "add", parameters: { type: "object" } }, { type: "function", name: `_${"long_".repeat(12)}name`, parameters: {} }] }, { type: "function", name: "shell" }];
        const input = [{ type: "function_call", call_id: "c0", namespace: "mcp__notes", name: "add", arguments: "{}" }];
        return throughGateway(turn, [["/responses", { model: "m1", stream: true, tools, input }], ["/responses", { model: "m1", tools, input }]]);
      },
    },
    run: async (t) => {
      const call = { type: "function_call", call_id: "c1", name: "mcp__notes__add", arguments: "{}" };
      const web = await t.web(({ body }) => (body.stream ? { body: [`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: call })}\n\n`, "event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n"] } : { body: { id: "r1", output: [call, { type: "message", content: [] }] } }));
      const project = await t.project();
      const profile = await t.profile({ baseUrl: `${web.url}/v1` });
      const ws = await t.open((await t.thread(project, undefined, { profileId: profile.id, model: "m1" })).id);
      await ws.prompt("ask");
      await ws.ended();
    },
  },
  {
    name: "codex-row",
    row: "codex",
    agent: gated,
    run: async (t) => {
      const project = await t.project();
      const profile = await t.profile();
      const { id } = await t.thread(project, undefined, { profileId: profile.id, model: "m1", effort: "high" });
      const ws = await t.open(id);
      await ws.prompt("one");
      t.let("one");
      await ws.ended();
      await t.post(`/api/sessions/${id}/config`, { model: "m2", effort: "low" });
      await ws.prompt("two");
      t.let("two");
      await ws.ended(2);
    },
  },
  {
    name: "carried",
    agent: gated,
    run: async (t) => {
      const project = await t.project("shop", { "AGENTS.md": "Be kind.\n" });
      const skill = await t.post("/api/skills", { source: "managed", name: "tidy", description: "Tidies up", content: "Tidy things.\n", files: [{ path: "how.md", content: "Slowly.\n" }] });
      const command = await t.post("/api/commands", { name: "ship", description: "Ship it", content: "Ship $ARGUMENTS\n" });
      const own = await t.post("/api/mcp-servers", { type: "stdio", name: "own", command: "node", args: ["x.mjs"], env: [{ name: "A", value: "1" }] });
      const web = await t.post("/api/mcp-servers", { type: "http", name: "web", url: "http://127.0.0.1:9/mcp", headers: [{ name: "x-key", value: "k" }], auth: "none" });
      const persona = await t.post("/api/personas", { name: "Critic", description: "Finds fault", prompt: "Find fault with everything." });
      await t.post("/api/rules", { title: "Always", content: "Say please.", projectId: null });
      await t.post("/api/rules", { title: "Here", content: "Use tabs.", projectId: project.id });
      const { id } = await t.thread(project, undefined, { mcpServerIds: [own.id, web.id, "gone"], skillIds: [skill.id], commandIds: [command.id], personaId: persona.id });
      const ws = await t.open(id);
      await ws.prompt("one");
      t.let("one");
      await ws.ended();
      await t.get(`/api/sessions/${id}/skills/tidy/content`);
      await t.patch(`/api/sessions/${id}/links`, { key: "skillIds", ids: [] });
      await t.refused(400, "PATCH", `/api/sessions/${id}/links`, { key: "nope", ids: [] });
      await t.post(`/api/sessions/${id}/config`, { personaId: null });
      await ws.prompt("two");
      t.let("two");
      await ws.ended(2);
      await t.rest();
      await t.get(`/api/sessions/${id}/replay`);
    },
  },
  {
    name: "shell-line",
    agent: {},
    run: async (t) => {
      const { project, id, ws } = await idle(t);
      await t.post(`/api/sessions/${id}/shell`, { command: "cat a.txt; echo oops >&2; exit 3", shellId: "line-1" });
      await t.refused(400, "POST", `/api/sessions/${id}/shell`, { command: " " });
      await t.post("/api/shell", { command: "pwd", projectId: project.id });
      await t.get(`/api/projects/${project.id}/shell-history`);
      await ws.until("the line to be done", (e) => e.update?.status === "done");
      await t.get(`/api/sessions/${id}/replay`);
    },
  },
];
