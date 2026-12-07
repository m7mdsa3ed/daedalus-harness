/*
 * A signal used to carry the (profile, agent) pair its Agent turns spawned on;
 * now each `agent.run` step names its own (else the project's default pair).
 * A definition written under the old shape — a backup made before the move —
 * is read through this: the old pair is written onto every `agent.run` step
 * that names none, so it keeps running on the agent it was made for. An
 * `existing thread` step is left alone; it keeps the thread's own pair.
 */

export type LegacySignalPair = {
  profileId: string;
  agentId: string;
  model?: string;
  effort?: string;
  configChoices?: Record<string, string | boolean>;
};

export function applyLegacyPair(definition: Record<string, unknown>, pair: LegacySignalPair): Record<string, unknown> {
  const nodes = definition.nodes;
  if (!Array.isArray(nodes)) return definition;
  return {
    ...definition,
    nodes: nodes.map((node: unknown) => {
      if (!node || typeof node !== "object") return node;
      const n = node as { type?: unknown; config?: Record<string, unknown> };
      if (n.type !== "agent.run") return node;
      const config = n.config ?? {};
      if (config.thread === "session" || config.agentId || config.profileId) return node;
      const next: Record<string, unknown> = { ...config, agentId: pair.agentId, profileId: pair.profileId };
      if (pair.model && !config.model) next.model = pair.model;
      if (pair.effort && !config.effort) next.effort = pair.effort;
      if (pair.configChoices && Object.keys(pair.configChoices).length && !config.configChoices) next.configChoices = pair.configChoices;
      return { ...n, config: next };
    }),
  };
}
