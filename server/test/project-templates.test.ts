// Self-check for project-templates.ts: the scaffold catalogue, what each
// template writes, the refusals, and a project created from one landing its
// files in the project's own directory.
//
// Runs against a real (temp) database. Run: pnpm test:project-templates
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpError as HttpErrorType } from "../src/http-error.js";

const dir = mkdtempSync(join(tmpdir(), "daedalus-test-project-templates-"));
process.env.DAEDALUS_DATA_DIR = dir;

const {
  PROJECT_TEMPLATES,
  ensureTemplate,
  installTemplate,
  listProjectTemplates,
  renderTemplate,
  resolveTemplate,
  templatePackageName,
} = await import("../src/project-templates.js");
const { createProject, listProjects } = await import("../src/projects.js");
const { HttpError } = await import("../src/http-error.js");
const { db, projectSpaces, projects: projectsTable } = await import("../src/db/index.js");
const { eq } = await import("drizzle-orm");

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push(`${name}\n    ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

/** Resolve a promise that is expected to throw synchronously. */
const throws = (fn: () => unknown): HttpErrorType => {
  try {
    fn();
  } catch (err) {
    return err as HttpErrorType;
  }
  throw new Error("expected a throw");
};

try {
  await test("the catalogue is well-formed: unique ids, servers and clients, real files", () => {
    const ids = PROJECT_TEMPLATES.map((t) => t.id);
    assert.equal(new Set(ids).size, ids.length, "ids are unique");
    assert.deepEqual(
      PROJECT_TEMPLATES.map((t) => t.target).filter((t, i, a) => a.indexOf(t) === i),
      ["server", "client"],
      "both server and client templates exist",
    );
    assert.deepEqual(
      PROJECT_TEMPLATES.filter((t) => t.target === "server").map((t) => t.id),
      ["rust-server", "node-server", "go-server"],
    );
    assert.deepEqual(
      PROJECT_TEMPLATES.filter((t) => t.target === "client").map((t) => t.target),
      ["client", "client"],
    );
    for (const t of PROJECT_TEMPLATES) {
      assert.ok(t.name && t.stack && t.description && t.run, `${t.id} has its copy`);
      assert.ok(t.files.length > 0, `${t.id} writes files`);
      assert.ok(t.files.some((f) => f.path === "README.md"), `${t.id} has a README`);
      assert.ok(t.files.some((f) => f.path === ".gitignore"), `${t.id} ignores build output`);
      for (const f of t.files) {
        assert.ok(!f.path.startsWith("/") && !f.path.includes(".."), `${t.id}: ${f.path} is a relative path`);
      }
      /* The manifest that names the app and the README carry the placeholder;
         the static files do not, which is the point of rendering once. */
      const manifest = ["package.json", "Cargo.toml", "go.mod"].find((p) =>
        t.files.some((f) => f.path === p),
      );
      assert.ok(manifest, `${t.id} has a manifest`);
      assert.ok(
        t.files.find((f) => f.path === manifest)!.content.includes("{{name}}"),
        `${t.id}: its manifest carries the name placeholder`,
      );
      assert.ok(
        t.files.find((f) => f.path === "README.md")!.content.includes("{{name}}"),
        `${t.id}: its README carries the name placeholder`,
      );
    }
  });

  await test("the wire summary leaves files server-side", () => {
    const summary = listProjectTemplates();
    assert.equal(summary.length, PROJECT_TEMPLATES.length);
    for (const row of summary) {
      assert.equal("files" in row, false, `${row.id} summary carries no file text`);
      assert.ok(row.id && row.name && row.stack && row.description && row.run);
    }
    assert.equal(resolveTemplate("node-server")?.id, "node-server");
    assert.equal(resolveTemplate(""), undefined);
    assert.equal(resolveTemplate(null), undefined);
    assert.equal(resolveTemplate("nope"), undefined);
  });

  await test("an unknown template id is a 400 naming the ones that exist", () => {
    const err = throws(() => ensureTemplate("cobol-server"));
    assert.equal(err.status, 400);
    assert.match(err.message, /unknown template "cobol-server"/);
    assert.match(err.message, /rust-server/);
    assert.equal(ensureTemplate("go-server")?.id, "go-server");
    assert.equal(ensureTemplate(undefined), undefined);
  });

  await test("the package name is derived from the directory leaf", () => {
    assert.equal(templatePackageName("/home/me/My $App!"), "my-app");
    assert.equal(templatePackageName("/home/me/api/"), "api");
    assert.equal(templatePackageName("/"), "app");
  });

  await test("renderTemplate fills the name into every file", () => {
    const t = ensureTemplate("go-server")!;
    const files = renderTemplate(t, "/srv/notes-api");
    assert.equal(files.length, t.files.length);
    const mod = files.find((f) => f.path === "go.mod")!;
    assert.match(mod.content, /^module notes-api$/m);
    for (const f of files) assert.ok(!f.content.includes("{{name}}"), `${f.path} has no placeholder left`);
  });

  await test("installTemplate writes the tree and creates missing parents", () => {
    const cwd = join(dir, "scaffold-node");
    const t = ensureTemplate("node-server")!;
    const files = installTemplate(t, cwd);
    assert.equal(files.length, t.files.length);
    for (const f of files) {
      assert.ok(existsSync(join(cwd, f.path)), `${f.path} exists`);
      assert.equal(readFileSync(join(cwd, f.path), "utf8"), f.content);
    }
    assert.ok(existsSync(join(cwd, "src", "server.js")));
    assert.ok(existsSync(join(cwd, "test", "server.test.js")));
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    assert.equal(pkg.name, "scaffold-node");
  });

  await test("a directory that is not empty is refused with a 409, and nothing is written", () => {
    const cwd = join(dir, "occupied");
    mkdirSync(cwd, { recursive: true });
    // A directory with a file in it already has its own answer to "what is this app".
    writeFileSync(join(cwd, "README.md"), "the person's own\n");
    const err = throws(() => installTemplate(ensureTemplate("node-server")!, cwd));
    assert.equal(err.status, 409);
    assert.equal(readdirSync(cwd).join(), "README.md");
    assert.equal(readFileSync(join(cwd, "README.md"), "utf8"), "the person's own\n");
  });

  await test("createProject scaffolds into the project's directory and leaves other projects alone", async () => {
    const cwd = join(dir, "created-go");
    const project = await createProject({ name: "Notes API", cwd, description: null, template: "go-server" });
    assert.equal(project.name, "Notes API");
    assert.ok(existsSync(join(cwd, "go.mod")));
    assert.match(readFileSync(join(cwd, "go.mod"), "utf8"), /^module created-go$/m);
    assert.ok(existsSync(join(cwd, "main.go")));
    assert.ok(existsSync(join(cwd, "main_test.go")));

    // A plain create (no template) leaves the directory empty — the old behaviour.
    const bare = join(dir, "created-bare");
    const plain = await createProject({ name: "Bare", cwd: bare, description: null });
    assert.deepEqual(readdirSync(bare), []);
    assert.ok((await listProjects()).some((p) => p.id === plain.id));
  });

  await test("a failed scaffold leaves no project row behind", async () => {
    const cwd = join(dir, "occupied-created");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "keep.txt"), "kept\n");
    const before = (await listProjects()).length;
    await assert.rejects(
      () => createProject({ name: "No", cwd, description: null, template: "rust-server" }),
      (err: unknown) => err instanceof HttpError && err.status === 409,
    );
    assert.equal((await listProjects()).length, before, "no row was written for the refused create");
    assert.equal(readdirSync(cwd).join(), "keep.txt");
  });
} finally {
  // The rows this test wrote are removed so a later test in this suite is not
  // surprised by them; the scratch database is shared across files.
  await db.delete(projectsTable).where(eq(projectsTable.name, "Notes API"));
  await db.delete(projectsTable).where(eq(projectsTable.name, "Bare"));
  await db.delete(projectSpaces).where(eq(projectSpaces.projectId, ""));
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n✗ ${failures.length} failure(s):\n\n${failures.join("\n\n")}\n`);
  process.exit(1);
}
console.log(`\n✓ ${passed} passed`);
