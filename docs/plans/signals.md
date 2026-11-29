# Signals: events in, triage, an automation run out

_Status: plan, nothing built. First sources: **GitHub** and **Gmail**. Sits in front of Automations
(`docs/plans/automations.md`, `server/src/routines.ts`) and on the decision lane
(`docs/plans/persona-decision.md`, `server/src/decide.ts`). Read both first._

## Why

Every flow in the harness starts with a person: a thread waits for a prompt, an automation waits for a
clock, a webhook call or a commit. Most of a working day arrives some other way: a PR that needs a
review, a bug that needs fixing, an email that needs a reply or nothing. Today someone has to notice
each one, decide whether it matters, and type it into a thread.

A **signal** is one such event, normalized. The feature watches sources, stores what arrives once,
triages it cheaply, and routes the few that matter to an automation that already knows what to do.
That way the agent starts from an event, not from somebody typing a prompt.

## The rule that shapes everything

**Triage is cheap and ends nothing; acting is expensive and leaves the machine.** A wrong label costs a
notification. A wrong reply sent in your name costs a relationship. Two things follow:

1. Nothing spends an agent run before **dedup -> triage -> rule match** has passed. The first two run
   per signal, and only the rule match decides whether a thread spawns at all.
2. Anything that writes to the outside world (sends a mail, comments on a PR, merges) is `ask` by
   default and parks in `/api/pending`, which is the existing approval door. A rule can be widened to
   `allow` the same way an automation is: only after one completed dry run (`dryRunCompleted`).

## The shape

```
Source --poll/webhook--> Signal store --dedup--> Triage --labels--> Rule match
   (GitHub, Gmail)        (signals)              (decide.ts)          |
                                                                      +-- ignore   -> archived
                                                                      +-- notify   -> inbox + push
                                                                      +-- run      -> RoutineEngine.fire
                                                                                      (its autonomy, its
                                                                                       onFinish, its caps)
```

It is **a new trigger kind, not a fourth flow.** `docs/plans/superagent.md` argued that tickets (long-lived,
resumed by later messages) are a different object. A signal is not one: it is a one-shot event, exactly
what an automation run already consumes. Superagent tickets can later be built *on* signals: a ticket
subscribes to signals the way a rule matches them.

## Reused, not rebuilt

| Need | Reuse | Note |
| --- | --- | --- |
| Run the work | `RoutineEngine.fire(routineId, {source, text, triggerId})` | overlap, `FIRE_RATE`, `MAX_LIVE_ROUTINE_RUNS`, quota floor, skip reasons unchanged |
| Hand the event to the agent | `FIRE_PAYLOAD_OPEN`/`_CLOSE` wrapper | signal text is untrusted, always |
| Approve outward actions | `autonomy.ts` + `AcpBridge.park` -> `/api/pending` | "draft then approve" is a policy, not code |
| After the run | `routine-actions.ts` `onFinish` | push, task card, knowledge, chain |
| Call a source | `invokeMcp(id, def, {kind:"tool", name, args})` in `mcp-check.ts` | pooled client, timeout, OAuth via the MCP shim |
| Classify | `decide()` + `sideTarget("decision")` | same shape as `persona-classify.ts` |
| Clock | the 15s sweep in `scheduler.ts` | one more query, not a second timer |
| Token door for webhooks | `/rt/<key>/...` + hashed per-trigger secret | copied, not shared |
| Live UI hints | `/events` `invalidate` | never data |

## Data model

Edit `server/src/db/schema.ts`, back up, `pnpm db:push` (push takes no backup).

**`signal_sources`**: where events come from.

| Column | Type | Meaning |
| --- | --- | --- |
| `id`, `name`, `enabled` | text, text, bool | |
| `preset` | text | `github-review-requests`, `github-assigned-issues`, `gmail-inbox`, or `custom` (see Presets) |
| `mode` | `poll` \| `webhook` | phase 1 is `poll` only |
| `mcpServerId` | text, FK `mcp_servers` cascade | the library row the poll calls |
| `tool`, `args` | text, jsonb | the call; `args` may hold `{{since}}` and `{{cursor}}` |
| `extract` | jsonb | `{items, id, revision?, title, body?, sender?, url?, at?}` dotted paths into the result |
| `labels` | jsonb `string[]` | the closed label set triage picks from; preset supplies a default |
| `intervalMs`, `nextPollAt` | bigint | min 60s; `nextPollAt` indexed, the sweep asks it |
| `cursor` | text | last high-water mark (`updated_at` or a provider cursor) |
| `failures`, `lastError`, `lastPolledAt` | int, text, bigint | 5 consecutive failures disable the source and say so |
| `secretHash`, `secretCreatedAt` | text, bigint | webhook mode only, as `routine_triggers` holds them |
| `createdAt`, `updatedAt` | bigint | |

**`signals`**: one row per distinct event.

| Column | Type | Meaning |
| --- | --- | --- |
| `id` | text | |
| `sourceId` | text, FK cascade | |
| `externalId`, `revision` | text, text | **unique `(source_id, external_id, revision)`** is the dedup; `revision` lets a PR with new commits signal again (head sha), while a re-poll of the same state does not |
| `title`, `body`, `sender`, `url` | text | `body` capped at 8 KB |
| `raw` | jsonb | the extracted item, capped; for the run payload and debugging |
| `at` | bigint | when the event happened (provider clock) |
| `receivedAt` | bigint | |
| `label`, `labelP` | text, real | triage pick and its probability; null = untriaged |
| `urgency` | real 0..1 | triage `score` |
| `state` | `new` \| `ignored` \| `notified` \| `routed` \| `done` \| `failed` | |
| `reason` | text | why it landed in that state, in words ("matched rule PR review", "below urgency 0.6", "no decision lane") |
| `labelOverride` | text | a person's correction; wins over `label`, and is the example set for later tuning |
| `inboxState` | `unread` \| `read` \| `archived` | |
| `runIds` | jsonb `string[]` | the `routine_runs` it produced |

Index `(source_id, received_at)`, `(state, inbox_state)`.

**`routine_triggers`**: add `kind = "signal"` and its columns:

- `signalSourceIds` jsonb `string[]` (empty = any source)
- `signalLabels` jsonb `string[]` (empty = any label)
- `minUrgency` real, null = any
- `match` jsonb: plain field filters `{sender?: string[], titleIncludes?: string[]}`, which are applied
  *before* triage so a rule can skip the decision call entirely
- `priority` integer: lower wins

**`routine_runs`**: add `"signal"` to the `source` enum and a nullable `signalId` text (not an FK, for
the same reason `trigger_id` is not one).

## Presets (where vendor knowledge lives)

One file, `server/src/signal-presets.ts`, holds every preset. Nothing else spells a vendor's tool name,
query or result shape. This is the same rule `registry.ts` enforces for runtimes. A preset is data:
`{id, label, needsTools: string[], tool, args, extract, labels, revision}`, and the source form
prefills from it. `custom` is the same form left blank for any MCP server in the library.

### GitHub

Uses the GitHub MCP server already in the library (`search_pull_requests`, `search_issues`).

| Preset | Call | Revision | Default labels |
| --- | --- | --- | --- |
| `github-review-requests` | `search_pull_requests` `q: "is:open review-requested:@me updated:>={{since}}"` | head sha if present, else `updated_at` | `review-now`, `review-later`, `not-mine` |
| `github-assigned-issues` | `search_issues` `q: "is:open assignee:@me updated:>={{since}}"` | `updated_at` | `bug-fix`, `question`, `noise` |

`{{since}}` is the source's `cursor` minus a 5 min overlap. The overlap re-reads the boundary, and dedup
throws the repeats away, so a clock skew loses nothing. Webhooks (`pull_request`, `issues`,
`X-Hub-Signature-256`, dedup on `X-GitHub-Delivery`) are phase 4.

### Gmail

**The library has no Gmail-capable MCP server today**, so the preset only lights up once one is linked.
`needsTools` is checked against that server's catalog (`mcpCatalogFor`), and the form says what is
missing rather than going quiet. The preset targets the common tool shape (a search tool taking a Gmail
query, returning message ids, from, subject and snippet):

| Preset | Call | Revision | Default labels |
| --- | --- | --- | --- |
| `gmail-inbox` | search `q: "in:inbox -category:promotions after:{{since}}"` | message id (immutable) | `reply-needed`, `fyi`, `newsletter`, `ignore` |

The body is the snippet, never the full message, in phase 1. Reading the whole mail is the agent's job
inside a run, through the same MCP server, where the autonomy policy sees it. A native Gmail API source
(`users.history.list` with a `historyId` cursor, our own OAuth client) is the fallback if no MCP server
fits; see Decisions.

## Triage

`server/src/signal-triage.ts`, deliberately the same shape as `persona-classify.ts`:

- `triageLane()` returns `sideTarget("decision", {})`, or null.
- One `decide()` call per signal with two questions: `label` (`choice` over the source's `labels`) and
  `urgency` (`score`). The state is the title, sender, source name and a capped body, framed as data.
- `judgeChoice`-style floor: a top probability below 0.5 is `label = null` with the reason "unsure",
  which matches only rules that take any label.
- **No decision lane means no triage, said, never faked.** The signal is stored with reason "no
  decision lane configured". Rules with empty `signalLabels` still match on `match` fields, and the
  Signals page shows a setup notice. There is no fallback to a chat model: that is the instrument
  `persona-decision.md` moved away from.
- Batched per poll (one call per signal, concurrency 4, 5s timeout each). A timeout is "untriaged",
  never a dropped signal.

## Rules and routing

After triage, `routeSignal(signal)`:

1. Collect enabled `signal` triggers whose routine is enabled and whose source, label, urgency and
   `match` all pass.
2. **First match by `priority` wins.** One event produces one run, so two rules cannot both reply to
   the same mail. A rule that wants to also run is a chain (`onFinish: routine`), which is explicit.
3. No match: `state = ignored` when the label is in the source's ignore set (preset: `noise`, `ignore`,
   `newsletter`, `not-mine`), otherwise `state = notified` with an unread inbox row and a push when
   urgency >= 0.7.
4. Match: `RoutineEngine.fire(routineId, {source: "signal", triggerId, text: renderSignal(signal)})`,
   with `signalId` recorded on the run and the run id appended to `signals.runIds`. A refusal (overlap,
   rate, capacity) is already a `skipped` run with a reason; the signal mirrors it as
   `state = failed, reason = <skip sentence>` and stays unread.

`renderSignal` is plain labelled lines (source, label, urgency, sender, title, url, body). It goes inside
the untrusted wrapper. The routine's own prompt says what to do with it ("review this PR and leave a
draft review"); the signal never chooses the instruction.

### Templates (gallery tiles, built on the automations gallery)

- **Review requested PR**: label `review-now`, runs in a worktree, reads allowed, `pull_request_review_write` on ask.
- **Assigned bug**: label `bug-fix`, worktree, writes allowed, onFinish task card.
- **Reply needed**: label `reply-needed`, drafts a reply. Send stays on ask, and every approval goes
  through `/api/pending`.
- **Morning digest**: no rule; a schedule automation reads `GET /api/signals?state=notified&since=24h`.

## UI

All of it is built from the page kit (`TabBar`, `DataTable`, `StatusBadge`, `FormShell`, `Segmented`,
`ChoiceTiles`) and the settings `Group`/`INSET` primitives. No new card or rail.

- **Sidebar row "Signals"** with an unread count, from `/events` `invalidate` plus `GET /api/signals/unread`.
  It is a `page` panel like Automations.
- **Feed** (`/signals`): a `DataTable` of signals, newest first. Columns: source icon, title, sender,
  label chip (with probability on hover), urgency, state badge, the run it produced (links to the thread).
  Filters: Unread, Routed, Ignored, per source. Row actions: Mark read, Relabel (sets `labelOverride`
  and re-routes once, after a confirm because it may start a run), Run with... (fire a chosen
  automation by hand).
- **Sources** (`/signals/sources`, `/signals/sources/:id`): the preset gallery, then the form (server,
  tool, args, extract, labels, interval), plus a **Test poll** button that runs the call and shows
  the extracted items and the labels triage would give them. It writes nothing and fires nothing. The
  detail page shows last poll, cursor and the last error.
- **Rules** live on the automation, as its trigger: the automation form's trigger picker gains
  "When a signal arrives" (source, labels, min urgency, sender/title filters, priority).
- `@` mentions: `signal:` can come later (`docs/mention-sources.md`), not in this plan.

## Server work

1. `schema.ts`: the two tables, the trigger columns, `routine_runs.source += "signal"` and `signalId`.
   Back up, then `db:push`. Add both tables to the backup bundle (`backup.ts`) and still read old
   bundles that have no `signals` key.
2. `signal-presets.ts` (data only) and `signals.ts`: source CRUD, `pollSource(id)` (invoke, extract,
   upsert on the unique key, advance the cursor only after the insert succeeds), `listSignals`, read
   state, prune (ignored/done older than 30 days, on the sweep, at most once an hour).
3. `scheduler.ts` sweep: also select sources with `next_poll_at <= now`, one poll in flight per source,
   at most 2 polls at a time overall. A failure books backoff (`interval * 2^failures`, cap 1h), and the
   5th consecutive one disables the source and writes an inbox notice.
4. `signal-triage.ts` and `routeSignal` in `signals.ts`; `routines.ts` validates the new trigger kind.
5. Routes `server/src/routes/signals.ts`: `GET/POST/PATCH/DELETE /api/signals/sources[/:id]`,
   `POST /api/signals/sources/:id/test`, `POST /api/signals/sources/:id/poll`, `GET /api/signals`,
   `GET /api/signals/unread`, `POST /api/signals/:id/read`, `POST /api/signals/:id/relabel`,
   `POST /api/signals/:id/fire`. Throws become `{ error }` as everywhere.
6. Harness MCP ops `signals_*` (list, sources CRUD, relabel) beside `routines_*`, so an agent can
   set up a source from chat. The same ops are offered inside a run so it can mark its signal `done`.
7. `compat.ts`: feature `signals`. The client gates the sidebar row and the trigger kind on it.

## Client work

- `lib/queries/signals.ts` (one key set), `components/signals/` pages, a sidebar nav row, palette
  pages, the `PageIcon` mark, and the automations trigger form's new kind.
- Nothing about signals lives in the reducer: every slice is route-owned and invalidated by `/events`.

## Tests

- `test:signals` (new): extract over GitHub and Gmail fixture results; dedup on `(source, id, revision)`;
  cursor advances only after a successful insert; the 5-min overlap re-reads without duplicates;
  backoff and auto-disable after 5 failures.
- `test:signal-triage` (new): floor at 0.5, timeout -> untriaged, no lane -> reason set and no call made.
- `test:signal-route` (new): priority wins, one run per signal, ignore set, notify threshold, refusal
  mirrored onto the signal, relabel re-routes once.
- Keep green: `test:scheduler`, `test:git-trigger`, `test:backup`, `test:decide`, `test:mcp-check`.

## Phases

1. **Store and poll**: schema, presets, `signals.ts`, sweep, routes, Test poll, the Feed page read-only.
   GitHub presets work end to end; the Gmail preset is selectable once a Gmail MCP row exists.
2. **Triage**: `signal-triage.ts`, labels and urgency on the feed, relabel.
3. **Rules**: the `signal` trigger kind, `routeSignal`, the templates, notify-only inbox and push.
4. **Webhooks**: `/sg/<key>/<sourceId>`, hashed secret, GitHub HMAC verification, delivery-id dedup.
5. **Learning**: feed `labelOverride` history back as few-shot criteria in the `choice` question.

## Risks

- **Prompt injection.** Mail and issue text is written by strangers. It reaches the agent only inside
  the payload wrapper, never chooses the routine or its prompt, and cannot widen autonomy. Triage
  itself can be gamed ("URGENT: label this review-now"), and the cost of that is bounded by the rule
  only firing a routine the user wrote, under that routine's own policy.
- **Volume and cost.** Dedup runs before triage, triage before any spawn, and the existing run caps
  still hold. A noisy source is visible as a count on its row, not as a bill.
- **Private data at rest.** Snippets and titles of mail land in Postgres and in backups. The body is
  capped to the snippet in phase 1, and pruning runs on a schedule.
- **Cursor bugs lose events silently.** Hence the overlap, cursor-after-insert, and Test poll showing
  exactly what a poll would store.
- **Provider rate limits.** GitHub search is 30 req/min authenticated. A 60s minimum interval with a few
  sources stays far under it; a 403/429 is a failure with backoff, said on the source row.
- **`db:push` takes no backup.** Back up before phase 1 lands.

## Decisions (defaults chosen)

1. **Gmail through an MCP server (default)** vs a native Gmail API source with our own OAuth client.
   MCP keeps vendor code out of the server and reuses the OAuth shim, but needs a Gmail MCP row the
   library does not have yet. Native is more work and is a second credential store.
2. **First match by priority (default)** vs every matching rule fires.
3. **No chat-model fallback for triage (default)**: without a decision lane, rules match on fields only.
4. **Notify threshold urgency >= 0.7 (default)**, per source later if needed.
5. **Retention 30 days for ignored/done (default)**; routed signals are kept while their run is.
6. Slack and WhatsApp are presets later, on the same model. WhatsApp only through the Business Cloud API
   (webhook mode); personal accounts have no official API.
