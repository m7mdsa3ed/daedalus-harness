/* ── Reading a `choice` distribution as a decision ──
 *
 * A decision model answers a `choice` question with a probability per label
 * that sums to one, so "take the top label" is not a decision: the pick must be
 * a label we offered, clear `minProbability`, and lead the runner-up by
 * `margin` — "is it sure" and "is it sure of *this* one" are different
 * questions, and a near tie is the pick that costs most to get wrong. Every
 * question the pipeline asks (`classify/pipeline.ts`) is read through this one
 * function; only the words differ.
 */

/** One candidate a question offers: the id the decision model answers with,
    and the name the reader's line says. */
export interface ChoiceLabel {
  id: string;
  name: string;
}

/** How sure, and how far ahead of the runner-up, a pick must be. */
export interface DecisionThresholds {
  minProbability: number;
  margin: number;
}

/** What a question calls itself in the reader's line. `escape` is the label
    that means "nothing fits" — a `choice` answer cannot say so otherwise. */
export interface JudgeWords {
  escape: string;
  /** Said when the escape wins, before its share: `no persona fits (none 50%)`. */
  escapeWins: string;
  /** The escape as a runner-up: `next was no persona at 20%`. */
  escapeName: string;
  /** The thing being chosen: `an unknown persona (x)`. */
  noun: string;
}

/** A pick, or the reason there is none. The reason is the reader's — it goes
    into the thread as a line — and never names the decision model: which model
    answered is the lane's setting, not news about this thread. */
export type Verdict =
  | { picked: string; probability: number; model: string; reason: string }
  | { picked: null; reason: string };

export const pct = (p: number) => `${Math.round(p * 100)}%`;

export function judgeChoice(
  choice: Record<string, number> | undefined,
  labels: readonly ChoiceLabel[],
  model: string,
  thresholds: DecisionThresholds,
  words: JudgeWords,
): Verdict {
  const name = (id: string) => (id === words.escape ? words.escapeName : labels.find((l) => l.id === id)?.name ?? id);
  const ranked = Object.entries(choice ?? {}).sort((a, b) => b[1] - a[1]);
  const [top, second] = ranked;
  if (!top) return { picked: null, reason: "the model answered with no scores" };
  if (top[0] === words.escape) return { picked: null, reason: `${words.escapeWins} (${words.escape} ${pct(top[1])})` };
  if (!labels.some((l) => l.id === top[0])) {
    return { picked: null, reason: `the model named an unknown ${words.noun} (${top[0]})` };
  }
  if (top[1] < thresholds.minProbability) {
    return { picked: null, reason: `best match ${name(top[0])} ${pct(top[1])}, under the ${pct(thresholds.minProbability)} minimum` };
  }
  if (second && top[1] - second[1] < thresholds.margin) {
    return {
      picked: null,
      reason: `${name(top[0])} ${pct(top[1])} was too close to ${name(second[0])} ${pct(second[1])} (needs a ${pct(thresholds.margin)} lead)`,
    };
  }
  const next = second ? `; next was ${name(second[0])} at ${pct(second[1])}` : "";
  return { picked: top[0], probability: top[1], model, reason: `${pct(top[1])} match for your first message${next}` };
}
