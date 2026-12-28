// Performance tests on a connected device (src/perf-tests.ts): only a device that
// opted in is listed, a run reaches that one socket, and it ends exactly once.
// Run: pnpm test:perf-tests
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Hono } from "hono";
import { WebSocket } from "ws";
import { HttpError } from "../src/http-error.js";
import { PerfTests, type PerfRun } from "../src/perf-tests.js";
import type { ServerEvent } from "../src/protocol.js";
import { perfRoutes } from "../src/routes/perf.js";

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  frames: ServerEvent[] = [];
  send(line: string): void {
    this.frames.push(JSON.parse(line) as ServerEvent);
  }
  close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
}

const perf = new PerfTests();
const app = new Hono();
app.onError((err, c) => c.json({ error: err.message }, err instanceof HttpError ? (err.status as 404) : 500));
perfRoutes(app, { perf });
const connect = (query: string) => {
  const ws = new FakeSocket();
  perf.attach(ws as unknown as WebSocket, new URLSearchParams(query), "test-agent");
  return ws;
};
const post = (path: string, body: unknown) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const start = (deviceId: string, tests?: string[]) => post("/api/perf/runs", { deviceId, tests });
const spread = { p50: 8, p95: 9, p99: 20, max: 40 };
const report = {
  status: "done",
  screenHz: 120,
  settings: { blur: true },
  tests: [{ test: "scroll", phases: [{ name: "fast up", seconds: 3, frames: 350, missed: 4, missedPct: 1.1, drawn: 340, interval: spread, draw: spread, present: spread, worst: [{ atMs: 12, interval: 40, draw: 30, present: 2 }] }] }],
};

// Opting in is the device's, and an ordinary subscriber is not one.
connect("browserHost=1");
connect("device=quiet");
const phone = connect("perf=1&device=phone&name=Android%20app&build=release&version=0.1.1");
const desk = connect("perf=1&device=desk&name=Desktop");
const listed = (await (await app.request("/api/perf/devices")).json()) as { devices: { id: string; name: string; build: string; busy: boolean }[] };
assert.deepEqual(listed.devices.map((d) => [d.id, d.name, d.build, d.busy]), [["phone", "Android app", "release", false], ["desk", "Desktop", "unknown", false]]);

// A run goes to the one device that was asked.
assert.equal((await start("nobody")).status, 404);
assert.equal((await start("phone", ["format-disk"])).status, 400);
const started = await start("phone", ["scroll", "scroll"]);
assert.equal(started.status, 201);
const run = (await started.json()) as PerfRun;
assert.deepEqual(phone.frames, [{ ev: "perf_run", runId: run.id, tests: ["scroll"] }]);
assert.equal(desk.frames.length, 0);
assert.equal((await start("phone")).status, 409, "one at a time");

// A reader waiting on it hears the end, and it ends once.
const waiting = app.request(`/api/perf/runs/${run.id}?wait=30`);
assert.equal((await post(`/api/perf/runs/${run.id}/report`, { status: "done", tests: [{ test: "scroll", phases: [{}] }] })).status, 400);
assert.equal((await post(`/api/perf/runs/${run.id}/report`, report)).status, 200);
const read = (await (await waiting).json()) as PerfRun;
assert.equal(read.status, "done");
assert.deepEqual(read.report, report);
assert.equal((await post(`/api/perf/runs/${run.id}/report`, report)).status, 409);
assert.equal((await app.request("/api/perf/runs/none")).status, 404);

// Every test, when none is named.
await start("desk");
assert.deepEqual(desk.frames.map((f) => (f.ev === "perf_run" ? f.tests : f.ev)), [["scroll", "stream", "panels", "switch", "type", "split"]]);

// A device that says nothing does not hold its run open.
const silent = connect("perf=1&device=silent");
const lost = perf.start("silent", ["type"], 20);
assert.equal((await perf.read(lost.id, 5_000)).status, "failed");

// An old socket closing after its device came back does not take the new one off.
const again = connect("perf=1&device=silent");
silent.close();
assert.ok(perf.listDevices().some((d) => d.id === "silent"));
again.close();
assert.ok(!perf.listDevices().some((d) => d.id === "silent"));

console.log("perf-tests: ok");
process.exit(0);
