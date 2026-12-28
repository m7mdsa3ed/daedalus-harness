import { like, sql } from "drizzle-orm";
import { agentOptions, db } from "./db/index.js";
import { serverEvents } from "./server-events.js";

/**
 * Who may forget what an agent answered (`agent_options`, written by `probe.ts`).
 *
 * Deleting the rows is half of it. A probe takes seconds, and one that was
 * already running when the profile was saved, the agent upgraded or the cache
 * cleared comes back afterwards with the old answer, which used to be written
 * over the empty place and stand for a day. So every eviction also moves a
 * generation, and a probe files its answer only if the one it started in is
 * still the present one.
 */
const generations = new Map<string, number>();
const bump = (scope: string): void => void generations.set(scope, (generations.get(scope) ?? 0) + 1);

/** Which answer about this pair is the present one, for a probe to compare. */
export const optionsGeneration = (profileId: string, agentId: string, key: string): string =>
  ["all", `profile ${profileId}`, `agent ${agentId}`, `key ${key}`].map((scope) => generations.get(scope) ?? 0).join(".");

/** One pair in one directory is about to be asked afresh: whatever an older probe
    of it still brings back is not to be kept. */
export const supersedeOptions = (key: string): void => bump(`key ${key}`);

/** Forget every answer that was about this profile, this agent, or anything at
    all. Call it after the change that made them wrong is written. */
export async function evictOptions(about: { profileId: string } | { agentId: string } | "all"): Promise<void> {
  if (about === "all") {
    bump("all");
    await db.delete(agentOptions);
  } else if ("profileId" in about) {
    bump(`profile ${about.profileId}`);
    await db.delete(agentOptions).where(sql`starts_with(${agentOptions.key}, ${`${about.profileId}:`})`);
  } else {
    bump(`agent ${about.agentId}`);
    await db.delete(agentOptions).where(like(agentOptions.key, `%:${about.agentId}:%`));
  }
  serverEvents.invalidate({ key: "agentOptions" });
}
