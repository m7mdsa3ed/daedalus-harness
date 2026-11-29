/* ── Which model answers a new thread's first message ──
 *
 * One of the pipeline's questions (`classify/pipeline.ts`). The labels are the
 * thread's own profile's chat models marked `routable`, never another
 * profile's: a model id means something only inside the catalogue that holds
 * it, and a pick across profiles would be a provider change nobody asked for.
 *
 * Two kinds of filter, kept apart on purpose. What a model *cannot* do is
 * decided here, deterministically, before anything is asked — an image the
 * model cannot read, a message longer than half its window. What a model is
 * *for* is the decision model's, read from `routeCriteria`. A capability is
 * never a criterion: every candidate claims to be good, and the classifier
 * ties.
 */
import type { ModelDef } from "../db/index.js";
import type { DecisionQuestion } from "../decide.js";
import type { Profile } from "../profiles.js";
import type { ChoiceLabel, JudgeWords } from "./judge.js";

/** "The model the draft already has is fine": the escape a `choice` answer
    needs, for the same reason persona has `none`. */
export const KEEP_LABEL = "keep";

export const MODEL_WORDS: JudgeWords = {
  escape: KEEP_LABEL,
  escapeWins: "the current model fits",
  escapeName: "the current model",
  noun: "model",
};

/** What the message needs from a model, read off the message itself. */
export interface MessageNeeds {
  /** Characters of text — a token estimate at four per token. */
  chars: number;
  /** An image is attached. */
  image: boolean;
}

const nameOf = (m: ModelDef) => m.label || m.id;

/** Every chat model on the profile someone marked routable. */
export const routableModels = (profile: Pick<Profile, "models">): ModelDef[] =>
  profile.models.filter((m) => (m.kind ?? "chat") === "chat" && m.routable === true);

/** Why a model cannot take this message, or null when it can. A model that
    says nothing about a limit is not assumed to have one. */
export function cannotTake(model: ModelDef, needs: MessageNeeds): string | null {
  if (needs.image && model.modalities && !model.modalities.includes("image")) return "reads no images";
  if (model.contextWindow && needs.chars / 4 > model.contextWindow / 2) return "too small a window";
  return null;
}

/** The candidates a message may be routed to, or the reason there are none.
    `current` is the model the draft would spawn on — its own pick, else the
    profile's default — and is a candidate only through `keep`. */
export function modelCandidates(
  profile: Pick<Profile, "models">,
  current: string,
  needs: MessageNeeds,
): { labels: ChoiceLabel[]; models: ModelDef[] } | { none: string } {
  const routable = routableModels(profile);
  if (routable.length === 0) return { none: "this profile has no routable models" };
  const others = routable.filter((m) => m.id !== current && m.id !== KEEP_LABEL);
  const able = others.filter((m) => cannotTake(m, needs) === null);
  if (others.length === 0) return { none: "there is no other routable model to choose from" };
  if (able.length === 0) return { none: "no other routable model can take this message" };
  return { labels: able.map((m) => ({ id: m.id, name: nameOf(m) })), models: able };
}

/** The question. Each label reads `name - criteria`; a model with no
    criteria written falls back to its description, then its name alone. */
export function modelQuestion(models: readonly ModelDef[], currentName: string): DecisionQuestion {
  const criteria: Record<string, string> = {
    [KEEP_LABEL]: `Keep ${currentName}: a general request, or no other model clearly fits`,
  };
  for (const m of models) {
    if (m.id === KEEP_LABEL) continue;
    const said = (m.routeCriteria ?? "").trim() || (m.description ?? "").trim();
    criteria[m.id] = said ? `${nameOf(m)} - ${said}` : nameOf(m);
  }
  return {
    type: "choice",
    instructions: "Which of these models should answer this message? Pick keep when the current model is fine or none clearly fits.",
    criteria,
  };
}
