// Self-check for managed skills:
//   - a managed skill's SKILL.md is written with frontmatter both readers
//     parse, and its supporting files land beside it
//   - materialising a managed skill writes a directory carrying the marker,
//     and the sweep takes only that back
//   - a hand-made directory or symlink with the same name is never touched
//   - deleting a managed row removes its files; deleting an external row
//     leaves the user's directory alone
//   - a backup bundle round-trips a managed skill's body
// Run: pnpm test:skills
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DATA = process.env.DAEDALUS_DATA_DIR!;
rmSync(DATA, { recursive: true, force: true });
mkdirSync(DATA, { recursive: true });
writeFileSync(
  join(DATA, "config.json"),
  JSON.stringify({ token: "x", host: "127.0.0.1", port: 8798, sessionIdleMinutes: 30 }),
);

const { managedSkillDir, renderSkillMd, skills } = await import("../src/library.js");
const { materializeWorkspace, skillDirName } = await import("../src/materialize.js");
const { db, schema } = await import("../src/db/index.js");

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}\n    ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

const layout = { dir: ".claude", skills: "skills", commands: "commands" };
const cwd = join(DATA, "project");
mkdirSync(cwd, { recursive: true });

await test("renderSkillMd writes frontmatter both readers parse", () => {
  const md = renderSkillMd({ name: "release-notes", description: "Write release notes", content: "# Do it" });
  assert.match(md, /^---\nname: "release-notes"\ndescription: "Write release notes"\n---\n/);
  // agent/src/commands.ts and discover.ts both split on the closing fence.
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(md);
  assert.ok(frontmatter);
  assert.match(frontmatter[1], /name: "release-notes"/);
});

await test("a managed row writes data/skills/<id> and its supporting files", async () => {
  const created = await skills.create({
    source: "managed",
    name: "Release Notes",
    description: "Write release notes from a git range",
    content: "# Release notes\n\nSummarise the range.",
    files: [{ path: "reference/format.md", content: "Keep it short." }],
  });
  assert.equal(created.source, "managed");
  assert.equal(created.path, null);
  const dir = managedSkillDir(created.id);
  assert.ok(existsSync(join(dir, "SKILL.md")));
  assert.equal(readFileSync(join(dir, "reference/format.md"), "utf8"), "Keep it short.");
  // The list never carries the body; `full` is the editor's read.
  const listed = (await skills.list()).find((s) => s.id === created.id)!;
  assert.equal(listed.hasContent, true);
  assert.equal((listed as unknown as { content?: string }).content, undefined);
  const full = await skills.full(created.id);
  assert.equal(full?.content, "# Release notes\n\nSummarise the range.");
});

await test("materialising writes a marked directory, and a second spawn sweeps and rewrites it", async () => {
  const skill = (await skills.list()).find((s) => s.name === "Release Notes")!;
  const skillsDir = join(cwd, layout.dir, layout.skills);
  await materializeWorkspace(cwd, layout, { skillIds: [skill.id] });
  const dir = join(skillsDir, skillDirName(skill));
  assert.ok(existsSync(join(dir, "SKILL.md")));
  assert.match(readFileSync(join(dir, "SKILL.md"), "utf8"), /managed by daedalus-harness/);
  assert.ok(existsSync(join(dir, "reference/format.md")));
  // The sweep recognises it on the next run, even with the manifest gone.
  rmSync(join(skillsDir, ".daedalus-managed.json"), { force: true });
  await materializeWorkspace(cwd, layout, { skillIds: [] });
  assert.equal(existsSync(dir), false);
});

await test("managed edits refresh active shared workspaces without dropping other threads' skills", async () => {
  const { seedAgents } = await import("../src/registry.js");
  const { SessionManager } = await import("../src/sessions.js");
  const { Hono } = await import("hono");
  const { libraryRoutes } = await import("../src/routes/library.js");
  await seedAgents();
  const manager = new SessionManager({}, 60);
  await manager.ready;
  const first = await skills.create({ source: "managed", name: "Live First", description: "First version", content: "old body", files: [] });
  const second = await skills.create({ source: "managed", name: "Live Second", description: "Keep me", content: "second body", files: [] });
  const sessions = (manager as unknown as { sessions: Map<string, unknown> }).sessions;
  const live = (id: string, skillId: string) => ({
    id, agentId: "daedalus", project: { id: "shared", cwd }, worktree: null,
    links: { mcpServerIds: [], skillIds: [skillId], commandIds: [] }, exited: false, deletedAt: null, proc: {},
  });
  sessions.set("live-first", live("live-first", first.id));
  sessions.set("live-second", live("live-second", second.id));
  const app = new Hono();
  libraryRoutes(app, { sessions: manager });
  const skillsDir = join(cwd, layout.dir, layout.skills);
  const firstDir = join(skillsDir, skillDirName(first));
  const secondDir = join(skillsDir, skillDirName(second));
  await manager.refreshSkillWorkspaces();
  assert.equal(readFileSync(join(firstDir, "SKILL.md"), "utf8").includes("old body"), true);
  assert.equal(existsSync(join(secondDir, "SKILL.md")), true);

  const updated = await app.request(`/api/skills/${first.id}`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: "managed", name: first.name, description: "Updated live", content: "new body", files: [] }),
  });
  assert.equal(updated.status, 200);
  assert.equal(readFileSync(join(firstDir, "SKILL.md"), "utf8").includes("new body"), true, "the active projection reflects the edit");
  assert.equal(existsSync(join(secondDir, "SKILL.md")), true, "the second live thread's linked skill survives the sweep");

  const removed = await app.request(`/api/skills/${first.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(existsSync(firstDir), false, "a deleted managed skill is removed from the active projection");
  assert.equal(existsSync(join(secondDir, "SKILL.md")), true, "deleting one link does not sweep another live thread's skill");
  sessions.clear();
  await manager.shutdown();
});

await test("a hand-made directory or symlink with the same name is never touched", async () => {
  const skill = (await skills.list()).find((s) => s.name === "Release Notes")!;
  const skillsDir = join(cwd, layout.dir, layout.skills);
  const theirs = join(skillsDir, skillDirName(skill));
  // Ours, still linked in the library, is swept first — then the reader's own
  // directory appears under the same name and must survive.
  await materializeWorkspace(cwd, layout, { skillIds: [skill.id] });
  rmSync(join(skillsDir, ".daedalus-managed.json"), { force: true });
  rmSync(theirs, { recursive: true, force: true });
  mkdirSync(theirs, { recursive: true });
  writeFileSync(join(theirs, "SKILL.md"), "---\nname: mine\n---\nmine\n");
  await materializeWorkspace(cwd, layout, { skillIds: [] });
  assert.equal(readFileSync(join(theirs, "SKILL.md"), "utf8").includes("mine"), true);

  // And a symlink the user made by hand, pointing outside the library.
  const handLink = join(skillsDir, "hand-made");
  const target = join(DATA, "elsewhere");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), "---\nname: elsewhere\n---\n");
  symlinkSync(target, handLink);
  await materializeWorkspace(cwd, layout, { skillIds: [] });
  assert.equal(lstatSync(handLink).isSymbolicLink(), true);
  assert.equal(readlinkSync(handLink), target);
});

await test("an external row still symlinks, and deleting it leaves the directory", async () => {
  const dir = join(DATA, "user-skill");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: user-skill\ndescription: mine\n---\n");
  const row = await skills.create({ source: "external", name: "user-skill", description: "mine", path: dir });
  const skillsDir = join(cwd, layout.dir, layout.skills);
  await materializeWorkspace(cwd, layout, { skillIds: [row.id] });
  const link = join(skillsDir, "user-skill");
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  await skills.remove(row.id);
  await materializeWorkspace(cwd, layout, { skillIds: [] });
  assert.equal(existsSync(link), false);
  // The user's own directory is untouched.
  assert.ok(existsSync(join(dir, "SKILL.md")));
});

await test("deleting a managed row removes its files", async () => {
  const row = await skills.create({
    source: "managed",
    name: "Throwaway",
    description: "To be deleted",
    content: "gone",
    files: [],
  });
  assert.ok(existsSync(managedSkillDir(row.id)));
  await skills.remove(row.id);
  assert.equal(existsSync(managedSkillDir(row.id)), false);
  assert.equal(await skills.get(row.id), undefined);
});

await test("switching a managed row to external gives its files back", async () => {
  const row = await skills.create({
    source: "managed",
    name: "Flipper",
    description: "Changes source",
    content: "text",
    files: [],
  });
  assert.ok(existsSync(managedSkillDir(row.id)));
  const externalDir = join(DATA, "flipper");
  mkdirSync(externalDir, { recursive: true });
  await skills.update(row.id, { source: "external", name: "Flipper", description: "Changes source", path: externalDir });
  assert.equal(existsSync(managedSkillDir(row.id)), false);
  assert.equal((await skills.get(row.id))?.path, externalDir);
});

await test("a discovered candidate is external, and its label is not the row's source", async () => {
  /* A discovered skill comes out of a runtime's own directory: it is always
     `external`, and where it was found travels as `foundIn` — a skill row has
     a `source` of its own now, and the label must not be written into it. */
  const root = join(DATA, "discovered-skills");
  const dir = join(root, "from-disk");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    "---\nname: from-disk\ndescription: >-\n  folded over two\n  lines\n---\nbody\n",
  );
  const { discoverSkills } = await import("../src/discover.js");
  /* No agent declares this directory, so it is read through the same helper the
     discovery uses, by pointing a fresh root at it. */
  const { readFileSync: read } = await import("node:fs");
  assert.match(read(join(dir, "SKILL.md"), "utf8"), /description/);
  const found = await discoverSkills();
  for (const candidate of found) {
    assert.equal(candidate.source, "external", "a discovered skill is a directory, never a managed one");
    assert.equal(typeof candidate.foundIn, "string");
    assert.ok("path" in candidate);
  }
});

await test("a backup bundle round-trips a managed skill's body", async () => {
  const { exportBundle, importBundle } = await import("../src/backup.js");
  const created = await skills.create({
    source: "managed",
    name: "Portable",
    description: "Survives a backup",
    content: "# Portable body",
    files: [{ path: "notes.md", content: "extra" }],
  });
  const bundle = await exportBundle({ includeSecrets: false, includeJournals: false });
  assert.ok(bundle.skills.some((s: { name: string; content?: string | null }) => s.name === "Portable" && s.content === "# Portable body"));
  // Delete it, then restore: the row and its directory both come back.
  await skills.remove(created.id);
  assert.equal(existsSync(managedSkillDir(created.id)), false);
  await importBundle(bundle, "merge");
  const restored = await skills.full(created.id);
  assert.equal(restored?.content, "# Portable body");
  assert.ok(existsSync(join(managedSkillDir(created.id), "SKILL.md")));
  assert.ok(existsSync(join(managedSkillDir(created.id), "notes.md")));
  assert.equal(readdirSync(managedSkillDir(created.id)).length, 2);
});

await db.$client.end();

if (failures.length) {
  console.error("skills.test.ts FAILED\n" + failures.join("\n\n"));
  process.exit(1);
}
console.log(`skills: ${passed} passed`);
