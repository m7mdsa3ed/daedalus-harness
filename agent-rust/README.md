# agent-rust

The Daedalus agent in Rust: the runtime `agent/` is in TypeScript, as one binary
with a terminal UI. `agent/` stays the reference and what the harness spawns by
default. Nothing here replaces it until an agent row is pointed at it.

```
scripts/install.sh           build the release binary, link it as ~/.local/bin/daedalus-rs
daedalus-rs                  the terminal UI
daedalus-rs <prompt...>      one prompt; the answer on stdout, everything else on stderr
daedalus-rs acp              an ACP server on stdin and stdout
daedalus-rs --help           every option
```

It reads what `agent/` reads: the same `DAEDALUS_AGENT_*` environment, the same
`~/.daedalus-agent/config.json`, and the same session store, so a conversation
begun in one goes on in the other. Do not have both open on one session at once.

**In the harness**: Settings › Agents, set the row's command to
`<repo>/agent-rust/target/release/daedalus` and its arguments to `acp`. Threads
take it at their next spawn. Put `node` and `<repo>/agent/dist/index.js` back to
undo it.

**Building** needs cargo, a C compiler, `pkg-config` and OpenSSL's headers.
`.cargo/config.toml` names `gcc` as the linker rather than trusting whatever `cc`
is on the PATH, and cargo only reads it from inside this directory.

## The terminal UI

| Key | |
|---|---|
| enter | send; into a running turn, it is read at the next step |
| tab | queue for after the turn; complete a `/` or an `@` |
| alt+enter, shift+enter, ctrl+j | new line |
| esc | stop the turn; what was queued comes back to the composer |
| shift+tab | change what runs without asking |
| ctrl+o | everything a tool said, and the thinking |
| ctrl+p | pause at the next step, or go on |
| pgup, pgdn, the wheel | scroll (shift+drag selects) |
| ctrl+c | clear, stop, and twice to leave |

`/` lists the commands: `/new`, `/resume`, `/fork`, `/model`, `/effort`, `/mode`,
`/settings`, `/compact`, `/pause`, `/retry`, `/background`, `/jobs`, `/details`, `/copy`, `/log`,
and whatever the agent offers (`/goal`, the project's own). `@path` names a file,
and an image named that way is attached. A turn whose request failed is held:
`/model`, then enter, goes on from the same step with another model.

It is an ordinary ACP client of an agent on another thread (`src/client.rs`), so
it can do nothing a harness cannot.

## Where things are

- `app.rs` answers ACP; `turn.rs` is a prompt from start to end; `engine.rs` is
  one request and its tools; `session.rs` is what a turn, its tools and whoever
  steers it share. All of it runs on one thread.
- `provider/` speaks the OpenAI-compatible and Anthropic wires itself.
- `mcp.rs` is the MCP client: stdio, streamable HTTP, SSE.
- `tools/repl.rs` runs scripts in an embedded QuickJS, so code mode needs no Node.
- `cli.rs` is the command, `tui/` the terminal UI.
- `assets/` is **generated from `agent/`** by `scripts/assets.mjs`: the prompts, the
  tools' schemas and descriptions, the built-in provider. Change them there and
  regenerate; never edit them here.

## Checks

```
cargo test && cargo clippy --all-targets
node scripts/assets.mjs --check      the prompts and schemas are agent/'s
node tests/parity/run.mjs [name...]  one ACP conversation, both runtimes
node tests/parity/cli.mjs            both commands
node tests/tui/run.mjs [name...]     the terminal UI, in tmux
```

The parity runs hold the same conversation with both runtimes against a scripted
provider, and compare the request bodies, the updates and the stored log. A
change to `agent/`'s behaviour belongs in both, and in a scenario. They need
`agent/`'s dependencies installed.

## What differs from `agent/`

`tests/parity/known.mjs` holds the ones a run would trip on.

- An answer cut short by an error is shown but not kept in the history.
- A job that ends between turns is in the open conversation at once, not only
  after a reload.
- A resumed session keeps its title.
- Waiting on a failed turn is counted as held time, not left unexplained.
- A changed MCP tool list is read again at once.
- A search for a tool that is already loaded finds it.
- Script errors carry QuickJS's stack, malformed arguments this parser's words.
