/**
 * The two `daedalus` commands beside each other: the same arguments, the same
 * provider, and the same stdout, exit code and stored conversation.
 *
 *   node tests/parity/cli.mjs
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNTIMES } from "./client.mjs";
import { startProvider } from "./provider.mjs";

const COMMANDS = {
  ts: { command: RUNTIMES.ts.command, args: [RUNTIMES.ts.args[0].replace("index.ts", "cli.ts")] },
  rust: { command: RUNTIMES.rust.command, args: [] },
};
const tool = (command) => ({ calls: [{ id: "c1", name: "bash", input: { command } }] });

const CASES = [
  { name: "a prompt in the arguments", args: ["say", "hi"], script: [{ thinking: "hm ", text: "hello there\nyou" }] },
  { name: "a prompt on stdin", stdin: "say hi\n", script: [{ text: "hello" }] },
  { name: "tools with --yes", args: ["-y", "go"], script: [{ text: "Running. ", ...tool("echo hi > made.txt; cat made.txt") }, { text: "done" }] },
  { name: "no terminal to ask on", args: ["go"], script: [tool("touch no.txt"), { text: "refused" }] },
  { name: "a model and an effort", args: ["-m", "other", "--effort", "high", "go"], script: [{ text: "ok" }] },
  { name: "a dead key", args: ["go"], script: [{ status: 401, body: { error: { message: "bad key" } } }] },
  { name: "continue", args: [["one"], ["-c", "two"], ["--sessions"]], script: [{ text: "first" }, { text: "second" }] },
  { name: "nothing to continue", args: ["-c", "two"] },
  { name: "stopped by ctrl-c", args: ["-y", "go"], script: [tool("sleep 20")], interrupt: true },
  { name: "models", args: ["--models"] },
  { name: "version", args: ["-v"] },
  { name: "an unknown option", args: ["--nope"] },
  { name: "an unknown mode", args: ["--mode", "loud", "x"] },
  { name: "an unknown provider", args: ["-p", "ghost", "x"] },
  { name: "no prompt", args: [] },
];

function run({ command, args }, more, { cwd, env, stdin, interrupted }) {
  return new Promise((resolve) => {
    // A group of its own: no terminal, as cron would have it.
    const child = spawn(command, [...args, ...more], { cwd, env, detached: true });
    const out = { stdout: "", stderr: "" };
    child.stdout.on("data", (d) => (out.stdout += d));
    child.stderr.on("data", (d) => (out.stderr += d));
    child.stdin.end(stdin ?? "");
    void interrupted?.then(() => child.kill("SIGINT"));
    child.on("exit", (code) => resolve({ ...out, code }));
  });
}

/** Once it has been asked for the answer, and has had time to start on it. */
async function asked(provider) {
  while (!provider.requests.length) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 700));
}

let failed = 0;
for (const c of CASES) {
  const seen = {};
  const errors = {};
  await Promise.all(
    Object.entries(COMMANDS).map(async ([name, runtime]) => {
      const root = join(tmpdir(), `cli-${name === "ts" ? "a" : "b"}-${process.pid}`);
      const [cwd, home] = [join(root, "cwd"), join(root, "home")];
      for (const dir of [cwd, home]) mkdirSync(dir, { recursive: true });
      const provider = await startProvider(c.script ?? []);
      const models = { m1: [200000, 32000], other: [100000, 8000] };
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({ provider: "fake", providers: { fake: { baseUrl: provider.url, protocol: "openai", apiKey: "k", models } } }),
      );
      const env = { PATH: process.env.PATH, HOME: home, DAEDALUS_AGENT_HOME: home, DAEDALUS_AGENT_TITLES: "0" };
      const runs = Array.isArray(c.args?.[0]) ? c.args : [c.args ?? []];
      const got = [];
      for (const args of runs) got.push(await run(runtime, args, { cwd, env, stdin: c.stdin, interrupted: c.interrupt ? asked(provider) : undefined }));
      const plain = (s) => s.replace(/[0-9a-f-]{36}/g, "<id>").replace(/20\d\d-[\dT:.-]+Z/g, "<time>");
      seen[name] = JSON.stringify(
        {
          runs: got.map((r) => ({ stdout: plain(r.stdout), code: r.code })),
          asked: provider.requests.map((r) => ({ model: r.body.model, effort: r.body.reasoning_effort, said: r.body.messages.slice(1) })),
        },
        null,
        1,
      );
      errors[name] = got.map((r) => r.stderr).join("");
      await provider.close();
      rmSync(root, { recursive: true, force: true });
    }),
  );
  const same = seen.ts === seen.rust;
  if (!same) failed += 1;
  console.log(`${same ? "ok   " : "FAIL "} ${c.name}`);
  if (!same || process.argv.includes("--show")) console.log(`--- ts ${seen.ts}\n${errors.ts}\n--- rust ${seen.rust}\n${errors.rust}`);
}
console.log(failed ? `${failed} failed` : "all the same");
process.exit(failed ? 1 : 0);
