/* ── Which persona answers a new thread's first message ──
 *
 * One of the pipeline's questions (`classify/pipeline.ts`). The label set is
 * the persona library itself — `criteria` is `name — description` and nothing
 * else, so adding a persona teaches the classifier with no taxonomy kept
 * anywhere else (`persona-seeds.ts` writes each description as that
 * criterion).
 */
import type { DecisionQuestion } from "../decide.js";
import type { ChoiceLabel, JudgeWords } from "./judge.js";

export interface PersonaChoice {
  id: string;
  name: string;
  description: string;
}

/** A `choice` answer sums to one, so it cannot say "nothing fits" — with
    personas as the only labels, a single candidate would score 1.0 on every
    message. The escape is a label. */
export const NONE_LABEL = "none";

export const PERSONA_WORDS: JudgeWords = {
  escape: NONE_LABEL,
  escapeWins: "no persona fits",
  escapeName: "no persona",
  noun: "persona",
};

export const personaLabels = (personas: readonly PersonaChoice[]): ChoiceLabel[] =>
  personas.filter((p) => p.id !== NONE_LABEL).map((p) => ({ id: p.id, name: p.name }));

/** The question. A persona that happens to be called `none` cannot shadow the escape. */
export function personaQuestion(personas: readonly PersonaChoice[]): DecisionQuestion {
  const criteria: Record<string, string> = { [NONE_LABEL]: "A general request, or no persona clearly fits" };
  for (const p of personas) {
    if (p.id === NONE_LABEL) continue;
    criteria[p.id] = p.description ? `${p.name} — ${p.description}` : p.name;
  }
  return {
    type: "choice",
    instructions: "Which of these personas should answer this message? Pick none when it is general or none clearly fits.",
    criteria,
  };
}
