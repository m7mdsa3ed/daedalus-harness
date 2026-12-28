/* ── Whether a first message is asked about at all ──
 *
 * Read before anything is fetched or called, once per message and shared by
 * every question: a message not worth classifying is not worth it for a
 * persona or for a model.
 */

/** Why a question was not asked, and whether the reader needs to hear it. A
    switch they turned off and a value they picked by hand are their own doing
    and stay quiet; everything else is a classification that did not run and
    the thread says so, because a silent skip is indistinguishable from a
    feature that does not work. */
export interface GateSkip {
  reason: string;
  silent: boolean;
}

/** Why a message is an instruction to the harness and not a request to read,
    whatever is attached to it, or null when it is not one. */
export function commandReason(text: string): string | null {
  const t = text.trim();
  if (t.startsWith("!")) return "it is a shell command";
  if (t.startsWith("/")) return "it is a slash command";
  return null;
}

/** Why a first message is not worth asking about, or null when it is: a shell
    line, a slash command, a message that is only mentions, or one too short to
    say what it is about. Said by name, because three causes in one sentence tell
    the reader none of them. Read on the words alone: a picture the decision
    model is shown says what too few of them do not (`pipeline.ts`). */
export function unworthyReason(text: string): string | null {
  const command = commandReason(text);
  if (command) return command;
  const t = text.trim();
  if (!t.replace(/@\S+/g, "").trim()) return "it is only mentions";
  if (t.length < 12) return "the message is too short";
  return null;
}

export const worthClassifying = (text: string): boolean => unworthyReason(text) === null;

/** The question's own switches and its hand-pick guard: null means ask.

    The global switch is a kill switch — off, no project turns it back on. A
    value the reader picked on this draft is never moved: a client that says
    which picks were made by hand (`handPicked`) is believed, and an older one
    that does not falls back to the comparison it always had — the draft still
    carrying the project's default means nobody picked. */
export function questionGate(args: {
  name: string;
  globalSwitch: boolean | undefined;
  projectSwitch: boolean | undefined;
  handPicked: readonly string[] | undefined;
  draftValue: string | null | undefined;
  projectValue: string | null | undefined;
}): GateSkip | null {
  if (args.globalSwitch === false || args.projectSwitch === false) return { reason: "turned off", silent: true };
  const byHand = args.handPicked
    ? args.handPicked.includes(args.name)
    : (args.draftValue || null) !== (args.projectValue || null);
  return byHand ? { reason: `${args.name} picked by hand`, silent: true } : null;
}

/** The text a first message is classified on: what was typed. The blocks a
    send appends after it — a task's `<tasks>`, a mention's `<context>`, in
    either order — are the composer's expansion of what was typed, so the ahead
    read (which sees the draft) and the send (which sees the expansion) ask about
    the same words. Only a *trailing* block counts, as the client's
    `splitSentContext` reads it. */
export function typedText(text: string): string {
  let rest = text.trimEnd();
  for (;;) {
    const block = /\n\n<(tasks|context)>\n[\s\S]*\n<\/\1>$/.exec(rest);
    if (!block) return rest;
    rest = rest.slice(0, block.index).trimEnd();
  }
}
