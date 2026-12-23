# Releasing the Rust client

How `client-rust/` gets to people: the web app on your own server or on Vercel, the desktop app as a
download, and how each of them is updated afterwards. Commands run from `client-rust/` unless they say otherwise.

| | Web | Desktop |
| --- | --- | --- |
| Build | `trunk build --release` | `scripts/windows.sh`, or `cargo build --release` on Linux |
| What comes out | Static files in `dist/` | One program |
| Where it goes | Any https host, at the root of its own domain | A download page or a GitHub release |
| How an update arrives | By itself: the open page offers **Reload** | By hand: the person downloads the new one |

Neither build has a server address in it. A person enters the server URL and token on the connect screen, so one
build works for every install.

## Before any release

1. Commit what you are releasing. A build from uncommitted files cannot be made again.
2. Raise `version` in `Cargo.toml`. It is what Settings shows and what Windows shows in the file's properties.
   It is separate from the version in the root `package.json`.
3. Run the checks:

```bash
cargo test
cargo check --target wasm32-unknown-unknown
cargo check --target x86_64-pc-windows-msvc
node scripts/fold-snapshot.mjs --check
node scripts/themes.mjs --check
```

The first of them also rewrites the version in `Cargo.lock`; commit both files.

## The server has to be on https

A page on https cannot call a server on plain http, so a hosted web client needs the harness server on https too.
The desktop app has no such rule.

Put a proxy in front of port 4001. It has to pass WebSockets (`/ws`, `/events`, `/terminal`):

```nginx
# /etc/nginx/conf.d/daedalus-upgrade.conf
map $http_upgrade $connection_upgrade { default upgrade; '' close; }
```

```nginx
# /etc/nginx/sites-available/daedalus-api
server {
  listen 80;
  server_name api.example.com;
  # A socket carries the token in its address, which an access log would keep.
  access_log off;
  client_max_body_size 0;

  location / {
    proxy_pass http://127.0.0.1:4001;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_buffering off;
    proxy_read_timeout 1h;
  }
}
```

This puts the server on the internet with only its token in front of it, and whoever holds the token can run commands
on that machine. Keep it on a VPN or a private network if you can. CORS needs no setup: the server allows every origin.

## Web: build

Once per machine:

```bash
rustup target add wasm32-unknown-unknown
cargo install trunk --locked
```

Every release:

```bash
trunk build --release
grep -c buildFailure dist/index.html    # has to print 0
```

The `grep` is there because `trunk serve` writes to the same `dist/` and leaves its live-reload script in the page.
If it prints anything else, stop `trunk serve` and build again. To keep both, run the dev server with
`trunk serve --dist target/serve-dist`.

What any host has to do:

- **Serve it at the root of a domain.** Paths start with `/`, so `example.com/app/` does not work. Do not share
  a domain with the React client either: both register `/sw.js` and one would replace the other.
- **Answer unknown pages with `index.html`**, so `/t/<id>` opens.
- **Answer a missing file with 404, never with `index.html`.** The service worker keeps what a hashed name answers,
  so a page served under a `.wasm` name would be kept as the program.
- **Leave `index.html` and `sw.js` uncached**, and cache the hashed `.js` and `.wasm` for good.
- **Compress `application/wasm`.** It is about 21 MB, and about 9 MB with gzip.
- **Change nothing in the files.** The page names a hash for each, so a proxy that minifies or injects scripts breaks it.

## Web: your own server

```nginx
# /etc/nginx/sites-available/daedalus-app
server {
  listen 80;
  server_name app.example.com;
  root /var/www/daedalus-app;

  gzip on;
  gzip_vary on;
  gzip_types application/wasm application/javascript text/javascript image/svg+xml;

  location ~ "^/[^/]+-[0-9a-f]+(_bg)?\.(js|wasm)$" {
    try_files $uri =404;
    add_header Cache-Control "public, max-age=31536000, immutable";
  }
  location /snippets/ {
    try_files $uri =404;
    add_header Cache-Control "no-cache";
  }
  location ~ "^/[^/]+\.[a-z0-9]+$" {
    try_files $uri =404;
    add_header Cache-Control "no-cache";
  }
  location / {
    try_files /index.html =404;
    add_header Cache-Control "no-cache";
  }
}
```

Turn both sites on and give them certificates. `certbot` edits the two files to listen on 443:

```bash
sudo ln -s /etc/nginx/sites-available/daedalus-{api,app} /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d app.example.com -d api.example.com
```

Upload, now and for every update. The page goes last, so nobody is sent to files that are not there yet:

```bash
rsync -a --exclude index.html --exclude .trunk-lock dist/ user@host:/var/www/daedalus-app/
rsync -a dist/index.html user@host:/var/www/daedalus-app/
```

Old hashed files stay behind for pages that were loading during the upload. Clear them a day or so later, from the
same `dist/`: `rsync -a --delete --exclude .trunk-lock dist/ user@host:/var/www/daedalus-app/`.

## Web: Vercel

Only the web client goes there. The harness server runs agents as long-lived processes, so it stays on your machine,
on https as described earlier.

Build here and upload the result. Having Vercel build from Git would mean installing Rust and compiling the whole crate
there on each push, inside its 45-minute limit.

Once, make a folder outside the repo. It holds the project link, which a build or `cargo clean` would delete:

```bash
npm i -g vercel && vercel login
mkdir -p ~/daedalus-web
```

Save this as `~/daedalus-web/vercel.json`:

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "framework": null,
  "installCommand": null,
  "buildCommand": null,
  "outputDirectory": ".",
  "rewrites": [
    {
      "source": "/((?!snippets/|[^/]+\\.[a-z0-9]+$).*)",
      "destination": "/index.html"
    }
  ],
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        {
          "key": "Cache-Control",
          "value": "no-cache"
        }
      ]
    },
    {
      "source": "/([^/]+-[0-9a-f]{12,16}(?:_bg)?\\.(?:js|wasm))",
      "headers": [
        {
          "key": "Cache-Control",
          "value": "public, max-age=31536000, immutable"
        }
      ]
    }
  ]
}
```

`client/vercel.json` belongs to the React client. Do not reuse it: its files live under `/assets/`, and here it would
answer a missing `.wasm` with the page.

Every release:

```bash
rsync -a --delete --exclude .vercel --exclude vercel.json --exclude .trunk-lock dist/ ~/daedalus-web/
vercel --cwd ~/daedalus-web deploy           # a preview address, to try it
vercel --cwd ~/daedalus-web deploy --prod    # the real one
```

The first run asks for a project name. Add your domain in the project's settings, under Domains. Vercel compresses wasm
by itself.

## Web: check it

```bash
APP=https://app.example.com
WASM=$(curl -s $APP/ | grep -o '/daedalus-client-[0-9a-f]*_bg\.wasm' | head -1)
curl -sI $APP/t/test | head -1                                   # 200
curl -sI $APP/daedalus-client-0000000000000000_bg.wasm | head -1 # 404
curl -sI $APP$WASM | grep -iE 'content-type|cache-control'       # application/wasm, immutable
curl -s https://api.example.com/api/health                       # "ok":true
```

Then open the app, enter `https://api.example.com` and the token, and open a thread. If the list loads but nothing is
live, the proxy is not passing WebSockets. The connect screen suggests `http://<this host>:4001`, which is only right
for a local setup.

A `?server=&token=` link works here too, but its first request puts the token in the web host's logs. On a host you do
not run, type the token instead.

## Web: updates

Build, check and upload again. Nothing else is needed:

1. An open page asks for a newer build a minute after it opens, every 15 minutes, and when someone comes back to it
   after more than 5. It does not ask while the browser is saving data.
2. The service worker downloads the new build beside the running one and checks every file against its hash.
3. The page says **A new version is ready**, with **Reload**. Nothing reloads by itself. Opening the app afresh also gets
   the new build.

Rust compiles to one file, so each update downloads the whole program again.

**Going back.** Builds are told apart by their hashes, not their versions, so an older one is offered like any other.
On Vercel find the older deployment with `vercel --cwd ~/daedalus-web ls` and run
`vercel --cwd ~/daedalus-web rollback <its address>`. After a rollback Vercel stops moving the domain to new deployments,
so the next release also needs `vercel --cwd ~/daedalus-web promote <new address>`. On your own server upload the older `dist/`, which means keeping it:
`cp -a dist ~/daedalus-builds/<version>` after each release.

## Desktop: Windows

From WSL, once: `cargo install cargo-xwin --locked`, and have `lld`, `llvm` and Node installed.

```bash
scripts/windows.sh
VERSION=$(cargo metadata --no-deps --format-version 1 | node -pe 'JSON.parse(require("fs").readFileSync(0)).packages[0].version')
mkdir -p target/publish
cp target/x86_64-pc-windows-msvc/release/daedalus-client.exe target/publish/Daedalus-$VERSION-x64.exe
(cd target/publish && sha256sum Daedalus-$VERSION-x64.exe > Daedalus-$VERSION-x64.exe.sha256)
```

Before you send it to anyone:

- **It needs Microsoft's Visual C++ runtime.** The program loads `VCRUNTIME140.dll`, which many PCs have and a clean
  Windows may not. Put the [x64 redistributable](https://aka.ms/vs/17/release/vc_redist.x64.exe) beside the
  download, and try the program once on a clean Windows.
- **It is not signed.** SmartScreen warns until it is known, and a person has to choose More info, then Run anyway.
  See [Signing](#signing).
- **There is no installer.** People keep the file where they like and pin it themselves.

### Signing

Microsoft's [comparison](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options) has the
current prices and rules. In December 2026:

| Way | Cost | Who | SmartScreen |
| --- | --- | --- | --- |
| Azure Artifact Signing | About $10 a month | Organisations in listed countries; individuals in the US and Canada only | Warns until the program is known |
| OV certificate | About $150-300 a year | Anyone | The same |
| Microsoft Store, as MSIX | Free | Anyone | No warning, but it needs MSIX packaging, which we do not have |

An EV certificate costs more and no longer skips the warning. Sign the file before making its `.sha256`.

## Desktop: Linux and macOS

**Linux.** Build on the oldest distribution you support, because the program needs at least the glibc it was built with.

```bash
cargo build --release                  # Wayland
cargo build --release --features x11   # and X11; needs libxkbcommon-x11-dev and libx11-xcb-dev
tar -C target/release -czf daedalus-linux-x64.tar.gz daedalus-client
```

**macOS.** Not set up: there is no build script, bundle, signing or notarisation, and nobody has tried it.

## Desktop: publish

A GitHub release gives every version a permanent address. The tag has its own prefix, so it cannot be mistaken for a
release of the harness:

```bash
gh auth login    # once
gh release create client-rust-v$VERSION target/publish/Daedalus-$VERSION-x64.exe* \
  --title "Daedalus desktop $VERSION" --notes "What changed"
```

Push the release commit first, or the tag lands on whatever GitHub has. If the repository is private, only people with
access to it can download; for anyone else put the files on your web server, in a folder of their own outside
`/var/www/daedalus-app`, which the clean-up there empties.

## Desktop: updates

**Today they are by hand.** The app does not look for a newer version. Tell people there is one; they close the
app, replace the file and open it again. Servers and settings are kept, because they live elsewhere:
`%APPDATA%\daedalus-client-rust` on Windows, `~/.config/daedalus-client-rust` on Linux. Going back is the same with the
older file.

**The only thing that forces an update** is a server that no longer accepts the app's `API` number. The app then says
"This app needs an update" and stops there.

### Not built: updates by themselves

In the order worth building:

1. **Say there is one.** Publish a `latest.json` with the version, address, SHA-256 and notes. The app reads it at start
   and every few hours, and shows the notice the web app shows, with **Download**. This alone removes the need to tell people.
2. **Install it.** Download beside the running program, check it, swap the two and start again. Windows does not let a
   running program be overwritten but does let it be renamed. The file has to carry a signature checked against
   a key inside the app: a hash from the same host as the download proves nothing if that host is taken over.
3. **An installer**, for a Start menu entry, an uninstaller and the Visual C++ runtime.

The React client's Electron app already updates itself (`docs/pwa-and-notifications.md`), but its feed is for
Electron's own updater and cannot be used here.

## When the server changes too

`src/compat.rs` and `server/src/compat.ts` hold the same two numbers, and a test compares them. For a change that breaks
older clients:

1. Release clients that understand both the old and the new shape, web and desktop.
2. Update the server and raise `API` in both files.
3. Raise the server's `MIN_CLIENT_API` only once people have the new **desktop** app. The web app gets there by itself;
   everyone on an older desktop build is locked out until they download.

The full rules are in `docs/protocol.md` under "Versioning".
