import { test } from "node:test";
import assert from "node:assert/strict";
import { simulate } from "../../src/signals/simulate.js";
import { validateDefinition } from "../../src/signals/validate.js";
import { checkScript, runScript, SCRIPT_STEP_LIMITS } from "../../src/signals/script.js";
import type { SignalDefinition } from "../../src/signals/types.js";

/** An agent turn with no output schema, then a script that searches its free-form reply, then a switch on what it found. */
const SEARCH = [
  "const text = last.text ?? ''",
  "const fence = text.match(/```json\\s*([\\s\\S]*?)```/)",
  "console.log('searching', text.length)",
  "return {",
  "  prs: [...text.matchAll(/#(\\d+)/g)].map((m) => Number(m[1])),",
  "  failing: /\\b(FAIL|error:)/i.test(text),",
  "  firstError: text.split('\\n').find((l) => l.startsWith('error:')) ?? null,",
  "  data: fence ? JSON.parse(fence[1]) : null,",
  "  at: now,",
  "}",
].join("\n");

const flow = (source: string, onError?: boolean): SignalDefinition => ({
  triggers: [{ id: "manual", type: "manual" }],
  nodes: [
    { id: "review", type: "agent.run", config: { prompt: "Check the open PRs and report", thread: "new" } },
    { id: "scan", type: "script", config: { source } },
    { id: "route", type: "switch", config: { cases: [{ port: "red", when: "last.failing" }] } },
    { id: "red", type: "end", config: { status: "failed" } },
    { id: "green", type: "end", config: {} },
    ...(onError ? [{ id: "bad", type: "end", config: { status: "cancelled" } }] : []),
  ],
  edges: [
    { id: "a", source: "review", sourcePort: "completed", target: "scan" },
    { id: "b", source: "scan", target: "route" },
    { id: "c", source: "route", sourcePort: "red", target: "red" },
    { id: "d", source: "route", sourcePort: "default", target: "green" },
    ...(onError ? [{ id: "e", source: "scan", sourcePort: "error", target: "bad" }] : []),
  ],
});

const run = (definition: SignalDefinition, reply: string) =>
  simulate({ definition, settings: {}, subject: { type: "repo", id: "1" }, startAt: "2026-12-01T10:00:00Z", script: { replies: [{ text: reply, durationSeconds: 60 }] } });

test("a script step searches an agent's free-form reply and the next step routes on it", async () => {
  const reply = [
    "Looked at #12 and #40.",
    "error: the second one fails the e2e suite",
    "```json",
    '{"checked": 2}',
    "```",
  ].join("\n");
  const res = await run(flow(SEARCH), reply);
  assert.equal(res.instance?.currentNode, "red");
  assert.equal(res.instance?.status, "failed");
  assert.deepEqual(res.instance?.context.outputs.scan, {
    prs: [12, 40],
    failing: true,
    firstError: "error: the second one fails the e2e suite",
    data: { checked: 2 },
    // The run's clock: the turn took 60 simulated seconds.
    at: "2026-12-01T10:01:00.000Z",
  });
  const logged = res.timeline.find((e) => e.type === "log.info" && e.nodeId === "scan" && JSON.stringify(e.data).includes("searching"));
  assert.ok(logged, "console.log lines reach the run's timeline");

  const clean = await run(flow(SEARCH), "All green on #7.");
  assert.equal(clean.instance?.status, "completed");
  assert.deepEqual((clean.instance?.context.outputs.scan as { prs: number[] }).prs, [7]);
});

test("a script that fails takes its error port, and fails the run when that port is unwired", async () => {
  const throwing = "const data = JSON.parse(last.text)\nreturn data";
  const routed = await run(flow(throwing, true), "not json");
  assert.equal(routed.instance?.status, "cancelled", "the error port was taken");
  assert.match(String((routed.instance?.context.outputs.scan as { error: string }).error), /SyntaxError.*\(line 1\)/);

  const unwired = await run(flow(throwing), "not json");
  assert.equal(unwired.instance?.status, "failed");
  assert.match(unwired.instance?.error ?? "", /SyntaxError/);
});

test("the runner stops runaway work, refuses large results and keeps the script pure", () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  const started = Date.now();
  const redos = runScript("return /(a+)+$/.test('a'.repeat(40) + '!')", {}, now);
  assert.equal(redos.ok, false);
  assert.match(!redos.ok ? redos.error : "", /ran past its 500 ms limit/);
  assert.ok(Date.now() - started < 2000, "a backtracking regex is stopped by the timeout");

  const big = runScript(`return "x".repeat(${SCRIPT_STEP_LIMITS.outputBytes + 10})`, {}, now);
  assert.match(!big.ok ? big.error : "", /over the 64 KB limit/);

  const promise = runScript("return Promise.resolve(1)", {}, now);
  assert.match(!promise.ok ? promise.error : "", /runs synchronously/);

  const state = { n: 1 };
  const mutated = runScript("state.n = 2; return Date.now()", { state }, now);
  assert.deepEqual(mutated, { ok: true, value: now, logs: [] });
  assert.equal(state.n, 1, "the script changes its copy, never the run's state");

  for (const src of ["return Math.random()", "return eval('1')", "return this.constructor.constructor('return process')()"]) {
    assert.equal(runScript(src, {}, now).ok, false, src);
  }
});

test("publish checks the script compiles, and its {{ }} are not read as expressions", () => {
  const errors = (source: unknown) => validateDefinition(flow(source as string)).filter((i) => i.level === "error").map((i) => i.message);
  assert.deepEqual(errors(SEARCH), []);
  assert.deepEqual(errors("const o = ({ a: { b: 1 } }).a\nreturn `{{ ${o.b} }}`"), [], "template syntax inside code is JavaScript");
  assert.match(errors("return (;").join("\n"), /does not parse: Unexpected token/);
  assert.match(errors("").join("\n"), /"Script" is required/);
  assert.equal(checkScript("return 1"), null);
});
