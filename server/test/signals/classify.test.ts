import { test } from "node:test";
import assert from "node:assert/strict";
import { fromDecisionAnswers, parseQuestions, toDecisionQuestions } from "../../src/signals/classify.js";
import { simulate } from "../../src/signals/simulate.js";
import type { SignalDefinition } from "../../src/signals/types.js";

const QUESTIONS = parseQuestions([
  { id: "is_urgent", type: "noul", question: "Urgent?" },
  { id: "department", type: "choice", question: "Team?", options: [{ value: "billing", description: "payments" }, { value: "technical", description: "bugs" }] },
  { id: "churn", type: "score", question: "Cancel?", levels: [{ score: 1, description: "low" }, { score: 2, description: "mid" }, { score: 3, description: "high" }] },
]);

test("documented questions translate to the decision lane's keyed shape", () => {
  assert.deepEqual(toDecisionQuestions(QUESTIONS), {
    is_urgent: { type: "noul", instructions: "Urgent?" },
    department: { type: "choice", instructions: "Team?", criteria: { billing: "payments", technical: "bugs" } },
    churn: { type: "score", instructions: "Cancel?", criteria: ["1: low", "2: mid", "3: high"] },
  });
});

test("the keyed form with instructions is accepted too", () => {
  const [q] = parseQuestions({ is_urgent: { type: "noul", instructions: "Urgent?" } });
  assert.deepEqual(q, { id: "is_urgent", type: "noul", question: "Urgent?", threshold: undefined });
});

test("bad question definitions fail with the question named", () => {
  assert.throws(() => parseQuestions([]), /at least one/);
  assert.throws(() => parseQuestions([{ id: "x", type: "enum", question: "?" }]), /"x" has unknown type/);
  assert.throws(() => parseQuestions([{ id: "x", type: "choice", question: "?", options: [{ value: "a" }] }]), /two options/);
  assert.throws(() => parseQuestions([{ id: "usage", type: "noul", question: "?" }]), /reserved/);
});

test("decision answers map back; a score's index-based value maps onto the levels", () => {
  const out = fromDecisionAnswers(QUESTIONS, {
    is_urgent: { probability: 0.96 },
    department: { choice: { billing: 0.9, technical: 0.1 }, confidence: 0.9 },
    churn: { score: 1.98, confidence: 0.98 },
  });
  assert.deepEqual(out.is_urgent, { type: "noul", value: 0.96, flag: true });
  assert.equal(out.department.type === "choice" && out.department.value, "billing");
  assert.equal(out.churn.type === "score" && out.churn.level, 3);
  assert.equal(out.churn.type === "score" && out.churn.expected, 2.98);
});

test("a missing answer is an error, not a silent default", () => {
  assert.throws(() => fromDecisionAnswers(QUESTIONS, { is_urgent: { probability: 0.1 } }), /no answer for "department"/);
});

test("ai.classify feeds later steps in a signal", async () => {
  const definition: SignalDefinition = {
    nodes: [
      {
        id: "triage",
        type: "ai.classify",
        config: { state: "={ user_message: input.text }", questions: [{ id: "is_urgent", type: "noul", question: "Urgent?", threshold: 0.7 }] },
      },
      { id: "urgent", type: "if", config: { condition: "nodes.triage.is_urgent.flag" } },
      { id: "hot", type: "end", config: {} },
      { id: "cold", type: "end", config: {} },
    ],
    edges: [
      { id: "e1", source: "triage", target: "urgent" },
      { id: "e2", source: "urgent", sourcePort: "true", target: "hot" },
      { id: "e3", source: "urgent", sourcePort: "false", target: "cold" },
    ],
    triggers: [{ id: "manual", type: "manual", entry: "triage" }],
  };
  const run = (score: number) =>
    simulate({ definition, settings: {}, subject: { type: "test", id: "1" }, input: { text: "help" }, startAt: "2026-12-01T10:00:00Z", maxDays: 1, script: { nodes: { triage: { results: [{ is_urgent: score }] } } } });
  const visited = (res: Awaited<ReturnType<typeof run>>) => res.steps.map((s) => s.nodeId);
  assert.ok(visited(await run(0.9)).includes("hot"));
  assert.ok(visited(await run(0.6)).includes("cold"));
});
