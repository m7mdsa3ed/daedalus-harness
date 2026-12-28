/*
 * An AI helper: one kind of conversation the harness has with a model on the
 * user's behalf, without an agent and without a thread. Every helper is a chat
 * (`helper_sessions` / `helper_messages`); what tells them apart is this
 * definition — its system prompt, its tools, whether it starts from a template
 * (`prompt`), whether its answer is an object (`output`), and where its model
 * comes from.
 */
import type { HelperTool } from "../ai.js";
import type { ModelKind } from "../db/schema.js";
import type { Profile } from "../profiles.js";

/** Who a helper conversation belongs to: the scope string and, for a signal, the row that cascades it. */
export type HelperScope = { scope: string; signalId?: string | null };

/** What one conversation asks beyond its helper's definition (an AI step's own system prompt and schema). */
export type HelperOverrides = { system?: string; output?: Record<string, unknown> };

/** Per-turn context a helper reads: what the client sent beside the message. */
export type HelperContext = HelperScope & {
  /** Free-form data the client sends with each turn (the builder's live draft, a form's schema and value). */
  data: Record<string, unknown>;
};

export type HelperTarget = { profile: Profile; model: string };

export type HelperDef<Input = unknown> = {
  id: string;
  /** What it is called in an error the user reads ("the commit message draft timed out"). */
  label: string;
  system: string | ((ctx: HelperContext) => string | Promise<string>);
  /** Tools for this turn; built fresh per turn so they can hold a per-turn working copy. */
  tools?: (ctx: HelperContext) => Record<string, HelperTool> | Promise<Record<string, HelperTool>>;
  /** Prompt-driven: turns a call's input into the first user message, and checks it. */
  prompt?: (input: Input) => string;
  /** Structured: the final answer is an object matching this schema. */
  output?: Record<string, unknown>;
  /** Where the model comes from when the caller names none. */
  model: (ctx: HelperContext) => Promise<HelperTarget>;
  /** `model` is a setting, so it is read again for every message. Absent, a
      conversation keeps the pair it was opened on. */
  modelPerTurn?: boolean;
  /** The model kinds a caller's pick may name; absent is chat only. Checked
      before the call (`assertModelKind`), never substituted. */
  kinds?: readonly ModelKind[];
  maxSteps?: number;
  maxOutputTokens?: number;
  /** A template helper's session title, from its input. */
  title?: (input: Input) => string;
};
