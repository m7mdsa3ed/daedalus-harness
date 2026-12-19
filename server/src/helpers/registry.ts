/*
 * Every AI helper the harness has. Adding one is a definition file and a row
 * here; the engine, the store, the routes and the client chat are shared.
 */
import { HttpError } from "../http-error.js";
import { branchName, commitMessage, commitPlan, promptRewrite, taskDescription } from "./drafts.js";
import { assistant } from "./assistant.js";
import { formBuilder } from "./form-builder.js";
import { signalCopilot } from "./signal-copilot.js";
import { aiStep, simulationAnswer, simulationScenario, versionNote } from "./signal-drafts.js";
import type { HelperDef } from "./types.js";

const HELPERS: HelperDef<never>[] = [
  signalCopilot,
  formBuilder,
  promptRewrite,
  commitMessage,
  branchName,
  commitPlan,
  taskDescription,
  versionNote,
  simulationScenario,
  simulationAnswer,
  aiStep,
  assistant,
] as HelperDef<never>[];

const byId = new Map(HELPERS.map((h) => [h.id, h]));

export function getHelper(id: string): HelperDef<never> {
  const def = byId.get(id);
  if (!def) throw new HttpError(`unknown helper: ${id}`, 404);
  return def;
}

export function listHelpers(): Array<{ id: string; label: string; templated: boolean; structured: boolean; tools: boolean }> {
  return HELPERS.map((h) => ({ id: h.id, label: h.label, templated: !!h.prompt, structured: !!h.output, tools: !!h.tools }));
}
