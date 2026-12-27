# The server in Rust

What `server/` does, as one program: to run inside the Windows and Android apps, and on its own once it can take over.
So far there is only what it will be held to, the parity runner. The plan and its order are on the board, TASK-94.

## Parity

Every scenario is one conversation, held once with `server/` and once with this crate, each on an empty database and with
no way out of this machine. What was answered, what the sockets said, what the agent was sent, what other machines were
asked, what is stored and what is on disk are then compared.

```bash
node tests/parity/run.mjs                        # server/ against this crate's debug binary
node tests/parity/run.mjs threads rewind         # one area, and one scenario more
node tests/parity/run.mjs --self                 # server/ against itself: what differs is the runner's fault
node tests/parity/run.mjs --self=/tmp/old/server # server/ against another copy of it
node tests/parity/run.mjs --self --routes        # and which of its routes nothing has called
```

`server/` is taken as it is when a run begins, so whoever works on it meanwhile is not in the way. To hold to one commit
of it, put that somewhere and name it:

```bash
mkdir /tmp/at && git archive HEAD server package.json CHANGELOG.md | tar x -C /tmp/at
node server-rust/tests/parity/run.mjs --server=/tmp/at/server
```

`--show` keeps both records in `/tmp/parity-<scenario>.json`, `--times=5` holds each scenario five times, and `--jobs=4`
holds four beside each other. More than that can take all the connections PostgreSQL has, and a second run at the same
time is refused. It needs `server/node_modules`, git, ripgrep and the PostgreSQL that `server/` uses, where it makes
scratch databases through the guard of the server's own suites (`server/scripts/test-database-url.ts`).

| | |
| --- | --- |
| `run.mjs` | holds the scenarios and compares the two records |
| `servers.mjs` | starts a server of either kind on nothing, and gives both the same surroundings |
| `client.mjs` | what a scenario talks with, and all that is kept of the talk |
| `agent.mjs` | the ACP agent both servers spawn; it plays a scenario's `agent` half and writes down what it is told |
| `web.mjs`, `mcp-server.mjs` | the other machines: a provider of models, a login, an MCP server |
| `known.mjs` | where the two are meant to differ, and why |
| `routes.mjs` | the routes of `server/`, read off its source |
| `scenarios/` | one file for each area of the port |

### Writing a scenario

- The port of an area begins with its scenarios. `--routes` says what nothing holds yet: signals, workflows, the browser
  and the performance tests, which come last.
- Where two things could happen in either order, hold the agent with `turn.gate(name)` until `t.let(name)`. An order that
  differs is then a server's doing.
- Wait for what matters (`ws.until`, `ws.queued`, `t.asked`) and read at rest (`t.rest()`). `server/` promises no moment
  for a queue, a turn's file changes or a tidied journal, so only where those end up is compared.
- What a scenario calls has to work, and what must be turned down says so: `t.refused(409, ...)`. `t.call` takes any
  answer. Read what it got with `--show`, or two servers that fail alike pass for two that agree.
- See it fail once. Plant the fault it is there for in a copy of `server/`, and run it with `--self=<the copy>`.
