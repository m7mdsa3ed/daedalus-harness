import { SignalRuntime, type RuntimeAdapters } from "../../../src/signals/runtime.js";
import type { SignalStore } from "../../../src/signals/store.js";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const unused = () => {
  throw new Error("not used in this test");
};

/**
 * A runtime on `store` whose tool calls are recorded and take `toolMs`
 * (default 40) so steps overlap in concurrency tests.
 */
export function withRuntime<S extends SignalStore>(store: S, opts: { toolMs?: number; clock?: { now: number } } = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const adapters: RuntimeAdapters = {
    async callTool(_server, tool, args) {
      calls.push({ tool, ...args });
      await sleep(opts.toolMs ?? 40);
      return { ok: true };
    },
    generate: unused,
    classify: unused,
    http: unused,
  };
  const clock = opts.clock ?? { now: 1_000_000 };
  const runtime = new SignalRuntime(store, adapters, () => clock.now);
  return { store, runtime, calls, clock, adapters };
}
