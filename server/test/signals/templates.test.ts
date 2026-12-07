import { test } from "node:test";
import assert from "node:assert/strict";
import { SIGNAL_TEMPLATES } from "../../src/signals/templates.js";
import { validateDefinition } from "../../src/signals/validate.js";
import { readDefinition } from "../../src/signals/types.js";

/** Every shipped template installs as a draft that publishes: no validation errors. */
for (const template of SIGNAL_TEMPLATES) {
  test(`template ${template.slug} validates`, () => {
    const definition = readDefinition(template.definition);
    const errors = validateDefinition(definition).filter((i) => i.level === "error");
    assert.deepEqual(errors, []);
  });
}

test("template slugs are unique", () => {
  const slugs = SIGNAL_TEMPLATES.map((t) => t.slug);
  assert.equal(new Set(slugs).size, slugs.length);
});

/** The gallery lists every step in words: each one says what it does. */
for (const template of SIGNAL_TEMPLATES) {
  test(`template ${template.slug} describes every step`, () => {
    const bare = template.definition.nodes.filter((n) => n.type !== "note" && !n.notes?.trim()).map((n) => n.id);
    assert.deepEqual(bare, []);
  });
}
