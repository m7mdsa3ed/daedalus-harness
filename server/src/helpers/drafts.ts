/*
 * The harness's house styles, as helpers: rewrite a draft prompt, describe a
 * diff, name a diff, split a diff, describe a task (formerly `enhance.ts`).
 * Each is prompt-driven — the caller's text is the first message — and each
 * is still a conversation, so "shorter" or "mention the migration" continues
 * the one that wrote it. The commit plan answers a structured object.
 */
import { HttpError } from "../http-error.js";
import { explicitOnly } from "./models.js";
import type { HelperDef } from "./types.js";

/** Past this the draft is a document, not a prompt — refuse rather than bill a
    rewrite of something the user pasted wholesale. The ceiling is the *user's*
    typing; a prompt the server gathered itself is capped where it is gathered
    (`git.COMMIT_PROMPT_DIFF_MAX`) and must clear this one. */
const MAX_INPUT_CHARS = 12_000;

/** Headroom over the 60 KB diff cap for the file list and the wrapper. */
const MAX_DIFF_CHARS = 80_000;

const ENHANCE_SYSTEM = `Rewrite this draft into a clear, specific prompt for an AI coding agent. Keep the user's intent exactly — do not add new requirements, do not answer it, do not explain your changes. Prefer concrete verbs, file paths and constraints over vague asks; structure with short sections or bullets when the draft has more than one ask. Return only the rewritten prompt, no preamble.

Preserve verbatim, never reword: @file mentions, /slash commands, code fences, and [pasted text #n] tokens.`;

/** A commit message describes work that has already happened, in a house style, rather than instructing anyone. */
const COMMIT_SYSTEM = `Write a commit message for the changes shown. Follow the conventional-commit style: a subject line of at most 72 characters ("feat: …", "fix: …", "refactor: …"), then a blank line and, only where the change needs it, a short body saying why rather than what.

Describe what the diff actually does — read it, do not invent work that is not there. The file list is a summary of the diff, not a substitute for reading it. Return only the commit message, no preamble and no code fences.

Where the author has already written a message, that is the one to rewrite: keep their intent and their emphasis, correct it only where the diff contradicts it, and do not swap their reading of the change for your own.`;

/** A branch name is handed to `git checkout -b` as typed, hence the hard constraints. */
const BRANCH_SYSTEM = `Name a git branch for the changes shown. Return only the name — no preamble, no quotes, no code fences, nothing else.

Rules: a conventional prefix ("feat/", "fix/", "refactor/", "chore/", "docs/"), then two to four hyphenated lowercase words describing the work. ASCII letters, digits, hyphens and the one slash only. At most 40 characters. Describe what the diff actually does; do not invent work that is not there.`;

/** Markdown, because that is what `tasks.description` stores, and GFM task lists, because the editor draws them as checkboxes. */
const TASK_SYSTEM = `Turn a task's title and rough notes into a clear task description in GitHub-flavoured markdown. Open with one or two sentences on the problem and the goal, then a "## Scope" section of "- [ ]" checklist items, then "## Notes" only when the input has context worth keeping. Keep every fact, link, name and already-ticked "- [x]" item from the input; do not invent requirements, numbers or deadlines. With only a title, write the smallest sensible description and checklist for it. Return only the markdown — no preamble, no code fence around it, and do not repeat the title as a heading.`;

/** The same diff, split; `commitPlan` in `git.ts` refuses a plan that names a file twice or one that is not changed. */
const PLAN_SYSTEM = `Split the changes shown into a sequence of logical commits, each one self-contained concern (a feature, a fix, a refactor, docs, config), ordered so each builds on the ones before it. Assign every listed file to exactly one commit, using the paths exactly as listed; a file cannot be split between commits. Prefer few, meaningful commits over one per file; a change that is one concern is one commit.

Each message follows the conventional-commit style: a subject line of at most 72 characters ("feat: …", "fix: …", "refactor: …"), then, only where the change needs it, a blank line and a short body saying why. Describe what the diff actually does; do not invent work that is not there.`;

const PLAN_SCHEMA = {
  type: "object",
  properties: {
    commits: {
      type: "array",
      items: {
        type: "object",
        properties: { message: { type: "string" }, paths: { type: "array", items: { type: "string" } } },
        required: ["message", "paths"],
        additionalProperties: false,
      },
    },
  },
  required: ["commits"],
  additionalProperties: false,
};

/** The input checks the old `enhancePrompt` made, kept: an empty text or one past the ceiling is a 400. */
function bounded(max: number) {
  return (input: { text: string }) => {
    const text = input.text.trim();
    if (!text) throw new HttpError("nothing to enhance", 400);
    if (text.length > max) throw new HttpError(`prompt is too long to enhance (${text.length} of ${max} characters)`, 400);
    return text;
  };
}

type TextInput = { text: string };

function draftHelper(id: string, label: string, system: string, max: number, extra: Partial<HelperDef<TextInput>> = {}): HelperDef<TextInput> {
  return { id, label, system, prompt: bounded(max), model: explicitOnly, maxSteps: 1, ...extra };
}

export const promptRewrite = draftHelper("prompt-rewrite", "rewrite", ENHANCE_SYSTEM, MAX_INPUT_CHARS, {
  title: (i) => i.text.trim().split("\n")[0]!.slice(0, 80),
});
export const commitMessage = draftHelper("commit-message", "commit message draft", COMMIT_SYSTEM, MAX_DIFF_CHARS, { title: () => "Commit message" });
export const branchName = draftHelper("branch-name", "branch name draft", BRANCH_SYSTEM, MAX_DIFF_CHARS, { title: () => "Branch name" });
export const taskDescription = draftHelper("task-description", "task description draft", TASK_SYSTEM, MAX_INPUT_CHARS, {
  title: (i) => i.text.trim().split("\n")[0]!.slice(0, 80),
});
/* A plan carries a message per commit and every path, so it outgrows the one-message budget on a wide change. */
export const commitPlan = draftHelper("commit-plan", "commit plan", PLAN_SYSTEM, MAX_DIFF_CHARS, {
  output: PLAN_SCHEMA,
  maxOutputTokens: 8_192,
  title: () => "Commit plan",
});
