/** What is in a project's folder and what a person does to it from the app: its files, git, terminals and searches. */
import { symlinkSync } from "node:fs";
import { expect, gated } from "./common.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const SHOP = {
  "README.md": "# Shop\n\nSells things.\n",
  "package.json": '{"name":"shop","scripts":{"dev":"vite","test":"node --test"}}\n',
  "src/cart.ts": "export function total(items: number[]) {\n  return items.reduce((a, b) => a + b, 0);\n}\n",
  "src/deep/er/index.ts": 'export * from "../../cart";\n',
  "src/caf\u00e9 menu.txt": "Cr\u00e8me br\u00fbl\u00e9e, total 5\n",
  ".gitignore": "node_modules\n*.log\n",
  ".env": "SECRET=1\n",
  "debug.log": "total total\n",
  "node_modules/left-pad/index.js": "module.exports = total;\n",
  "empty.txt": "",
  "web/package.json": '{"name":"web","scripts":{"build":"vite build"}}\n',
};

/** A project of a repository, and its git routes. */
async function repo(t, files = { "a.txt": "one\ntwo\nthree\n", "b.txt": "b\n" }) {
  const project = await t.project("shop", files, { git: true });
  const git = `/api/projects/${project.id}/git`;
  return {
    ...project,
    write: (path, text) => t.write(`${project.cwd}/${path}`, text),
    run: (...args) => t.git(project.cwd, ...args),
    get: (what, query = {}) => t.get(`${git}/${what}?${new URLSearchParams(query)}`),
    act: (what, body = {}) => t.post(`${git}/${what}`, body),
    refused: (status, what, body = {}) => t.refused(status, "POST", `${git}/${what}`, body),
    git,
  };
}

export const workspace = [
  {
    name: "files",
    run: async (t) => {
      const shop = await t.project("shop", { ...SHOP, "picture.png": PNG, "data.bin": Buffer.from([0, 1, 2, 255]), "page.svg": "<svg/>\n", "crlf.txt": "a\r\nb\r\n", "big.txt": "x".repeat(2_200_000) });
      symlinkSync("src/cart.ts", `${shop.cwd}/link.ts`);
      symlinkSync("src", `${shop.cwd}/linked`);
      symlinkSync("nowhere", `${shop.cwd}/broken`);
      symlinkSync(t.root, `${shop.cwd}/way-out`);
      const at = (what, path, more = {}) => `/api/projects/${shop.id}/${what}?${new URLSearchParams({ path, ...more })}`;
      for (const path of ["", "src", "src/deep/er", "linked"]) await t.get(at("tree", path));
      await t.get(at("tree", "", { hidden: 1, ignored: 1 }));
      await t.refused(400, "GET", at("tree", "README.md"));
      await t.refused(404, "GET", at("tree", "not/here"));
      for (const path of ["README.md", "src/caf\u00e9 menu.txt", "empty.txt", "crlf.txt", "data.bin", "big.txt", "link.ts"]) await t.get(at("file", path));
      for (const path of ["../../home", "/etc/hostname", "src/../../x", "way-out/work", "broken", "src", "", "not-here.txt"]) await t.call("GET", at("file", path));
      await t.get(at("file-stat", "src"));
      await t.get(at("file-stat", "big.txt"));
      for (const path of ["picture.png", "page.svg", "README.md", "data.bin", "gone.png"]) await t.call("GET", at("file-raw", path));
      for (const path of ["data.bin", "src", "src/caf\u00e9 menu.txt", "gone", "../.."]) await t.call("GET", at("file-download", path));
      const elsewhere = t.write(`${t.root}/work/elsewhere/notes.md`, "# Notes\n");
      for (const what of ["file-outside", "file-outside-stat", "file-outside-raw"]) for (const path of [elsewhere, `${elsewhere}.gone`, "relative.txt"]) await t.call("GET", at(what, path));

      const { version } = await t.get(at("file", "README.md"));
      await t.put(at("file", "README.md"), { content: "# Shop\n\nSells more.\n", expectedVersion: version });
      await t.refused(409, "PUT", at("file", "README.md"), { content: "too late", expectedVersion: version });
      await t.put(at("file", "README.md"), { content: "forced \u{1f600}", expectedVersion: version, force: true });
      await t.put(at("file", "src/new.txt"), { content: "new" });
      await t.refused(400, "PUT", at("file", "README.md"), { content: 5 });
      await t.call("PUT", at("file", "src"), { content: "a folder" });
      await t.call("PUT", at("file", "../out.txt"), { content: "out" });

      const files = `/api/projects/${shop.id}/files`;
      await t.post(files, { path: "made", type: "dir" });
      await t.post(files, { path: "made/one.txt" });
      await t.refused(409, "POST", files, { path: "made/one.txt" });
      await t.refused(400, "POST", files, {});
      await t.patch(files, { from: "made/one.txt", to: "made/two.txt" });
      await t.refused(409, "PATCH", files, { from: "made/two.txt", to: "README.md" });
      await t.refused(404, "PATCH", files, { from: "made/one.txt", to: "made/three.txt" });
      await t.del(files, { path: "made/two.txt" });
      await t.del(files, { path: "src/deep" });
      await t.refused(404, "DELETE", files, { path: "made/two.txt" });
      await t.call("DELETE", files, { path: "" });
      await t.call("DELETE", files, { path: "../elsewhere" });

      await t.refused(404, "GET", "/api/projects/nowhere/tree");
      await t.get("/api/projects/home/tree");
    },
  },
  {
    name: "searches",
    run: async (t) => {
      const shop = await t.project("shop", SHOP, { git: true });
      const search = (what, query) => t.get(`/api/projects/${shop.id}/files/${what}?${new URLSearchParams(query)}`);
      for (const q of ["", "cart", "CART", "index", "deep/er", "menu", "crt", "nothing like it"]) await search("search", { q });
      await search("search", { q: "e", limit: 2 });
      await search("search", { q: "package", under: "web" });
      for (const q of ["total", "TOTAL", "Cr\u00e8me", "a + b, 0", "(", "t", ""]) await search("grep", { q });
      await search("grep", { q: "total", limit: 1 });
      await search("grep", { q: "total", under: "src" });
      // A folder that is no repository has no .gitignore to go by.
      const plain = await t.project("plain", { "x.log": "total\n", "y.txt": "total\n", "dist/z.txt": "total\n" });
      await t.get(`/api/projects/${plain.id}/files/grep?q=total`);
      await t.get(`/api/projects/${plain.id}/files/search?q=x`);
      await t.refused(404, "GET", "/api/projects/nowhere/files/search?q=x");
      await t.get(`/api/projects/${shop.id}/scripts`);
    },
  },
  {
    name: "watch",
    run: async (t) => {
      const shop = await repo(t, SHOP);
      const watch = await t.follow(`/api/projects/${shop.id}/watch`);
      const inside = await t.follow(`/api/projects/${shop.id}/watch?under=src`);
      const told = (path) => watch.until(`${path} to be told`, (b) => b.events.some((e) => e.path === path));
      // Only a change that is told says that a watch has begun.
      for (const [of, path] of [[watch, "ready.txt"], [inside, "src/ready.txt"]])
        await t.until(`${path} to be told`, () => {
          shop.write(path, "ready");
          return of.lines.some((b) => b.events.some((e) => e.path && path.endsWith(e.path)));
        });
      shop.write("README.md", "changed");
      await told("README.md");
      shop.write("made/inside.txt", "new");
      await told("made/inside.txt");
      shop.write("src/cart.ts", "changed");
      await told("src/cart.ts");
      await t.del(`/api/projects/${shop.id}/files`, { path: "empty.txt" });
      await told("empty.txt");
      shop.write("node_modules/left-pad/index.js", "nobody is told");
      shop.run("commit", "-q", "-am", "Second");
      await told(".git/refs/heads/main");
      for (let n = 0; n < 300; n++) shop.write(`many/${n}.txt`, "");
      await watch.until("too many to tell", (b) => b.overflow);
      await t.rest();
      await watch.close();
      await inside.close();
      await t.refused(404, "GET", "/api/projects/nowhere/watch");
      await t.call("GET", `/api/projects/${shop.id}/watch?under=gone`);
    },
  },
  {
    name: "git-changes",
    run: async (t) => {
      const it = await repo(t);
      await it.get("status");
      it.write("a.txt", "one\n2\nthree\nfour\n");
      it.write("new file.txt", "new\n");
      it.write("sub/deep.txt", "deep\n");
      it.run("mv", "b.txt", "c.txt");
      await it.get("status");
      await it.get("diff", { path: "a.txt" });
      await it.get("diff", { path: "new file.txt", untracked: 1 });
      await it.get("diff", { path: "c.txt", from: "b.txt", comparison: "staged" });
      for (const comparison of ["head", "staged", "worktree"]) await it.get("file", { path: "a.txt", comparison });
      await it.act("stage", { paths: ["a.txt", "new file.txt"] });
      await it.get("diff", { path: "a.txt", comparison: "staged" });
      await it.act("unstage", { paths: ["a.txt"] });
      await it.act("commit", { message: "Move b and add a file" });
      await it.refused(400, "commit", { message: "  " });
      await t.call("POST", `${it.git}/commit`, { message: "Nothing is staged" });
      // One of two hunks, there and back.
      it.write("long.txt", `${Array.from({ length: 30 }, (_, n) => `line ${n}`).join("\n")}\n`);
      await it.act("stage", { paths: ["long.txt"] });
      await it.act("commit", { message: "A long one" });
      it.write("long.txt", `${Array.from({ length: 30 }, (_, n) => (n === 2 || n === 25 ? `changed ${n}` : `line ${n}`)).join("\n")}\n`);
      const { patch } = await it.get("diff", { path: "long.txt" });
      const [head, first] = patch.split(/^(?=@@)/m);
      await it.act("apply", { patch: head + first, cached: true });
      await it.get("diff", { path: "long.txt", comparison: "staged" });
      await it.act("apply", { patch: head + first, cached: true, reverse: true });
      await it.act("apply", { patch: head + first, reverse: true });
      await it.refused(400, "apply", { patch: "" });
      await it.refused(409, "apply", { patch: head + first, reverse: true });
      await it.refused(409, "discard", { paths: ["long.txt", "sub/deep.txt"] });
      await it.act("discard", { paths: ["long.txt"] });
      await t.call("POST", `${it.git}/discard`, { paths: [] });
      await it.refused(400, "commit-plan", { commits: [{ message: "Edit a", paths: ["a.txt"] }, { message: "", paths: ["a.txt"] }] });
      await it.act("commit-plan", { commits: [{ message: "Edit a", paths: ["a.txt"] }, "nonsense"] });
      it.write("d.txt", "d\n");
      it.write("e.txt", "e\n");
      await it.act("commit-plan", { commits: [{ message: "Add d", paths: ["d.txt"] }, { message: "Add e", paths: ["e.txt"] }] });
      it.write("e.txt", "e\nmore\n");
      await it.act("stage", { paths: ["e.txt"] });
      await it.act("commit", { message: "Add e, and more\n\nWith a body.\n", amend: true });
      const log = await it.get("log");
      await it.get("log", { limit: 2, skip: 1 });
      await it.get("log", { all: 1 });
      await it.get("commit", { hash: log[0].hash });
      await it.get("commit", { hash: log.at(-1).hash });
      await t.call("GET", `${it.git}/commit?hash=--all`);
      await t.call("GET", `${it.git}/commit?hash=0123456789`);
      await it.get("diff", { path: "e.txt", rev: log[0].hash });
      await it.get("file", { path: "a.txt", rev: log.at(-1).hash });
      await t.get(`/api/projects/${it.id}/file-download?path=a.txt&rev=${log.at(-1).hash}`);
      await it.act("undo");
      await it.get("status");
      await it.refused(404, "no-such-action");
    },
  },
  {
    name: "git-branches",
    run: async (t) => {
      const it = await repo(t);
      const on = (branch, more) => it.act("checkout", { branch, ...more });
      const change = async (path, text, message) => {
        it.write(path, text);
        await it.act("stage", { paths: [path] });
        await it.act("commit", { message });
      };
      await on("feature/one", { create: true });
      await change("one.txt", "one\n", "One");
      await on("main");
      await it.act("merge", { branch: "feature/one" });
      await on("clash", { create: true });
      await change("a.txt", "ours\n", "Ours");
      await on("main");
      await change("a.txt", "theirs\n", "Theirs");
      // One that stops half way, and leaves it to a person.
      await t.call("POST", `${it.git}/merge`, { branch: "clash" });
      await it.get("status");
      await it.get("diff", { path: "a.txt" });
      it.run("merge", "--abort");
      // One that cannot be done is taken back whole.
      await it.refused(409, "rebase", { branch: "clash" });
      await it.get("status");
      await it.act("rename-branch", { branch: "feature/one", to: "feature/two" });
      await it.act("delete-branch", { branch: "feature/two" });
      await t.call("POST", `${it.git}/delete-branch`, { branch: "clash" });
      await it.act("delete-branch", { branch: "clash", force: true });
      it.run("tag", "v1");
      it.run("tag", "-a", "v2", "-m", "Second");
      await it.get("branches");
      for (const kind of ["local", "remote", "tag"]) await it.get("refs", { kind });
      await it.get("refs", { kind: "tag", q: "2", limit: 1, offset: 0 });
      await it.act("delete-tag", { branch: "v1" });
      for (const branch of ["--force", "no such", "", "HEAD"]) await t.call("POST", `${it.git}/checkout`, { branch });
      await t.call("POST", `${it.git}/checkout`, { branch: "bad..name", create: true });

      it.write("a.txt", "parked\n");
      it.write("untracked.txt", "u\n");
      await it.act("stash", { message: "For later" });
      await it.act("stash", {});
      await it.get("stashes");
      await it.act("stash/apply", { index: 0 });
      await t.call("POST", `${it.git}/stash/pop`, { index: 0 });
      it.run("checkout", "--", ".");
      it.run("clean", "-qfd");
      await it.act("stash/pop", { index: 0 });
      await it.refused(400, "stash/drop", { index: -1 });
      await it.refused(404, "stash/burn", { index: 0 });
      await t.call("POST", `${it.git}/stash/drop`, { index: 0 });
      await it.get("stashes");
    },
  },
  {
    name: "git-places",
    run: async (t) => {
      const it = await repo(t);
      const remote = `${t.root}/remote.git`;
      t.git(t.root, "init", "-q", "--bare", "-b", "main", remote);
      await t.call("POST", `${it.git}/push`);
      it.run("remote", "add", "origin", remote);
      await it.act("push");
      const other = `${t.root}/other`;
      t.git(t.root, "clone", "-q", remote, other);
      t.write(`${other}/c.txt`, "from elsewhere\n");
      t.git(other, "add", "-A");
      t.git(other, "commit", "-q", "-m", "Elsewhere");
      t.git(other, "push", "-q", "origin", "main", "main:side");
      await it.act("fetch");
      await it.act("pull");
      await it.act("checkout", { branch: "origin/side", track: true });
      await it.get("branches");
      await it.act("checkout", { branch: "main" });
      await it.get("refs", { kind: "remote" });
      it.write("d.txt", "d\n");
      await it.act("stage", { paths: ["d.txt"] });
      await it.act("commit", { message: "Here" });
      t.write(`${other}/e.txt`, "e\n");
      t.git(other, "add", "-A");
      t.git(other, "commit", "-q", "-m", "There");
      t.git(other, "push", "-q");
      // Both have moved on, so this one is turned down.
      await t.call("POST", `${it.git}/push`);
      await t.call("POST", `${it.git}/pull`);
      await it.get("log", { all: 1 });

      // A project may hold repositories, sit inside one, or have none.
      t.folder("shop/vendor/lib", { "lib.txt": "l\n" }, { git: true });
      await it.get("repos");
      await it.get("status", { repo: "vendor/lib" });
      await t.call("GET", `${it.git}/status?repo=../..`);
      const inner = await t.post("/api/projects", { name: "Inner", cwd: t.folder("shop/inner", { "i.txt": "i\n" }) });
      await t.get(`/api/projects/${inner.id}/git/status`);
      await t.get(`/api/projects/${inner.id}/git/repos`);
      const none = await t.project("none", { "x.txt": "x\n" });
      for (const what of ["status", "repos", "branches", "log", "stashes"]) await t.call("GET", `/api/projects/${none.id}/git/${what}`);
      await t.call("POST", `/api/projects/${none.id}/git/commit`, { message: "x" });
      const unborn = await t.project("unborn", { "x.txt": "x\n" });
      t.git(unborn.cwd, "init", "-q", "-b", "main");
      for (const what of ["status", "branches", "log"]) await t.call("GET", `/api/projects/${unborn.id}/git/${what}`);
    },
  },
  {
    name: "terminals",
    run: async (t) => {
      const shop = await t.project("shop", { "a.txt": "a\n" });
      const terminals = `/api/projects/${shop.id}/terminals`;
      const attach = (id, projectId = shop.id) => t.socket("/terminal", { terminalId: id, projectId });
      const one = await t.post(terminals, { title: " Mine ", cols: 100, rows: 30 });
      const ws = await attach(one.id);
      await ws.shows("$ ");
      ws.tell({ t: "data", data: "echo $((40+2)) $DAEDALUS_PROJECT $TERM\r" });
      await ws.shows("42 shop xterm-256color");
      // And has asked for the next one, so that nothing is under way when somebody else takes it.
      await ws.shows("$ ", 2);
      await t.get(terminals);
      // One at a time: whoever comes later has it.
      const later = await attach(one.id);
      await ws.gone();
      later.tell("not json");
      later.tell({ t: "nothing" });
      later.tell({ t: "data", data: "exit 3\r" });
      await later.until("the shell to end", (e) => e.t === "exit");
      await t.get(terminals);
      const after = await attach(one.id);
      await after.until("the end again", (e) => e.t === "exit");
      await t.del(`${terminals}/${one.id}`);
      await after.gone();
      await t.refused(404, "DELETE", `${terminals}/${one.id}`);
      await (await attach(one.id)).gone();

      const helper = await t.post(`/api/projects/${shop.id}/helpers`, { name: "Ask", command: "stty size; read answer; echo \"got $answer in $WHERE\"; stty size; exit 4", env: { WHERE: "here" } });
      const asking = await t.post(`/api/projects/${shop.id}/helpers/${helper.id}/terminal`, { cols: 90, rows: 20 });
      await (await attach(asking.id, "elsewhere")).gone();
      const it = await attach(asking.id);
      await it.shows("20 90");
      it.tell({ t: "resize", cols: 120, rows: 40 });
      it.tell({ t: "data", data: "hello\r" });
      await it.until("the helper to end", (e) => e.t === "exit");
      await t.refused(404, "POST", `/api/projects/${shop.id}/helpers/nothing/terminal`);
      await t.refused(404, "POST", "/api/projects/nowhere/terminals");
      // Up to so many of them, and away from them all with the project.
      let last;
      do last = await t.call("POST", terminals, {});
      while (last.status < 300);
      const open = await attach((await t.get(terminals)).at(-1).id);
      await open.shows("$ ");
      await t.del(`/api/projects/${shop.id}`);
      await open.gone();
    },
  },
  {
    name: "helpers",
    run: async (t) => {
      const shop = await t.project("shop", SHOP);
      const helpers = `/api/projects/${shop.id}/helpers`;
      const one = await t.post(helpers, { name: "Restart", command: "echo restart", cwd: "web", env: { A: "1" }, description: "Again", confirm: true });
      await t.post(helpers, { name: "Bare", command: "true" });
      await t.refused(400, "POST", helpers, { name: "", command: "x" });
      await t.refused(400, "POST", helpers, { name: "x", command: "x", env: { A: 1 } });
      await t.put(`${helpers}/${one.id}`, { name: "Restart it", command: "echo again" });
      await t.call("PUT", `${helpers}/nothing`, { name: "x", command: "x" });
      await t.get(helpers);
      await t.get("/api/projects");
      await t.del(`${helpers}/${one.id}`);
      await t.call("DELETE", `${helpers}/${one.id}`);
      const history = `/api/projects/${shop.id}/shell-history`;
      for (const command of ["true", "echo one", "true"]) await t.post("/api/shell", { command, projectId: shop.id });
      await t.post("/api/shell", { command: "cat a.txt; pwd; exit 5", projectId: shop.id });
      await t.get(history);
      await t.del(`${history}?line=${encodeURIComponent("echo one")}`);
      await t.get(history);
      await t.del(history);
      await t.get(history);
      await t.get(`/api/projects/${shop.id}/stats`);
    },
  },
  {
    // What a person keeps on the server for no project in particular.
    name: "drive",
    agent: {},
    run: async (t) => {
      const put = (name, type, bytes, parent) => t.post(`/api/files${parent ? `?parent=${parent}` : ""}`, bytes, { headers: { "x-filename": encodeURIComponent(name), "content-type": type } });
      await t.get("/api/files");
      const papers = await t.post("/api/files/folder", { name: "Papers" });
      const old = await t.post("/api/files/folder", { name: "Old", parentId: papers.id });
      const note = await put("note \u00e9.txt", "text/plain", Buffer.from("remember\n"));
      const picture = await put("picture.png", "image/png", PNG, papers.id);
      await put("note \u00e9.txt", "text/plain", Buffer.from("another of that name\n"));
      await put("../escape.txt", "text/plain", Buffer.from("x"));
      await t.call("POST", "/api/files/folder", { name: "" });
      await t.call("POST", "/api/files/folder", { name: "Papers" });
      await t.call("POST", "/api/files/folder", { name: "Lost", parentId: "nowhere" });
      await t.get(`/api/files?parent=${papers.id}`);
      await t.get(`/api/files?parent=${old.id}`);
      await t.get("/api/files/folders");
      for (const q of ["note", "PIC", "", "nothing"]) await t.get(`/api/files/search?q=${q}`);
      await t.patch(`/api/files/${note.id}`, { name: "kept.txt", parentId: old.id });
      await t.call("PATCH", `/api/files/${papers.id}`, { parentId: old.id });
      await t.call("PATCH", "/api/files/nothing", { name: "x" });
      await t.post(`/api/files/${picture.id}/copy`, { parentId: null });
      await t.post(`/api/files/${papers.id}/copy`, {});
      await t.get(`/api/files/${note.id}/content`);
      await t.get(`/api/files/${picture.id}/content`);
      await t.refused(404, "GET", "/api/files/nothing/content");
      const id = t.uuid();
      const attached = await t.post(`/api/files/${note.id}/attach`, { id });
      await t.post(`/api/files/${note.id}/attach`, { id });
      await t.refused(404, "POST", "/api/files/nothing/attach");
      const project = await t.project();
      const ws = await t.open((await t.thread(project)).id);
      await ws.prompt("Read it", { attachmentIds: [attached.id] });
      await ws.ended();
      await t.del(`/api/files/${papers.id}`);
      await t.call("DELETE", `/api/files/${papers.id}`);
      await t.get("/api/files");
      await t.get(`/api/attachments/${attached.id}`);
    },
  },
  {
    // A message may name things of the project, which it is sent with.
    name: "mentions",
    agent: {},
    run: async (t) => {
      const it = await repo(t);
      it.run("tag", "v1");
      it.run("checkout", "-q", "-b", "feature/one");
      it.write("a.txt", "one\nchanged\nthree\n");
      it.run("commit", "-q", "-am", "Change a line");
      const [{ hash }] = await it.get("log");
      const { id } = await t.thread(it);
      const ws = await t.open(id);
      await ws.prompt("What is in here?");
      await ws.ended();
      await t.post(`/api/sessions/${id}/shell`, { command: "echo out; exit 2", shellId: t.uuid() });
      const fact = await t.post(`/api/projects/${it.id}/knowledge`, { title: "Prices", content: "All in euros.", tags: ["money"] });
      const search = (kind, q = "", more = "") => t.get(`/api/projects/${it.id}/mentions/search?kind=${kind}&q=${q}${more}`);
      for (const kind of ["commit", "branch", "tag", "git", "kb", "run", "term"]) await search(kind);
      await search("commit", "change");
      await search("branch", "one", `&session=${id}`);
      await search("kb", "euros");
      await t.refused(400, "GET", `/api/projects/${it.id}/mentions/search?kind=weather`);
      await t.refused(404, "GET", "/api/projects/nowhere/mentions/search?kind=kb");
      const context = (text, more = {}) => t.post("/api/mentions/context", { text, projectId: it.id, sessionId: id, ...more });
      it.write("b.txt", "not committed\n");
      for (const token of [`commit:${hash.slice(0, 7)}`, "branch:feature/one", "branch:main", "tag:v1", "git:status", "git:diff", "a.txt:2-3", "a.txt:99", `thread:${id}`, `thread:${id}#1`, `kb:${fact.id.slice(0, 8)}`, "term:last", "mcp:x", "commit:nothing", "weather:now"]) await context(`Look at @${token}, please`);
      await context("Nothing here, not even user@example.com");
      await context("@a.txt:1 and @a.txt:1", { sessionId: undefined });
      await t.refused(400, "POST", "/api/mentions/context", {});
      await t.refused(404, "POST", "/api/mentions/context", { text: "x", projectId: "nowhere" });
      await ws.prompt("See @a.txt and @src, or @b.txt.");
      await ws.ended();
    },
  },
  {
    // A thread that works in a checkout of its own.
    name: "worktree",
    agent: gated,
    run: async (t) => {
      const it = await repo(t);
      const { id } = await t.thread(it, undefined, { worktree: true });
      const { id: beside } = await t.thread(it);
      const ws = await t.open(id);
      const [row] = await t.get(`/api/sessions?ids=${id}`);
      expect("a checkout", row.worktree);
      await ws.prompt("one");
      await ws.until("the snapshot of the files", (e) => e.ev === "turn_changes");
      it.write(`${row.worktree}/a.txt`, "changed in the worktree\n");
      t.let("one");
      await ws.ended();
      await t.rest();
      await t.get(`/api/sessions/${id}/changes/files?scope=uncommitted`);
      await t.get(`/api/sessions/${id}/changes/files?scope=branch`);
      await t.get("/api/sessions/git-summary");
      await it.get("status");
      await it.get("repos");
      await t.post(`/api/sessions/${id}/shell`, { command: "pwd; git status --short" });
      await t.refused(409, "DELETE", `/api/sessions/${id}/worktree`);
      await t.del(`/api/sessions/${id}/worktree?force=1`);
      await t.call("DELETE", `/api/sessions/${beside}/worktree`);
      await t.get(`/api/sessions?ids=${id}`);
      await it.get("branches");
      const plain = await t.project("plain", { "x.txt": "x\n" });
      await t.call("POST", "/api/sessions", { profileId: "default:daedalus", agentId: "daedalus", projectId: plain.id, worktree: true });
    },
  },
];
