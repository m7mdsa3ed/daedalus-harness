/** Calls parked on somebody outside the turn (a person's approval, the app's
    answer), each by a key, until they answer, a clock runs out or `signal` ends
    the turn. The last two answer the fallback. */
export class Waits {
  private readonly parked = new Map<string, (value: unknown) => void>();
  private readonly signal: AbortSignal;

  constructor(signal: AbortSignal) {
    this.signal = signal;
  }

  park<T>(key: string, ms: number, fallback: T, settled: (value: T) => void): Promise<T> {
    return new Promise<T>((resolve) => {
      const done = (value: unknown) => {
        if (!this.parked.delete(key)) return;
        clearTimeout(timer);
        this.signal.removeEventListener("abort", onAbort);
        settled(value as T);
        resolve(value as T);
      };
      const onAbort = () => done(fallback);
      const timer = setTimeout(() => done(fallback), ms);
      this.parked.set(key, done);
      this.signal.addEventListener("abort", onAbort, { once: true });
      if (this.signal.aborted) onAbort();
    });
  }

  /** False when nothing waits on that key (answered, timed out, gone). */
  release(key: string, value: unknown): boolean {
    const done = this.parked.get(key);
    if (!done) return false;
    done(value);
    return true;
  }
}

/* How long a call waits for a person before it is declined. Under the engine's
   per-step timeout (`ai.ts` STEP_TIMEOUT_MS), which the wait counts against. */
export const APPROVAL_WAIT_MS = 90_000;
/* The app answers a client tool in milliseconds; this is for a tab gone away. */
export const CLIENT_WAIT_MS = 30_000;
export const NO_CLIENT = { ok: false as const, error: "the app did not answer (closed, or no longer listening)" };
