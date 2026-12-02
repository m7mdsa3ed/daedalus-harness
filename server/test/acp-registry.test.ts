// Self-check for the ACP Agent Registry mapping (src/acp-registry.ts): an
// entry becomes an agent row whose install line is safe to hand a shell, and
// a binary install line really downloads, verifies and unpacks.
// Pure checks first; the last block runs a real install line against a local
// archive (no network). Run: pnpm test:acp-registry
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { exec as execCb, execSync } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

/* Async: the archive is served from this process, and a blocking exec would
   starve the server curl is waiting on. */
const run = (line: string) => promisify(execCb)(line, { shell: "/bin/sh" });

const { platformTarget, sh, splitPackage, pickBin, binaryInstallLine } = await import("../src/acp-registry.js");

/* ── platform keys ── */
assert.equal(platformTarget("linux", "x64"), "linux-x86_64");
assert.equal(platformTarget("darwin", "arm64"), "darwin-aarch64");
assert.equal(platformTarget("win32", "x64"), "windows-x86_64");
assert.equal(platformTarget("freebsd", "x64"), null);

/* ── quoting leaves nothing to interpret ── */
assert.equal(sh("plain"), "'plain'");
assert.equal(execSync(`printf %s ${sh("a'b $(echo pwned) `x`")}`, { encoding: "utf8" }), "a'b $(echo pwned) `x`");

/* ── npm package specs ── */
assert.deepEqual(splitPackage("@google/gemini-cli@0.71.1"), { name: "@google/gemini-cli", spec: "0.71.1" });
assert.deepEqual(splitPackage("cline"), { name: "cline", spec: null });
assert.deepEqual(splitPackage("@scope/pkg"), { name: "@scope/pkg", spec: null });

/* ── which executable a package installs ── */
assert.equal(pickBin("@google/gemini-cli", { gemini: "x" }), "gemini");
assert.equal(pickBin("@zed-industries/codex-acp", { "codex-acp": "x" }), "codex-acp");
assert.equal(pickBin("tool", { tool: "a", "tool-acp": "b" }), "tool");
assert.equal(pickBin("multi", { other: "a", "multi-acp-server": "b" }), "multi-acp-server");
assert.equal(pickBin("@s/single", "bin.js"), "single");
assert.equal(pickBin("none", undefined), null);

/* ── a binary install line, run for real against a local archive ── */
const root = join(tmpdir(), `acp-registry-test-${process.pid}`);
const src = join(root, "src");
mkdirSync(join(src, "bin"), { recursive: true });
writeFileSync(join(src, "bin", "agent"), "#!/bin/sh\necho hello-acp\n");
execSync(`tar -czf ${sh(join(root, "agent.tar.gz"))} -C ${sh(src)} bin`);
const bytes = readFileSync(join(root, "agent.tar.gz"));
const sha = createHash("sha256").update(bytes).digest("hex");

const server = createServer((_, res) => res.end(bytes));
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;
/* The module only emits https URLs from the registry; curl reads http here
   because the line itself does not care — that check lives in the mapping. */
const url = `http://127.0.0.1:${port}/agent-linux-x64.tar.gz`;

try {
  const dir = join(root, "install", "my-agent");
  await run(binaryInstallLine(dir, { archive: url, cmd: "./bin/agent", sha256: sha }, "linux"));
  assert.equal(execSync(join(dir, "bin", "agent"), { encoding: "utf8" }).trim(), "hello-acp");
  assert.ok(!existsSync(join(dir, ".download")), "the archive is removed after unpacking");

  /* Re-running is the update: it starts clean and lands the same file. */
  await run(binaryInstallLine(dir, { archive: url, cmd: "./bin/agent", sha256: sha }, "linux"));
  assert.equal(execSync(join(dir, "bin", "agent"), { encoding: "utf8" }).trim(), "hello-acp");

  /* A wrong checksum fails the line and leaves no executable behind. */
  const bad = join(root, "install", "bad");
  await assert.rejects(run(binaryInstallLine(bad, { archive: url, cmd: "./bin/agent", sha256: "0".repeat(64) }, "linux")));
  assert.ok(!existsSync(join(bad, "bin", "agent")));

  /* A bare executable (no archive extension) is moved into place as cmd. */
  const plain = join(root, "install", "plain");
  const plainServer = createServer((_, res) => res.end("#!/bin/sh\necho plain-acp\n"));
  await new Promise<void>((r) => plainServer.listen(0, "127.0.0.1", r));
  const plainPort = (plainServer.address() as { port: number }).port;
  await run(binaryInstallLine(plain, { archive: `http://127.0.0.1:${plainPort}/download?file=agent-linux`, cmd: "./agent" }, "linux"));
  assert.equal(execSync(join(plain, "agent"), { encoding: "utf8" }).trim(), "plain-acp");
  plainServer.close();
} finally {
  server.close();
  execSync(`rm -rf ${sh(root)}`);
}

console.log("acp-registry: ok");
