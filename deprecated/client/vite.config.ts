import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";
import path from "path";
import { execFileSync } from "node:child_process";
import { BOOT_COLORS } from "./src/lib/boot-colors";
// The app's one version lives in the root manifest — the harness is one
// product deployed together, and /api/meta reads the same file.
import rootPkg from "../../package.json" with { type: "json" };
// The iOS launch images and the media query each one answers to, written by
// scripts/render-icons.mjs (`pnpm icons`) — injected into <head> below rather
// than kept in index.html, where 72 <link> lines would bury the splash.
import splashImages from "./src/lib/splash-images.json" with { type: "json" };

// `pnpm dev:tunnel` sets this. Behind a Cloudflare quick tunnel the page is
// https on port 443, but Vite's HMR client derives its socket from the dev
// server's own port — it would try wss://<tunnel host>:5173 and never connect.
const tunnelled = !!process.env.DAEDALUS_TUNNEL;

// https://vite.dev/config/
/* The persisted query cache's buster (see src/lib/queries/persist.ts): a
   dumped cache is only safe to rehydrate into the build that wrote it, since
   what a query's data *is* can change with a release. One value per build, so
   a deploy drops every device's dump exactly once. */
const buildId = `${rootPkg.version}-${Date.now().toString(36)}`;

/* The commit this bundle was built from, drawn beside the wordmark (shell/
   brand.tsx). Read once per build/dev start. A tree with no git history (a
   source tarball, a copy without .git) has none to report, and the
   client then draws nothing rather than a placeholder. */
function readCommit(): { hash: string; subject: string; date: string } | null {
  try {
    const [hash, date, subject] = execFileSync(
      "git",
      ["log", "-1", "--format=%h%x00%cI%x00%s"],
      { cwd: import.meta.dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
      .trim()
      .split("\0");
    return hash ? { hash, date: date ?? "", subject: subject ?? "" } : null;
  } catch {
    return null;
  }
}

export default defineConfig({
  define: {
    __APP_COMMIT__: JSON.stringify(readCommit()),
    __QUERY_CACHE_BUSTER__: JSON.stringify(buildId),
    __APP_VERSION__: JSON.stringify(rootPkg.version),
  },
  build: {
    /* Monaco is authored against a modern baseline and its workers are ES
       modules. */
    target: "esnext",
    chunkSizeWarningLimit: 4000,
  },
  worker: { format: "es" },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "daedalus:ios-launch-images",
      transformIndexHtml: () =>
        splashImages.map((img) => ({
          tag: "link",
          attrs: { rel: "apple-touch-startup-image", href: img.href, media: img.media },
          injectTo: "head" as const,
        })),
    },
    VitePWA({
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      // lib/pwa.ts calls `registerSW` from `virtual:pwa-register` itself, so
      // that it can also schedule the periodic update check; injecting a
      // second registration script would just register the same worker twice.
      injectRegister: null,
      // "prompt", not "autoUpdate": an update swaps the precache, so taking it
      // silently can break a lazy import in the page that is already running,
      // and it reloads the tab out from under a turn in progress. lib/pwa.ts
      // offers it instead and applies it when the user says so.
      registerType: "prompt",
      // Bump the URL so installed Android PWAs do not keep the previous
      // manifest's dark system-chrome colors after an update.
      manifestFilename: "manifest-v2.webmanifest",
      devOptions: {
        enabled: true,
        type: "module",
        navigateFallback: "index.html",
      },
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,svg,png,woff2,webmanifest}"],
        /* The editor is deliberately NOT precached. Monaco and its language
           workers are the better part of fifteen megabytes, reached only by
           opening the IDE panel, and precaching them would make the install an
           order of magnitude bigger for every reader who only reads
           transcripts. Offline, the IDE is the one surface that does not open;
           everything else still does.

           Excluded by name rather than by size, because the names are Monaco's
           own entry points and stay stable across builds: `maximumFileSize…`
           alone would let the smaller ones (the CSS, the codicon font) in and
           then *warn* about the big ones, which vite-plugin-pwa treats as a
           failed build. The threshold below stays as the backstop for anything
           the app itself grows. */
        globIgnores: [
          /* iOS reads a launch image once, at "Add to Home Screen", and keeps
             it; 72 PNGs no page ever requests have no place in a precache. */
          "**/splash/**",
          "**/assets/editor.api-*.js",
          "**/assets/vs-*.js",
          "**/assets/vs-*.css",
          "**/assets/editor-*.css",
          "**/assets/*.worker-*.js",
          "**/assets/editor.worker.start-*.js",
          "**/assets/codicon-*.ttf",
        ],
        /* 6 MiB: the pages are no longer lazy (`components/routes.tsx`), so the
           entry chunk carries the route tree and measures ~4.5 MB. The old 4 MiB
           backstop stopped the build at that asset; this stays the backstop for
           what the app grows past — anything genuinely outside the app's shell
           (Monaco, above) is still excluded by name. */
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
      },
      manifest: {
        // `id` is what a browser uses to decide whether an install is THIS app
        // rather than a new one; without it the identity is start_url, so a
        // change to that orphans everyone's installed copy.
        id: "/",
        name: "Daedalus",
        short_name: "Daedalus",
        description: "AI agent harness",
        lang: "en",
        dir: "ltr",
        display: "standalone",
        // Browsers that don't do `standalone` fall to `minimal-ui` (a back
        // button and a URL bar) rather than all the way back to a browser tab.
        // `window-controls-overlay` lets a Windows install draw its title bar
        // over the window controls, but only takes effect once the app reserves
        // the space with env(titlebar-area-*) and declares drag regions (it
        // does neither yet, so it currently changes nothing visible).
        display_override: ["window-controls-overlay", "standalone", "minimal-ui"],
        orientation: "any",
        scope: "/",
        start_url: "/",
        // The service worker focuses an open window instead of opening a second
        // one when a notification is clicked; without this, tapping the app icon
        // does NOT do the same thing, and the user ends up with two instances of
        // a single-instance app. Same rule, both entry points.
        launch_handler: { client_mode: "navigate-existing" },
        // The one thing "new thread" needs is a route — see actions.newDraftThread,
        // which mints the id client-side — so the long-press menu can reach it
        // without the app having to be running first.
        shortcuts: [
          { name: "New thread", short_name: "New", url: "/?new=1" },
        ],
        categories: ["developer", "productivity", "utilities"],
        /* A manifest cannot follow the palette selected at runtime, so use the
           light baseline here. Android uses these values for the installed
           app's system chrome before the page can update its theme-color meta;
           choosing dark would make every light-mode install start with a black
           status bar. ThemeProvider updates the live meta color after startup. */
        theme_color: BOOT_COLORS.light,
        background_color: BOOT_COLORS.light,
        icons: [
          // A maskable icon alone gets letterboxed where the platform wants a
          // plain one, so both purposes are listed rather than shared.
          { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          {
            src: "/icon-512-maskable.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
    }),
  ],
  server: {
    // Reach the dev server by whatever name the machine has — a LAN IP from a
    // phone, a tunnel hostname, a container alias. Vite otherwise answers a
    // Host header it does not recognise with "Blocked request".
    //
    // This turns off Vite's DNS-rebinding protection: while `pnpm dev` runs, a
    // page on any site the browser visits can point a hostname it controls at
    // this port and read what the dev server serves. That is source, not
    // secrets — the server URL and token live in localStorage on whatever
    // origin you actually use — but it is why this is a dev-only setting and
    // not something to carry into a deployment.
    allowedHosts: true,
    // No point allowing every hostname if the socket only answers on loopback.
    host: true,
    // The tunnel terminates TLS and forwards to plain http here, so the port
    // and scheme the browser must use are the tunnel's, not ours.
    ...(tunnelled ? { hmr: { protocol: "wss" as const, clientPort: 443 } } : {}),
  },
  // `vite preview` has its own host allowlist, separate from `server`. It is
  // what `pnpm dev:serve --preview` runs behind Tailscale Serve, which forwards
  // the tailnet hostname in Host — unlisted, that is answered with "Blocked
  // request" and the phone sees nothing. Same dev-only reasoning as `server`.
  preview: {
    allowedHosts: true,
    host: true,
  },
  resolve: {
    /* One Monaco per page: two copies would be two theme registries and two
       language registries, and a model created by one would be invisible to
       the other. */
    /* And one highlight.js: `lowlight` pins its own copy, so the grammars
       `lib/highlight.ts` imports directly came from a different version than
       the core they were being registered into — two engines in the entry
       chunk, and a grammar authored against the newer one running inside the
       older. */
    dedupe: ["monaco-editor", "highlight.js"],
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      /* The one module the browser imports from the server for its *value*
         rather than its types. `@daedalus/protocol` stays type-only (it is
         mapped in tsconfig alone, and deliberately not here); this is the pure
         function both ends have to run so a chip's forecast and the bridge's
         branch cannot disagree about the same file. */
      "@daedalus/delivery": path.resolve(import.meta.dirname, "../../server/src/delivery.ts"),
      /* The wire contract's numbers, frozen into this bundle at build time so
         it can compare them with what each server reports (lib/compat.ts). */
      "@daedalus/compat": path.resolve(import.meta.dirname, "../../server/src/compat.ts"),
      /* Output speed, folded the same way the server folds the row it hands
         over on `caught_up` — one function, so the live figure and the
         persisted one cannot disagree. */
      "@daedalus/tps": path.resolve(import.meta.dirname, "../../server/src/tps.ts"),
      /* The peak-schedule grammar, run at both ends for the same reason `tps`
         is: the composer's badge and any server reading of one schedule must
         not be two implementations. */
      "@daedalus/peak": path.resolve(import.meta.dirname, "../../server/src/peak.ts"),
      /* The browser panel's socket contract: the frame header's encode/decode
         runs at both ends, so the server's writer and the panel's reader are
         one implementation of one byte layout. */
      "@daedalus/browser-protocol": path.resolve(import.meta.dirname, "../../server/src/browser-protocol.ts"),
    },
  },
});
