# Releasing the Rust client

How `client-rust/` gets to people: the web app on your own server or on Vercel, the desktop app as a
download, and how each of them is updated afterwards. Commands run from `client-rust/` unless they say otherwise.

| | Web | Desktop | Android |
| --- | --- | --- | --- |
| Build | `trunk build --release` | `node scripts/release-windows.mjs`, or `cargo build --release` on Linux | `node scripts/release-android.mjs` |
| What comes out | Static files in `dist/` | A Windows installer, or one program on Linux | An APK, and its library as a zip |
| Where it goes | Any https host, at the root of its own domain | The update address, which is also where people download it | The update address |
| How an update arrives | By itself: the open page offers **Reload** | Windows: by itself, the app offers **Restart**. Linux: by hand | By itself: the app offers **Restart**, or **Install** when the wrapper has changed |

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
`node scripts/serve.mjs`, which builds into `target/serve-dist`.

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

`deprecated/client/vercel.json` belongs to the React client. Do not reuse it: its files live under `/assets/`, and here it would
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

Once per machine, from WSL: `cargo install cargo-xwin --locked`, and have `lld`, `llvm`, `nsis` and Node installed.

Two things are fixed when the program is built, so they come first:

- **The update address**, `DAEDALUS_UPDATE_URL`, exported or in `deprecated/client/.env`. It is the one the Electron app uses. A build
  without it works and never updates itself.
- **The signing key.** Its public half is `update.pub`, in the repository. The private half is
  `~/.config/daedalus/client-rust-update.key` on the machine that releases, or wherever `DAEDALUS_UPDATE_KEY` points. **Keep
  a copy of it.** Installed apps accept no other key, so without it everyone has to install by hand once more. In a fork,
  make your own with `node scripts/release-windows.mjs --new-key`.

```bash
node scripts/release-windows.mjs             # target/windows-release/Daedalus-Rust-Setup-<version>.exe
```

Run that installer to try it. It needs no administrator, puts the app in `%LOCALAPPDATA%\Programs\Daedalus Rust` with a
Start menu entry and an uninstaller, and lives beside the Electron app. The Visual C++ runtime is inside the program.

It has no Windows signature, so SmartScreen warns the first time: More info, then Run anyway. See [Signing](#signing).
Updates the app fetches itself do not go through SmartScreen.

### Signing

Microsoft's [comparison](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options) has the
current prices and rules. In December 2026:

| Way | Cost | Who | SmartScreen |
| --- | --- | --- | --- |
| Azure Artifact Signing | About $10 a month | Organisations in listed countries; individuals in the US and Canada only | Warns until the program is known |
| OV certificate | About $150-300 a year | Anyone | The same |
| Microsoft Store, as MSIX | Free | Anyone | No warning, but it needs MSIX packaging, which we do not have |

An EV certificate costs more and no longer skips the warning. Sign the installer before its hash is taken, in
`scripts/release-windows.mjs`: the update is checked against the finished file.

## Desktop: Linux and macOS

**Linux.** Build on the oldest distribution you support, because the program needs at least the glibc it was built with.

```bash
cargo build --release                  # Wayland
cargo build --release --features x11   # and X11; needs libxkbcommon-x11-dev and libx11-xcb-dev
tar -C target/release -czf daedalus-linux-x64.tar.gz daedalus-client
```

**macOS.** Not set up: there is no build script, bundle, signing or notarisation, and nobody has tried it.

## Desktop: publish

```bash
node scripts/release-windows.mjs --publish
```

This copies the installer and `client-rust-windows.json` into `deprecated/client/dist/`, which the update address serves, and every
installed app is offered it. A copy stays in `deprecated/client/release/rust/`, because building the React client empties `dist/` and
puts it back from there. If the address is another host, upload those two files to it, the `.json` last.

People download the first one from `<update address>/Daedalus-Rust-Setup-<version>.exe`.

## Desktop: updates

To ship one: raise `version` in `Cargo.toml`, build, try it, `--publish`. Only a higher version is offered. On each PC:

1. The app looks 5 seconds after it starts and every 6 hours, or when someone presses **Check for updates** in Settings, About.
2. It downloads the newer installer in the background and checks it against the signature and the hash.
3. It says **Version x is ready**, with **Restart**. Nothing restarts by itself; Settings, About keeps the button.
4. Restart closes the app, runs the installer without a window and opens the new version. If the files cannot be
   replaced, the old version opens again.

A program that was only copied, not installed, does not update itself and says so in Settings, About. Servers and settings
are kept through updates and an uninstall: `%APPDATA%\daedalus-client-rust` on Windows, `~/.config/daedalus-client-rust` on Linux.
So is what pages of the Browser panel keep on Windows, logins included: `%LOCALAPPDATA%\daedalus-client-rust\browser`.

**Going back.** An older version is never offered. Release the old code under a higher version, or run the older installer.

**Linux** has no installer and no updates: people replace the file.

**A server that no longer accepts the app's `API` number** stops it with "This app needs an update", and that screen has
the update button too.

The React client's Electron app has an updater of its own on the same address (`docs/pwa-and-notifications.md`). The two
do not read each other's files.

## Android

Once per machine: what [the README](../client-rust/README.md#the-android-app) lists for the build, and `zip`. The update
address and the signing key are the Windows app's. There is one more thing to keep a copy of, `~/.android/debug.keystore`:
Android installs an APK over the app only when both are signed with the same certificate, and the release script refuses any
other.

```bash
node scripts/release-android.mjs             # target/android-release/Daedalus-Rust-<version>.apk
node scripts/release-android.mjs --publish
```

A release is three files: the app's library as a zip, the APK, and `client-rust-android.json`, which names both and is signed.
People download the first APK from `<update address>/Daedalus-Rust-<version>.apk` and allow their browser to install it.
Only arm64 phones are built for, on Android 8 or newer.

**Updates.** The app looks 5 seconds after it is opened, every 6 hours while it is, and from Settings, About. With Android's
Data Saver on it only looks when asked.

1. When the installed wrapper can run the new library it downloads the zip, checks it and says **Version x is ready**, with
   **Restart**. That starts the app again on the new library. Someone who does not press it gets it the next time the app starts.
2. When it cannot, it downloads the APK and offers **Install**, and Android asks. Servers and settings are kept either way.

**When a new version does not start.** It is on trial until it has drawn and gone on for 5 seconds. If it crashes, takes over
30 seconds or fails to get there in 3 starts, the last version that worked is back and says so. That version is not offered
again by itself, but **Check for updates** gives it another try. Release the fix under a higher version.

**The wrapper's number.** It is the APK's `versionCode`. After a change to `android/`, to gpui-mobile's Java or to
`update.pub`, the release script stops until you run it with `--new-wrapper`, which raises the number in
`android/wrapper.json`. Commit that file. Installed apps with a lower number are then given the APK.

**From the WebView app.** It reads the same manifest and has wrapper `14` or lower, so it takes the native APK as any new
wrapper, once the release has a higher version than the one it runs. The first release from here needs
`--new-wrapper` once. The new app takes over the old one's servers and settings on its first start.

## When the server changes too

`src/compat.rs` and `server/src/compat.ts` hold the same two numbers, and a test compares them. For a change that breaks
older clients:

1. Release clients that understand both the old and the new shape, web and desktop.
2. Update the server and raise `API` in both files.
3. Raise the server's `MIN_CLIENT_API` only once people have the new **desktop** app. The web app gets there by itself;
   everyone on an older desktop build is locked out until they update.

The full rules are in `docs/protocol.md` under "Versioning".
