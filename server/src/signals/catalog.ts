/*
 * What a builder can wire into: other signals, resources, event names and who
 * listens for them, and the drafts a definition runs as subflows. Read by the
 * builder's pickers (`routes/signals.ts`) and the copilot helper
 * (`helpers/signal-copilot.ts`), so both name the same things.
 */
import { eq } from "drizzle-orm";
import { db, signalResources, signals as signalsTable } from "../db/index.js";
import { listEvents } from "./events.js";
import { getNodeType } from "./nodes/registry.js";
import { readDefinition, type SignalDefinition } from "./types.js";

/** The signal slugs a definition's steps run (subflow, for each, parallel). */
export function signalsUsedBy(definition: SignalDefinition): string[] {
  return [...new Set(definition.nodes.flatMap((n) => getNodeType(n.type)?.signalsUsed?.(n.config ?? {}) ?? []))];
}

/**
 * Drafts of the signals a definition runs as subflows, and of the ones those
 * run in turn, so a simulation runs the whole tree. Each slug once, however
 * many steps name it.
 */
export async function subflowDrafts(definition: SignalDefinition) {
  const out: Array<{ slug: string; definition: SignalDefinition; settings: Record<string, unknown> }> = [];
  const seen = new Set<string>();
  const queue = signalsUsedBy(definition);
  while (queue.length > 0) {
    const slug = queue.shift()!;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const [sub] = await db.select().from(signalsTable).where(eq(signalsTable.slug, slug)).limit(1);
    if (!sub) continue;
    const draft = readDefinition(sub.draft);
    out.push({ slug, definition: draft, settings: sub.settings });
    queue.push(...signalsUsedBy(draft));
  }
  return out;
}

/** Names the builder offers in pickers: signals, resources, known events and who listens for them. */
export async function signalCatalog() {
  const rows = await db.select({ id: signalsTable.id, slug: signalsTable.slug, name: signalsTable.name, status: signalsTable.status, activeVersionId: signalsTable.activeVersionId, draft: signalsTable.draft }).from(signalsTable);
  const resources = await db.select({ name: signalResources.name, capacity: signalResources.capacity, description: signalResources.description }).from(signalResources);
  const events = new Map<string, string>(listEvents().map((e) => [e.name, e.description]));
  const listeners: Record<string, Array<{ slug: string; name: string; kind: "trigger" | "wait" | "interrupt"; detail: string | null }>> = {};
  const listen = (event: string, l: (typeof listeners)[string][number]) => {
    if (!event.startsWith("=")) (listeners[event] ??= []).push(l);
  };
  for (const s of rows) {
    const def = readDefinition(s.draft);
    for (const n of def.nodes ?? []) {
      for (const used of getNodeType(n.type)?.eventsUsed?.(n.config ?? {}) ?? []) {
        if (!events.has(used.name)) events.set(used.name, `Used by ${s.slug}`);
        if (used.kind === "wait") listen(used.name, { slug: s.slug, name: s.name, kind: "wait", detail: n.name ?? n.id });
      }
    }
    for (const t of def.triggers ?? []) {
      if (t.type !== "event") continue;
      if (!events.has(t.event)) events.set(t.event, `Triggers ${s.slug}`);
      listen(t.event, { slug: s.slug, name: s.name, kind: "trigger", detail: t.when ?? null });
    }
    for (const i of def.interrupts ?? []) {
      if (!events.has(i.event)) events.set(i.event, `Interrupts ${s.slug}`);
      listen(i.event, { slug: s.slug, name: s.name, kind: "interrupt", detail: i.action === "goto" && i.goto ? `goto ${i.goto}` : i.action });
    }
  }
  return {
    signals: rows.map((s) => ({ id: s.id, slug: s.slug, name: s.name, status: s.status, published: s.activeVersionId !== null })),
    resources,
    events: [...events].map(([name, description]) => ({ name, description })),
    listeners,
  };
}
