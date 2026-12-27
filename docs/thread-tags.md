# Thread tags

A thread is flagged with tags: **in Trash**, **hidden**, **closed**, **done**,
**from a signal**, **about GitHub / Bugsnag**, or whatever a person adds. Tags
replace one-off booleans (`isDeleted` was the shape this replaces) so the list
can be filtered by what a thread *is*, and so an automation can say the same
thing a person can.

## The vocabulary (`thread_tags`)

One table, global, ordered — the model-roles shape (`model-roles.ts`).
Every tag carries what a surface needs to draw it:

| field | meaning |
|---|---|
| `id` | stable; assignments and the derivation point at it |
| `title` | what a person reads |
| `description` | what being tagged means (picker hint, chip tooltip) |
| `icon` | a name the client maps to a glyph (`lib/thread-tags`); unknown names draw the generic tag |
| `builtin` | shipped with the server; cannot be deleted, words stay editable |
| `sortOrder` | declared order |

Builtins (seeded per id at boot by `seedDefaultThreadTags`, upsert so an
install that already trimmed custom tags still gains them):

- `deleted`, `hidden`, `closed` — **derived** from the row's timestamps
  (below). Seeded as rows so every surface can name them.
- `done` — stored. The work finished: a ticket thread whose task completed
  (the board tags it automatically), or a person's own mark.
- `signal` — stored, written by the harness for every thread a signal made.
- `github`, `bugsnag` — stored source tags a signal writes from its run's
  subject type.

Custom tags are the person's, edited at **Settings › Thread tags**. Deleting
one leaves dangling ids in `sessions.tag_ids` on purpose — every reader
ignores an id no row answers for (the model-roles bargain).

## Stored vs derived

- `deleted`/`hidden`/`closed` are **never stored**. They derive from
  `sessions.deleted_at` / `hidden_at` / `closed_at` in `effectiveTagIds`
  (`thread-tags.ts`). The timestamp stays the truth: it orders Trash, it
  purges after retention, it hides. Restoring a thread takes `deleted` away
  with the same write that clears `deleted_at`; a thread trashed before tags
  existed reads `deleted` with no backfill.
- Everything else is stored in `sessions.tag_ids` (JSON array, in the order
  put on). `GET /api/sessions*` rows carry `tagIds` = stored + derived, and
  `closedAt` beside `deletedAt`/`hiddenAt`, so a reader can filter either way.

`SessionManager.setTags` replaces the stored set wholesale (one PATCH per
menu toggle would race itself), refuses an unknown id (400) and silently
drops a derived id rather than stranding it. `addTag` is the automation
door: appends if absent, skips a tag with no row, never throws.

## Closed

Closing sits between shown and trashed (`sessions.closed_at`):

- The process is **stopped** (unlike hidden, which keeps running) and peers
  are closed with code 4003. Reopening is process-less again; sending a
  message into a closed thread reopens it first (`prompt`).
- It leaves the default lists (`GET /api/sessions/page` hands `closed` over
  as its own set, counted by neither `total` nor the trash), and the sidebar
  draws it as a **Closed** group under the open list, plus a **Closed**
  entry in the Show filter.
- Nothing is archived in the runtime (that is Trash's `session/archive`);
  children close/reopen with their parent. A running turn refuses (409) —
  stopping one by surprise is delete's bargain, not this one's.
- A thread a signal makes is born **open**, like any other. A thread a person
  closes stays closed: the signal's own later turns pass `keepClosed` and do
  not reopen it.
- What the harness itself says to a thread — a signal's turn, a workflow run's
  or a background job's notice — passes `prompt` `keepClosed` and reopens
  nothing. A person's message or inbox question does.

## Signals tag their threads

Every thread a signal's `agent.run` step touches carries `signal` and its
run subject's source tag (`github.*` → `github`, `bugsnag.*` → `bugsnag`;
`sourceTagForSubject`). A step may add its own via the `tags` config field
tag ids. Made threads (`run`/`new`) get them at birth (`manager.create`
`tagIds`); a continued `session` thread gets them applied. The set is
remembered on `signal_threads.tag_ids` so a continued run thread is
re-tagged identically on later turns.

## The board tags `done`

A task entering a done-category column tags the threads started on it
(`tagTaskThreadsDone`, row-level append — the board stays standalone and
never imports the session manager). Entering is the trigger: moving between
two done columns or leaving done never changes the tag.

## Client

- `lib/thread-tags.tsx` is the one place an icon name becomes a glyph
  (`TAG_ICONS`), plus the vocabulary hook, `effectiveTags` (derived three
  included even under a server without the feature) and `TagChip`.
- Row: the first tag by name after the title, the next two as icons, then
  `+N` (`deleted`/`hidden` never; both clients); the info card lists all.
  Header: the active thread's chips (first three). Menu: a **Tags** submenu
  (stored tags with checks; derived ones are their own actions) and
  **Close/Reopen**.
- Sidebar: the tag narrows every reading (`sidebarTag`, device-local, in the
  view menu's Tag submenu); **Closed** is a Show position and a group.
  `client-rust` can also split the list by tag (Group, Tag): a thread stands once,
  under the first stored tag put on it (`pages::home_tag`), and the rest are Untagged.
- Settings › Thread tags mirrors Model roles, with an icon picker over the
  known keys.

## API

```
GET    /api/thread-tags            POST   /api/thread-tags
PUT    /api/thread-tags/:id        DELETE /api/thread-tags/:id   (custom only)
PATCH  /api/sessions/:id  {tags}   → {tagIds}   (effective)
PATCH  /api/sessions/:id  {closed} → {closedAt}
GET    /api/sessions/page          → {closed: [...]}
```

Harness ops mirror them (`threads_tags_list/create/update/delete`;
`threads_update` takes `tags`/`closed`). Backup bundles carry `threadTags`
and each session's `closedAt`/`tagIds`; older bundles read as none/open, and
the builtins re-seed at boot. Feature: `threadTags` (`compat.ts`).
