import type { StateOp } from "./types.js";

/**
 * Paths into a run's state and the state operations built on them: shared by
 * the set step, NodeDef.assign and anything that keeps a cursor in state.
 */

export const BLOCKED_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function splitPath(path: string): string[] {
  const parts = String(path).replace(/^state\./, "").split(".").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => BLOCKED_KEYS.has(p))) throw new Error(`Invalid state path "${path}"`);
  return parts;
}

export function getPath(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const p of splitPath(path)) {
    if (!cur || typeof cur !== "object") return null;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur ?? null;
}

export function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = splitPath(path);
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    const next = cur[p];
    if (!next || typeof next !== "object" || Array.isArray(next)) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1];
  if (value === undefined) delete cur[last];
  else cur[last] = value;
}

/**
 * Apply state ops in order; each sees the ones before it. `evaluate` resolves
 * an op's value (it is given the state as `state`). Returns each path with its
 * new value (null for a removed one).
 */
export function applyStateOps(state: Record<string, unknown>, ops: StateOp[], evaluate: (value: unknown, extra: Record<string, unknown>) => unknown): Record<string, unknown> {
  if (!Array.isArray(ops)) throw new Error("ops must be a list");
  const changed: Record<string, unknown> = {};
  for (const op of ops) {
    const value = op.value === undefined ? null : evaluate(op.value, { state });
    const current = getPath(state, op.path);
    let next: unknown;
    switch (op.op ?? "set") {
      case "inc":
        next = Number(current ?? 0) + Number(value ?? 1);
        break;
      case "append":
        next = [...(Array.isArray(current) ? current : []), value];
        break;
      case "merge":
        next = { ...((current && typeof current === "object" ? current : {}) as object), ...((value ?? {}) as object) };
        break;
      case "unset":
        next = undefined;
        break;
      case "setIfEmpty":
        next = current === null || current === undefined || current === "" ? value : current;
        break;
      default:
        next = value;
    }
    setPath(state, op.path, next);
    changed[op.path] = next ?? null;
  }
  return changed;
}
