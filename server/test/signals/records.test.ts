import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime, type RuntimeAdapters } from "../../src/signals/runtime.js";
import type { SignalDefinition, SignalStatus } from "../../src/signals/types.js";
import { unused } from "./helpers/harness.js";

/** knowledge.add, task.create and notify's push: what routine after-actions did, as steps. */

const DEF: SignalDefinition = {
  nodes: [
    { id: "learn", type: "knowledge.add", config: { title: "Brief", content: "=input.report", tags: ["brief"] } },
    { id: "card", type: "task.create", config: { title: "Follow up", description: "=input.report", boardId: "b1", labels: ["signal"] } },
    { id: "tell", type: "notify", config: { level: "info", title: "Brief ready", push: true } },
    { id: "end", type: "end", config: {} },
  ],
  edges: [
    { id: "a", source: "learn", target: "card" },
    { id: "b", source: "card", target: "tell" },
    { id: "c", source: "tell", target: "end" },
  ],
  triggers: [{ id: "m", type: "manual", entry: "learn" }],
};

function setup(definition: SignalDefinition, status: SignalStatus = "active") {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "brief", name: "Morning brief", status, settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition });
  const knowledge: Array<Record<string, unknown>> = [];
  const tasks: Array<Record<string, unknown>> = [];
  const reports: Array<{ key: string; title: string; body?: string | null; data?: unknown }> = [];
  const adapters: RuntimeAdapters = {
    callTool: unused,
    generate: unused,
    classify: unused,
    http: unused,
    capabilities: {
      records: {
        addKnowledge: async (input) => {
          knowledge.push(input);
          return { id: "k1" };
        },
        createTask: async (input) => {
          tasks.push(input);
          return { id: "t1" };
        },
        writeReport: async (input) => {
          reports.push(input);
          return { id: "r1", key: input.key };
        },
      },
    },
  };
  return { store, runtime: new SignalRuntime(store, adapters, () => 1_000_000), knowledge, tasks, reports };
}

test("a live run writes the knowledge entry and the card, and asks for a push", async () => {
  const h = setup(DEF);
  const inst = await h.runtime.start({ signal: "brief", subject: { type: "day", id: "1" }, input: { report: "All green." }, runNow: true });
  const done = (await h.store.getInstance(inst.id))!;
  assert.equal(done.status, "completed");
  assert.deepEqual(h.knowledge, [{ title: "Brief", content: "All green.", tags: ["brief"] }]);
  assert.deepEqual(h.tasks, [{ title: "Follow up", description: "All green.", boardId: "b1", labels: ["signal"] }]);
  assert.equal(h.store.notifications.at(-1)?.push, true);
});

test("a notify step asks for the whole screen only when it is told to", async () => {
  const run = async (config: Record<string, unknown>) => {
    const h = setup({ nodes: [{ id: "tell", type: "notify", config: { title: "Access is back", ...config } }], edges: [], triggers: [{ id: "m", type: "manual", entry: "tell" }] });
    await h.runtime.start({ signal: "brief", subject: { type: "day", id: "1" }, runNow: true });
    return h.store.notifications.at(-1);
  };
  assert.equal((await run({ fullScreen: true }))?.fullScreen, true);
  assert.equal((await run({ level: "error" }))?.fullScreen, undefined);
});

test("a dry run writes neither", async () => {
  const h = setup(DEF, "dry_run");
  const inst = await h.runtime.start({ signal: "brief", subject: { type: "day", id: "1" }, input: { report: "All green." }, runNow: true });
  assert.equal((await h.store.getInstance(inst.id))!.status, "completed");
  assert.deepEqual(h.knowledge, []);
  assert.deepEqual(h.tasks, []);
});

const REPORT_DEF: SignalDefinition = {
  nodes: [
    {
      id: "write",
      type: "report.write",
      config: {
        key: "=('issues-' + input.repo)",
        title: "Open issues: {{input.repo}}",
        body: "Updated.",
        rows: "=input.rows",
        view: 'root = Stack([t])\nt = Table(["#"], @Each(rows, "r", [r.number]), true)',
      },
    },
    { id: "end", type: "end", config: {} },
  ],
  edges: [{ id: "a", source: "write", target: "end" }],
  triggers: [{ id: "m", type: "manual", entry: "write" }],
};

test("report.write upserts the key with the rows and the view, and carries nothing in a dry run", async () => {
  const h = setup(REPORT_DEF);
  const inst = await h.runtime.start({ signal: "brief", subject: { type: "repo", id: "o/r" }, input: { repo: "o/r", rows: [{ number: "7" }] }, runNow: true });
  assert.equal((await h.store.getInstance(inst.id))!.status, "completed");
  assert.equal(h.reports.length, 1);
  assert.equal(h.reports[0].key, "issues-o/r");
  assert.equal(h.reports[0].title, "Open issues: o/r");
  assert.deepEqual((h.reports[0].data as { rows: unknown[] }).rows, [{ number: "7" }]);
  assert.match((h.reports[0].data as { view: string }).view, /Table\(/);

  const dry = setup(REPORT_DEF, "dry_run");
  const dryInst = await dry.runtime.start({ signal: "brief", subject: { type: "repo", id: "o/r" }, input: { repo: "o/r", rows: [] }, runNow: true });
  assert.equal((await dry.store.getInstance(dryInst.id))!.status, "completed");
  assert.deepEqual(dry.reports, []);
});

test("an empty knowledge entry fails the step instead of writing a blank one", async () => {
  const h = setup(DEF);
  const inst = await h.runtime.start({ signal: "brief", subject: { type: "day", id: "1" }, input: { report: "  " }, runNow: true });
  assert.equal((await h.store.getInstance(inst.id))!.status, "failed");
  assert.deepEqual(h.knowledge, []);
});
