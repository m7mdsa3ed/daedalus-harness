/* ── Classifying ahead of the send ──
 *
 * The first message of a thread used to be classified inside
 * `POST /api/sessions`, so every first send waited on the decision model before
 * anything spawned. Here it is asked for while the draft is being written — on a
 * pause in typing (`POST /api/classify`, the client's `lib/classify-ahead.ts`) —
 * and the send *reads* the answer: a settled one costs nothing, one still in
 * flight is given a bounded grace and then stopped, and a miss (the words moved
 * after the last pause, an image attached since, an older client) is classified
 * inline exactly as it always was.
 *
 * **An answer is only ever handed to the send it is about.** Entries are keyed by
 * the draft id *and* a fingerprint of every fact the pipeline read — the typed
 * text, the pair, the project, the draft's model and persona, the hand-picks, the
 * images. A send whose facts differ in any of them gets a fresh read, never a
 * stale pick. Like a prewarm, nothing here creates a row, and a draft that is
 * never sent costs one decision call the TTL forgets.
 */
import { createHash } from "node:crypto";
import type { Classification } from "./pipeline.js";

/** The facts an answer is about. Anything the pipeline reads belongs here. */
export interface AheadFacts {
  profileId: string;
  agentId: string;
  projectId: string;
  draftModel: string;
  draftPersonaId: string | null;
  handPicked?: readonly string[];
  text: string;
  /** Each attached picture by its content, since the model may be shown them. */
  images: readonly string[];
}

export const factsKey = (facts: AheadFacts): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        facts.profileId,
        facts.agentId,
        facts.projectId,
        facts.draftModel,
        facts.draftPersonaId || null,
        facts.handPicked ? [...facts.handPicked].sort() : null,
        facts.text.trim(),
        facts.images,
      ]),
    )
    .digest("hex");

interface Entry {
  key: string;
  controller: AbortController;
  promise: Promise<Classification>;
  settled: Classification | null;
  at: number;
}

export interface AheadCache {
  /** Start classifying for this draft, unless an answer about the same facts is
      already held or in flight. A different ask for the same draft stops the
      old call: only the newest words are worth an answer. */
  ask(id: string, facts: AheadFacts, run: (signal: AbortSignal) => Promise<Classification>): void;
  /** The answer for this send, consumed: the held one when its facts match,
      else `inline()`. A draft is single-use, so the entry goes either way. */
  take(id: string, facts: AheadFacts, inline: () => Promise<Classification>): Promise<Classification>;
  /** The answer held for this draft, without taking it: what the composer's
      suggestion chip reads. Waits up to `waitMs` for one still in flight;
      null when nothing is held, it is about other facts than `key`, or it is
      still not settled. The send still takes it afterwards. */
  peek(id: string, key: string, waitMs: number): Promise<Classification | null>;
  /** Forget a draft's ask — the box was emptied or the draft deleted. */
  drop(id: string): void;
  size(): number;
}

export function createAheadCache(opts: { graceMs: number; ttlMs: number; cap: number; now?: () => number }): AheadCache {
  const now = opts.now ?? Date.now;
  const entries = new Map<string, Entry>();

  const drop = (id: string) => {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    if (!entry.settled) entry.controller.abort();
  };

  const sweep = () => {
    const t = now();
    for (const [id, entry] of entries) if (t - entry.at > opts.ttlMs) drop(id);
    while (entries.size >= opts.cap) {
      const oldest = [...entries.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!oldest) break;
      drop(oldest[0]);
    }
  };

  return {
    ask(id, facts, run) {
      const key = factsKey(facts);
      const held = entries.get(id);
      if (held?.key === key) {
        held.at = now();
        return;
      }
      drop(id);
      sweep();
      const controller = new AbortController();
      const entry: Entry = { key, controller, settled: null, at: now(), promise: Promise.resolve(null as never) };
      entry.promise = run(controller.signal).then((result) => {
        entry.settled = result;
        return result;
      });
      entries.set(id, entry);
    },

    async take(id, facts, inline) {
      const entry = entries.get(id);
      entries.delete(id);
      if (!entry || entry.key !== factsKey(facts)) {
        if (entry && !entry.settled) entry.controller.abort();
        return await inline();
      }
      if (entry.settled) return entry.settled;
      /* Still answering. The send gives it a bounded grace — never longer than
         the inline read it replaced — and then stops the call, which the
         pipeline reports per question as a timeout rather than as silence. */
      let timer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), opts.graceMs);
        timer.unref?.();
      });
      const first = await Promise.race([entry.promise, grace]);
      clearTimeout(timer);
      if (first !== "late") return first;
      entry.controller.abort();
      return await entry.promise;
    },

    async peek(id, key, waitMs) {
      const entry = entries.get(id);
      if (!entry || entry.key !== key) return null;
      if (entry.settled) return entry.settled;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
        timer.unref?.();
      });
      const first = await Promise.race([entry.promise, wait]);
      clearTimeout(timer);
      return first;
    },

    drop,
    size: () => entries.size,
  };
}
