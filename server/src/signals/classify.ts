/**
 * The question shape of the `ai.classify` step, and the answers it returns.
 *
 * Questions are written in the step as a list (`[{ id, type, question,
 * options | levels }]`) or keyed (`{ is_urgent: { type, instructions } }`);
 * this parses both, and the service turns them into the decision lane's own
 * shape (`decide.ts`). Ported from mawared's `engine/classify.ts`, minus its
 * HTTP client: the harness speaks every decision wire in one place.
 */

export type ClassifyQuestion =
  | { id: string; type: "noul"; question: string; threshold?: number }
  | { id: string; type: "choice"; question: string; options: Array<{ value: string; description: string }> }
  | { id: string; type: "score"; question: string; levels: Array<{ score: number; description: string }> };

export type ClassifyAnswer =
  | { type: "noul"; value: number; flag: boolean }
  | { type: "choice"; value: string; confidence: number; probabilities: Record<string, number> }
  | { type: "score"; level: number; expected: number; confidence: number; probabilities: Record<string, number>; raw: number };

export type ClassifyUsage = { inputTokens: number; outputTokens: number; cost: number };

export type ClassifyResult = { model: string; answers: Record<string, ClassifyAnswer>; usage: ClassifyUsage };

const RESERVED_IDS = new Set(["model", "usage"]);

function fail(message: string): never {
  throw new Error(`Classification questions: ${message}`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Accepts the documented array (`[{ id, type, question, options|levels }]`) or
 * the keyed object form (`{ is_urgent: { type, instructions } }`).
 */
export function parseQuestions(raw: unknown): ClassifyQuestion[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : isObj(raw)
      ? Object.entries(raw).map(([id, q]) => (isObj(q) ? { id, ...q } : q))
      : fail("expected an array of questions");
  if (list.length === 0) fail("at least one question is required");
  const seen = new Set<string>();
  return list.map((q, i) => {
    if (!isObj(q)) fail(`#${i + 1} is not an object`);
    const id = typeof q.id === "string" ? q.id.trim() : "";
    if (!id) fail(`#${i + 1} needs an id`);
    if (RESERVED_IDS.has(id)) fail(`id "${id}" is reserved`);
    if (seen.has(id)) fail(`duplicate id "${id}"`);
    seen.add(id);
    const text = typeof q.question === "string" ? q.question : typeof q.instructions === "string" ? q.instructions : "";
    if (!text.trim()) fail(`"${id}" needs a question`);
    switch (q.type) {
      case "noul": {
        const threshold = q.threshold == null ? undefined : Number(q.threshold);
        if (threshold !== undefined && !(threshold >= 0 && threshold <= 1)) fail(`"${id}" threshold must be between 0 and 1`);
        return { id, type: "noul", question: text, threshold };
      }
      case "choice": {
        const options = q.options;
        if (!Array.isArray(options) || options.length < 2) fail(`"${id}" needs at least two options`);
        return {
          id,
          type: "choice",
          question: text,
          options: options.map((o, j) => {
            if (!isObj(o) || typeof o.value !== "string" || !o.value) fail(`"${id}" option #${j + 1} needs a value`);
            return { value: o.value, description: typeof o.description === "string" ? o.description : o.value };
          }),
        };
      }
      case "score": {
        const levels = q.levels;
        if (!Array.isArray(levels) || levels.length < 2) fail(`"${id}" needs at least two levels`);
        return {
          id,
          type: "score",
          question: text,
          levels: levels.map((l, j) => {
            if (!isObj(l) || typeof l.score !== "number") fail(`"${id}" level #${j + 1} needs a numeric score`);
            return { score: l.score, description: typeof l.description === "string" ? l.description : String(l.score) };
          }),
        };
      }
      default:
        return fail(`"${id}" has unknown type "${String(q.type)}" (noul, choice or score)`);
    }
  });
}

/** The decision lane's question shape (`decide.ts` `DecisionQuestion`), keyed by id. */
export type DecisionQuestionShape = { type: "noul" | "choice" | "score"; instructions: string; criteria?: string[] | Record<string, string> };

/**
 * The keyed shape every decision wire takes: a choice's criteria are its
 * options with their descriptions (a label with a description scores far
 * better than a bare word), a score's are its level descriptions in order.
 */
export function toDecisionQuestions(questions: ClassifyQuestion[]): Record<string, DecisionQuestionShape> {
  const out: Record<string, DecisionQuestionShape> = {};
  for (const q of questions) {
    if (q.type === "noul") out[q.id] = { type: "noul", instructions: q.question };
    else if (q.type === "choice") out[q.id] = { type: "choice", instructions: q.question, criteria: Object.fromEntries(q.options.map((o) => [o.value, o.description])) };
    else out[q.id] = { type: "score", instructions: q.question, criteria: q.levels.map((l) => `${l.score}: ${l.description}`) };
  }
  return out;
}

/** One answer as `decide()` returns it (`DecisionAnswer`). */
export type DecisionAnswerShape = { probability?: number; choice?: Record<string, number>; score?: number; confidence?: number };

/**
 * Map the decision lane's answers back onto the questions. A score answer's
 * `score` is the expected 0-based level index (System One's convention), so
 * the level is rebuilt from it and the question's levels. A question the
 * provider did not answer is an error, never a silent default.
 */
export function fromDecisionAnswers(questions: ClassifyQuestion[], answers: Record<string, DecisionAnswerShape>): Record<string, ClassifyAnswer> {
  const out: Record<string, ClassifyAnswer> = {};
  for (const q of questions) {
    const a = answers[q.id];
    if (!a) throw new Error(`Classification response has no answer for "${q.id}"`);
    if (q.type === "noul") {
      if (typeof a.probability !== "number") throw new Error(`Classification response: "${q.id}" has no probability`);
      out[q.id] = { type: "noul", value: a.probability, flag: a.probability >= (q.threshold ?? 0.5) };
    } else if (q.type === "choice") {
      const dist = a.choice ?? {};
      const best = Object.entries(dist).sort((x, y) => y[1] - x[1])[0];
      if (!best) throw new Error(`Classification response: "${q.id}" has no choice`);
      out[q.id] = { type: "choice", value: best[0], confidence: a.confidence ?? best[1], probabilities: dist };
    } else {
      if (typeof a.score !== "number") throw new Error(`Classification response: "${q.id}" has no score`);
      const index = Math.max(0, Math.min(q.levels.length - 1, Math.round(a.score)));
      const lo = Math.max(0, Math.min(q.levels.length - 1, Math.floor(a.score)));
      const hi = Math.max(0, Math.min(q.levels.length - 1, Math.ceil(a.score)));
      const frac = a.score - Math.floor(a.score);
      const expected = q.levels[lo].score + (q.levels[hi].score - q.levels[lo].score) * frac;
      out[q.id] = {
        type: "score",
        level: q.levels[index].score,
        expected: Math.round(expected * 100) / 100,
        confidence: a.confidence ?? 0,
        probabilities: {},
        raw: a.score,
      };
    }
  }
  return out;
}
