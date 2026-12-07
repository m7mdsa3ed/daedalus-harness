/**
 * Priorities for shared-resource queues. A priority is a number or an array
 * compared element by element (lexicographic), lower first. Writing
 * `[tier, -score, dueAt]` gives "tier first, then highest score, then oldest".
 */

export function normalizePriority(v: unknown): Array<number | string> {
  const list = Array.isArray(v) ? v : [v];
  return list.map((x) => {
    if (typeof x === "number" && Number.isFinite(x)) return x;
    if (typeof x === "string") {
      const ms = Date.parse(x);
      if (!Number.isNaN(ms) && /\d{4}-\d{2}-\d{2}/.test(x)) return ms;
      const n = Number(x);
      return Number.isFinite(n) && x.trim() !== "" ? n : x;
    }
    if (typeof x === "boolean") return x ? 1 : 0;
    return Number.MAX_SAFE_INTEGER;
  });
}

export function comparePriority(a: unknown, b: unknown): number {
  const pa = normalizePriority(a);
  const pb = normalizePriority(b);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] ?? Number.MAX_SAFE_INTEGER;
    const y = pb[i] ?? Number.MAX_SAFE_INTEGER;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}
