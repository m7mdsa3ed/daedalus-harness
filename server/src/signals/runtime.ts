/**
 * The signal runtime (mawared docs/workflow-engine.md, mawared docs/workflow-engine-v2-plan.md).
 * Split by area in runtime/: base (shared state, types, helpers), services
 * (step execution), run (the drive), emit (events, controls) and scheduler
 * (the finished SignalRuntime). Import from here.
 *
 * Concurrency model:
 * - A run is advanced only by the holder of its lease. Leases are exclusive and
 *   owned by one *drive* (a token per call), never by the process, so two
 *   deliveries in one process cannot run the same run at once.
 * - Everything that reaches a run (events, cancel, goto, operator wake, a
 *   child ending, a resource grant) is first written to its inbox
 *   (signal_mailbox). The lease holder applies it at a safe point: between
 *   steps and before it parks. Nothing is applied to a stale copy of the run,
 *   and nothing is dropped while the run is busy.
 * - Every write of a run is fenced on the lease: a drive that lost its lease
 *   writes nothing.
 * - A run taken from a wait is saved as "running" with what woke it
 *   (`context.pending`) before its first step, so a run whose process died
 *   mid-step is found by the recovery sweep and replayed from there; side
 *   effects of the replay are deduplicated by the outbox (`once`).
 */
export { SignalRuntime } from "./runtime/scheduler.js";
export { MAIL, entryNode, nextFrom, seededRandom, summarize } from "./runtime/base.js";
export type { EffectCaller, EmitOptions, EmitResult, RuntimeAdapters, StartInput } from "./runtime/base.js";
export type { InstanceContext } from "./types.js";
