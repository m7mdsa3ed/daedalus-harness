/*
 * The builder's prompt-driven helpers and a signal's AI step.
 *
 * Version note and simulation scenario: the route gathers the context (what
 * changed, the steps) and the helper turns it into the first message; both are
 * scoped to the signal, so they cascade with it. The AI step is the engine's
 * `generate`: its system and prompt are the step's own, its schema (when the
 * step declares one) is the answer's, and its conversation is scoped to the
 * run and step, so a run page can open what the step was asked.
 */
import { aiStepModel, signalHelperModel } from "./models.js";
import type { HelperDef } from "./types.js";

export const versionNote: HelperDef<{ text: string }> = {
  id: "version-note",
  label: "version note",
  system:
    "You write the release note for a new version of an automation. Write 1-3 short sentences (max ~300 characters) in plain language saying what changed and why it matters. Name steps by their names. No markdown, no preamble, no quotes.",
  prompt: (i) => i.text,
  model: (ctx) => signalHelperModel(ctx.signalId ?? null),
  maxSteps: 1,
  title: () => "Version note",
};

export const simulationScenario: HelperDef<{ text: string }> = {
  id: "simulation-scenario",
  label: "simulation scenario",
  system: [
    "You write one test scenario for simulating an automation (a graph of steps). The simulator runs it on a fake clock; every outside effect returns dummy data unless overridden per step.",
    'Answer with: name (a few words naming the case), description (one sentence: what the case checks), inputJson (a JSON object the run starts with, read by steps as input.*), overridesJson (a JSON object keyed by step id, each { "results": [...] } returned in order with the last repeating, or { "error": "..." } to fail the step; {} for none).',
    "Override only steps with a simulate kind: tool -> the tool's result, http -> { status, body }, ai -> the step's output object, reply -> the agent's reply text or { text, object }, classify -> answers by question id, event -> the payloads a Wait for event step resumes with (one per wait, in order; when they run out the wait times out), person -> an Ask step's outcome (\"approve\") or { outcome, values }. Pick values that drive the run down a meaningful path, and a case different from the existing ones.",
  ].join("\n"),
  prompt: (i) => i.text,
  /* The input and overrides travel as JSON text: free-form objects are what structured output handles worst across providers. */
  output: {
    type: "object",
    properties: { name: { type: "string" }, description: { type: "string" }, inputJson: { type: "string" }, overridesJson: { type: "string" } },
    required: ["name", "description", "inputJson", "overridesJson"],
    additionalProperties: false,
  },
  model: (ctx) => signalHelperModel(ctx.signalId ?? null),
  maxSteps: 1,
  title: () => "Simulation scenario",
};

/**
 * One value for a simulation (`POST /api/signals/:id/simulate/suggest`): the
 * input a run starts with, the start event's payload, or the answer to the
 * question a driven run stopped at. The route says which and in what shape.
 */
export const simulationAnswer: HelperDef<{ text: string }> = {
  id: "simulation-answer",
  label: "simulation value",
  system: [
    "You supply one value for a simulation of an automation (a graph of steps) that runs on a fake clock: the input a run starts with, the payload of the event that starts it, or the answer to the question the run stopped at (what an outside effect returns, what a waiting step receives, or how a step is run).",
    "Answer with: valueJson (the value as JSON text, in exactly the shape asked for), reason (one sentence: why this value, in terms of the path it sends the run down), error (empty; or, only when the user wants the step to fail and the question allows it, the error message, with valueJson empty).",
    "Pick realistic values that fit what the user wants to try and give every field the following steps read; with nothing said, take the happy path.",
  ].join("\n"),
  prompt: (i) => i.text,
  /* JSON text, as the scenario helper's: free-form values are what structured output handles worst across providers. */
  output: {
    type: "object",
    properties: { valueJson: { type: "string" }, reason: { type: "string" }, error: { type: "string" } },
    required: ["valueJson", "reason", "error"],
    additionalProperties: false,
  },
  model: (ctx) => signalHelperModel(ctx.signalId ?? null),
  maxSteps: 1,
  title: () => "Simulation value",
};

/**
 * The AI step. Its system prompt and answer schema are the step's, not the
 * helper's, so they travel as the conversation's `overrides` and a follow-up
 * on the run page asks the same question.
 */
export const aiStep: HelperDef<{ prompt: string }> = {
  id: "ai-step",
  label: "AI step",
  system: "",
  prompt: (i) => i.prompt,
  model: aiStepModel,
  /* Its default is the completion lane's pair, so a step naming one is not refused. */
  kinds: ["chat", "completion"],
  maxSteps: 1,
  title: (i) => i.prompt.trim().split("\n")[0]!.slice(0, 80),
};
