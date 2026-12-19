import { test } from "node:test";
import assert from "node:assert/strict";
import { simulate } from "../../src/signals/simulate.js";
import { SIGNAL_TEMPLATES } from "../../src/signals/templates.js";
import { SECTIONED_SLUGS, sectionsFor, withSections } from "../../src/signals/templates-sections.js";
import { validateDefinition } from "../../src/signals/validate.js";
import { readDefinition } from "../../src/signals/types.js";

/** The shipped templates use the builder's newer parts: sections to read the larger ones by, and decision tables where a flow is a table. */

const bySlug = new Map(SIGNAL_TEMPLATES.map((t) => [t.slug, t]));

test("every sectioned slug is a template, and every template of seven steps or more is sectioned", () => {
  for (const slug of SECTIONED_SLUGS) assert.ok(bySlug.has(slug), `${slug} is not a template`);
  const big = SIGNAL_TEMPLATES.filter((t) => t.definition.nodes.filter((n) => n.type !== "note").length >= 7).map((t) => t.slug);
  assert.deepEqual(big.filter((slug) => !SECTIONED_SLUGS.includes(slug)), [], "a larger template without sections");
});

test("a sectioned template puts every step in exactly one section, and every section holds a step", () => {
  for (const slug of SECTIONED_SLUGS) {
    const def = bySlug.get(slug)!.definition;
    const found = sectionsFor(slug)!;
    const ids = new Set(def.nodes.map((n) => n.id));
    for (const step of found.of.keys()) assert.ok(ids.has(step), `${slug}: "${step}" is not a step`);
    const unplaced = def.nodes.filter((n) => n.type !== "note" && !n.section).map((n) => n.id);
    assert.deepEqual(unplaced, [], `${slug}: steps in no section`);
    assert.deepEqual(
      def.nodes.filter((n) => n.section && !def.sections?.some((s) => s.id === n.section)).map((n) => n.id),
      [],
      `${slug}: a step names a section the template does not have`,
    );
    for (const s of def.sections ?? []) {
      assert.ok(s.title.trim() && s.description?.trim(), `${slug}: section "${s.id}" has no title or description`);
      assert.ok(def.nodes.some((n) => n.section === s.id), `${slug}: section "${s.id}" is empty`);
    }
    assert.equal(new Set((def.sections ?? []).map((s) => s.id)).size, def.sections?.length, `${slug}: a section id is used twice`);
  }
});

test("a step listed twice would be placed in the later section: the data names each step once", () => {
  for (const slug of SECTIONED_SLUGS) {
    const parts = [...sectionsFor(slug)!.of.keys()];
    assert.equal(new Set(parts).size, parts.length);
  }
  // The raw lists, counted: sectionsFor folds a repeat into one, so count what was written.
  const total = SECTIONED_SLUGS.reduce((n, slug) => n + sectionsFor(slug)!.of.size, 0);
  const steps = SECTIONED_SLUGS.reduce((n, slug) => n + bySlug.get(slug)!.definition.nodes.filter((x) => x.type !== "note").length, 0);
  assert.equal(total, steps, "every step is listed once across the sections");
});

test("a template without sections comes back as it was", () => {
  const small = SIGNAL_TEMPLATES.find((t) => !SECTIONED_SLUGS.includes(t.slug))!;
  assert.equal(withSections(small), small);
  assert.equal(small.definition.sections, undefined);
});

test("every template validates: no errors, and no warning about a section", () => {
  for (const t of SIGNAL_TEMPLATES) {
    const issues = validateDefinition(readDefinition(t.definition));
    assert.deepEqual(issues.filter((i) => i.level === "error").map((i) => `${i.nodeId ?? ""}: ${i.message}`), [], `${t.slug} does not validate`);
    assert.deepEqual(issues.filter((i) => /section/i.test(i.message)), [], `${t.slug} has a section problem`);
  }
});

// ─── The tables ──────────────────────────────────────────────────────────────

test("the templates that read as a table use a decision step, and the steps it replaced are gone", () => {
  const nodes = (slug: string) => bySlug.get(slug)!.definition.nodes;
  assert.equal(nodes("sdr-line-drop").find((n) => n.id === "how")?.type, "decision");
  assert.equal(nodes("sdr-inbound-call").find((n) => n.id === "caller")?.type, "decision");
  assert.equal(nodes("social-daily-post").find((n) => n.id === "which")?.type, "decision");
  for (const id of ["choice", "ownerFree", "booked", "about"]) assert.equal(nodes("sdr-inbound-call").some((n) => n.id === id), false, `sdr-inbound-call still has ${id}`);
  for (const id of ["x-on", "linkedin-on", "facebook-on"]) assert.equal(nodes("social-daily-post").some((n) => n.id === id), false, `social-daily-post still has ${id}`);
});

test("the daily post's table sends each platform to its lane, and a lane that is off to its end", async () => {
  const template = bySlug.get("social-daily-post")!;
  const run = async (platform: string, platforms: Record<string, boolean>) => {
    const res = await simulate({
      definition: readDefinition(template.definition),
      settings: { ...(template.settings ?? {}), platforms },
      subject: { type: "social", id: "1" },
      startAt: "2026-12-01T09:00:00+02:00",
      entry: "day",
      input: platform,
      script: {},
    });
    const step = res.steps.find((s) => s.nodeId === "which" && s.kind === "done");
    return { port: step?.port, row: (step?.output as { rule?: string } | undefined)?.rule, ran: res.steps.filter((s) => s.kind === "done" || s.kind === "end").map((s) => s.nodeId) };
  };
  const on = { x: true, linkedin: true, facebook: true };
  assert.deepEqual((await run("x", on)).port, "x");
  assert.ok((await run("x", on)).ran.includes("x-write"));
  assert.deepEqual((await run("linkedin", on)).port, "linkedin");
  assert.deepEqual((await run("facebook", on)).port, "facebook");
  // Only the lane that fired is looked at: X off does not stop LinkedIn.
  const xOff = { x: false, linkedin: true, facebook: true };
  const off = await run("x", xOff);
  assert.deepEqual([off.port, off.row], ["x_off", "X, off"]);
  assert.ok(off.ran.includes("x-end") && !off.ran.includes("x-write"), "an off lane ends before spending a turn");
  assert.equal((await run("linkedin", xOff)).port, "linkedin");
  assert.deepEqual((await run("facebook", { x: true, linkedin: true, facebook: false })).port, "facebook_off");
  // A manual start names no platform: neither lane, and the default way out.
  const none = await run("", on);
  assert.deepEqual([none.port, none.row, none.ran.includes("unknown")], ["default", null, true]);
  // A platform the table does not know is the same.
  assert.equal((await run("mastodon", on)).port, "default");
});
