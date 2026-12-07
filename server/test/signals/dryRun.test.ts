import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime, seededRandom, type RuntimeAdapters } from "../../src/signals/runtime.js";
import type { SignalDefinition, SignalStatus } from "../../src/signals/types.js";
import { unused } from "./helpers/harness.js";

/** Run-level dry runs (mawared docs/signal-engine-v2-plan.md, WS9). */

function setup(defs: Array<[string, SignalDefinition, SignalStatus?]>) {
  const store = new MemoryStore();
  defs.forEach(([slug, definition, status], i) =>
    store.addSignal({ id: String(i + 1), slug, name: slug, status: status ?? "active", settings: {}, activeVersionId: `v${i + 1}` }, { id: `v${i + 1}`, signalId: String(i + 1), version: 1, definition }),
  );
  const writes: string[] = [];
  const reads: string[] = [];
  const turns: Array<Record<string, unknown>> = [];
  const adapters: RuntimeAdapters = {
    async callTool(server, tool) {
      (tool.startsWith("get") ? reads : writes).push(`${server}.${tool}`);
      return { ok: true, rows: [] };
    },
    generate: unused,
    classify: unused,
    async http(input) {
      writes.push(`http ${input.method} ${input.url}`);
      return { status: 200, body: {} };
    },
    capabilities: {
      thread: {
        startTurn: async (input) => {
          turns.push(input as unknown as Record<string, unknown>);
          return { turnId: "turn-1", sessionId: "thread-1" };
        },
      },
    },
  };
  const runtime = new SignalRuntime(store, adapters, () => 1_000_000);
  return { store, runtime, writes, reads, turns };
}

const CHILD: SignalDefinition = {
  nodes: [
    { id: "read", type: "tool", config: { server: "crm", tool: "getLead", args: {} } },
    { id: "write", type: "tool", config: { server: "crm", tool: "updateLead", args: {}, sideEffect: true, dryRunResult: { id: 7 } } },
    { id: "send", type: "tool", config: { server: "github", tool: "add_issue_comment", args: { body: "hi" }, sideEffect: true } },
    { id: "hook", type: "http", config: { method: "POST", url: "https://example.com/x", sideEffect: true } },
    { id: "busy", type: "set", config: { ops: [{ path: "wrote", value: "=nodes.write.id" }] } },
    { id: "end", type: "end", config: {} },
  ],
  edges: [
    { id: "a", source: "read", target: "write" },
    { id: "b", source: "write", target: "send" },
    { id: "c", source: "send", target: "hook" },
    { id: "d", source: "hook", target: "busy" },
    { id: "f", source: "busy", target: "end" },
  ],
  triggers: [{ id: "m", type: "manual" }],
};

const PARENT: SignalDefinition = {
  nodes: [
    { id: "child", type: "subflow", config: { signal: "child", subject: { type: "lead", id: "7" }, wait: true } },
    { id: "end", type: "end", config: {} },
  ],
  edges: [{ id: "a", source: "child", target: "end" }],
  triggers: [{ id: "m", type: "manual" }],
};

test("a dry-run parent with an active child performs zero external writes; reads still run", async () => {
  const h = setup([
    ["parent", PARENT, "dry_run"],
    ["child", CHILD, "active"],
  ]);
  const parent = await h.runtime.start({ signal: "parent", subject: { type: "batch", id: "1" } });
  await h.runtime.tick(20);
  const runs = [...h.store.instances.values()];
  const kid = runs.find((i) => i.signalSlug === "child")!;
  assert.equal(kid.context.dryRun, true, "the child inherits the dry run");
  assert.equal(kid.status, "completed");
  assert.equal(kid.state.wrote, 7, "the write step continued with its dryRunResult");
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.reads, ["crm.getLead"]);
  assert.equal((await h.store.getInstance(parent.id))!.status, "completed");
});

test("dryRun on start makes one run of a live signal dry; the same signal still writes live", async () => {
  const h = setup([["child", CHILD]]);
  await h.runtime.start({ signal: "child", subject: { type: "lead", id: "1" }, dryRun: true });
  assert.deepEqual(h.writes, []);
  const live = await h.runtime.start({ signal: "child", subject: { type: "lead", id: "2" } });
  assert.equal((await h.store.getInstance(live.id))!.status, "completed");
  assert.deepEqual(h.writes, ["crm.updateLead", "github.add_issue_comment", "http POST https://example.com/x"]);
});

test("a dry agent.run asks for a dry turn (writes denied in its thread)", async () => {
  const h = setup([
    [
      "conv",
      {
        nodes: [{ id: "reply", type: "agent.run", config: { prompt: "Review it" } }],
        edges: [],
        triggers: [{ id: "m", type: "manual" }],
      },
      "dry_run",
    ],
  ]);
  await h.runtime.start({ signal: "conv", subject: { type: "pr", id: "1" } });
  assert.equal(h.turns.length, 1);
  assert.equal(h.turns[0].dryRun, true);
});

test("events a dry run emits reach dry runs only, and the runs they start are dry", async () => {
  const waiter: SignalDefinition = {
    nodes: [
      { id: "wait", type: "wait.event", config: { event: "lead.done", timeoutMinutes: 60 } },
      { id: "end", type: "end", config: {} },
    ],
    edges: [{ id: "a", source: "wait", target: "end" }],
    triggers: [{ id: "m", type: "manual" }],
  };
  const emitter: SignalDefinition = {
    nodes: [{ id: "emit", type: "emit", config: { event: "lead.done", subject: { type: "lead", id: "1" } } }],
    edges: [],
    triggers: [{ id: "m", type: "manual" }],
  };
  const started: SignalDefinition = {
    nodes: [{ id: "end", type: "end", config: {} }],
    edges: [],
    triggers: [{ id: "t", type: "event", event: "lead.done", subject: { type: "lead", id: "=event.id ?? '1'" } }],
  };
  const h = setup([
    ["waiter", waiter],
    ["emitter", emitter],
    ["started", started],
  ]);
  const live = await h.runtime.start({ signal: "waiter", subject: { type: "lead", id: "1" } });
  await h.runtime.start({ signal: "emitter", subject: { type: "lead", id: "1" }, dryRun: true });
  await h.runtime.tick(10);
  assert.equal((await h.store.getInstance(live.id))!.status, "waiting", "the live run did not wake");
  const triggered = [...h.store.instances.values()].filter((i) => i.signalSlug === "started");
  assert.equal(triggered.length, 1);
  assert.equal(triggered[0].context.dryRun, true);
});

test("seeded random: the same run, step and visit pick the same; dry counters stay apart", async () => {
  assert.equal(seededRandom("a:b:1:0"), seededRandom("a:b:1:0"));
  assert.notEqual(seededRandom("a:b:1:0"), seededRandom("a:b:1:1"));
  const pick: SignalDefinition = {
    nodes: [
      { id: "pick", type: "select", config: { items: "=input.people", strategy: "leastUsed", counterKey: "handoffs:{{item.id}}", increment: true } },
      { id: "end", type: "end", config: { output: "=last.item.id" } },
    ],
    edges: [{ id: "a", source: "pick", target: "end" }],
    triggers: [{ id: "m", type: "manual" }],
  };
  const h = setup([["pick", pick]]);
  const people = [{ id: "a" }, { id: "b" }];
  await h.runtime.start({ signal: "pick", subject: { type: "x", id: "1" }, input: { people }, dryRun: true });
  const counters = await h.store.getCounters(["handoffs:a", "handoffs:b", "dry:handoffs:a", "dry:handoffs:b"]);
  assert.equal((counters["handoffs:a"] ?? 0) + (counters["handoffs:b"] ?? 0), 0, "live counters untouched");
  assert.equal((counters["dry:handoffs:a"] ?? 0) + (counters["dry:handoffs:b"] ?? 0), 1);
});
