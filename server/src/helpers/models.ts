/*
 * Where a helper's model comes from when the caller names none. Each is the
 * rule its surface already had before helpers were conversations — moving
 * onto the engine changes nothing about which model answers.
 */
import { eq } from "drizzle-orm";
import { db, signals as signalsTable } from "../db/index.js";
import { resolvedModelId } from "../ai.js";
import { HttpError } from "../http-error.js";
import { getProfile } from "../profiles.js";
import { getProject } from "../projects.js";
import { sideTarget } from "../side-models.js";
import type { HelperTarget } from "./types.js";

/** The builder's helpers: the signal's project default pair when it is callable, else the decision lane's default. */
export async function signalHelperModel(signalId: string | null): Promise<HelperTarget> {
  if (signalId) {
    const [row] = await db.select({ projectId: signalsTable.projectId }).from(signalsTable).where(eq(signalsTable.id, signalId)).limit(1);
    const defaults = row ? (await getProject(row.projectId))?.defaults : undefined;
    const profile = defaults?.profileId ? await getProfile(defaults.profileId) : undefined;
    const model = profile ? resolvedModelId(profile, defaults?.model || undefined) : "";
    if (profile?.baseUrl && model) return { profile, model };
  }
  return sideTarget("decision", {});
}

/** A signal's AI step: the completion lane's default; a step that names its pair passes it as the caller's pick. */
export async function aiStepModel(): Promise<HelperTarget> {
  try {
    return await sideTarget("completion", {});
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    throw new HttpError("an AI step needs a profile and a model (set them on the step)", 409);
  }
}

/** Helpers that are always called with an explicit profile (the composer, the git panel, the form builder). */
export async function explicitOnly(): Promise<HelperTarget> {
  throw new HttpError("this helper needs a profile", 400);
}
