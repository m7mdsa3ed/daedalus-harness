# Skills: create, edit, remove

**Status: implemented.** Steps 1-10 landed; the design as built is in
`docs/mcp-and-workflows.md` "Skills: a directory, or a document", and the tests are
`server/test/skills.test.ts` (`pnpm test:skills`). Two things found on the way and
fixed with it: `materializeWorkspace` was fire-and-forget after the move to Postgres,
so a spawn could outrun its own projection; and `discover.ts` used `source` for the
discovery *label*, which the new `source` column collided with — it is `foundIn` now.
**Deliberately not in this pass:** a skill installed *from* a source (a github path
plus digest, as the unused `skills-lock.json` at the repo root suggests), and MCP
skills (`docs/plans/mcp-extensions.md` phases 2-3). Both are a third and fourth value
of `source` on the model below, not a second model.

## What existed before

A skill is **a directory on the server holding `SKILL.md`**, and the library row is a
pointer at it:

- `skills` table is `{ id, name, path }` (`server/src/db/schema.ts:789`). No content,
  no description, no origin.
- `SkillInputSchema` is `{ name, path }` (`server/src/library.ts:135`); `skills` is the
  same four CRUD functions as commands.
- `/api/skills` is the generic CRUD loop (`server/src/routes/library.ts:46`) — so
  create, update and delete **already exist over HTTP**. Nothing writes a
  `SKILL.md`: the form (`client/src/components/settings/skills.tsx:53`) asks for a
  directory the user authored by hand, and `LibraryImportPage` copies what
  `discover.ts` found in the agents' own home directories.
- `materializeSkills` (`server/src/materialize.ts:160`) **symlinks** each linked
  skill's directory into `<cwd>/<layout.skills>/`, and records what it wrote in
  `<skillsDir>/.daedalus-managed.json` so it only ever deletes its own links.
- Links live in join tables (`sessionSkills`, `signalSkills`) and reach a thread as
  `LinkSet.skillIds`; profiles carry none.
- Each runtime reads skills its own way: the Daedalus agent scans
  `<cwd>/.claude/skills/*/SKILL.md` into the system prompt's Skills section
  (`agent/src/commands.ts:96`), Claude Code reads them natively, Codex declares no
  `workspaceLayout` and therefore gets nothing.

So "support the skills better" is really three gaps: **you cannot author a skill in
the app**, **an edit is a path string**, and **a skill exists only where symlinks
work** — same filesystem as the server, under a runtime that has a skills slot.

Also worth naming: `skills-lock.json` at the repo root (`{source, sourceType,
skillPath, computedHash}`) is **read by nothing in this repo** — no code mentions it.
Whatever wrote it (`.agents/skills/` beside it) is an outside installer, and it is
the only hint that a skill might come from somewhere other than a hand-made dir.

## Decisions to settle

1. **Is a skill's content the harness's, or a pointer at the user's?** Decided: both, by origin.
   **both, by origin.** An `external` row keeps today's `path` and symlinks; a
   `managed` row owns its text in the DB and is written out as real files. A
   migration assigns every existing row `external`, so nothing moves on disk.
2. **Write files, or read from the DB?** Decided: **write files.** Every runtime
   already reads a directory, the Daedalus agent's Skills section and Claude Code's
   native support both work with no adapter change, and a managed skill is
   indistinguishable from a hand-made one to the agent. A DB-only skill would need a
   `read_skill` tool per runtime — ours alone — and Codex would still get nothing.
3. **Does delete remove the directory?** Decided: **only what the harness
   wrote.** An `external` row is unlinked (the directory is the user's). A `managed`
   row's directory sits under a managed root, carries the `managed by
   daedalus-harness` marker, and is removed with the row.
4. **Scope: file skills only.** The MCP `skills/list` extension
   (`docs/plans/mcp-extensions.md` phases 2-3) makes a *server* a skill source. It
   should land as a third origin (`{kind: "mcp", server, uri}`) on top of this
   model, later, not as a parallel one.

## Steps

1. **Schema** (`server/src/db/schema.ts`): `skills` gains `description`
   (notNull, default `""`), `content` (text, null), `files` (jsonb
   `{ path, content }[]`, null), `source` (`external` | `managed`, notNull,
   default `external`), `sourceUrl` (null), `seededVersion` (0). `path` becomes
   nullable — a managed row has no user directory. `pnpm db:push`.
2. **Library** (`server/src/library.ts`): `SkillInputSchema` becomes a union on
   `source`: `external` requires `path`, `managed` requires `name` + `content` and
   derives its directory name (slug of `name`, collision-suffixed like the command
   import). `skills.get(id)`. Every existing caller reads `path` today
   (`materialize.ts`, `routes/library.ts:83`, the client row's `subtitle`) — each
   becomes a reading of `source`.
3. **Materialise** (`server/src/materialize.ts`): one function, two branches.
   `external` keeps the symlink; `managed` writes
   `<skillsDir>/<dir>/SKILL.md` (+ supporting files) with the marker, sweeping
   only marker-carrying directories. The manifest records both so a row that flips
   from managed to external (or is deleted) takes its files back. A hand-made
   directory or symlink with the same name still wins, unchanged.
4. **A managed root.** Files need a home that survives a deleted project:
   `data/skills/<id>/` on the server (gitignored like the rest of `data/`), written
   once when the row is saved — materialising then symlinks/copies from there, the
   same as an external directory.
5. **Routes** (`server/src/routes/library.ts`): `GET /api/skills/:id/content` and
   `PUT` it (the editor's load/save), and a `POST /api/skills/:id/check` that reads
   `SKILL.md` and answers whether it parses (frontmatter name/description present).
   The thread route `GET /api/sessions/:id/skills/:name/content` answers a managed
   skill from its row as well as from disk.
6. **Client** (`client/src/components/settings/skills.tsx`): the row shows origin
   and description; the form gets a source switch — *Directory* (a path, today's
   form) or *Authored here* (name, description, a `SKILL.md` editor with
   frontmatter written for you). The detail view reads the content the same way
   Settings › MCP reads a contract.
7. **Backup** (`server/src/backup.ts`): `SkillRow` gains the new fields with
   defaults, `upsertChunked` already carries the whole row. A bundle written
   before this restores as `external`, which is what it was.
8. **Harness MCP** (`server/src/harness-tools.ts:343`): the `library_create`
   description names both shapes, so the agent can author a skill as well as the UI.
9. **Tests**: a managed row writes, sweeps and takes its files back; a hand-made
   directory with the same name is never touched; an `external` row still symlinks;
   a backup round-trip keeps a managed skill's content. `pnpm test:search` is not
   involved, but `pnpm test:harness` covers step 8.
10. **Docs**: `docs/mcp-and-workflows.md` "Skills" and a `CHANGELOG.md` line on the
    commit that ships it.

## Risks

- **`data/skills/` is a second copy of a SKILL.md the user may also edit in the
  cwd.** The managed root is the record; a cwd directory is a projection and is
  overwritten at spawn. That has to be said in the form, or an edit in the cwd
  silently reverts.
- **Sweeps delete work.** The marker rule already exists for commands; it must be
  extended exactly, and a managed directory the marker is missing from must be left
  alone rather than rewritten over.
- **A path is a server-local path.** Under `DAEDALUS_SANDBOX=hosted` an `external`
  directory may not exist where the agent runs. Managed skills do not have this
  problem, which is a second reason for decision 2.
- **Two readers of one frontmatter.** `agent/src/commands.ts` and `discover.ts` both
  parse it by hand; a generated file has to write the keys they both read
  (`name`, `description`).
