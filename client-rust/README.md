# client-rust

The Daedalus client on [GPUI](https://gpui.rs), Zed's UI framework. One crate, two targets: a desktop app and an
installable web page. It speaks the same routes and sockets as the React `client/`, which stays the reference for
behaviour and copy. How it looks and moves is its own.

## Run it

```bash
cargo run -- --server http://localhost:4001 --token <token>   # desktop
trunk serve                                                   # web, on port 4003 of every interface
trunk build --release                                         # web, into dist/
```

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
```

It needs `lld`, `llvm` and Node in WSL, and nothing installed on Windows: GPUI's shaders are compiled by the Direct3D
compiler that comes with it. The result is one file with no installer. It needs the Visual C++ runtime (`VCRUNTIME140.dll`),
which a clean Windows may not have. It is not signed, so SmartScreen may ask once.
Its settings are in `%APPDATA%\daedalus-client-rust`. A server in WSL answers at `http://localhost:<port>`.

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

## Where things are

| Files | What they hold |
| --- | --- |
| `index.html` `web/` | The page, its splash and the download it shows (`boot.js`), the manifest and the service worker |
| `net` `wire` `compat` `platform` `web` `disk` | HTTP, sockets, row shapes, the version gate, and the few things each target does its own way |
| `store` `live` `cache` `fold` | What the server knows, one thread's connection, the copy of it kept on the device, and the reducer that turns updates into a transcript |
| `prefs` `keys` `theme` `ui` `assets` | What this device prefers, the shortcut table, colours and sizes, and the shared controls |
| `alive` | The gesture each sidebar icon plays, part by part, when the pointer comes to it |
| `motion` `float` `sheet` `toast` | How things move, everything that opens over the page, dialogs that menus can open from inside, and short news at the top of it |
| `shell` `caption` `sidebar` `palette` `route` `pages` | The window and its own title bar, and the one table from a path to its page |
| `dock` `tabs` `splits` `panel` | Tabs and splits: what they are and where they go, how they are drawn, the tree both docks share, and what a panel says on its tab |
| `thread_dock` | The panels inside a thread: cards beside the transcript, each with a capsule of signs instead of tabs, and where each kind opens |
| `thread` `transcript` `tools` `asks` `composer` `calls` `trace` | A thread: what it said, what it did, what it asks, what you write. `composer/queue` is what waits over the box, `composer/activity` who and what is still at work, `composer/readings` the marks in its row and what each opens on, `composer/run` what it wears while a turn runs. `todos` is the one reader of a thread's checklist |
| `details` `rail` `asides` | What stands beside it: the inspector's sections, the turns down its edge, and the small windows opened on a passage |
| `steps` `groups` `panes` `views` | A step as the web client draws it: a line that opens into a card, how steps fold into a group with a ribbon of their marks, and what is inside an opened one |
| `arrivals` | When a live turn's steps are let onto the page, and which are new to it. A port of `client/src/lib/arrival-queue.ts`: change the pacing in both |
| `project` `changes` `inbox` `graph` | The workspace pages. `changes` is one turn's; a project's are `ide` |
| `terminal` `terminal_text` `terminal_keys` | A shell: the panel, what is read off its screen, and the row of keys under it |
| `browser` `browser_input` | The project's browser, streamed from the server, and what the pointer and the keys say to it |
| `ide/` | A project's files and its source control. `Ide::page` is a tab, `Ide::beside` is for a dock next to a thread; both fit any width |
| `library/` | The file library as an explorer, on Settings > Files |
| `board/` | The task board: `model` is the pure part with its tests, `data` the rows and the writes, one file for each layout, and `detail`, `newtask`, `dialogs` and `fields` for what opens over them |
| `signals/` | Signals: the list and its tabs, a run, settings, the dialogs |
| `builder/` | The visual editor of a signal's flow. Its logic is held to the React builder's own answers (`node scripts/builder-snapshot.mjs --check`) |
| `settings` `appearance` `server_settings` `records` `mcp` | Settings. `records` is the one list-and-form page behind every library |
| `folder` | A path on the server, completed as it is typed. The React client's `PathInput` |
| `lang` `openui` | Generated views: the language and its components |
| `suggest` | What an answer offers next, under its turn: follow-ups, project commands, replies, files and other agents to ask |
| `flow` | The one flowchart: the thread graph and drawn charts, on the canvas, wires and cards of the signal builder |
| `wheel` | A push of the wheel or a finger, kept to one direction |
| `assistant` | The assistant panel and the page tools it is given |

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
- A line of a menu has a glyph or a mark of its own, unless it is a plain value among others. A small dialog's first line
  is `ui::heading`.
- The sidebar and every page are drawn from cache while something else moves, so a view that reads an entity has to
  observe it, or it will not notice the change.
- A browser page has only the fonts in `assets/fonts`. `scripts/fonts.py` cuts the terminal's: a character none of them has
  is an empty box.
- `vendor/` holds four GPUI crates with changes of ours, which a GPUI upgrade has to carry along (`diff -r` against the registry shows them):
  - the two renderers have a `backdrop` module, because GPUI cannot blur what stands behind a box. `ui::frost` and `ui::haze`
    ask for it, and both have to answer it the same way. The wgpu one also keeps punctuation in the font of its word;
  - `gpui` lays out text that reads from right to left (`text_system/direction.rs`): rows are cut in reading order;
  - `gpui` also says how long each frame took (`Window::watch_frames`), for `frames`;
  - `gpui-base` stands paragraphs, lists, tables and text boxes on the side their words start from, and looks up the bounds
    of a line without walking all of them, which was most of what a frame of scrolling cost. It also takes the colours of
    headings, strong words and list markers from `theme` (`set_prose_tints`).
- Structure comes from space and a quiet ground (`c.well`), not from a line round the box. A line is for what floats, what is
  picked and what is written in.
- What scrolls takes its wheel through `wheel`, so a push sideways cannot also move the page up.
- `API` and `MIN_SERVER_API` in `src/compat.rs` mirror `server/src/compat.ts`. A test reads both.
- A change to how updates fold is made in the React reducer first, then the snapshots are regenerated from it.

## Not here yet

What the React client has and this one does not:

- **Threads:** the native workflow graph, browser and image tool views, MCP
  prompts and resources in the composer, autocorrect, screen recording, the peak-price indicator, site icons under
  a web search, a subagent's latest steps under its line.
- **Workspace:** the desktop app's own browser in the panel, dragging a sidebar row into the dock, several servers in
  one list, choosing from the file library in a logo field, voice and files in the signal
  assistant's box, a rich editor for a task's description.
- **Device:** sounds, vibration, push notifications while the app is closed, voice notes on the desktop, installers and
  updates, the SSH connect dialog, the first-run wizard.
