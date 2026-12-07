import type { SignalDefinition } from "./types.js";
import { getNodeType } from "./nodes/registry.js";

/**
 * Where a definition (and its settings) runs another signal by slug: subflow
 * nodes (`config.signal`) and call-tool actions (`{ type: "signal", signal }`),
 * which templates keep in settings (e.g. settings.callTools) or inline in node config.
 * Expression values ("=...") cannot be resolved statically and are ignored.
 */
export function signalSlugsUsed(definition: SignalDefinition | null | undefined, settings?: Record<string, unknown> | null): Set<string> {
  const slugs = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v && !v.startsWith("=")) slugs.add(v);
  };
  for (const n of definition?.nodes ?? []) {
    for (const slug of getNodeType(n.type)?.signalsUsed?.(n.config ?? {}) ?? []) add(slug);
  }
  const walk = (value: unknown, depth: number) => {
    if (depth > 12 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const v of value) walk(v, depth + 1);
      return;
    }
    const obj = value as Record<string, unknown>;
    if (obj.type === "signal") add(obj.signal);
    for (const v of Object.values(obj)) walk(v, depth + 1);
  };
  walk(definition?.nodes ?? [], 0);
  walk(settings ?? {}, 0);
  return slugs;
}
