# Superagent: a fourth flow, on the runtimes

A superagent is one always-on **router** that talks to a source, an **admission gate**
that decides whether a message may start work, and disposable **workers** that each take
one task in their own directory and never talk to a person. The reference is
`deepseek-ai/dsh-superagent-prototype` (31 Oct 2026, research code, not a product): its
docs 002/003/004 are the authorization, execution and prompt contracts this borrows from.

The point is not to port it. The point is that this harness already runs the workers —
every runtime, one thread per task, an autonomy policy at `AcpBridge.park`, a task board,
`onFinish` outlets — and the *coordination* is the only thing missing.

## It is a fourth flow, not a fifth trigger kind

The three flows this repo has are **threads** (a person at a keyboard, one transcript),
**routines** (`RoutineEngine`, one fire = one fresh thread, retired when the turn settles)
and **workflows** (`WorkflowEngine`, a declarative pipeline of steps, each a real thread).
All three are built around *a thread*: the unit of work is a transcript and the reader goes
to it.

A superagent's unit of work is a **Ticket** — a thing with a stage, a mandate, a
subscription set and a latest report, which outlives any one thread and is resumed by
messages arriving from outside. That is a different object, so it deserves a different
flow and a different page, and the honest reason to keep it separate is that bending
either of the other two into it would make `fire` mean two things.

What it must *not* get is a fourth copy of "spawn a thread and let it work". That is
`SessionManager.create` with an `autonomy` policy and a `worktree`, and it already exists.

## The shape

```
Source (GitHub poll / webhook) ──> Trigger ──> Gate ──> Ticket ──> Worker
                                                    │
                                    person's message on the Ticket's thread ──┘
```

- **Source** — how the outside world is polled or pushed. Lives on the superagent row.
- **Trigger** — one event, normalized: `{source, scope, sender, addressed, subject,
  text, thread}`. Not a `RoutineTrigger`, which is rarer and much wider (a cron, a head
  oid, a fire token). They read differently and are stored apart.
- **Gate** — the part this repo has no equivalent of. Pure and synchronous:
  `(trigger, agent) -> Strength` where strength is `explicit | inferred | rejected`.
  It reads three things: the sender allow list, the per-scope admission table, and the
  accept mode (`off | observe | auto`).
- **Ticket** — a row, not a thread. Stage (`queued | working | waiting | awaiting-review |
  blocked | failed | ended`), mandate, subscriptions, latest report. Its worker thread is
  a *child* of its own, so every list already hides it.
- **Worker** — one `SessionManager.create` per assignment, `parentSessionId` set to a
  synthetic root per superagent, `autonomy` from the agent row, `worktree: true`, and a
  prompt carrying the trigger payload in the untrusted wrapper.

## Reused, not rebuilt

| Need | Reuse | Why it works unchanged |
| --- | --- | --- |
| spawn a worker | `SessionManager.create` | `worktree: true`, `autonomy`, `taskId` are existing arguments |
| answer a worker's questions | `autonomy.ts` + `AcpBridge.park` | one protocol choke point, every runtime |
| hide worker threads from lists | `isListed` = `isTopLevel && !draft` | a child is already nobody's list row |
| an ask for a person | `GET /api/pending` + `notifications` | the cross-thread inbox already reads parked permissions |
| "what needs a person" | the task board | a ticket *is* a card; the column is its stage |
| the gate's judgement | `decide.ts` | a probability per label, no session, no transcript, 5s |
| the git work | `git.ts`, `workspace-watch.ts`, `routine-git-trigger.ts` | ref moves and `createWorktree` are already read |
| the clock | `scheduler.ts` | one sweep for due work; a poller joins it |
| the run journal | `wf_events` shape (not the table) | a restart resumes a ticket the way it resumes a run |

## What is new

```
server/src/superagent/
  source-github.ts   poll GitHub into Triggers; the one file that knows the API
  gate.ts            pure: sender list + admission table + mode -> strength
  assess.ts          decide.ts against the agent's rules -> assessment, with evidence
  ticket.ts          stage machine, mandate revalidation, follow-up ownership
  worker.ts          one create() per assignment, report parsing, the 30-min background rule
  engine.ts          the poller + the assignment queue, modelled on RoutineEngine
client/src/components/superagent/
  page.tsx           the rail: Tickets by stage  |  detail: thread, report, actions
```

A schema addition: `superagents`, `superagent_triggers`, `superagent_tickets`. Three
tables, no more — a ticket's transcript is its worker thread's, and its journal is the
existing session journal.

## Three decisions the plan has to make

**1. Does the gate call a model?** Superagent's does, and it needs to: an inferred
candidate means "this CI failure looks like it is ours", which is a judgement, not a
match. `decide.ts` is the right door and costs one short call with no session. But the
explicit path must not call a model at all — an allowed person mentioning the agent is
`explicit` by construction, and spending a call to confirm it would make the cheapest case
the slowest. So: **the gate is pure; `assess.ts` is the model call, and only
`inferred` candidates reach it.**

**2. `off` and `observe` must be free.** Superagent records "would accept" without
starting work, and that is what makes the mode safe to leave on. Here that is a ticket
row in stage `would-accept` with an assessment attached and **no thread at all** — no
spawn, no process, no token. This is the feature that makes the whole thing adoptable, and
it is the cheapest one in the plan: it is the absence of a `create` call.

**3. Merging is not the agent's.** Superagent's own docs make the same call — GitHub
credits the merge to whoever enables it. A worker here opens a branch and a PR through
the runtime's own tools, and a person merges. The one thing the harness enforces is that
the ticket's `delivery` requirements are in the report before it says `ready`.

## Order of work

1. **Gate + observe, no workers.** `gate.ts`, `assess.ts`, the three tables, a page that
   lists would-accepts. Nothing spawns. This is worth shipping on its own and validates
   the rules before any agent gets write access.
2. **Explicit path only.** An allowed person's message makes a ticket and a worker.
   `auto` stays off. This is a working superagent with the smallest auth surface.
3. **Subscriptions and follow-ups.** A message on a ticket's own thread reaches its
   worker with no new gate pass; handing back is what makes a fresh eval possible.
4. **`auto` for inferred candidates**, once the assessment log has been reviewed.
5. **A second source** — a chat channel — only after the first one's `Source` interface
   has survived one real change (superagent's 008 cookbook exists because theirs did not).

## Not in scope, deliberately

- **Auto-merge.** A person merges.
- **A second agent inside a ticket.** One level, the rule the whole repo holds.
- **Multi-tenant.** One install, one gate, the bearer token as before.
- **Replacing routines.** A cron job is still a routine; a superagent is for work that
  arrives from outside on nobody's schedule.
