import { test } from "node:test";
import assert from "node:assert/strict";
import { localParts } from "../../src/signals/calendar.js";
import { checkScenario, scenarioRun, scenarioSetupSchema, unknownMatchers } from "../../src/signals/scenarios.js";
import { simulate, type SimulationResult } from "../../src/signals/simulate.js";
import { SIGNAL_TEMPLATES, type SignalTemplate } from "../../src/signals/templates.js";
import { SDR_EXPECT } from "../../src/signals/templates-sdr-expect.js";
import { readDefinition } from "../../src/signals/types.js";

/*
 * Every scenario a template ships runs on the simulator to the end its
 * description names. What must come out is the scenario's own `expect`
 * (templates-sdr-expect.ts: the business flow's examples, the cadence tables,
 * the queue's hours, who a lead goes to) and it is read by checkScenario, the
 * same code the Simulate panel's run uses, so a change to a template or to the
 * engine that moves one of them fails here by name.
 *
 * What is left below is a rule rather than an example: the ghosted run's
 * attempts follow a day sequence and never repeat a part of the day, and the
 * exact times they land on are the engine's to pick.
 */

const CAIRO = "Africa/Cairo";
/** "12-02 13:00" in a zone: how the flow's document writes its times. */
function local(iso: string, tz = CAIRO): string {
  const p = localParts(Date.parse(iso), tz);
  return `${p.dateKey.slice(5)} ${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}`;
}

async function play(template: SignalTemplate, name: string): Promise<SimulationResult> {
  const scenario = (template.scenarios ?? []).find((s) => s.name === name);
  assert.ok(scenario, `${template.slug} has no scenario "${name}"`);
  return simulate({
    definition: readDefinition(template.definition),
    settings: template.settings ?? {},
    // Every other template stands in for the workspace's signals: a scenario runs its whole tree.
    subflows: SIGNAL_TEMPLATES.filter((t) => t.slug !== template.slug).map((t) => ({ slug: t.slug, definition: readDefinition(t.definition), settings: t.settings ?? {} })),
    ...scenarioRun(scenario),
  });
}

const calls = (res: SimulationResult, tool: string) => res.toolCalls.filter((c) => c.tool === tool);
const dialled = (res: SimulationResult, tz = CAIRO) => calls(res, "place_call").map((c) => local(c.at, tz));

/** Checks that are rules over a run, not statements about it: a scenario's `expect` cannot say them. */
const RULES: Record<string, (res: SimulationResult) => void> = {
  "sdr-lead-outreach: Asks for a call tomorrow, then goes quiet: Ghosted": (res) => {
    const times = dialled(res);
    assert.equal(times[0], "12-01 12:00");
    const attempts = times.slice(1);
    assert.equal(attempts.length, 10, "ten follow-up attempts, every one rang out");
    assert.equal(attempts[0], "12-02 15:00", "attempt 1 is the agreed time");
    // Day 1 is the day of the agreed time: days 1, 1, 2, 2, 3, 4, 6, 8, 11, 14.
    const day = (t: string) => Number(t.slice(3, 5)) - 1;
    assert.deepEqual(attempts.map(day), [1, 1, 2, 2, 3, 4, 6, 8, 11, 14]);
    const slot = (t: string) => (t.slice(6) < "13:00" ? "late morning" : t.slice(6) < "16:00" ? "early afternoon" : "late afternoon");
    for (let i = 1; i < attempts.length; i++) assert.notEqual(slot(attempts[i]), slot(attempts[i - 1]), `attempt ${i + 1} is in a different slot from attempt ${i}`);
  },
};

const withScenarios = SIGNAL_TEMPLATES.filter((t) => (t.scenarios ?? []).length > 0);

for (const template of withScenarios) {
  for (const scenario of template.scenarios ?? []) {
    const key = `${template.slug}: ${scenario.name}`;
    test(key, async () => {
      assert.ok(scenarioSetupSchema.safeParse(scenario.setup ?? {}).success, "the setup is one the routes accept");
      assert.ok(scenario.description?.trim(), "a scenario says what it shows");
      const expectation = scenario.setup?.expect;
      assert.ok(expectation, "every shipped scenario says what must come out");
      assert.deepEqual(unknownMatchers(expectation), [], "every $ matcher it uses exists");
      const res = await play(template, scenario.name);
      const checks = checkScenario(expectation, res);
      assert.ok(checks.length >= 2, "it says something beyond that the run started");
      const failed = checks.filter((c) => !c.ok).map((c) => `${c.label}: expected ${JSON.stringify(c.expected)}, got ${JSON.stringify(c.actual)}`);
      assert.deepEqual(failed, []);
      RULES[key]?.(res);
    });
  }
}

test("scenario names are unique per template, and every expectation names a scenario that exists", () => {
  const known = new Set<string>();
  for (const template of withScenarios) {
    const names = (template.scenarios ?? []).map((s) => s.name);
    assert.equal(new Set(names).size, names.length, `${template.slug} repeats a scenario name`);
    for (const name of names) known.add(`${template.slug}: ${name}`);
  }
  assert.deepEqual(Object.keys(SDR_EXPECT).filter((key) => !known.has(key)), []);
  assert.deepEqual(Object.keys(RULES).filter((key) => !known.has(key)), []);
});

test("a scenario's step scripts name steps that exist", () => {
  const bySlug = new Map(SIGNAL_TEMPLATES.map((t) => [t.slug, t]));
  for (const template of withScenarios) {
    for (const scenario of template.scenarios ?? []) {
      for (const key of Object.keys(scenario.overrides ?? {})) {
        const [slug, nodeId] = key.includes("/") ? key.split("/") : [template.slug, key];
        const owner = bySlug.get(slug);
        assert.ok(owner?.definition.nodes.some((n) => n.id === nodeId), `${template.slug}: "${scenario.name}" scripts ${key}, which is not a step`);
      }
    }
  }
});

test("every template in the AI SDR pack ships scenarios", () => {
  for (const template of SIGNAL_TEMPLATES.filter((t) => t.category === "sales")) assert.ok((template.scenarios ?? []).length >= 3, `${template.slug} has fewer than three scenarios`);
});
