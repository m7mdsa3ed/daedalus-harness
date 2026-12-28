# agent-rust

The Daedalus agent, as one binary with a terminal UI. All work on the agent goes
here. `deprecated/agent/` is the same runtime in TypeScript and is deprecated, but it is
still what a new install runs (see [Not here yet](#not-here-yet)).

```
scripts/install.sh           build the release binary, link it as ~/.local/bin/daedalus-rs
daedalus-rs                  the terminal UI
daedalus-rs <prompt...>      one prompt; the answer on stdout, everything else on stderr
daedalus-rs acp              an ACP server on stdin and stdout
daedalus-rs --help           every option
```

It reads what `deprecated/agent/` reads: the same `DAEDALUS_AGENT_*` environment, the same
`~/.daedalus-agent/config.json`, and the same session store, so a conversation
begun in one goes on in the other. Do not have both open on one session at once.

**In the harness**: the `daedalus` row ("Daedalus Agent") is seeded on this binary
where it is built. A row seeded before it was built keeps its command: Settings ›
Agents, Reset. Threads take it at their next spawn. `DAEDALUS_AGENT_ENTRY` asks for
a Node entry instead.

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
- `assets/` holds the words: the system prompt (`core.md`, with a `{{passage}}`
  where `core/` has one wording for each situation, picked in `prompt.rs`), the
  tools' descriptions and schemas (`tools.json`) and the built-in provider. They
  came from `deprecated/agent/` and are edited here now.
- `media.rs` is what a tool answered with that is not words: for the model with its
  next step, for the reader on the call's own row.

## Checks

```
cargo test && cargo clippy --all-targets
node tests/parity/run.mjs [name...]  one ACP conversation, both runtimes
node tests/parity/cli.mjs            both commands
node tests/tui/run.mjs [name...]     the terminal UI, in tmux
```

The parity runs hold the same conversation with both runtimes against a scripted
provider, and compare the request bodies, the updates and the stored log. They
need `deprecated/agent/`'s dependencies installed. The wording of the prompt and of the
tools, and the token counts that follow from it, are not compared. A change of
behaviour is made here only: give it a test in the crate, and where a scenario
parts from `deprecated/agent/` because of it, take that out in `known.mjs` and add it below.

## What differs from `deprecated/agent/`

`tests/parity/known.mjs` holds the ones a run would trip on.

- An answer cut short by an error is shown but not kept in the history.
- A job that ends between turns is in the open conversation at once, not only
  after a reload.
- A resumed session keeps its title.
- Waiting on a failed turn is counted as held time, not left unexplained.
- A changed MCP tool list is read again at once.
- A search for a tool that is already loaded finds it.
- Script errors carry QuickJS's stack, malformed arguments this parser's words.
- `read_file` shows a PNG, JPEG, GIF or WebP to the model and to the reader, up to
  3.75 MB. `deprecated/agent/` says that it is a binary file.

## Not here yet

What still needs `deprecated/agent/`, in the order to do it before it can be removed. An
entry that is done leaves the list.

1. **A new install** has Node and no cargo, so `setup.sh` needs a built binary to
   fetch for its platform.
2. **The `daedalus` row** falls back to `node {daedalusAgentEntry}` where no binary is
   built (`daedalusRuntime` in `server/src/registry.ts`). Seeding never replaces a
   row's command, so an existing install moves over by a Reset of the row, which
   keeps its id: threads and projects point at it.
3. **The parity runs** use `deprecated/agent/` as the other side, and the MCP servers in
   `deprecated/agent/test/helpers`. The scenarios need recorded answers, and the servers a
   place here.
4. **The guide** in `deprecated/agent/docs/` has to move here.
5. **The `daedalus` command**, where it was linked, is `deprecated/agent/dist/cli.js`.
   `scripts/install.sh daedalus` takes the name over once that link is gone.
6. **A test of the server** (`mcp-check`) starts an MCP server from
   `deprecated/agent/test/helpers`.
