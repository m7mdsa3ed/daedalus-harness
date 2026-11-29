# Daedalus Harness — A native desktop client on GPUI

## Context

The goal is a native desktop client written from scratch in Rust on GPUI, with no webview.
It replaces the Electron app (`client/electron/`). The web client (`client/src`) stays as it
is and remains the PWA and the phone client. The new client is **a third client of the same
server**, so the server's routes and sockets are the contract. Nothing in the client's
React code is ported line by line. What gets ported is what that code *knows*.

What the web client is, measured on 2026-11-29 (`client/src`, ~174k lines TS/TSX):

| Area | Lines | Notes |
|---|---|---|
| `components/settings` | 16.2k | profiles, agents, MCP, library, rules, appearance... |
| `components/ui` | 15.6k | shadcn/Base UI primitives, replaced by GPUI Kit |
| `components/workspace` + `lib/workspace` | 19.2k | dock, tabs, splits, page panels |
| `lib/store` + `lib/thread` | 7.5k | **the ACP session-update reducer, replay, reconnect ladder** |
| `components/thread-view`, `thread-items`, `tool-views`, `tool-parts.tsx` | ~14k | transcript drawing |
| `lib/tools` | 4.8k | reading a tool call (vendor-neutral) |
| `components/composer` | 7.0k | the composer |
| `lib/openui` | 4.9k | generated views (`openui-lang`) |
| tasks, automations, files, palette, sidebar, theme builder, workflow | ~25k | |

The server side of the contract:

- **HTTP**: about 242 `/api/*` routes, and the TanStack Query hooks in `client/src/lib/queries/`
  are the de facto index of which ones a client uses.
- **`/ws`**, one per open thread: `ThreadCommand` (`server/src/protocol.ts:973`; `prompt`,
  `cancel`, `queue_*`, `answer_permission`, `answer_elicitation`, `set_mode`,
  `set_config_option`, `pause`, `resume`, `load_earlier`, `goal`, `compact`, `ping`, ...)
  and `ThreadEvent` (`protocol.ts:1198`; `attached`, `caught_up`, the four journaled
  kinds, `queue`, `paused`, `staged_config`, `restart`, ...).
- **`/events`**, one per device: `ServerEvent` (`protocol.ts:1658`; `hello`,
  `thread_status`, `thread_gone`, `invalidate`, `pong`).
- **`/terminal`**: the PTY socket.
- **Versioning**: `server/src/compat.ts` (`API = 1`, `FEATURES`). A new client reads
  `/api/health` and gates on feature names. It never compares versions.

**The core difficulty is not drawing.** The server forwards `session/update` without reading
it (AGENT.md: "The server never interprets a `session/update`"), so every client has to fold
raw ACP itself. Today that logic lives in `lib/store/session-update.ts` (1,058 lines),
`lib/store/reducer.ts` (921), `lib/thread/connection.ts` (1,096) and `lib/thread/phase.ts`
(703), plus the vendor-neutral tool readers in `lib/tools/`. It encodes the AIR deltas
(`tool_call_update` `_meta` merged recursively), subagent trees by `parentId`, old journal
shapes, `subagent_update` and its draft-pair translations, goal snapshots and the
replay/`caught_up` handover. A second copy in Rust drifts the moment one changes.

What GPUI offers (checked 2026-11-29):

- **GPUI**: GPU-rendered, entity/context model, Tailwind-like styling, actions and
  keybindings. Pre-1.0. crates.io has 0.2.2 (Oct 2025), and the current version is
  git-only. Zed is moving it to `zed-industries/gpui` with a new release announced, and has
  paused work aimed at non-Zed users.
- **GPUI Kit** (`gpui-kit` 0.6, Apache-2.0, Longbridge): 75+ components, including
  `Message`, `Bubble`, `MessageScroller` (tail-following virtualized list), `TextView`
  (Markdown), `Editor` (code with highlighting), `Input`/`Textarea`, `Select`, `Combobox`,
  `DatePicker`, `Form`, `Tabs`, `Accordion`, data tables, dock layout, themes and charts. It
  pins its own GPUI snapshot (`gpui-pre`), which settles the version question.
- **ACP has an official Rust crate** (`agent-client-protocol`, the SDK Zed uses), so the
  `SessionUpdate`, `ToolCall` and elicitation types come free. Its version has to match the
  server's pinned `@agentclientprotocol/sdk` 2.7.0 `unstable` surface.
- **Prior art**: Zed's agent panel is an ACP client UI in GPUI. Zed is GPL-3, so read it,
  don't copy it.

## Decisions

1. **Port the knowledge, share the fixtures.** The Rust fold is a reimplementation, and
   what keeps it honest is a **shared conformance corpus**. Recorded journals (JSONL of
   `ThreadEvent`) are paired with the expected folded thread state, written by the TS
   reducer. Both clients run the corpus in CI. A change to `session-update.ts` that does not
   update the corpus fails the TS side, and a Rust fold that disagrees fails the Rust side.
   This is the same "drift gate" idea as `pnpm openui:check`.
2. **Generate the wire types, don't hand-write them.** Export `ThreadCommand`,
   `ThreadEvent`, `ServerEvent` and the route payloads from `protocol.ts` to JSON Schema
   (`ts-json-schema-generator`), then generate Rust with `typify`, and add a `--check` mode
   to CI. ACP's own types come from the Rust crate, not from the schema.
3. **Scope v1 to the thread loop and send everything else to the browser.** The native app
   does connect, the thread list, the transcript, the composer and the config menus. Any
   route it does not draw yet (settings, tasks/boards, automations, theme studio, files,
   workflow runs) opens in the user's browser on the same server through `cx.open_url`.
   That keeps v1 shippable without porting 60k+ lines of secondary surfaces.
4. **GPUI Kit is the design system.** Do not rebuild shadcn. Map the harness tokens (the
   `:root`/`.dark` palette in `index.css`, `--radius` multiples) onto a Kit theme so the
   two clients look related, not identical.
5. **A new top-level `desktop/` Cargo workspace**, the repo's fifth part, with crates:
   - `daedalus-wire`: generated types plus ACP re-exports.
   - `daedalus-client`: HTTP via `reqwest`, the three sockets via `tokio-tungstenite`, the
     reconnect ladder, `/events`. No UI.
   - `daedalus-fold`: journal to thread state, and tool readers. No UI. Tested against the
     corpus.
   - `daedalus-app`: GPUI views only.

   The non-UI crates have no GPUI dependency, so they test headless and survive a framework
   change.

## The protocol rules the native client must keep

These are AGENT.md rules that bind *any* client. Each one was a bug in the web client
first:

- A socket is opened only by an outgoing message, and a dropped one reattaches and never
  respawns. Close codes 4000/4001/4002/4004 are said once, with a button.
- State is handed over on `caught_up`; only history is replayed. The context reading comes
  from the row (`sessions.context`), not the replay.
- `session_config`, `queue`, `paused`, `staged_config` and `goal` are absolute. Never treat
  them as deltas.
- Windows and `load_earlier` pages are counted in turns. Seq has gaps, so always move by
  seq, never by row count.
- A replay that replaces a transcript commits once (`seamless`). During a restart the
  doomed socket's events are dropped.
- The client mints session ids, and threads start as drafts with no row until the first
  message.
- Narrow elicitations with the form/URL guards, never `mode === "form"`.
- `/events` statuses are absolute and `invalidate` is a hint, never data.
- Modes, config options and usage are drawn generically from ACP. No per-agent knowledge,
  and no matching on vendor tool names (`lib/tools/naming.ts` rules).

## Phases

### Phase 0 — Contract and corpus (TS side, no Rust yet)

1. Add the JSON Schema export of `protocol.ts` and a `--check`.
2. Build the corpus. Record 30–50 journals covering every runtime (claude-code, codex,
   opencode, daedalus) and the hard shapes: AIR tool deltas, subagent trees, permissions,
   elicitations, goals, held turns, restarts, `load_earlier`. Write a script that folds
   each one with the existing reducer into a canonical JSON snapshot.
3. Run it from `client` as `pnpm test:fold-corpus`.

### Phase 1 — Headless core

`daedalus-wire`, `daedalus-client` and `daedalus-fold` until the Rust fold matches every
corpus snapshot. Add a CLI (`daedalus-cli attach <id>`) that connects to a live server and
prints the folded transcript. This is the go/no-go point: if the fold cannot be made to
agree within its budget, stop here having spent nothing on UI.

### Phase 2 — Spike the hard UI (about 1–2 weeks, timeboxed)

These are the surfaces where GPUI is weakest, and each one needs measuring:

- **Streaming transcript**: `MessageScroller` plus `TextView` Markdown on a long thread
  (several thousand rows) while tokens arrive. Check that scrolling holds, the tail stays
  followed, and text can be selected and copied across messages.
- **Composer**: IME (CJK), dead keys, auto-grow, paste of large text and images, `@`
  mentions and `/` commands with a popover, drag-and-drop files.
- **Code and diffs**: Kit `Editor` read-only for the diff content block, and syntax
  highlighting for a big file.
- **Terminal**: `alacritty_terminal` behind a GPUI element on `/terminal` (Zed's approach).

### Phase 3 — v1: the thread loop

- **Connect screen**: server URL plus token, multi-server (`docs/plans/multi-server.md`),
  and `/api/health` compatibility.
- **Sidebar**: projects, threads ordered by `activityAt`, pins, statuses from `/events`.
- **Thread view**: transcript, tool calls (the layout family by ACP `kind`, views by leaf
  name), subagent tree, plan/todos, permissions and elicitations, held/paused/retry
  states, rewind.
- **Composer**: send, queue, steer (⌘Enter, with the undo window), Escape to cancel and
  reclaim, attachments.
- **Config menus**: profile, model, effort, mode and options, drawn from `session_config`,
  with picks staged as the server says.
- **Desktop integration**: tabs and splits (Kit dock), ⌘K palette (threads and commands
  only), rebindable keybindings via GPUI actions, OS notifications (`notify-rust`), tray
  (`tray-icon`), global quick entry (`global-hotkey`), multiple windows.
- **Everything else**: "Open in browser" for anything else.

### Phase 4 — Packaging and updates

`cargo-packager` (NSIS plus zip, dmg plus zip, AppImage or deb), signing and notarization
from env, an update feed, and a CI matrix. Ship next to Electron. Keep Electron until v1
covers what desktop users actually use.

### Phase 5 — Widen and retire

In order of use: generated views (`openui-lang`, which needs a Rust port of the parser, or
a sandboxed JS engine evaluating `@openuidev/react-lang`'s parser to a view tree), settings
(profiles and agents first), the SSH connect flow (port `client/electron/ssh.cjs`), files,
tasks/boards and automations. Remove `client/electron/` and its dependencies once the
native app covers the desktop's surface, and update AGENT.md Commands and
`docs/client.md`.

## Risks

- **Maintaining two clients is the real cost.** Every client-side feature now lands twice
  or opens in the browser. The corpus keeps the *fold* honest, but nothing keeps the
  *UI* honest. Expect the native app to trail the web one permanently, and decide that is
  acceptable.
- **GPUI's owner has deprioritized outside users.** Kit's pinned snapshot shields us from
  churn but makes us dependent on Longbridge's cadence. Keep GPUI out of the three core
  crates.
- **Losses compared with the browser**: accessibility (screen readers), RTL text,
  find-in-page, spellcheck in the composer, text selection across arbitrary elements, and
  the CSS Custom Highlight API behind asides. Each is a feature to build, not a given.
- **Generated views** have the biggest re-implementation footprint after settings, and
  `pnpm openui` generates the model's prompt from the *web* component table. A native
  renderer must accept the same table or the model is told about components the native
  client cannot draw.
- **ACP crate parity**: the server pins the TS SDK's `unstable` entry exactly, so the Rust
  crate's version and feature flags must be pinned to the same spec revision.
- **A fifth toolchain**: Rust plus platform SDKs in CI and for contributors.

## Open questions

1. Is "native trails web, the rest opens in the browser" acceptable as the permanent shape,
   or must the native app reach full parity (roughly 3–4x the v1 effort)?
2. Is Linux a v1 target or a later one? GPUI's Linux backend (Wayland and X11) is less
   mature than macOS.
3. Generated views: port the parser to Rust, or embed a JS engine (`boa`/`rquickjs`) just to
   parse?
4. Should the web client stay the source of truth for the fold (the corpus is written by
   TS), or should the fold move to one Rust crate compiled to WASM for the web client too?
   That would remove the duplication, at the cost of a WASM build in the web client.
