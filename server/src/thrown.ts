/**
 * Anything thrown or rejected, in words.
 *
 * Not every failure is an `Error`: a JSON-RPC error read off the wire is a plain
 * `{code, message, data}`, and `String()` of one is "[object Object]", which is
 * what a turn that failed across a server restart used to report.
 */
export function thrownMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const { message } = error as { message?: unknown };
    if (typeof message === "string" && message) return message;
    try {
      return JSON.stringify(error);
    } catch {
      /* a cycle: the plain form below is all there is */
    }
  }
  return String(error);
}
