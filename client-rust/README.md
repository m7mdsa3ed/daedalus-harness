# client-rust

The Daedalus client on [GPUI](https://gpui.rs), Zed's UI framework. One crate, two targets: a desktop app and an
installable web page. It speaks the same routes and sockets as the React `client/`, which stays the reference for
behaviour and copy. How it looks and moves is its own.

## Run it

```bash
cargo run -- --server http://localhost:4001 --token <token>   # desktop
trunk serve                                                   # web, on port 4003 of every interface
node scripts/serve.mjs                                        # the same, and a failed build shows its errors on the page
trunk build --release                                         # web, into dist/
```

Trunk tells the page only that cargo failed. `scripts/serve.mjs` takes the flags of `trunk serve`, builds into
`target/serve-dist`, and puts the compiler's errors in `build-status.json` there for `scripts/serve/overlay.js` to draw.
Anyone who can open the page can read them, source lines and paths included.

It also compresses what another device downloads (`scripts/serve/front.mjs`): brotli over https, gzip over plain http,
which is all a browser asks for there. A debug wasm of 73 MB is 15 MB or 19 MB on the way. Trunk listens on a free port
of `127.0.0.1` behind it, and a page opened on `localhost` is sent everything as it is. `--tls-*` flags turn this off.

Without the flags it opens on the connect screen. The web build also takes the React client's `?server=&token=` link.
`DAEDALUS_CLIENT_DIR` moves where the desktop app keeps its settings; `--open /t/<id>` opens on a page.

| Target | Needs |
| --- | --- |
| Web | `rustup target add wasm32-unknown-unknown`, [Trunk](https://trunkrs.dev). WebGPU, with WebGL2 as the fallback |
| Windows | From WSL: `scripts/windows.sh`, below. On Windows: Rust with the MSVC toolchain and `cargo build --release` |
| Linux | Wayland. X11 is `--features x11` and needs `libxkbcommon-x11-dev` and `libx11-xcb-dev` to link |

`.cargo/config.toml` links with `gcc` by name on Linux, because the first `cc` on PATH is not a compiler on every machine.
Builds are large: about 2.5 GB for a desktop debug build and 15 GB with every target and profile. `cargo clean` gives it
back, and `CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0` keeps every target together near 6 GB.

### The Windows app from WSL

```bash
cargo install cargo-xwin --locked   # once; the first build then downloads Microsoft's CRT and SDK libraries (1.2 GB)
scripts/windows.sh                  # target/x86_64-pc-windows-msvc/release/daedalus-client.exe
scripts/windows.sh --debug          # quicker to rebuild, and it logs to a console
node scripts/release-windows.mjs    # the installer, in target/windows-release/; needs `nsis` and the signing key
```

It needs `lld`, `llvm` and Node in WSL, and nothing installed on Windows: GPUI's shaders are compiled by the Direct3D
compiler that comes with it. The result is one file that needs nothing else, the C runtime included. An installed copy keeps itself
up to date (`src/update.rs`); one that was only copied does not. Neither is signed for Windows, so SmartScreen may ask once.
Its settings are in `%APPDATA%\daedalus-client-rust`. A server in WSL answers at `http://localhost:<port>`.

### The Android app

```bash
scripts/android.sh             # android/app/build/outputs/apk/debug/app-debug.apk
scripts/android.sh --install   # and onto the phone adb sees
node scripts/release-android.mjs   # the signed release, in target/android-release/; needs `zip` and the signing key
```

It is the web build inside a WebView (`android/`), which draws as often as the screen does: Chrome on Android holds a page
to 60 frames a second unless a finger is down. It asks for the phone's highest refresh rate; a phone set to 60 may still
refuse. `Frame times` has one more line there, `Phone`: how often Android lets the app draw, and the mode the screen is in. When
`Phone` is at 60 the phone is what holds it; when only `Screen` is, the WebView is. It needs JDK 21, an SDK with platform 36 and `client/node_modules`, whose Capacitor it shares.
Its server address is typed in, since `localhost` is the phone. It is a debug build.

A phone that is somewhere else is reached over Tailscale, with `Wireless debugging` on in its Developer options:

```bash
adb pair <tailscale ip>:<pairing port> <code>   # once for each computer; the window with the code has to stay open
adb connect <tailscale ip>:<port>               # the port under "IP address & Port", which is another one
adb devices -l                                  # it has to say "device"; after "offline", disconnect and connect again
export ANDROID_SERIAL=<tailscale ip>:<port>     # when adb sees more than one
adb install -r target/android-release/Daedalus-Rust-<version>.apk   # one that is built already
scripts/android.sh --install                    # or build it first
```

The pairing is kept, but the port can change whenever Wireless debugging is turned on again, so look at it each time. Turn it
off afterwards. `install -r` keeps the app's data as long as the APK is signed with the same key; if Android refuses the
signature, do not uninstall to get past it, because that deletes the data.

A released one keeps itself up to date (`Updates.java`): it swaps in newer web files, and asks for a new APK only when the
wrapper has changed. The wrapper is everything in `android/` but the web files. After changing it run
`node scripts/release-android.mjs --new-wrapper`, which raises the number in `android/wrapper.json`; a release refuses without it.
A page that calls something new on `DaedalusPhone` is such a change too, because an older wrapper does not have it.

It shows notifications while it is closed, once the server has a Firebase app for it (`fcm.android`, in the README of the
repository): `src/push.rs` here, `Notices.java`, `Notice.java` and `Messages.java` there. How it works is in
`docs/pwa-and-notifications.md`.

`dist/` is static files: serve it over https with every unknown path answered by `index.html`. The service worker is
registered everywhere but `localhost` and `127.0.0.1`; `http://app.localhost:<port>` is how to try it locally.
An open page has it bring in a newer build in the background, and offers a reload once all of it is here. It tells builds apart
by the `integrity` hashes Trunk writes into `index.html`, so leave those on.

Hosting the web app, publishing the desktop one and updating both: [`docs/client-rust-release.md`](../docs/client-rust-release.md).

## Check it

```bash
cargo test
cargo check --target wasm32-unknown-unknown
cargo check --target x86_64-pc-windows-msvc
node scripts/fold-snapshot.mjs --check   # the fold still answers what the React reducer does
node scripts/themes.mjs --check          # the themes still are the React client's
```

After adding an `i!("name")` run `node scripts/icons.mjs`, which copies that icon into `assets/`.
`i!("name+0-2")` is only the first and third shapes of it, for an icon that moves in parts (`alive`).

Settings, Appearance, Interface, `Frame times` keeps a live count over the app on every target (`frames`): `Screen` is how often
a frame is asked for, `App` how many are drawn, `Draw` what one takes to lay out and paint and `Present` to hand over, each with
its longest of the last half second. What the GPU does afterwards is not in it.

`Performance testing`, under it, lets an agent run fixed tests on this device while the app is open (`perf`). The harness
operations are `perf_devices`, `perf_run` and `perf_result`. A test plays on sample threads and moves the page itself, so
the delay of a real finger and the phone's own keyboard are not in it. Compare runs of a release build on one device: a debug
build says `debug`, and its times are not the app's. A page that is reloaded during a test never answers, and its run fails
after three minutes.

## Where things are

| Files | What they hold |
| --- | --- |
| `index.html` `web/` | The page, the loading page drawn in the app's layout until its first frame (change it with `shell`, `sidebar` and `tabs`), the download it shows (`boot.js`), the manifest and the service worker |
| `net` `wire` `compat` `platform` `web` `disk` | HTTP, sockets, row shapes, the version gate, and the few things each target does its own way |
| `store` `live` `cache` `fold` | What the server knows, one thread's connection, the copy of it kept on the device, and the reducer that turns updates into a transcript |
| `prefs` `keys` `theme` `ui` `assets` | What this device prefers, the shortcut table, colours and sizes, and the shared controls |
| `alive` | The gesture each sidebar icon plays, part by part, when the pointer comes to it |
| `motion` `float` `sheet` `toast` | How things move, everything that opens over the page, dialogs that menus can open from inside, and short news at the top of it |
| `shell` `caption` `sidebar` `palette` `route` `pages` | The window and its own title bar, and the one table from a path to its page |
| `dock` `tabs` `splits` `panel` | Tabs and splits: what they are and where they go, how they are drawn, the tree both docks share, and what a panel says on its tab |
| `thread_dock` | The panels inside a thread, beside the transcript: cards or panes that meet at a line, as the page is set, each with a capsule of signs instead of tabs, and where each kind opens |
| `thread` `transcript` `tools` `asks` `composer` `calls` `trace` | A thread: what it said, what it did, what it asks, what you write. `composer/queue` is what waits over the box, `composer/activity` who and what is still at work, `composer/readings` the marks in its row and what each opens on, `composer/run` what it wears while a turn runs. `todos` is the one reader of a thread's checklist, and draws it wherever it stands |
| `details` `rail` `asides` | What stands beside it: the inspector's sections, the turns down its edge, and the small windows opened on a passage |
| `steps` `groups` `panes` `views` | A step as the web client draws it: a line that opens into a card, how steps fold into a group with a ribbon of their marks, and what is inside an opened one. `tools/web` reads a web search or a fetch, `panes/web` draws it |
| `arrivals` | When a live turn's steps are let onto the page, and which are new to it. A port of `client/src/lib/arrival-queue.ts`: change the pacing in both |
| `project` `changes` `inbox` `graph` | The workspace pages. `changes` is one turn's; a project's are `ide` |
| `terminal` `terminal_text` `terminal_keys` | A shell: the panel, what is read off its screen, and the row of keys under it |
| `browser` `browser_input` | The project's browser, streamed from the server, and what the pointer and the keys say to it |
| `ide/` | A project's files and its source control. `Ide::page` and `Ide::changes` are one of them in a tab; `Ide::beside` is both at once, a thread's workbench laid out as VS Code is (`workbench`), about the checkout the thread works in. All fit any width. What an answer says is worked out once for it (`Git`, `Log`, `Laid`), and `state::hear` tells a view of the routes it reads and of nothing else |
| `library/` | The file library as an explorer, on Settings > Files |
| `board/` | The task board: `model` is the pure part with its tests, `data` the rows and the writes, one file for each layout, and `detail`, `newtask`, `dialogs` and `fields` for what opens over them |
| `signals/` | Signals: the list and its tabs, a run, settings, the dialogs |
| `builder/` | The visual editor of a signal's flow. Its logic is held to the React builder's own answers (`node scripts/builder-snapshot.mjs --check`) |
| `settings` `appearance` `server_settings` `records` `mcp` | Settings. `records` is the one list-and-form page behind every library |
| `folder` | A path on the server, completed as it is typed. The React client's `PathInput` |
| `update` | How the installed apps are updated: all of it on Windows, and what the page shows of it on Android, where `android/`'s `Updates`, `Release` and `Builds` do it. `scripts/release-*.mjs` and `scripts/windows-setup.nsi` are the other half |
| `push` | Notifications of the Android app: gives each server this phone's address, and opens what a tap leads to |
| `lang` `openui` | Generated views: the language and its components |
| `suggest` | What an answer offers next, under its turn: follow-ups, project commands, replies, files and other agents to ask |
| `flow` | The one flowchart: the thread graph and drawn charts, on the canvas, wires and cards of the signal builder |
| `wheel` | A push of the wheel or a finger, kept to one direction |
| `voice` `gesture` | The microphone, which one of us has at a time, and the motions of a phone that ask for the assistant. Only the web build listens |
| `assistant` | The assistant, an island at the foot of the window, and the page tools it is given. It is dark over a light page too: `theme::dark` draws what is in it in the dark side of the theme |

Rules that are easy to break:

- Sizes go through `crate::theme::px`, which follows the reader's text size, never `gpui_kit::px`. The exceptions are
  the terminal and canvas drawing.
- Everything that opens over the page goes through `float`: `Button::menu`, `.context(...)`, `float::dialog`, `float::view`.
  It is one shape that grows out of the control and turns into whatever comes next. Do not use Kit's `PopupMenu`,
  `Popover` or `open_dialog`.
- Movement is a spring from `motion`, which can be sent elsewhere halfway: `follow` for a value, `Glider` for a highlight
  shared by rows, `shared` for a thing that is drawn in another place, `turning` for an icon that becomes another,
  `Outline` for the box of a panel, `opening` for something that makes its own room as it comes. Each of them already
  obeys the reader's calm setting.
- Whether a step has just come is what `arrivals` says, never its timestamps: those are the server's clock.
- A panel's four edges are sprung, never its place and its size: the edge it hangs by has to stand still.
- A phone (`ui::narrow`) has no strip: `Dock::pills` floats over the page, and `tab_menu` is the only place there that names what is in front.
  A key that a wide window puts in a corner of the page goes into that menu on a phone, not beside the pills.
  A finger there is a `Pull`: down brings the list of every tab, across goes to the tab beside when it is let go of.
- A line of a menu has a glyph or a mark of its own, unless it is a plain value among others. A small dialog's first line
  is `ui::heading`.
- The sidebar and every page are drawn from cache while something else moves, so a view that reads an entity has to
  observe it, or it will not notice the change.
- Anything that loops goes through those, never through `motion::round` or `motion::pace` on a page: those draw the whole view
  some thirty times a second, which is a dropped frame each time on a phone.
- What is slow only the first time is done unseen after the page has settled (`Shell::warm_up`): the sidebar, `tools::patterns`,
  `COMMON_CODE` and `views::sample`.
- A browser page has only the fonts in `assets/fonts`. `scripts/fonts.py` cuts the terminal's: a character none of them has
  is an empty box.
- `vendor/` holds four GPUI crates with changes of ours, which a GPUI upgrade has to carry along (`diff -r` against the registry shows them):
  - the two renderers have a `backdrop` module, because GPUI cannot blur what stands behind a box. `ui::frost` and `ui::haze`
    ask for it, and both have to answer it the same way. The wgpu one also keeps punctuation in the font of its word;
  - the wgpu renderer draws in the format a browser shows its canvas in (`surface_configuration`). In another one, Chrome on a
    phone makes and throws away a texture as large as the screen in every frame;
  - `gpui` lays out text that reads from right to left (`text_system/direction.rs`): rows are cut in reading order;
  - `gpui` thins out what is in a box that scrolls sideways at a side with more past it (`SideFade` in `scene.rs`). A box with
    `overflow_x_scroll` has it anyway; one that clips and is moved through its handle asks with `fade_sides()`;
  - `gpui` moves by itself what never stands still, without drawing its view again: letters that are lit or roll
    (`with_glyph_motion`) and shadows, quads and paths that a closure paints again before a present (`paint_moving`, `Moving`
    in `scene.rs`). `motion::lit`, `motion::pulse`, `motion::rolling` and `composer/run.rs` are made of them;
  - `gpui` has `Entity::kept`, a cached view that also stays as it was drawn when a cached view around it is drawn again. It
    has to notify for everything it shows. A thread's rows and its composer are kept;
  - `gpui` draws at once after a tap only when the tap changed the focus, which is what the web keyboard waits for;
  - `gpui` also says how long each frame took (`Window::watch_frames`), for `frames`;
  - `gpui` lets a touch that lands on a fling too slow to see be a tap (`CATCH_FLING_VELOCITY` in `gestures.rs`);
  - `gpui-base` keeps the highlights of the last code blocks (`recent_highlights` in `text/node.rs`), so scrolling back to one is cheap, and lets the app call its highlighter
    (`TextViewDefaults::code_block_highlighter`) to warm it;
  - `gpui-base` stands paragraphs, lists, tables and text boxes on the side their words start from, and looks up the bounds
    of a line without walking all of them, which was most of what a frame of scrolling cost. It also takes the colours of
    headings, strong words and list markers from `theme` (`set_prose_tints`), and parses the first text of a view at once
    up to 64 KB: a list keeps the height a row had the first time, and that was the height of nothing. A text box says
    `Change` while a word is being composed, which on Android is every word; a listener that rewrites its own box waits
    for `is_composing` to be over.
- Structure comes from space and a quiet ground (`c.well`), not from a line round the box. A line is for what floats, what is
  picked and what is written in.
- What scrolls takes its wheel through `wheel`, so a push sideways cannot also move the page up.
- `API` and `MIN_SERVER_API` in `src/compat.rs` mirror `server/src/compat.ts`. A test reads both.
- A change to how updates fold is made in the React reducer first, then the snapshots are regenerated from it.

## Not here yet

What the React client has and this one does not:

- **Threads:** the native workflow graph, browser and image tool views, MCP
  prompts and resources in the composer, autocorrect, screen recording, the peak-price indicator,
  a subagent's latest steps under its line.
- **Workspace:** the desktop app's own browser in the panel, dragging a sidebar row into the dock, several servers in
  one list, choosing from the file library in a logo field, voice and files in the signal
  assistant's box, a rich editor for a task's description.
- **Device:** sounds, vibration outside the assistant, push notifications while the app is closed, voice notes and talking to the assistant on the desktop, an installer and
  updates on Linux and macOS, the SSH connect dialog, the first-run wizard.
