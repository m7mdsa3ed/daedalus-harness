# client-rust

The Daedalus client on [GPUI](https://gpui.rs), Zed's UI framework. One crate, two targets: a desktop app and an
installable web page. The Android app is the same crate, drawn natively (`scripts/android.sh`, below). It speaks the same routes and sockets as the React `deprecated/client/`, which is deprecated: work on the
interface is done here only. `deprecated/client/` and [`docs/client.md`](../docs/client.md) are read for how something behaves that
this one [does not have yet](#not-here-yet). How it looks and moves is its own.

## Run it

```bash
cargo run -- --server http://localhost:4001 --token <token>   # desktop
trunk serve                                                   # web, on port 4003 of every interface
node scripts/serve.mjs                                        # the same, and a failed build shows its errors on the page
trunk build --release                                         # web, into dist/
```

Trunk tells the page only that cargo failed. `scripts/serve.mjs` takes the flags of `trunk serve`, builds into
`target/serve-dist`, and puts the compiler's errors in `build-status.json` there for `scripts/serve/overlay.js` to draw.
Anyone who can open the page can read them, source lines and paths included. It also builds without line numbers, which
is quicker; `CARGO_PROFILE_DEV_DEBUG=line-tables-only` in front of it, or plain `trunk serve`, has them in a panic's stack.

Both watch only what `[watch]` in `Trunk.toml` lists. A new folder the build reads has to be added there. After an editor
or git has replaced `Cargo.toml`, `Cargo.lock` or `index.html` once, a later change to it waits for the next save in a listed folder.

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
| Android | `rustup target add aarch64-linux-android`, an NDK r25 or newer in `ANDROID_NDK_HOME`, an SDK with platform 36, JDK 21 |

`.cargo/config.toml` links with `gcc` by name on Linux, because the first `cc` on PATH is not a compiler on every machine.
Builds are large: about 2.5 GB for a desktop debug build and 15 GB with every target and profile. `cargo clean` gives it
back, and `CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0` keeps every target together near 6 GB.

### The Windows app from WSL

```bash
cargo install cargo-xwin --locked   # once; the first build then downloads Microsoft's CRT and SDK libraries (1.2 GB)
scripts/windows.sh                  # target/x86_64-pc-windows-msvc/release/daedalus-client.exe
scripts/windows.sh --quick          # a release without its slow optimizations, in target/x86_64-pc-windows-msvc/quick/
scripts/windows.sh --debug          # quicker to rebuild, and it logs to a console
scripts/windows.sh --perf           # build, and start a second copy for performance tests
node scripts/release-windows.mjs    # the installer, in target/windows-release/; needs `nsis` and the signing key
```

It needs `lld`, `llvm` and Node in WSL, and nothing installed on Windows: GPUI's shaders are compiled by the Direct3D
compiler that comes with it. The result is one file that needs nothing else, the C runtime included. An installed copy keeps itself
up to date (`src/update.rs`), and says a newer version is ready in a dialog with the server's changelog; one that was only copied does not. Neither is signed for Windows, so SmartScreen may ask once.
Its settings are in `%APPDATA%\daedalus-client-rust`. A server in WSL answers at `http://localhost:<port>`.

The Browser panel there has a browser of its own beside the server's: WebView2, the engine Windows brings along and keeps up to
date. Where a Windows 10 does not have it, the panel is the server's as everywhere else. What pages keep, logins included, is
in `%LOCALAPPDATA%\daedalus-client-rust\browser`, a profile for each project. The project's agents use it too while the app has it (`src/local.rs`, `src/webview/cdp.rs`): the app says so to
the server on `/browser-host`, and answers for the browser what the engine only answers for a page. They get no file of this computer
and open no `file:` address. When the app closes they go on in the server's browser, with other tabs and logins. A screen reader does not find what is in a page.

### The Android app

```bash
scripts/android.sh                        # the test build, com.daedalus.rust.gpui
scripts/android.sh --install              # and onto the phone adb sees
scripts/android.sh --quick                # without the slow optimizations; goes with --install
DAEDALUS_APP_SUFFIX= scripts/android.sh   # the app under its real id
node scripts/release-android.mjs          # the signed release, in target/android-release/; needs `zip` and the signing key
```

The app is the crate itself, built as a library for arm64 and drawn by GPUI through `gpui-mobile` (`vendor/gpui-mobile`).
`android/` is the Java around it: `MainActivity` gives the library a surface, touches, keys and the keyboard, and each other
class is one thing only Android can do. The library loads from there, not from Android, so that a downloaded one can take
its place. Its server address is typed in, since `localhost` is the phone. It is signed with the debug key.

Rust calls a `static String method(Activity, String, byte[])` in Java and Java answers with one native message, both in
`src/droid/bridge.rs` and `Bridge.java`. A feature hears of the activity's life by listening from its `attach`, so
`MainActivity` is left alone. Android can build a second activity before it has ended the first: whatever an old one says
on its way out must not be applied to the new one.

A WebView is still used where a page draws better than the app can: previews of files, and playing and cutting a screen
recording. The first start over the old WebView app takes over what that one kept (`Takeover.java`): servers, tabs,
drafts and settings. Cached threads are not carried over.

A phone that is somewhere else is reached over Tailscale, with `Wireless debugging` on in its Developer options:

```bash
adb pair <tailscale ip>:<pairing port> <code>   # once for each computer; the window with the code has to stay open
adb connect <tailscale ip>:<port>               # the port under "IP address & Port", which is another one
adb devices -l                                  # it has to say "device"; after "offline", disconnect and connect again
export ANDROID_SERIAL=<tailscale ip>:<port>     # when adb sees more than one
adb install -r target/android-release/Daedalus-Rust-<version>.apk
```

The pairing is kept, but the port can change whenever Wireless debugging is turned on again, so look at it each time. Turn it
off afterwards. `install -r` keeps the app's data as long as the APK is signed with the same key; if Android refuses the
signature, do not uninstall to get past it, because that deletes the data.

A released one keeps itself up to date (`Updates.java`): it brings in a newer library, and asks for a new APK only when what
is around the library has changed. After changing that (`android/`, gpui-mobile's Java or `update.pub`) run
`node scripts/release-android.mjs --new-wrapper`, which raises the number in `android/wrapper.json`; a release refuses
without it. The test build never updates itself.

It shows notifications while it is closed, once the server has a Firebase app for it (`fcm.android`, in the README of the
repository): `src/push.rs` and `src/droid/notices.rs` here, `Notices.java`, `Notice.java`, `Messages.java` and `Urgent.java` (the full screen, with `Halo.java` and
`Again.java`) there. How it works is in `docs/pwa-and-notifications.md`.

`dist/` is static files: serve it over https with every unknown path answered by `index.html`. The service worker is
registered everywhere but `localhost` and `127.0.0.1`; `http://app.localhost:<port>` is how to try it locally.
An open page has it bring in a newer build in the background, and offers a reload once all of it is here. It tells builds apart
by the `integrity` hashes Trunk writes into `index.html`, so leave those on.

Back, the phone's or the browser's, goes through `Shell::back`: what lies over the page first (a menu, a sheet, the assistant,
the drawer, the list of tabs, a panel over a conversation), then back in the tab, then to the tab that was in front before.
Only then does it leave the app. `web::backs` hears it, which in the Android app is `src/droid/web.rs`.

Hosting the web app, publishing the desktop one and updating both: [`docs/client-rust-release.md`](../docs/client-rust-release.md).

## Check it

```bash
cargo test
cargo check --target wasm32-unknown-unknown
cargo check --target x86_64-pc-windows-msvc
```

Tests build without optimization or line numbers (`[profile.test]`), and quickly only with the incremental cache: leave
`CARGO_INCREMENTAL=0` off. A failed test still says its file and line; `CARGO_PROFILE_TEST_DEBUG=line-tables-only` gives a backtrace its lines.

No test sleeps for a movement. What is drawn reads its time from `src/instant.rs`, and a test moves that on with
`instant::pass(16)` for each frame it draws. Something new that moves takes its `Instant` from there too, or a test cannot see it arrive.

After adding an `i!("name")` run `node scripts/icons.mjs`, which copies that icon into `assets/`.
`i!("name+0-2")` is only the first and third shapes of it, for an icon that moves in parts (`alive`).

Settings, Appearance, Interface, `Frame times` keeps a live count over the app on every target (`frames`): `Screen` is how often
a frame is asked for, `App` how many are drawn, `Draw` what one takes to lay out and paint and `Present` to hand over, each with
its longest of the last half second. What the GPU does afterwards is not in it.

`Performance testing`, under it, lets an agent run fixed tests on this device while the app is open (`perf`). The harness
operations are `perf_devices`, `perf_run` and `perf_result`. A test plays on sample threads and moves the page itself, so
the delay of a real finger and the phone's own keyboard are not in it. `split` stands three long threads, with their steps open and code in
every answer, in three panes of the dock, and measures them while they only count time, while one or all of them write, while
one is scrolled beside the others, while the sidebar opens and closes, and on news of the app. Its panes have no message box. On Windows,
`scripts/windows.sh --perf` puts a new build beside the installed app to be measured; run it again after each change and
compare with the run before, on the same window size. Compare runs of a release build on one device: a debug
build says `debug`, and its times are not the app's. A page that is reloaded during a test never answers, and its run fails
after three minutes.

## Where things are

| Files | What they hold |
| --- | --- |
| `index.html` `web/` | The page, the loading page drawn in the app's layout until its first frame (change it with `shell`, `sidebar` and `tabs`), the download it shows (`boot.js`), the manifest and the service worker |
| `net` `wire` `compat` `platform` `web` `disk` | HTTP, sockets, row shapes, the version gate, and the few things each target does its own way |
| `store` `live` `cache` `fold` | What the server knows, one thread's connection, the copy of it kept on the device, and the reducer that turns updates into a transcript. A thread is held from its newest part on (`Thread::part`), and `fold/part` puts each page before it above that: whoever counts something over all of a thread adds what is not held, or says so |
| `prefs` `look` `keys` `theme` `ui` `assets` | What this device prefers, what of the look is the theme's and what was set here, the shortcut table, colours and sizes, and the shared controls. `Prefs` holds the look that is on, already resolved, so nothing that draws asks which of the two it came from |
| `cursor` `hints` `cheatsheet` | The keyboard: what a key means in a list (`cursor::step`), the letters over everything that can be clicked, and every shortcut on one sheet. `keys` has the table they and Settings are made from |
| `alive` | The gesture each sidebar icon plays, part by part, when the pointer comes to it |
| `motion` `float` `sheet` `toast` | How things move, everything that opens over the page, dialogs that menus can open from inside, and short news at the top of it |
| `shell` `caption` `sidebar` `palette` `route` `pages` | The window and its own title bar, and the one table from a path to its page |
| `project_rail` | The column of projects beside the sidebar, off until it is turned on in Settings, Appearance, Interface. `project_rail::scope` is the one word on which project the thread list keeps to. `rail` is another thing: the turns down the edge of a thread |
| `coming` | What stands in for what is still on its way: bars in the shape of rows, names, figures, charts, conversations and pages of words. `pages::waiting` puts one where a route's answer will be |
| `dock` `tabs` `splits` `panel` | Tabs and splits: what they are and where they go, how they are drawn, the tree both docks share, and what a panel says on its tab. `tabs/list` is every tab of a strip as a list: the panel under the strip's arrow, and the page a finger pulls down on a phone. `tabs/strip` is a strip that holds more tabs than it has room for: the wheel, a tab carried to its end, the keyboard, and what is said for tabs out of sight |
| `tab_groups` | Groups of tabs in a strip, which the React client no longer has: which tabs are in one, what it goes by, how a strip is filed (`prefs::Filing`: by project, agent or kind), and the panel its chip opens |
| `thread_row` | A thread's row on two lines: its mark on a tile, its name, and under it how it is doing, its project and its model. The sidebar draws it once Settings, Appearance, Interface, Thread rows is on Two lines (`prefs::RowLook`), a phone's page of tabs follows that, and the panel under a strip's arrow always has it. A change to the row is made there, never in one of the lists |
| `thread_dock` | The panels inside a thread, beside the transcript: cards or panes that meet at a line, as the page is set, each with a capsule of signs instead of tabs, and where each kind opens |
| `thread` `transcript` `tools` `asks` `composer` `calls` `trace` | A thread: what it said, what it did, what it asks, what you write. `composer/queue` is what waits over the box, `composer/activity` who and what was sent out and is still at work, `composer/readings` the marks in its row and what each opens on, `composer/run` what it wears while a turn runs, `composer/sharpening` what the box wears while the enhancer rewrites the draft, `composer/picks` the list over it while a `/`, an `@` or a `!` is completed, `composer/picture` the panel an attached picture is cropped and turned in, `composer/screen` a screenshot or a recording of the screen and the panel that one is watched in. `todos` is the one reader of a thread's checklist, and draws it wherever it stands. `plan` is the one reader of what is left of a plan, for Usage too: who runs it, which plan, whose login, and which of a gateway's accounts the thread's model spends |
| `details` `rail` `stuck` `asides` | What stands beside it: the inspector's sections, the turns down its edge, the message that stays at the top while its answer is read, and the small windows opened on a passage |
| `steps` `groups` `panes` `views` | A step: what it says, what it holds, how it folds and how far it has got, how steps fold into a group, and what is inside an opened one. How a step looks and moves is a `Design` in `steps/`, picked in Settings, Appearance, Transcript: `stage`, the default, is one strip for all the work between two things said, which turns into whatever the agent is on; `cards` is the web client's, a line that opens into a card and a group with a ribbon of its steps' marks; `timeline` strings the steps on one line. What a step opens on reads at the size of its title (`panes::worded`, `panes::reading`), with names, fields, tables, code and captions at 12; a pane has no size of its own and does not say again what the line over it says. `tools/web` reads a web search or a fetch, `panes/web` draws it. `tools/google` reads a call on Google's own MCP servers (Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat, Tasks) and `panes/google` draws it as that app: a tool is a line in its app's table there, an app is a table, a hue, a sign and a scene in `panes/google/scene`, and an answer that cannot be read is left to `panes/served`. Folded and open are one drawing there (`slip`): what is in both has a place in each and goes between them by `Turn::t`, so a change to one of its views is made for both ends |
| `workflow` `workflow/` | A workflow run as one card. `workflow` reads the run from the thread and from its own page on the server, `card` draws it in its row and over the message box, `stages` how far it is and its steps as cards, phase by phase along a rail, `gates` what it waits for, may spend and keeps, and `native` the runs that Claude Code does by itself |
| `arrivals` | When a live turn's steps are let onto the page, and which are new to it. A port of `deprecated/client/src/lib/arrival-queue.ts`: change the pacing in both |
| `project` `changes` `inbox` | The workspace pages. `changes` is one turn's; a project's are `ide` |
| `graph` `graph/` | The thread graph, a control room: `room` is what stands in it, worked out from rows alone, `wall` where each bay and thread stands, `watch` the threads that are followed for it (`LiveThread::glance`), and `side` the panel of what waits and what happened. The room is worked out when something in it changed (`Graph::renew`), never while drawing: the wall and the panel are kept views, so moving one draws neither the other nor the room again |
| `terminal` `terminal_text` `terminal_keys` | A shell: the panel, what is read off its screen, and the row of keys under it |
| `browser` `browser_input` `webview` | The Browser panel: the project's browser, streamed from the server, or this computer's own (`webview`, on Windows), and what the pointer and the keys say to either |
| `local` `webview/cdp` | This computer's browser as the project's: one for all its panels, the claim that brings agents to it, and the DevTools protocol they speak |
| `ide/` | A project's files and its source control. `Ide::page` and `Ide::changes` are one of them in a tab; `Ide::beside` is both at once, a thread's workbench laid out as VS Code is (`workbench`), about the checkout the thread works in. All fit any width. What an answer says is worked out once for it (`Git`, `Log`, `Laid`), and `state::hear` tells a view of the routes it reads and of nothing else |
| `zoom` | A picture looked at closely: the wheel, a pinch, a drag and keys make it larger and move it. The Library's page has it, and `zoom::open` puts it over a conversation. A finger is taken before GPUI makes a scroll of it, because GPUI knows no pinch by touch. A picture among other things stands in `ui::frame`, which has its shape |
| `library/` | The file library laid out as the macOS Finder, in a sheet over the page: files are uploaded, managed and attached there. The composer's `From library` opens it (`library::open`), and nothing else does |
| `board/` | The task board: `model` is the pure part with its tests, `data` the rows and the writes, one file for each layout, and `detail`, `newtask`, `dialogs` and `fields` for what opens over them |
| `signals/` | Signals: the list and its tabs, a run, one notification, settings, the dialogs |
| `builder/` | The visual editor of a signal's flow. Its logic is held to `tests/builder/templates.json` |
| `settings` `appearance` `server_settings` `records` `mcp` | Settings. `records` is the one list-and-form page behind every library; `parts` in it says how each form is laid out |
| `model_list` | The models in a profile's form: one line each with its logo and specs, the fields of the one that is open grouped under it, a models.dev search that adds or matches a model, and `LogoInput` — the previewing, searchable models.dev provider logo picker |
| `folder` | A path on the server, completed as it is typed. The React client's `PathInput` |
| `update` | How the installed apps are updated: all of it on Windows, and what the app shows of it on Android, where `android/`'s `Updates`, `Release` and `Builds` do it. `scripts/release-*.mjs` and `scripts/windows-setup.nsi` are the other half |
| `droid` `droid/` | What only the Android app has: the calls to and from Java, and a phone's version of `web` (`droid/web.rs`) |
| `push` | Notifications of the Android app: gives each server this phone's address, and opens what a tap leads to |
| `lang` `openui` | Generated views: the language and its components |
| `suggest` | What an answer offers next, under its turn: follow-ups, project commands, replies, files and other agents to ask |
| `flow` | The one flowchart: the thread graph and drawn charts, on the canvas, wires and cards of the signal builder. `flow/live` is the cards and bays of what is going on, whose light the window moves by itself |
| `wheel` | A push of the wheel or a finger, kept to one direction and started without a jump |
| `refresh` | A page that a finger pulls down to have it read again: how far it comes along, and the gap over it with the mark. `Store::refresh_all` and `LiveThread::refresh` do the asking. For a mouse there is `refresh::key`, which asks for every open conversation too: in the sidebar over the threads, and in the corner of the strip while the sidebar is hidden |
| `recorder` `recorder/` | What records the screen, plays it and cuts it: `screen.js` in a browser, which is the page itself on the web (`page`) and a page of the app's own in WebView2 on Windows (`edge`). On Android `Screen.java` records, and the same script plays and cuts it in a WebView (`droid`) |
| `voice` `gesture` | The microphone, which one of us has at a time, and the motions of a phone that ask for the assistant. The web build listens through the browser and Windows through its own recording calls (`voice/mic`), where a voice model has to be picked; so does Android (`droid/sound`), and Linux and macOS do not. `voice::Line` is both ends of a live conversation: what the microphone hears as it is spoken, and a voice played as it comes. The Android app has no such line yet, so there the assistant records and answers in text. Windows has nothing that takes the voice out of the microphone, so there it hears nothing while the voice speaks |
| `assistant` `assistant/` | The assistant and the page tools it is given. `call` is speaking with it live, over the server's socket; where no live model is picked it records and answers in text. `surface` is what it is drawn on: one shape that grows out of the key that opened it (`assistant::door`) and replaces itself: its one line, the answer, a question or the conversation. A round voice button, the words and the key that ends it stand at the same place in all of them, and what it is doing is drawn in the button (`Mood`). `surface::fit` has the sizes of a line for each place it stands (`Seat`), and `surface::plan` alone says where everything on it stands, from the one edge that stays put. `line` is what it hears and does, each in the place of the last with the letters they share kept. `pages` cuts a long answer into what is shown while it is said |

Rules that are easy to break:

- Sizes go through `crate::theme::px`, which follows the reader's text size, never `gpui_kit::px`. The exceptions are
  the terminal and canvas drawing.
- Everything that opens over the page goes through `float`: `Button::menu`, `.context(...)`, `float::dialog`, `float::view`.
  It is one shape that grows out of the control and turns into whatever comes next. Do not use Kit's `PopupMenu`,
  `Popover` or `open_dialog`.
- A phone's page goes on under its status bar, and what opens over it must not. `platform::room` leaves out only what lies over the
  foot of the window; whoever places or measures something by the height of the window takes `platform::covered(window).0` off the top
  too, as `float` and `sheet` do.
- A right click is also a finger that is held. Whoever answers one calls `cx.stop_propagation()`, as `.context(...)` does:
  without it, letting go of the finger is still a tap.
- Movement is a spring from `motion`, which can be sent elsewhere halfway: `follow` for a value, `Glider` for a highlight
  shared by rows, `shared` for a thing that is drawn in another place, `turning` for an icon that becomes another,
  `Outline` for the box of a panel, `opening` for something that makes its own room as it comes. Each of them already
  obeys the reader's calm setting.
- `.hover(...)` and `.group_hover(...)` come and go over a few frames by themselves (`hover_ease.rs` in `vendor/gpui`): colours, shadows,
  opacity and underlines, the rest at once. Do not add a spring for those. What is lit from `on_hover` or a cursor of a view's own is not
  reached by it, and takes `follow` or a `Glider`.
- Whether a step has just come is what `arrivals` says, never its timestamps: those are the server's clock.
- Every step goes through `ThreadView::step`, which works out where it has got to (`Pose`) and what it holds, and hands both to the
  `Design` the reader picked. What a step does belongs there, once; a design only draws. All of them keep to the same columns
  (`PAD`, `MARK`, `GAP`), because the line about the turn, reports and notes stand on them too, and go out as far as `outset` so that what
  is seen of a step begins where the words of the page do. What a line holds goes through `nested`, a level further in.
  A group is drawn in every frame of a movement, so it reads its calls where they are (`Read`) and never copies them. A new design is a file in `steps/`, a
  name in `prefs::Steps` and in `steps::design`, and a picture in `appearance::DESIGNS`; the tests of `steps` draw each of them.
- A panel's four edges are sprung, never its place and its size: the edge it hangs by has to stand still.
- What moves tabs only says which group each is in (`Tab::group`). `Pane::mend`, which every `Dock::settle` starts with, puts each
  group's tabs in one run and drops a group without any. The strip's scroll counts chips too, so a place in it is looked up in
  `Pane::pieces` and never by a tab's index.
- How a tab is doing is read in `Dock::status` alone. Its dot, the lists of tabs, the chip of a folded group and the mark over an end of
  the strip (`Dock::past`) all say that, so a new state is added there and in `panel::Tone`, whose order is how pressing each one is.
- What a pointer brings out must not be there at all for a finger (`ui::finger`): at no opacity it still takes the tap. It needs a
  second place, as the X of a tab has in the tab's menu.
- Whatever a pointer can do has a key. A drag has one too, or a line in the menu of what is dragged. What opens on a right click is a
  `.context(...)`, which answers Shift+F10 and the menu key by itself once the focus is on the element or in it.
- A `Button` is a stop of the Tab key, and so is a `Switch`. One inside a row of a list says `.skip()`, and what it does is in the row's
  menu as well. Anything else that is clicked goes through `chips::press::stop` (`signals::rows::stop` on a page, `steps::reach` in a
  conversation): `on_click` alone cannot be reached. Enter and Space then click it when they come up, so do not answer them a second time.
- A list is one stop, and the arrows go along it. What a key means there is `cursor::step`, and the cursor is kept by what the row is and
  never by its number. Use what is there: `signals::rows::list` on a page, `press::rows` for a few lines, `press::choices` for a few that
  stand side by side, `Column` in `sidebar`, and `walk` in `board/`, `ide/` and `steps/`. In a conversation one handle is worn by the row
  the cursor is on. A strip of tabs (`Dock::keyed`) and a capsule of panels (`ThreadDock::on_sign`) are one stop each too.
- Where the keyboard is has to be seen: `ui::ring` round a control and `ui::ring_in` inside a row, both through `.focus_visible`, so that a
  press shows neither. When what has the focus goes away, hand the focus on, or it is nowhere. A press on a control leaves the caret in
  the message box (`window.prevent_default()` as it goes down).
- F6 goes round the parts of the window (`dock::Region`, `Shell::step_region`): rail, sidebar, tabs, page, message box. `Dock::enter` is
  where the keyboard goes when a page is come to, and Escape in a list or a strip leads there.
- A bare letter does nothing while something is written. A shell and a browser page have nearly every key themselves (the contexts `Shell`
  and `Page` in `keys`), the Tab key too; F6 and Shift+Escape lead out. Keys that a control answers by itself are listed in
  `keys::LISTED`, or nobody finds them.
- Hints (`Ctrl+;`) put letters on what has a click listener and on every box to write in. A canvas that listens to the mouse by itself
  says what can be pressed with `Window::insert_click_target`.
- A dialog, a menu and a sheet keep the Tab key inside and give the focus back as they close. `float` finds the first field of a dialog; a
  sheet leaves that to whoever opens it.
- A phone (`ui::narrow`) has no strip: `Dock::pills` floats over the page, and `tab_menu` is the only place there that names what is in front.
  A key that a wide window puts in a corner of the page goes into that menu on a phone, not beside the pills.
  A finger there is a `Pull`: down brings the list of every tab, across moves the page and the one beside it (`Slide`), and goes there when it is let go of.
- News lies at the top (`toast`): under the header on a wide window, over its pills on a phone. `shell::notify` says what happened on a
  thread, `News` is its kind (colour, sound, what can be answered), and a request is taken back by its tag when `StoreEvent::Settled` comes.
- What a finger can pull down to have it read again is wrapped in `refresh::pulled`. One finger pulls where nothing under it has more above it,
  so a box that scrolls needs nothing for that. A canvas that a finger moves has to stop the scroll, or its page is left out of
  `pages::pulls` and its panel out of `thread_dock`'s `Kind::pulls`. Two fingers pull a conversation from anywhere, and ask for it alone.
  What a page holds at its top (`stuck`) goes inside the wrapper, or it would stand still over the mark.
- A line of a menu has a glyph or a mark of its own, unless it is a plain value among others. A small dialog's first line
  is `ui::heading`.
- The sidebar and every page are drawn from cache while something else moves, so a view that reads an entity has to
  observe it, or it will not notice the change.
- Anything that loops goes through those, never through `motion::round` or `motion::pace` on a page: those draw the whole view
  some thirty times a second, which is a dropped frame each time on a phone.
- What is still on its way is bars in its own shape and place (`coming`, `ui::skeleton`), never a wheel, a word, a nought or a list that
  says it is empty, and it ends when a route fails: `pages::waiting` says why and offers to try again. `ui::spinner` is for what somebody
  started and waits on: a key at work, an upload, a shell that opens.
- What is slow only the first time is done unseen after the page has settled (`Shell::warm_up`): the sidebar, `tools::patterns`,
  `COMMON_CODE` and `views::sample`.
- A browser page has only the fonts in `assets/fonts`. `scripts/fonts.py` cuts the terminal's: a character none of them has
  is an empty box.
- `vendor/gpui-mobile` is the Android platform, with changes of ours: Back is its own key, the app's host loop, insets,
  keyboard traits, mouse and hardware keys. It is upstream's at `a6d4262`.
- `vendor/` also holds five GPUI crates with changes of ours, which a GPUI upgrade has to carry along (`diff -r` against the registry shows them):
  - the two renderers have a `backdrop` module, because GPUI cannot blur what stands behind a box. `ui::frost` and `ui::haze`
    ask for it, and both have to answer it the same way. The wgpu one also keeps punctuation in the font of its word;
  - the d3d11 renderer can cut a hole in the window's picture (`hole.rs`), and `Window::paint_native_hole` in `gpui` asks for one. What
    the app has put under the picture is seen there, and what is drawn after the hole lies over it. A window has two places to
    compose something in; the picture takes the upper one, so that the lower is free for the pages of `webview`;
  - the wgpu renderer draws in the format a browser shows its canvas in (`surface_configuration`). In another one, Chrome on a
    phone makes and throws away a texture as large as the screen in every frame;
  - `gpui` lays out text that reads from right to left (`text_system/direction.rs`): rows are cut in reading order;
  - `gpui` thins out what is in a box that scrolls sideways at a side with more past it (`SideFade` in `scene.rs`). A box with
    `overflow_x_scroll` has it anyway; one that clips and is moved through its handle asks with `fade_sides()`;
  - `gpui` moves by itself what never stands still, without drawing its view again: letters that are lit or roll
    (`with_glyph_motion`) and shadows, quads and paths that a closure paints again before a present (`paint_moving`, `Moving`
    in `scene.rs`). `motion::lit`, `motion::pulse`, `motion::rolling` and `composer/run.rs` are made of them;
  - `gpui` eases hover styles (`elements/hover_ease.rs`, laid on in `Interactivity::refine_hovered`). An element keeps how far it has come
    with its state, and one without an id under its place among the others (`Window::unnamed_hover`). It draws its view again until it is
    there, never for a finger, and not at all when the reader wants it calm (`App::set_hover_eases`, which `motion::set_calm` calls);
  - `gpui` has `Entity::kept` (and `AnyView::kept`), a cached view that also stays as it was drawn when a cached view around it is drawn again. It
    has to notify for everything it shows. A thread's rows and its composer are kept;
  - the web platform gives the keyboard's text field what an app has changed by itself (`text_input_state_changed`). The
    Browser panel hears of a page's field from the server, and no event of the page's own follows that;
  - `gpui` can slide a cached view (`ViewElement::slides`): while it is on, a view that only comes to stand somewhere else is moved there
    by whole pixels as it was drawn (`Scene::replay`, `Primitive::slide`), with what can be pressed in it. A surface, a native view, a
    tooltip or something that lies over the page has to be drawn again. A thread's rows slide while the sidebar moves (`PageResize`);
  - `gpui-base` does not draw a `SelectableArea` again because it moved, and lets the fade of streamed words wait (`StreamFadesWait`);
  - `gpui` offers a touch as it is, second fingers too, before it makes a tap or a scroll of it (`offer_touch` in
    `window.rs`). A listener that prevents the default keeps it. The Browser panel hands fingers to its page this way;
  - `gpui` draws at once after a tap only when the tap changed the focus, which is what the web keyboard waits for;
  - `gpui` also says how long each frame took (`Window::watch_frames`), for `frames`;
  - `gpui` lets a touch that lands on a fling too slow to see be a tap (`CATCH_FLING_VELOCITY` in `gestures.rs`);
  - `gpui` clicks with the right button for a finger that is held (`Window::right_click_by_touch`). Whoever follows the finger
    comes first (words, text boxes, the terminal, a board's cards), then the menu, and a tooltip last;
  - `gpui` draws what a finger has landed on again in place until it moves, and some thirty times a second for two seconds after
    a scroll (`Window::wake_for_touch`). A phone at rest slows its processor down, and the first frames of a scroll were late;
  - `gpui` keeps what can be clicked in every frame (`Window::click_targets`), replayed for cached views like the tab stops, for `hints`.
    What has a click listener and a box to write in are in it by themselves; anything that listens to the mouse on its own says so with
    `Window::insert_click_target` while it paints, as a linked picture in `gpui-base` does;
  - `gpui` scrolls what a key has given the focus to into sight, by as little as it takes (`bring_focus_into_view` in `div.rs`; a `List`
    through `request_autoscroll`). A box with something lying over its top says how far down with `covered_above`;
  - `gpui_platform_web` takes the key under a letter or a digit that Option composed on a Mac (`key_under_option` in `events.rs`), or no
    shortcut with Alt would answer there;
  - `gpui` says how many fingers are down (`Window::fingers`), though only the first of them scrolls, and whether a scroll has come by
    something with more above it (`Window::passed_scrolled`), since a box that scrolls takes what it can and says nothing. `refresh` asks both;
  - `gpui-base` keeps the highlights of the last code blocks (`recent_highlights` in `text/node.rs`), so scrolling back to one is cheap, and lets the app call its highlighter
    (`TextViewDefaults::code_block_highlighter`) to warm it;
  - `gpui-base` stands paragraphs, lists, tables and text boxes on the side their words start from, and looks up the bounds
    of a line without walking all of them, which was most of what a frame of scrolling cost. It also takes the colours of
    headings, strong words and list markers from `theme` (`set_prose_tints`), and parses the first text of a view at once
    up to 64 KB: a list keeps the height a row had the first time, and that was the height of nothing. A text box says
    `Change` while a word is being composed, which on Android is every word; a listener that rewrites its own box waits
    for `is_composing` to be over, and `set_placeholder`, `set_submit_on_enter` and `set_auto_grow` say nothing when nothing changes: a view that
    sets them while it is drawn was drawn again in every frame after that. Its caret stops blinking once the box is without the focus, blurred
    or not: each blink draws the whole pane again, and boxes that open together take the focus from one another before any is told of a blur;
  - `gpui-base` lays out and paints only the paragraphs in sight of a long text that stands in something that scrolls (`kept_blocks.rs`). What has
    to be drawn to be found switches that off: a selection, the keyboard, a screen reader, a reveal (`skips_blocks` in `state.rs`);
  - `gpui` lets a list that follows its end glide there as it grows (`ListState::set_follow_glide`), which a thread turns off for calm motion;
  - `gpui` tells whoever asked of the plain text it paints (`Window::with_text_painter`), and `gpui-base` makes that text
    selectable with it (`SelectableArea`), which every row of a thread stands in;
  - `gpui_platform_web` takes what is being composed from the `input` event and finds the word it stands in for
    (`composition.rs`). An Android keyboard composes a finished word again to edit it, and it was written a second time.
    It also keeps the fractions of where a pointer is (`FinePosition` in `events.rs`): without them a slow drag on a phone goes in hops.
    Where a page has no `navigator.clipboard`, which is over plain http from another machine, it copies with the older command
    (`copy_by_command` in `platform.rs`): calling what is not there froze the app.
- Structure comes from space and a quiet ground (`c.well`), not from a line round the box. A line is for what floats, what is
  picked and what is written in.
- What scrolls takes its wheel through `wheel`, so a push sideways cannot also move the page up. The 8px that tell a finger's scroll
  from a tap are not in what it hands on, or the page would leap; `wheel::whole` has them, for a gesture that counts how far the hand went.
  A push stays with what it began on: `ui::scroller` asks `wheel::allows`, which says no to a box that the page brought under the pointer.
- `API` and `MIN_SERVER_API` in `src/compat.rs` mirror `server/src/compat.ts`. A test reads both.
- How updates fold, how a workflow run is read from them, the signal builder's logic and the themes came from the React client and
  are this one's own now. A change to one also edits what the tests expect: the `.snapshot.json` beside a journal in `tests/`,
  `tests/builder/templates.json`, or `assets/themes.json` itself. `scripts/*-snapshot.mjs` and `scripts/themes.mjs` write the
  React client's answer back, so they are no longer a check.

## Not here yet

What the React client has and this one does not, and what else still needs `deprecated/client/`, in the order to do it before
`deprecated/client/` can be removed. An entry that is done leaves the list.

**Blocks the removal.** Without these a new install could not be set up, a build would break, or a setting or
notifications would be gone:

1. **First run.** The first page asks for a project and a profile but not for an agent, and the message box opens as soon
   as there is a project, even when no agent can run.
2. **The rest of a profile.** A model cannot be tested before it is used, and a profile that is deleted does not ask which
   one its threads go to. Every other field is in the form.
3. **Push notifications of the web app while it is closed.** The Android app has them.
4. **What a new install opens.** `setup.sh` and `scripts/build.sh` build and serve `deprecated/client/`.
5. **The prompt for generated views.** It is written from `deprecated/client/src/lib/openui/library.tsx`.
6. **Files taken from `deprecated/client/`.** The icons, and code that four of the server's tests
   import. Three things there are not in git: `deprecated/client/dist` is the update address every installed app asks,
   `deprecated/client/release/rust` keeps the releases, and `deprecated/client/.env` holds the address. Move them, and what serves them, first.

**Would be missed, though work goes on without it.** Another way is named where there is one:

7. The SSH connect dialog: a tunnel opened by hand.
8. Voice notes and talking to the assistant on Linux and macOS: the web app.
9. An installer and updates on Linux and macOS: the web app, or on Linux a program replaced by hand.
10. MCP prompts in the composer: only those an agent offers as commands of its own. Resources are there, under `@mcp:`.
11. A project's saved workflows: an agent can list, run and delete them.
12. The transcript of an agent in a workflow that Claude Code runs by itself: only its brief and report.
13. Several servers in one list: one is shown at a time.
14. An agent that gives a page a file, in the browser of the Windows app: the reader chooses the file, or the agent works in the server's.
15. Screen recording on Linux and macOS: the web app, or a recording made with another program, attached. The same for a
    screenshot.
16. Hiding a part of a picture before it is sent: another program. Cropping, rotating and flipping are there (`composer/picture`).
17. On the desktop: a tray icon, a shortcut that starts a thread from any program, a tab in a window of its own.
18. Copying a profile, and sending one to another server: filling it in again.
19. The lists of a board, which group its tasks: labels.

**Can wait:** Insight and Proposed plan as cards, several subagents sent out at once as one card, a subagent's latest
steps under its line, the peak-price indicator, the project a first message seems to belong to, autocorrect, dragging a
sidebar row into the dock, voice and files in the signal assistant's box, the app's own browser on Linux and macOS, rich
text while a task's description is written, choosing a logo from the file library, every colour, font and shape of a
theme of your own, sounds, vibration outside the assistant and a pulled page, putting projects in an order, the details of
a server in the MCP registry, whether an MCP server asks for a sign-in before it is saved, what a decision model is sent.
