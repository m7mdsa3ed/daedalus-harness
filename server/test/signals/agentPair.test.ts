import { test } from "node:test";
import assert from "node:assert/strict";
import { getNodeType } from "../../src/signals/nodes/registry.js";
import { applyLegacyPair } from "../../src/signals/legacy-pair.js";
import type { NodeDef } from "../../src/signals/types.js";

/** The (profile, agent) pair is an Agent turn step's, not the signal's. */

const validate = (config: Record<string, unknown>) =>
  getNodeType("agent.run")!.validate!({ id: "a", type: "agent.run", config } as NodeDef).map((i) => i.message);

test("an agent.run step may name its pair in the run's own thread", () => {
  assert.deepEqual(validate({ prompt: "x", thread: "run", agentId: "codex", profileId: "p1" }), []);
});

test("an agent.run step names agent and profile together, or neither", () => {
  assert.match(validate({ prompt: "x", agentId: "codex" }).join(), /Agent and Profile together/);
  assert.deepEqual(validate({ prompt: "x" }), []);
});

test("an existing thread keeps its own pair", () => {
  assert.match(validate({ prompt: "x", thread: "session", sessionId: "s", agentId: "codex", profileId: "p1" }).join(), /keeps its own agent and profile/);
  assert.match(validate({ prompt: "x", thread: "session", sessionId: "s", model: "m" }).join(), /model do not apply/);
});

test("the builder is told which fields only apply outside an existing thread", () => {
  const fields = getNodeType("agent.run")!.fields;
  const when = (key: string) => fields.find((f) => f.key === key)?.when;
  for (const key of ["agentId", "profileId", "model", "effort", "modeId", "personaId", "configChoices", "worktree"]) {
    assert.deepEqual(when(key), { key: "thread", notIn: ["session"] }, key);
  }
  assert.deepEqual(when("sessionId"), { key: "thread", in: ["session"] });
});

test("a legacy signal pair lands on every agent.run step that names none", () => {
  const def = {
    nodes: [
      { id: "a", type: "agent.run", config: { prompt: "x" } },
      { id: "b", type: "agent.run", config: { prompt: "y", agentId: "codex", profileId: "p2" } },
      { id: "c", type: "agent.run", config: { prompt: "z", thread: "session" } },
      { id: "d", type: "notify", config: {} },
    ],
  };
  const out = applyLegacyPair(def, { profileId: "p1", agentId: "daedalus", model: "m", effort: "", configChoices: {} }) as { nodes: Array<{ config: Record<string, unknown> }> };
  assert.deepEqual(out.nodes[0]!.config, { prompt: "x", agentId: "daedalus", profileId: "p1", model: "m" });
  assert.equal(out.nodes[1]!.config.agentId, "codex");
  assert.equal(out.nodes[2]!.config.agentId, undefined);
  assert.deepEqual(out.nodes[3]!.config, {});
});
