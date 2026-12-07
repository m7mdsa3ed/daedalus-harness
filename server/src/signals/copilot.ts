/*
 * The builder's copilot (mawared `copilot.ts`, onto harness threads).
 *
 * The builder opens a thread for one signal and registers it here; that
 * thread then gets the `signals` MCP server in copilot mode
 * (`agent-door.ts`): `get_draft` reads the builder's LIVE draft (which it
 * pushes here as it changes, saved or not), and `propose_changes` validates
 * edit ops against it and files a proposal. Nothing here writes the signal:
 * the builder shows each proposal as a card and a person applies it into the
 * editor (through `/api/signals/edits/apply`) and saves. Proposals made in one
 * go stack on a working copy, so the agent can build a graph in steps.
 *
 * In memory on purpose: a proposal is a suggestion about a draft on someone's
 * screen, and a restart that forgets one loses nothing the person kept.
 */
import { randomUUID } from "node:crypto";
import { serverEvents } from "../server-events.js";
import { applyEdits, editOpSchema, type EditOp } from "./edits.js";

/** A proposal refused: not a copilot thread, no draft open, ops that do not parse. (An op that fails to apply throws EditError.) */
export class CopilotError extends Error {}
import { validateDefinition, type ValidationIssue } from "./validate.js";
import type { SignalDefinition } from "./types.js";

export type CopilotDraft = { definition: SignalDefinition; settings: Record<string, unknown> };

export type Proposal = {
  id: string;
  signalId: string;
  sessionId: string;
  summary: string;
  ops: EditOp[];
  changes: string[];
  touched: string[];
  issues: ValidationIssue[];
  status: "pending" | "applied" | "dismissed";
  at: number;
};

const MAX_PROPOSALS = 50;

class CopilotStore {
  /** Copilot thread -> the signal it edits. */
  private sessions = new Map<string, string>();
  private drafts = new Map<string, CopilotDraft>();
  private proposals = new Map<string, Proposal[]>();

  register(sessionId: string, signalId: string): void {
    this.sessions.set(sessionId, signalId);
  }

  signalOf(sessionId: string): string | null {
    return this.sessions.get(sessionId) ?? null;
  }

  setDraft(signalId: string, draft: CopilotDraft): void {
    this.drafts.set(signalId, draft);
  }

  draft(signalId: string): CopilotDraft | null {
    return this.drafts.get(signalId) ?? null;
  }

  list(signalId: string): Proposal[] {
    return this.proposals.get(signalId) ?? [];
  }

  /**
   * The draft with every pending proposal applied in order: what the next
   * proposal starts from. A pending one that no longer applies (the person
   * edited the draft under it) is skipped, not fatal.
   */
  workingCopy(signalId: string): CopilotDraft | null {
    const base = this.draft(signalId);
    if (!base) return null;
    let copy = base;
    for (const p of this.list(signalId)) {
      if (p.status !== "pending") continue;
      try {
        const r = applyEdits(copy.definition, copy.settings, p.ops);
        copy = { definition: r.definition, settings: r.settings };
      } catch {
        /* stale: the card says so when applied */
      }
    }
    return copy;
  }

  propose(sessionId: string, summary: string, rawOps: unknown): Proposal {
    const signalId = this.signalOf(sessionId);
    if (!signalId) throw new CopilotError("this thread is not a signal copilot");
    const parsed = editOpSchema.array().min(1).safeParse(rawOps);
    if (!parsed.success) throw new CopilotError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const copy = this.workingCopy(signalId);
    if (!copy) throw new CopilotError("the builder is not open on this signal; ask the person to open it");
    const result = applyEdits(copy.definition, copy.settings, parsed.data);
    const proposal: Proposal = {
      id: randomUUID(),
      signalId,
      sessionId,
      summary: summary.slice(0, 500),
      ops: parsed.data,
      changes: result.changes,
      touched: result.touched,
      issues: validateDefinition(result.definition),
      status: "pending",
      at: Date.now(),
    };
    const list = [...this.list(signalId), proposal].slice(-MAX_PROPOSALS);
    this.proposals.set(signalId, list);
    serverEvents.invalidate({ key: "signals" });
    return proposal;
  }

  mark(signalId: string, id: string, status: "applied" | "dismissed"): Proposal | null {
    const p = this.list(signalId).find((x) => x.id === id);
    if (!p) return null;
    p.status = status;
    serverEvents.invalidate({ key: "signals" });
    return p;
  }
}

export const copilot = new CopilotStore();
