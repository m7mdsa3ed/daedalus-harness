/* ── Does a long command have to be waited for? ──
 *
 * A command that has run for a while (a minute, unless Settings says otherwise) holds its turn: a dev server or a watcher
 * never ends, and a test suite or a build may be worth going on beside. Only a
 * person moves a command to the background (`agent/src/background.ts`), so this
 * never moves one. It asks the install's decision model one `noul` question, and
 * a yes is said to the person, who has the button.
 *
 * The same bargain as the turn's end (`classify/turn-end.ts`): the decision lane
 * and nothing else, and every way it can come to nothing is a verdict with a
 * reason, never a throw. The model reads the command and its description, never
 * its output, which can hold anything.
 */
import type { LongCommand } from "../command-watch.js";
import { decide, type DecisionQuestion } from "../decide.js";
import { HttpError } from "../http-error.js";
import type { Profile } from "../profiles.js";
import { pct } from "./judge.js";
import { decisionLane } from "./pipeline.js";

/** Nobody waits on it, but the command goes on running meanwhile. */
export const LONG_COMMAND_TIMEOUT_MS = 5_000;
/** How sure the model must be. A wrong yes interrupts a person for nothing. */
export const BACKGROUND_MIN = 0.7;
/** The decision model reads this much of a command. */
const COMMAND_CHARS = 2_000;
const LABEL_CHARS = 120;

export const LONG_COMMAND_QUESTION: DecisionQuestion = {
  type: "noul",
  instructions:
    "The command can safely go on in the background while the coding agent that started it does other work. Yes for " +
    "a server, a watcher or a log that is followed, which never end by themselves, and for a long build, test run, " +
    "download or deployment whose result can be read later. No for a command that changes the files, dependencies or " +
    "git state the agent works on next (an install, a migration, a code generator, a formatter, a checkout), and for " +
    "one that only waits or sleeps.",
};

/** What a notice calls the command: its description, else the command itself, on one line. */
export function commandLabel({ command, description }: Pick<LongCommand, "command" | "description">): string {
  const flat = (description || command).replace(/\s+/g, " ").trim();
  return flat.length > LABEL_CHARS ? `${flat.slice(0, LABEL_CHARS - 3)}...` : flat;
}

export interface LongCommandVerdict {
  background: boolean;
  reason: string;
  /** The decision call itself failed: worth a log line, unlike "no lane". */
  failed?: boolean;
}

export interface LongCommandDeps {
  call: typeof decide;
  lane: () => Promise<{ profile: Profile; model: string } | null>;
}

const DEFAULT_DEPS: LongCommandDeps = { call: decide, lane: decisionLane };

/** Whether a command that has run this long can go to the background. Never throws. */
export async function classifyLongCommand(
  { command, description, ranMs }: Omit<LongCommand, "toolCallId">,
  deps: LongCommandDeps = DEFAULT_DEPS,
): Promise<LongCommandVerdict> {
  try {
    const lane = await deps.lane();
    if (!lane) return { background: false, reason: "no decision model is available" };
    const result = await deps.call(lane.profile, {
      model: lane.model,
      state: [
        `A shell command has been running for ${Math.round(ranMs / 1000)} seconds and has not ended.`,
        ...(description ? [`What it is for: ${description.slice(0, COMMAND_CHARS)}`] : []),
        `Command:\n${command.slice(0, COMMAND_CHARS)}`,
      ].join("\n\n"),
      questions: { background: LONG_COMMAND_QUESTION },
      timeoutMs: LONG_COMMAND_TIMEOUT_MS,
    });
    const p = result.answers.background?.probability;
    if (p === undefined) return { background: false, reason: "the model answered with no probability", failed: true };
    return p < BACKGROUND_MIN
      ? { background: false, reason: `${pct(p)} that it can, under the ${pct(BACKGROUND_MIN)} minimum` }
      : { background: true, reason: `${pct(p)} that it can` };
  } catch (err) {
    if (err instanceof HttpError) return { background: false, reason: `the decision model failed (${err.message.slice(0, 120)})`, failed: true };
    console.error("[classify] long-command: unexpected failure", err);
    return { background: false, reason: "classification hit an internal error", failed: true };
  }
}
