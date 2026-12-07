// Self-check for the git watcher (src/signals/git-watch.ts), against a real
// temp git repository and the real fs.watch pipeline:
//   - only the projects `wanted()` names are watched, and reconcile releases them
//   - a commit raises one `git.head_moved` with the new head, the previous one
//     and the checked-out branch
//   - a ref write that moved nothing (same oid) raises nothing
//   - worktree paths written in the window ride along; paths alone open nothing
//
// The platform caveat of the old watcher test still applies: on Linux,
// Node's recursive fs.watch can stop reporting `.git/refs/heads/<branch>` after
// the first lock-and-rename cycle git runs there. Each ref-driven case restarts
// the watcher (`fresh()`) so the event it asserts on is the first one.
// Run: pnpm test:git-trigger
import "../require-temp-data.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const dataDir = process.env.DAEDALUS_DATA_DIR!;
rmSync(dataDir, { recursive: true, force: true });

const repo = join(dataDir, "ws");
mkdirSync(repo, { recursive: true });
const git = async (args: string[], cwd = repo) =>
  (await exec("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd })).stdout.trim();
const head = () => git(["rev-parse", "HEAD"]);

await git(["init", "-b", "main"]);
writeFileSync(join(repo, "README.md"), "hello\n");
await git(["add", "-A"]);
await git(["commit", "-m", "initial"]);

const { db, schema } = await import("../../src/db/index.js");
const { GitWatch } = await import("../../src/signals/git-watch.js");
const { globToRegExp, matchesAnyGlob } = await import("../../src/signals/glob.js");
const { evaluate } = await import("../../src/signals/expr.js");
const { stopWatching } = await import("../../src/workspace-watch.js");
type EngineEvent = import("../../src/signals/types.js").EngineEvent;

await db.insert(schema.projects).values({ id: "w1", name: "ws", cwd: repo, description: null, logoUrl: "" } as never);

let wanted = new Set(["w1"]);
const events: Array<EngineEvent & { at: number }> = [];
const watch = new GitWatch({ wanted: async () => wanted, raise: (e) => events.push({ ...e, at: Date.now() }) });
const fresh = async () => {
  watch.stop();
  await watch.start();
};

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  FAIL ${name}\n    ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  }
}
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (predicate: () => boolean, what: string, ms = 8_000) => {
  for (let i = 0; i < ms / 25 && !predicate(); i++) await settle(25);
  assert.ok(predicate(), `timed out waiting for ${what}`);
};
/** A watcher batch (120ms) plus the 1.5s window plus the HEAD read. */
const QUIET_MS = 2_600;
const payload = (e: EngineEvent) => e.payload as { projectId: string; head: string; previous: string | null; branch: string | null; paths: string[] };

console.log("signals git-watch");

await test("globs: * stays in a segment, ** crosses, **/ matches the root, a trailing / is a directory", () => {
  assert.ok(globToRegExp("*.ts").test("a.ts"));
  assert.ok(!globToRegExp("*.ts").test("src/a.ts"));
  assert.ok(globToRegExp("src/**/*.ts").test("src/a/b.ts"));
  assert.ok(globToRegExp("**/*.ts").test("index.ts"));
  assert.ok(globToRegExp("docs/").test("docs/x/y.md"));
  assert.equal(matchesAnyGlob(["notes.md", "src/a.ts"], ["src/**/*.ts"]), true);
  assert.equal(evaluate('globAny(event.paths, ["src/**/*.ts"])', { event: { paths: ["notes.md"] } }), false);
});

await test("start() watches exactly the wanted projects, idempotently", async () => {
  await watch.start();
  assert.deepEqual(watch.watchedProjects(), ["w1"]);
  await watch.start();
  assert.deepEqual(watch.watchedProjects(), ["w1"], "one handle, not two");
});

await test("a commit raises one git.head_moved with head, previous and branch", async () => {
  const before = await head();
  await git(["commit", "--allow-empty", "-m", "one"]);
  await waitFor(() => events.length === 1, "the event");
  const e = events[0]!;
  assert.equal(e.name, "git.head_moved");
  assert.deepEqual(e.subject, { type: "project", id: "w1" });
  assert.equal(payload(e).head, await head());
  assert.equal(payload(e).previous, before);
  assert.equal(payload(e).branch, "main");
  await settle(QUIET_MS);
  assert.equal(events.length, 1, "one commit, one event");
});

await test("a ref write that moved nothing raises nothing; a real commit does", async () => {
  await fresh();
  const before = events.length;
  await git(["update-ref", "refs/heads/main", "HEAD"]);
  await settle(QUIET_MS);
  assert.equal(events.length, before, "the tree churned, the history did not");
  await fresh();
  await git(["commit", "--allow-empty", "-m", "really new"]);
  await waitFor(() => events.length > before, "the real commit's event");
  assert.equal(payload(events[before]!).head, await head());
});

await test("worktree paths alone open nothing; written with a commit they ride along", async () => {
  const before = events.length;
  writeFileSync(join(repo, "notes.md"), "not a commit\n");
  await settle(QUIET_MS);
  assert.equal(events.length, before, "a path write is not a HEAD move");
  await fresh();
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.ts"), "export {};\n");
  await git(["add", "-A"]);
  await git(["commit", "-m", "code"]);
  await waitFor(() => events.length > before, "the commit's event");
  assert.ok(payload(events[before]!).paths.includes("src/a.ts"), "the written path is in the payload");
});

await test("reconcile releases the handle when no signal wants the project", async () => {
  wanted = new Set();
  await watch.reconcile();
  assert.deepEqual(watch.watchedProjects(), []);
  const before = events.length;
  await git(["commit", "--allow-empty", "-m", "unwatched"]);
  await settle(QUIET_MS);
  assert.equal(events.length, before, "nothing was listening");
  wanted = new Set(["w1"]);
  await watch.reconcile();
  assert.deepEqual(watch.watchedProjects(), ["w1"], "wanted again, watched again");
});

watch.stop();
stopWatching();
console.log(`\n${passed} passed${failures.length ? `, ${failures.length} failed: ${failures.join(", ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
