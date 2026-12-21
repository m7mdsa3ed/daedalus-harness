/**
 * App scaffolding for the builder: a template is a small, complete app written
 * into a brand-new project's `cwd` at the moment the project is created.
 *
 * The harness's "new app" is a project (a named workspace directory), so a
 * template is not a separate kind of row: it is an input to `createProject`
 * (`template: "rust-server"`), and the catalogue is what the new-project form
 * draws its picker from. Every template's files land in the project's own
 * directory and nothing else in the harness stores a copy — the directory is
 * the app, and the thread opened in the project starts editing real code rather
 * than setting a project up.
 *
 * **A template never overwrites.** `createProject` makes the directory with
 * `mkdirSync` and an existing directory is a normal case (a project pointed at
 * a folder someone already has), so the scaffold refuses a non-empty directory
 * with an `HttpError` 409 — the one case where "make a new app here" and "adopt
 * this folder" are different asks, and saying so beats merging a template into
 * somebody's repository.
 *
 * Templates are plain strings and pure functions (`renderTemplate`): no npm,
 * cargo or go invocation happens here, so a scaffold is deterministic,
 * reviewable and testable without a network, and the first run is the reader's
 * or the agent's (`README.md` says the one command).
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HttpError } from "./http-error.js";

export type TemplateTarget = "server" | "client";
export type TemplateKind = "native" | "cross-platform";

/** One file a template writes: a POSIX path relative to the project's cwd,
    and its whole content. A template is data so the catalogue is one table
    the API can answer and the scaffold is one loop. */
export interface TemplateFile {
  path: string;
  content: string;
}

export interface ProjectTemplate {
  /** Stable id the create route takes (`template`). */
  id: string;
  name: string;
  /** Server or client — what the app is, not what it runs on. */
  target: TemplateTarget;
  /** Native (one platform's own toolchain) or cross-platform (one source
      tree built for desktop/mobile). */
  kind: TemplateKind;
  /** The stack in words: "Rust · axum", "Node · node:http". */
  stack: string;
  /** One sentence for the picker's row. */
  description: string;
  /** The one command that starts the app once it is on disk. */
  run: string;
  /** The command that runs its check/tests, or null when the template has none. */
  check: string | null;
  files: TemplateFile[];
}

/** What a rendered scaffold is called in a directory: the app's own name,
    lowercased to the package identifier each toolchain accepts. */
export function templatePackageName(dir: string): string {
  const leaf = dir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  const cleaned = leaf
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "app";
}

/** The files a template writes into `dir`: every template has its placeholders
    (`{{name}}`) resolved once, here, so a template never carries the project's
    name and two scaffolds in one directory cannot differ. */
export function renderTemplate(template: ProjectTemplate, dir: string): TemplateFile[] {
  const name = templatePackageName(dir);
  return template.files.map((file) => ({
    path: file.path,
    content: file.content.replace(/\{\{name\}\}/g, name),
  }));
}

/* ── Template bodies ──
   Each is a runnable app with real logic — a request handler that answers, a
   test that checks it — rather than a skeleton that only compiles. The
   language's own tools are the only dependency where that is possible (Node's
   `node:http` and `node:test`, Go's `net/http` and `testing`), because a
   template that needs a package manager before it can run is setup work the
   reader did not ask for; Rust's axum is the one exception, since a std-only
   HTTP server would be a writing exercise instead of a starting point. */

const GITIGNORE = `node_modules/
dist/
build/
target/
.DS_Store
*.log
`;

const NODE_SERVER: TemplateFile[] = [
  {
    path: "package.json",
    content: `{
  "name": "{{name}}",
  "private": true,
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "start": "node src/server.js",
    "dev": "node --watch src/server.js",
    "test": "node --test"
  }
}
`,
  },
  {
    path: "src/server.js",
    content: `import { createServer } from "node:http";

/** The whole app: one request handler, so the shape of a route is plain code
    and there is no framework to learn before the first endpoint. */
export function handle(req, res) {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "{{name}}", message: "hello" }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
}

export function createApp() {
  return createServer(handle);
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const port = Number(process.env.PORT ?? 3000);
  createApp().listen(port, () => console.log(\`listening on :\${port}\`));
}
`,
  },
  {
    path: "test/server.test.js",
    content: `import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";

const listen = (app) =>
  new Promise((resolve) => app.listen(0, () => resolve(app.address().port)));

test("GET / answers the app's name", async () => {
  const app = createApp();
  const port = await listen(app);
  try {
    const res = await fetch(\`http://127.0.0.1:\${port}/\`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).name, "{{name}}");
  } finally {
    app.close();
  }
});

test("GET /health is ok, an unknown path is 404", async () => {
  const app = createApp();
  const port = await listen(app);
  try {
    assert.equal((await fetch(\`http://127.0.0.1:\${port}/health\`)).status, 200);
    assert.equal((await fetch(\`http://127.0.0.1:\${port}/nope\`)).status, 404);
  } finally {
    app.close();
  }
});
`,
  },
  { path: "README.md", content: `# {{name}}\n\nA Node HTTP server with two routes and a test suite.\n\n\`\`\`bash\npnpm start   # or: node src/server.js\npnpm test    # node --test\n\`\`\`\n` },
  { path: ".gitignore", content: GITIGNORE },
];

const GO_SERVER: TemplateFile[] = [
  {
    path: "go.mod",
    content: `module {{name}}

go 1.22
`,
  },
  {
    path: "main.go",
    content: `package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
)

// NewMux is the whole router: one handler with two routes, so adding an
// endpoint is adding a case instead of learning a framework.
func NewMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	// The {$} suffix is Go's exact-path anchor: "GET /" alone is a subtree
	// pattern and would answer every unknown path with the home page.
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"name": "{{name}}", "message": "hello"})
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
	})
	return mux
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	log.Printf("listening on :%s", port)
	if err := http.ListenAndServe(":"+port, NewMux()); err != nil {
		log.Fatal(err)
	}
}
`,
  },
  {
    path: "main_test.go",
    content: `package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func get(t *testing.T, mux *http.ServeMux, path string) (int, map[string]any) {
	t.Helper()
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	var body map[string]any
	if err := json.NewDecoder(w.Body).Decode(&body); err != nil {
		t.Fatalf("response is not JSON: %v", err)
	}
	return w.Code, body
}

func TestRootAnswersTheAppName(t *testing.T) {
	status, body := get(t, NewMux(), "/")
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200", status)
	}
	if body["name"] != "{{name}}" {
		t.Fatalf("name = %v, want {{name}}", body["name"])
	}
}

func TestHealthAndNotFound(t *testing.T) {
	if status, _ := get(t, NewMux(), "/health"); status != http.StatusOK {
		t.Fatalf("health status = %d, want 200", status)
	}
	if status, _ := get(t, NewMux(), "/nope"); status != http.StatusNotFound {
		t.Fatalf("unknown path status = %d, want 404", status)
	}
}
`,
  },
  { path: "README.md", content: `# {{name}}\n\nA Go HTTP server with two routes and a test suite.\n\n\`\`\`bash\ngo run .\ngo test ./...\n\`\`\`\n` },
  { path: ".gitignore", content: GITIGNORE },
];

const RUST_SERVER: TemplateFile[] = [
  {
    path: "Cargo.toml",
    content: `[package]
name = "{{name}}"
version = "0.1.0"
edition = "2021"

[dependencies]
axum = "0.8"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tokio = { version = "1", features = ["macros", "rt-multi-thread", "net"] }

[dev-dependencies]
tower = { version = "0.5", features = ["util"] }
`,
  },
  {
    path: "src/main.rs",
    content: `use axum::{extract::Path, http::StatusCode, routing::get, Json, Router};
use serde::Serialize;

#[derive(Serialize)]
struct Health {
    ok: bool,
}

#[derive(Serialize)]
struct Home {
    name: &'static str,
    message: &'static str,
}

/// The whole router: one place every route is declared, so adding an endpoint
/// is one line beside the others.
pub fn app() -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/", get(home))
        .route("/greet/{name}", get(greet))
}

async fn health() -> Json<Health> {
    Json(Health { ok: true })
}

async fn home() -> Json<Home> {
    Json(Home {
        name: "{{name}}",
        message: "hello",
    })
}

async fn greet(Path(name): Path<String>) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "message": format!("hello, {name}") }))
}

/// A 404 as JSON, so every path answers the same shape.
pub async fn not_found() -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::NOT_FOUND,
        Json(serde_json::json!({ "error": "not found" })),
    )
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(3000);
    let app = app().fallback(not_found);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port))
        .await
        .expect("bind the port");
    println!("listening on :{port}");
    axum::serve(listener, app).await.expect("serve");
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    async fn get(uri: &str) -> (StatusCode, serde_json::Value) {
        let response = app()
            .fallback(not_found)
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test]
    async fn root_answers_the_app_name() {
        let (status, body) = get("/").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["name"], "{{name}}");
    }

    #[tokio::test]
    async fn health_greets_and_unknown_paths_are_404() {
        assert_eq!(get("/health").await.0, StatusCode::OK);
        assert_eq!(get("/greet/ada").await.1["message"], "hello, ada");
        assert_eq!(get("/nope").await.0, StatusCode::NOT_FOUND);
    }
}
`,
  },
  { path: "README.md", content: `# {{name}}\n\nA Rust HTTP server on axum with routes and a test suite.\n\n\`\`\`bash\ncargo run\ncargo test\n\`\`\`\n` },
  { path: ".gitignore", content: GITIGNORE },
];

const DESKTOP_CLIENT: TemplateFile[] = [
  {
    path: "package.json",
    content: `{
  "name": "{{name}}",
  "private": true,
  "version": "0.1.0",
  "type": "module",
  "main": "electron/main.cjs",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "start": "vite build && electron .",
    "test": "node --test"
  },
  "devDependencies": {
    "electron": "^45.4.1",
    "vite": "^8.0.0"
  }
}
`,
  },
  {
    path: "electron/main.cjs",
    content: `const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");

/* One window over the built page. \`dev\` points it at Vite's server so hot
   reload works; \`start\` and a packaged build read \`dist/\`. */
function createWindow() {
  const win = new BrowserWindow({
    width: 1024,
    height: 720,
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true },
  });
  const dev = process.env.VITE_DEV_SERVER_URL;
  if (dev) win.loadURL(dev);
  else win.loadFile(join(__dirname, "..", "dist", "index.html"));
}

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
`,
  },
  {
    path: "electron/preload.cjs",
    content: `const { contextBridge } = require("electron");

/* The page's one door to the desktop shell. Keep it small and explicit: what
   is not bridged here is not reachable from the renderer. */
contextBridge.exposeInMainWorld("desktop", {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  },
});
`,
  },
  {
    path: "index.html",
    content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>{{name}}</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
`,
  },
  {
    path: "src/main.js",
    content: `import { count, label, next } from "./logic.js";

/* The page: one button over the counter \`logic.js\` keeps, so the logic is
   testable without a browser and the page only draws it. */
let value = 0;
const app = document.querySelector("#app");
const heading = document.createElement("h1");
heading.textContent = "{{name}}";
const output = document.createElement("p");
const button = document.createElement("button");
button.textContent = "Count";
button.addEventListener("click", () => {
  value = next(value);
  output.textContent = label(value);
});
output.textContent = label(count());
app.append(heading, output, button);
`,
  },
  {
    path: "src/logic.js",
    content: `/** The counter's rules, kept out of the page so a test can import them. */
export const count = () => 0;
export const next = (value) => value + 1;
export const label = (value) => \`Counted \${value}\`;
`,
  },
  {
    path: "test/logic.test.js",
    content: `import { test } from "node:test";
import assert from "node:assert/strict";
import { count, label, next } from "../src/logic.js";

test("the counter advances and labels its value", () => {
  assert.equal(count(), 0);
  assert.equal(label(next(count())), "Counted 1");
});
`,
  },
  {
    path: "vite.config.js",
    content: `/* \`base: "./"\` is what lets a packaged Electron window load \`dist/index.html\`
   from disk: absolute asset paths would ask for \`file:///assets/…\`. A plain
   object is a complete Vite config, so this file imports nothing. */
export default { base: "./" };
`,
  },
  { path: "README.md", content: `# {{name}}\n\nA desktop app for Windows, macOS and Linux on Electron + Vite.\n\n\`\`\`bash\npnpm install\npnpm dev     # Vite's server; point Electron at it with VITE_DEV_SERVER_URL\npnpm test    # the page's logic, no browser needed\npnpm start   # build and open the desktop window\n\`\`\`\n` },
  { path: ".gitignore", content: GITIGNORE },
];

const MOBILE_CLIENT: TemplateFile[] = [
  {
    path: "package.json",
    content: `{
  "name": "{{name}}",
  "private": true,
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "sync": "vite build && cap sync",
    "ios": "vite build && cap sync ios && cap open ios",
    "android": "vite build && cap sync android && cap open android",
    "test": "node --test"
  },
  "dependencies": {
    "@capacitor/android": "8.3.8",
    "@capacitor/core": "8.3.8",
    "@capacitor/ios": "8.3.8"
  },
  "devDependencies": {
    "@capacitor/cli": "8.3.8",
    "vite": "^8.0.0"
  }
}
`,
  },
  {
    path: "capacitor.config.json",
    content: `{
  "appId": "app.{{name}}.mobile",
  "appName": "{{name}}",
  "webDir": "dist"
}
`,
  },
  {
    path: "index.html",
    content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <title>{{name}}</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
`,
  },
  {
    path: "src/main.js",
    content: `import { label, toggle } from "./logic.js";

/* The screen: one checkable row over the state \`logic.js\` keeps. The same
   page runs in a browser (\`pnpm dev\`) and in the native shell (\`pnpm android\`
   or \`pnpm ios\`). */
let done = false;
const app = document.querySelector("#app");
const heading = document.createElement("h1");
heading.textContent = "{{name}}";
const button = document.createElement("button");
const draw = () => {
  button.textContent = label(done);
  button.setAttribute("aria-pressed", String(done));
};
button.addEventListener("click", () => {
  done = toggle(done);
  draw();
});
draw();
app.append(heading, button);
`,
  },
  {
    path: "src/logic.js",
    content: `/** The screen's rules, kept out of the page so a test can import them. */
export const toggle = (done) => !done;
export const label = (done) => (done ? "Done" : "Not done yet");
`,
  },
  {
    path: "test/logic.test.js",
    content: `import { test } from "node:test";
import assert from "node:assert/strict";
import { label, toggle } from "../src/logic.js";

test("the row toggles and says which state it is in", () => {
  assert.equal(label(false), "Not done yet");
  assert.equal(label(toggle(false)), "Done");
});
`,
  },
  {
    path: "vite.config.js",
    content: `/* A relative base so the built page loads from Capacitor's web view on either
   platform, not from a server root. A plain object is a complete Vite config,
   so this file imports nothing. */
export default { base: "./" };
`,
  },
  { path: "README.md", content: `# {{name}}\n\nA phone app for iOS and Android on Capacitor + Vite, from one source tree.\n\n\`\`\`bash\npnpm install\npnpm dev        # in a browser\npnpm test       # the screen's logic\npnpm sync       # build and copy into the native projects\npnpm android    # add/sync and open Android Studio\npnpm ios        # add/sync and open Xcode (macOS)\n\`\`\`\n` },
  { path: ".gitignore", content: `${GITIGNORE}ios/App/Pods/\nandroid/.gradle/\n` },
];

/** The catalogue, in the order the picker draws it: servers first, each run
    from a language someone can open without a framework, then clients by
    platform reach. */
export const PROJECT_TEMPLATES: ProjectTemplate[] = [
  {
    id: "rust-server",
    name: "Rust server",
    target: "server",
    kind: "native",
    stack: "Rust · axum",
    description: "An HTTP server on axum: routes, JSON answers and a test suite.",
    run: "cargo run",
    check: "cargo test",
    files: RUST_SERVER,
  },
  {
    id: "node-server",
    name: "Node server",
    target: "server",
    kind: "native",
    stack: "Node · node:http",
    description: "An HTTP server on Node's own modules: no dependencies, with node:test.",
    run: "node src/server.js",
    check: "node --test",
    files: NODE_SERVER,
  },
  {
    id: "go-server",
    name: "Go server",
    target: "server",
    kind: "native",
    stack: "Go · net/http",
    description: "An HTTP server on net/http: routes, a JSON 404 and go test.",
    run: "go run .",
    check: "go test ./...",
    files: GO_SERVER,
  },
  {
    id: "desktop-client",
    name: "Desktop app",
    target: "client",
    kind: "cross-platform",
    stack: "Electron · Vite",
    description: "One desktop app for Windows, macOS and Linux, with a bridged preload.",
    run: "pnpm start",
    check: "pnpm test",
    files: DESKTOP_CLIENT,
  },
  {
    id: "mobile-client",
    name: "Mobile app",
    target: "client",
    kind: "cross-platform",
    stack: "Capacitor · Vite",
    description: "One phone app for iOS and Android, built from the same page.",
    run: "pnpm android",
    check: "pnpm test",
    files: MOBILE_CLIENT,
  },
];

/** The catalogue as the wire answers it — files stay server-side: a client
    picking a template needs what it is, never the text it writes. */
export type ProjectTemplateSummary = Omit<ProjectTemplate, "files">;

export function listProjectTemplates(): ProjectTemplateSummary[] {
  return PROJECT_TEMPLATES.map(({ files: _files, ...summary }) => summary);
}

export function getProjectTemplate(id: string): ProjectTemplate | undefined {
  return PROJECT_TEMPLATES.find((template) => template.id === id);
}

/** A template id a caller named, or undefined. An unknown id is refused
    (`ensureTemplate` below), never treated as "no template" — a client that
    asked for the Go scaffold and got an empty folder would not know. */
export function resolveTemplate(id: string | null | undefined): ProjectTemplate | undefined {
  if (id === null || id === undefined || id === "") return undefined;
  return getProjectTemplate(id);
}

/**
 * Write a template's files into `cwd` for a project being created.
 *
 * The directory is the project's and may already exist (an empty folder the
 * person made, or one `createProject` has just created): it is made if absent,
 * and must be empty. A directory with anything in it is refused with a 409
 * rather than merged into — scaffolding on top of a repository someone already
 * has is not a thing the person asked for, and a half-written template beside
 * their files is worse than a sentence saying which directory was not empty.
 *
 * `cwd` is resolved first so a relative path writes where the project will
 * actually point, and each file's parent is made as the path needs it (`src/`,
 * `electron/`, `test/`).
 */
export function installTemplate(template: ProjectTemplate, cwd: string): TemplateFile[] {
  const root = resolve(cwd);
  if (existsSync(root)) {
    const entries = readdirSync(root);
    if (entries.length > 0) {
      throw new HttpError(
        `cannot scaffold "${template.name}" into ${cwd}: the directory is not empty`,
        409,
      );
    }
  } else {
    mkdirSync(root, { recursive: true });
  }
  const files = renderTemplate(template, root);
  for (const file of files) {
    const target = join(root, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content, "utf8");
  }
  return files;
}

/** The template a create asked for, or a 400 whose message lists the ids that
    exist. Null/undefined is "no template", the plain directory project. */
export function ensureTemplate(id: string | null | undefined): ProjectTemplate | undefined {
  if (id === null || id === undefined || id === "") return undefined;
  const template = getProjectTemplate(id);
  if (!template) {
    throw new HttpError(
      `unknown template "${id}" — the templates are ${PROJECT_TEMPLATES.map((t) => t.id).join(", ")}`,
      400,
    );
  }
  return template;
}
