/**
 * A server of either kind, started on nothing: an empty database, a data folder and a home of its own, and no way out of
 * this machine. Both kinds are given the same environment, so what differs is the server.
 */
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const loader = pathToFileURL(join(repo, "server", "node_modules", "tsx", "dist", "loader.mjs")).href;

/** Whether this is the only run, as it has to be: folders and databases have the same names in each. If not, whose it is. */
export function alone() {
  const held = join(tmpdir(), "daedalus-parity.pid");
  for (;;) {
    try {
      writeFileSync(held, String(process.pid), { flag: "wx" });
      process.on("exit", () => rmSync(held, { force: true }));
      return null;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    const pid = readFileSync(held, "utf8");
    try {
      if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("parity/run.mjs")) return pid;
    } catch {
      // It was killed, and left this behind.
    }
    rmSync(held, { force: true });
  }
}

/** A `server/` as it is now, and what is around it: whoever changes it while a run goes on is not heard until the next. */
const photographs = [];
function photograph(folder) {
  const tree = join(tmpdir(), `daedalus-parity_tree_${photographs.push(folder)}`);
  rmSync(tree, { recursive: true, force: true });
  mkdirSync(join(tree, "server"), { recursive: true });
  for (const [from, to, copied] of [[dirname(folder), tree, []], [folder, join(tree, "server"), ["src", "scripts"]]])
    for (const { name } of readdirSync(from, { withFileTypes: true })) {
      if (from !== folder && name === basename(folder)) continue;
      const path = join(from, name);
      if (copied.includes(name) || statSync(path, { throwIfNoEntry: false })?.isFile()) cpSync(path, join(to, name), { recursive: true });
      else symlinkSync(path, join(to, name));
    }
  // What git does not have of it. The guard of the scratch databases has to see which database is the install's.
  for (const name of ["data", "node_modules"]) if (!existsSync(join(tree, "server", name))) symlinkSync(join(repo, "server", name), join(tree, "server", name));
  process.on("exit", () => rmSync(tree, { recursive: true, force: true }));
  return tree;
}

/** `server/` from source, or the copy of it in this folder. */
export function node(folder = join(repo, "server")) {
  const tree = photograph(folder);
  return { command: process.execPath, args: ["--import", loader, join(tree, "server", "src", "index.ts")], tree };
}

/** The servers there are, by name. `run.mjs` adds those it was asked for. */
export const SIDES = {
  rust: { command: process.env.DAEDALUS_SERVER_BIN ?? join(repo, "server-rust", "target", "debug", "daedalus-server"), args: ["serve"] },
};

export const TOKEN = "parity-token";

/* What a server may find on its PATH. A list and not this machine's own, which may have Claude Code or Codex on it: a
   login of the person running this is nobody's business here, and the next machine has none. */
const TOOLS = "node git rg bash sh env cat ls echo printf sleep true false pwd mkdir rm cp mv touch head tail sort wc tr sed awk grep find xargs dirname basename uname id tar gzip which stty run-parts".split(" ");

function toolsIn(dir) {
  mkdirSync(dir);
  for (const tool of TOOLS) {
    const found = (process.env.PATH ?? "").split(delimiter).map((at) => join(at, tool)).find((path) => {
      try {
        return accessSync(path, constants.X_OK) === undefined;
      } catch {
        return false;
      }
    });
    if (found) symlinkSync(tool === "node" ? process.execPath : found, join(dir, tool));
  }
  return dir;
}

/** Where every request that would leave the machine ends. `asked` is who for. */
async function noWayOut() {
  const asked = new Set();
  const proxy = createServer((req, res) => {
    asked.add(new URL(req.url, "http://nowhere").host);
    res.writeHead(502).end();
  });
  proxy.on("connect", (req, socket) => {
    asked.add(req.url);
    socket.on("error", () => {});
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  return { asked, url: `http://127.0.0.1:${proxy.address().port}`, close: () => (proxy.closeAllConnections(), proxy.close()) };
}

/** One nobody has. A server only takes it seconds later, so none is given twice, nor any that a system hands out itself. */
const given = new Set();
async function freePort() {
  const port = 20_000 + Math.floor(Math.random() * 12_000);
  if (given.has(port)) return freePort();
  given.add(port);
  const probe = createServer();
  const free = await new Promise((r) => probe.once("error", () => r(false)).listen(port, "127.0.0.1", () => r(true)));
  if (!free) return freePort();
  await new Promise((r) => probe.close(r));
  return port;
}

const running = new Set();
const end = (child, signal) => {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Gone already.
  }
};
process.on("exit", () => running.forEach((child) => end(child, "SIGKILL")));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));

/** Take away what an earlier run left in `root`. One that was killed itself left its server running there too. */
export function clear(root) {
  try {
    const pid = readFileSync(join(root, "pid"), "utf8");
    if (readFileSync(`/proc/${pid}/environ`, "utf8").includes(`DAEDALUS_DATA_DIR=${root}/`)) process.kill(-pid, "SIGKILL");
  } catch {
    // None, or ended since.
  }
  rmSync(root, { recursive: true, force: true });
}

/** `root` is this side's folder, and `place` names its database. */
export async function launch(side, root, place, { config = {}, env: more = {} } = {}) {
  const { command, args, tree } = SIDES[side];
  if (command.includes("/") && !existsSync(command)) throw new Error(`no ${side} server at ${command}: build it, or run with --self`);
  clear(root);
  const data = join(root, place);
  for (const dir of [data, join(root, "home"), join(root, "tmp"), join(root, "work"), join(root, "agent")]) mkdirSync(dir, { recursive: true });
  const port = await freePort();
  // A login shell greets whoever is new, in words that are not the same twice.
  writeFileSync(join(root, "home", ".hushlogin"), "");
  writeFileSync(join(data, "config.json"), JSON.stringify({ token: TOKEN, host: "127.0.0.1", port, ...config }));
  // The keys in a server's loopback addresses are made from this, so both have to make the same ones.
  writeFileSync(join(data, "loopback-secret"), `${"5e".repeat(32)}\n`, { mode: 0o600 });
  const out = await noWayOut();
  const env = {
    PATH: toolsIn(join(root, "bin")),
    HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    SHELL: "/bin/bash",
    USER: "parity",
    LANG: "C.UTF-8",
    TZ: "UTC",
    DAEDALUS_DATA_DIR: data,
    DAEDALUS_HOST: "127.0.0.1",
    DAEDALUS_PORT: String(port),
    DAEDALUS_SANDBOX: "direct",
    HTTP_PROXY: out.url,
    HTTPS_PROXY: out.url,
    NO_PROXY: "127.0.0.1,localhost",
    ...GIT,
    ...more,
  };
  if (tree) {
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", loader, join(here, "scratch.mts"), join(tree, "server")], { env: { ...process.env, DAEDALUS_DATA_DIR: data } });
    // Node reads the proxy only when told to, and says each time that this is new.
    Object.assign(env, { DATABASE_URL: stdout.trim(), NODE_USE_ENV_PROXY: "1", NODE_NO_WARNINGS: "1" });
  }

  const url = `http://127.0.0.1:${port}`;
  const it = { side, root, tree, url, port, env, out, log: "", child: null };
  const start = async () => {
    const child = spawn(command, args, { cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    it.child = child;
    running.add(child);
    writeFileSync(join(root, "pid"), String(child.pid));
    for (const pipe of [child.stdout, child.stderr]) pipe.on("data", (d) => (it.log = (it.log + d).slice(-100_000)));
    child.gone = new Promise((r) => child.once("exit", (code, signal) => r((child.ended = signal ?? code))));
    // Long, because the first run on a new database also makes its tables.
    for (const until = Date.now() + 90_000; ; ) {
      if (child.ended !== undefined) throw new Error(`the ${side} server ended (${child.ended})\n${it.log.slice(-4000)}`);
      const health = await fetch(`${url}/api/health`).then((r) => r.json()).catch(() => null);
      if (health?.ok) return;
      if (Date.now() > until) throw new Error(`the ${side} server did not start\n${it.log.slice(-4000)}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const stop = async (signal) => {
    end(it.child, signal);
    await it.child.gone;
    end(it.child, "SIGKILL");
    running.delete(it.child);
  };
  await start();
  return Object.assign(it, {
    /** Stop it the way a deploy does, and start it again on what it wrote. */
    restart: async () => {
      await stop("SIGTERM");
      await start();
    },
    close: async () => {
      await stop("SIGKILL");
      out.close();
    },
  });
}

/** Commits are named after who made them and when, so with these both sides make the same ones. */
export const GIT = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Parity",
  GIT_AUTHOR_EMAIL: "parity@example.com",
  GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z",
  GIT_COMMITTER_NAME: "Parity",
  GIT_COMMITTER_EMAIL: "parity@example.com",
  GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
};
