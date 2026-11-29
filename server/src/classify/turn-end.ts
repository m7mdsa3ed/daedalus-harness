/* ── Did a turn end on a question to the reader? ──
 *
 * A turn that ends is not always a turn that is done: an agent that closes on
 * "Should I also migrate the old rows?" is waiting on the reader as surely as
 * one blocked on a permission, and a lock screen that says "Turn finished" over
 * it tells them there is nothing to do. This asks the install's decision model
 * one `noul` question about the prose the turn closed on
 * (`AcpBridge.closingProse`), and the notifier says "Needs your input" when the
 * answer clears `NEEDS_INPUT_MIN`.
 *
 * The same bargain as the first-message pipeline (`classify/pipeline.ts`): the
 * decision lane and nothing else, never a chat generation, and every way it can
 * come to nothing — no lane, a timeout, a refusal, garbage — is a verdict with a
 * reason, never a throw. Nothing is journaled and no row is written; what it
 * changes is which notification is raised, and the plain one is what an
 * unclassified turn always got.
 */
import { decide, type DecisionQuestion } from "../decide.js";
import { HttpError } from "../http-error.js";
import type { Profile } from "../profiles.js";
import { pct } from "./judge.js";
import { decisionLane } from "./pipeline.js";

/** A notification waits on this, so it is shorter than the ahead read's. */
export const TURN_END_TIMEOUT_MS = 3_000;
/** How sure the model must be. A wrong "Needs your input" holds a banner up
    on a lock screen until it is dismissed, so this errs towards "finished". */
export const NEEDS_INPUT_MIN = 0.7;
/** The notification line is the question, cut from the front: its end is the ask. */
const LINE_CHARS = 160;

export const TURN_END_QUESTION: DecisionQuestion = {
  type: "noul",
  instructions:
    "The assistant's message ends by asking the user a question, or by waiting for the user's decision, choice, " +
    "confirmation or missing information before it can continue. A message that reports finished work, or only " +
    "offers optional next steps, does not.",
};

/** The prose a reader sees: fenced blocks (code, a drawn view, the
    suggestion trailers) say nothing about whether the answer asked them
    anything, and a trailer of follow-up prompts reads as questions. An
    unclosed fence runs to the end, as it does on screen. */
export function readableProse(reply: string): string {
  return reply
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The line a notification shows: the last paragraph, flattened, and cut from
    the front when long, because the question is at its end. */
export function closingLine(prose: string): string {
  const paragraphs = prose.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
  const last = paragraphs[paragraphs.length - 1] ?? "";
  return last.length > LINE_CHARS ? `...${last.slice(-(LINE_CHARS - 3))}` : last;
}

export type TurnEndVerdict =
  | { needsInput: true; probability: number; line: string; reason: string }
  | {
      needsInput: false;
      reason: string;
      /** The decision call itself failed — worth a log line, unlike the
          ordinary "no lane" or "nothing to read". */
      failed?: boolean;
    };

export interface TurnEndDeps {
  call: typeof decide;
  lane: () => Promise<{ profile: Profile; model: string } | null>;
}

const DEFAULT_DEPS: TurnEndDeps = { call: decide, lane: decisionLane };

/** Classify the prose a turn closed on. Never throws. */
export async function classifyTurnEnd(
  reply: string | undefined,
  deps: TurnEndDeps = DEFAULT_DEPS,
): Promise<TurnEndVerdict> {
  const prose = readableProse(reply ?? "");
  if (!prose) return { needsInput: false, reason: "the turn closed on no prose" };
  try {
    const lane = await deps.lane();
    if (!lane) return { needsInput: false, reason: "no decision model is available" };
    const result = await deps.call(lane.profile, {
      model: lane.model,
      state: `Assistant's final message:\n\n${prose}`,
      questions: { needsInput: TURN_END_QUESTION },
      timeoutMs: TURN_END_TIMEOUT_MS,
    });
    const p = result.answers.needsInput?.probability;
    if (p === undefined) return { needsInput: false, reason: "the model answered with no probability", failed: true };
    if (p < NEEDS_INPUT_MIN) {
      return { needsInput: false, reason: `${pct(p)} that it asks, under the ${pct(NEEDS_INPUT_MIN)} minimum` };
    }
    return { needsInput: true, probability: p, line: closingLine(prose), reason: `${pct(p)} that it asks` };
  } catch (err) {
    /* A refusal, a timeout or an unreadable answer is `decide`'s HttpError —
       expected, and the plain notice goes out. A bug of our own is the same
       outcome for the reader, but logged as one. */
    if (err instanceof HttpError) return { needsInput: false, reason: `the decision model failed (${err.message.slice(0, 120)})`, failed: true };
    console.error("[classify] turn-end: unexpected failure", err);
    return { needsInput: false, reason: "classification hit an internal error", failed: true };
  }
}
