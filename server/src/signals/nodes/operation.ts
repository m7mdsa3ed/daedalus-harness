import type { NodeContext, NodeResult } from "./types.js";

/**
 * The async operation pattern (mawared docs/workflow-engine-v2-plan.md, WS5): a step
 * starts something outside the engine (an agent turn, a long MCP job),
 * parks on the completion event keyed by the operation's id, and routes on the
 * result. Every waiting step is built on this, so start-once, timeouts, dry
 * runs and late results behave the same everywhere.
 */
export type Operation<TStart> = {
  /** Event that reports the result, keyed by the operation id. */
  event: string;
  /** Start the operation (runs once per step visit). Return its id, or `{ skip }` to continue without waiting. */
  start(ctx: NodeContext): Promise<TStart>;
  /** The operation id of what start returned, or null when it did not start (skip). */
  idOf(started: TStart): string | null;
  /** Where to go when start declined: port and output. */
  skipped?(ctx: NodeContext, started: TStart): { port: string; output: unknown };
  /** Route the completion event's payload to a port. */
  complete(ctx: NodeContext, payload: unknown): { port: string; output: unknown } | Promise<{ port: string; output: unknown }>;
  /**
   * Minutes before giving up (the step's timeoutMinutes overrides it). null:
   * no clock unless the step names one; the run parks until the result comes.
   */
  timeoutMinutes: number | null;
  /** Port and output when the result never came. */
  timedOut(ctx: NodeContext, id: string | null): { port: string; output: unknown };
  /**
   * In dry runs: the port and output instead of starting (a write the run must
   * not do). Undefined: the operation runs in dry runs too (reads, AI turns
   * whose effects are gated elsewhere).
   */
  dryRun?(ctx: NodeContext): { port: string; output: unknown };
  /**
   * Starting twice is harmless (a replay after a crash may start it again).
   * Default false: a start interrupted before its id was recorded fails the step.
   */
  restartable?: boolean;
};

export async function runOperation<TStart>(ctx: NodeContext, op: Operation<TStart>): Promise<NodeResult> {
  if (ctx.resume?.kind === "event") {
    const done = await op.complete(ctx, ctx.resume.payload ?? null);
    return { kind: "next", port: done.port, output: done.output };
  }
  if (ctx.resume?.kind === "timeout") {
    const id = (ctx.resume.data?.operationId as string | undefined) ?? null;
    const late = op.timedOut(ctx, id);
    return { kind: "next", port: late.port, output: late.output };
  }
  if (ctx.services.dryRun && op.dryRun) {
    const dry = op.dryRun(ctx);
    await ctx.services.log("info", `dry run: skipped ${ctx.node.type}`, dry.output);
    return { kind: "next", port: dry.port, output: dry.output };
  }
  const started = await ctx.services.once(ctx.effectKey(), () => op.start(ctx), { rerunUnknown: op.restartable === true });
  const id = op.idOf(started);
  if (id === null) {
    const skip = op.skipped?.(ctx, started) ?? { port: "skipped", output: started };
    return { kind: "next", port: skip.port, output: skip.output };
  }
  const named = ctx.config.timeoutMinutes;
  const minutes = named === undefined || named === null || named === "" ? op.timeoutMinutes : Number(named);
  return {
    kind: "wait.event",
    event: op.event,
    key: id,
    timeoutAt: minutes !== null && Number.isFinite(minutes) && minutes > 0 ? ctx.services.now() + minutes * 60_000 : null,
    data: { operationId: id },
  };
}
