import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  lstatSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { MANAGED_MARKER, commands as commandLibrary, renderSkillMd, skills as skillLibrary, type CommandDef } from "./library.js";
import type { LinkSet } from "./db/links.js";
import type { WorkspaceLayout } from "./db/schema.js";

/**
 * Project skills and slash commands into a cwd so the agent picks them up
 * natively: one symlink per skill, one markdown file per command, under the
 * directory the *runtime* reads them from. The agent then advertises the
 * commands over ACP `available_commands_update` like any of its own — the
 * client needs no harness-specific list.
 *
 * **Where** is the agent's, not this module's** (`AgentDef.workspaceLayout`).
 * This used to write `<cwd>/.claude/…` for every thread whatever ran it, which
 * meant two silent wrongs at once: a skill or command linked to a Codex or
 * OpenCode thread was written somewhere that runtime never looks, and a
 * project nobody had ever run Claude Code in grew a `.claude/` directory
 * anyway. A layout with no `skills`/`commands` slot writes nothing, which is
 * an answer the link pickers can show.
 *
 * Takes the *effective* set, not a project: the cwd is shared by every thread
 * of the project, and each thread brings its profile's links plus its own
 * picks — the project itself links nothing. The caller
 * (`SessionManager.materializeFor`) hands in the union across every thread
 * that is live there **and shares this layout**, because this sweeps what it
 * does not write — materializing one thread's set alone would pull the
 * symlinks out from under the thread next to it.
 */
/**
 * The project's directory must be there. It is made once, deliberately, when
 * the project is (`createProject`) — never on a spawn, where a cwd that has
 * vanished (deleted, an unmounted drive) would be recreated empty and the
 * agent started in it. A spawn into one fails here in plain words instead of
 * as `ENOENT` naming the *command*, which reads as a missing binary.
 */
export function ensureProjectDir(cwd: string): void {
  if (!existsSync(cwd)) throw new Error(`the project's directory no longer exists: ${cwd}`);
}

/**
 * Both halves read the library, so this is async — and awaited by both callers.
 * It briefly was not: the projection itself was fire-and-forget, so a spawn
 * could start the agent before its skills were on disk. That was harmless
 * while the write was synchronous and became a race the moment the rows moved
 * to Postgres.
 */
export async function materializeWorkspace(
  cwd: string,
  layout: WorkspaceLayout,
  links: Pick<LinkSet, "skillIds">,
): Promise<void> {
  if (layout.skills) await materializeSkills(join(cwd, layout.dir, layout.skills), links.skillIds);
  if (layout.commands) await materializeCommands(join(cwd, layout.dir, layout.commands), layout);
}

/** Group a cwd's link sets by runtime layout, preserving each layout's union. */
function workspaceUnions(entries: { layout: WorkspaceLayout; links: Pick<LinkSet, "skillIds"> }[]) {
  const layouts = new Map<string, { layout: WorkspaceLayout; sets: Pick<LinkSet, "skillIds">[] }>();
  for (const { layout, links } of entries) {
    const key = JSON.stringify(layout);
    const entry = layouts.get(key) ?? { layout, sets: [] };
    entry.sets.push(links);
    layouts.set(key, entry);
  }
  return [...layouts.values()].map(({ layout, sets }) => ({
    layout,
    skillIds: [...new Set(sets.flatMap((set) => set.skillIds))],
  }));
}

/** Refresh only skill projections, leaving commands and other workspace files alone. */
export async function materializeSkillsUnion(
  cwd: string,
  entries: { layout: WorkspaceLayout; links: Pick<LinkSet, "skillIds"> }[],
): Promise<void> {
  const ids = new Set((await skillLibrary.list()).map((skill) => skill.id));
  for (const { layout, skillIds } of workspaceUnions(entries)) {
    if (layout.skills) await materializeSkills(join(cwd, layout.dir, layout.skills), skillIds.filter((id) => ids.has(id)));
  }
}

/** Sweep skills and commands in a cwd with their full per-layout link unions. */
export async function materializeWorkspaceUnion(
  cwd: string,
  entries: { layout: WorkspaceLayout; links: Pick<LinkSet, "skillIds"> }[],
): Promise<void> {
  await materializeSkillsUnion(cwd, entries);
  for (const { layout } of workspaceUnions(entries)) {
    if (layout.commands) await materializeCommands(join(cwd, layout.dir, layout.commands), layout);
  }
}

/* ── The model allowlist ──
 *
 * Claude Code's ACP adapter builds its model picker from `availableModels` in
 * the settings the SDK resolves for the cwd, and *only* from there — the
 * `CLAUDE_MODEL_CONFIG` env var reaches the SDK query but never the picker. A
 * value the picker does not offer is refused by `session/set_config_option`,
 * so writing this file is what makes a gateway's model ids switchable on a
 * running agent instead of only nameable at spawn (registry.ts, `liveConfig`).
 * The harness's own runtime reads the same file for the same reason
 * (`agent/src/session.ts`), which is why the file and the key it merges into
 * are the layout's and not this module's.
 *
 * `settings.local.json` and not `settings.json`: the local tier is the
 * gitignored one, and this is machine state — a list of ids this harness can
 * serve, not a decision about the repository. It is merged rather than
 * written, because the file is the user's: their own keys are untouched, their
 * own `availableModels` entries survive, and a manifest beside it records
 * exactly which ids we added last time so the sweep only ever takes back its
 * own — the same contract as the skills manifest above.
 */
const MODELS_MANIFEST = ".daedalus-models.json";

export function materializeModelAllowlist(cwd: string, layout: WorkspaceLayout, ids: string[]): void {
  const slot = layout.modelAllowlist;
  if (!slot) return;
  const dir = join(cwd, layout.dir);
  const settingsPath = join(dir, slot.file);
  const manifestPath = join(dir, MODELS_MANIFEST);
  const ours = new Set(readManifest(manifestPath));
  let settings: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      settings = parsed as Record<string, unknown>;
    }
  } catch {
    /* absent, or not JSON we can safely rewrite — either way we start from
       nothing rather than destroying something we cannot read */
    if (existsSync(settingsPath)) return;
  }
  const declared = settings[slot.key];
  const existing = Array.isArray(declared) ? declared.filter((v): v is string => typeof v === "string") : [];
  // Theirs first, ours after, each once: an entry we added last time and no
  // longer serve drops out, one they typed themselves stays wherever it is.
  const theirs = existing.filter((id) => !ours.has(id));
  const merged = [...new Set([...theirs, ...ids])];
  /* An empty union means no profile serving this agent has a catalog, and the
     allowlist is not ours to impose: Claude Code reads `[]` as "nothing but
     Default", which would take the agent's own models away. Drop the key back
     to whatever the user had (usually nothing) instead. */
  if (merged.length === 0) delete settings[slot.key];
  else settings[slot.key] = merged;
  const wrote = ids.filter((id) => !theirs.includes(id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  if (wrote.length > 0) writeFileSync(manifestPath, JSON.stringify(wrote.sort()) + "\n");
  else rmSync(manifestPath, { force: true });
}

/* ── Subagent role definitions, taken back ──
 *
 * Claude Code once got the thread's helper models as one
 * `<cwd>/.claude/agents/<role>.md` per role. Helper models are now the daedalus
 * runtime's alone (docs/model-roles.md), so all that is left is removing the
 * files that wrote — marker-guarded, so a subagent the user wrote by hand in the
 * same directory is never touched.
 *
 * ponytail: runs on every spawn of a runtime with a workspace layout, a readdir
 * of one directory; delete it once installs that wrote these have rolled over.
 */
export function sweepSubagentRoles(cwd: string, layout: WorkspaceLayout): void {
  const dir = join(cwd, layout.dir, "agents");
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".md")) continue;
    const path = join(dir, entry);
    try {
      if (lstatSync(path).isFile() && readFileSync(path, "utf8").includes(MANAGED_MARKER)) rmSync(path);
    } catch {
      // unreadable entry — not ours, leave it alone
    }
  }
}

/* The skills directory is shared with symlinks the user made by hand, so —
   like the commands sweep and its marker below — only links this harness wrote
   are ours to delete. A manifest in the directory records their names; links
   whose targets resolve into the library's known skill paths are also
   recognized, which covers directories written before the manifest existed.

   A *managed* skill is a real directory here rather than a symlink (its source
   is `data/skills/<id>`, which would work too, but a copy is what lets a
   runtime read it even when the data directory is elsewhere). Its files carry
   MANAGED_MARKER in SKILL.md, so the same sweep rule covers it: ours is what
   the marker says is ours, and a directory a person made with the same name is
   theirs and is left exactly as it is. */
const SKILLS_MANIFEST = ".daedalus-managed.json";

/** Does this directory hold a skill the harness wrote? Read SKILL.md, which is
    the file every skill has, and look for the same marker commands use. */
function isManagedSkillDir(dir: string): boolean {
  try {
    return readFileSync(join(dir, "SKILL.md"), "utf8").includes(MANAGED_MARKER);
  } catch {
    return false;
  }
}

/** Write one managed skill's files under `skillsDir`. The row is the record, so
    the directory is replaced wholesale: a file the row no longer lists was
    deleted in the editor, and a stale one is a skill that does not match what
    the panel says it does. */
function writeManagedSkill(skillsDir: string, dirName: string, files: { path: string; content: string }[]): void {
  const dir = join(skillsDir, dirName);
  rmSync(dir, { recursive: true, force: true });
  for (const file of files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
}

function readManifest(path: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/* `dirName` is what the skill is called on disk. It is the row's name for both
 * kinds, but a managed row derives it rather than storing it, because its
 * `path` is null by definition — and it must be stable, so a name that is not
 * a safe directory name falls back to the id. */
export function skillDirName(skill: { id: string; name: string; path: string | null; source: "external" | "managed" }): string {
  if (skill.source === "external") return basename(resolve(skill.path ?? ""));
  const slug = skill.name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  return slug || skill.id;
}

async function materializeSkills(skillsDir: string, skillIds: string[]): Promise<void> {
  const all = await skillLibrary.list();
  const linked = all.filter((s) => skillIds.includes(s.id));
  mkdirSync(skillsDir, { recursive: true });
  const manifestPath = join(skillsDir, SKILLS_MANIFEST);
  const managed = new Set(readManifest(manifestPath));
  const known = new Set(all.filter((s) => s.source === "external" && s.path).map((s) => resolve(s.path!)));
  // Remove stale entries — and only ours: a file or symlink the user made by
  // hand is neither in the manifest nor a dir carrying the marker.
  for (const entry of readdirSync(skillsDir)) {
    if (entry === SKILLS_MANIFEST) continue;
    const path = join(skillsDir, entry);
    let isOurs = managed.has(entry);
    if (!isOurs) {
      try {
        if (lstatSync(path).isSymbolicLink()) {
          const raw = readlinkSync(path);
          isOurs = known.has(isAbsolute(raw) ? resolve(raw) : resolve(dirname(path), raw));
        } else if (lstatSync(path).isDirectory()) {
          isOurs = isManagedSkillDir(path);
        }
      } catch {
        continue; // unreadable entry — not ours to touch
      }
    }
    if (isOurs) rmSync(path, { recursive: true, force: true });
  }
  const written: string[] = [];
  for (const skill of linked) {
    const dirName = skillDirName(skill);
    const link = join(skillsDir, dirName);
    // Anything still holding this name survived the sweep, so it is the
    // user's — their entry wins, and it must not be claimed in the manifest.
    if (existsSync(link)) continue;
    if (skill.source === "managed") {
      // From the row, not from data/: the copy under data/ exists for the
      // editor and for a project that has no cwd, and reading the row keeps
      // one source of truth.
      const full = await skillLibrary.full(skill.id);
      if (!full?.content) continue;
      writeManagedSkill(skillsDir, dirName, [
        { path: "SKILL.md", content: renderSkillMd({ ...full, content: full.content, marker: MANAGED_MARKER }) },
        ...(full.files ?? []),
      ]);
      written.push(dirName);
      continue;
    }
    const target = resolve(skill.path!);
    if (!existsSync(target)) continue;
    try {
      symlinkSync(target, link);
      written.push(dirName);
    } catch {
      // e.g. a hand-made dangling symlink with this name — not ours, leave it
    }
  }
  if (written.length > 0) writeFileSync(manifestPath, JSON.stringify(written.sort()) + "\n");
  else rmSync(manifestPath, { force: true });
}

/* Command bodies live in the database, not on disk, so these are written files
   rather than symlinks — and the marker is what keeps the cleanup honest: the
   directory is shared with commands the user made by hand, and only files
   carrying it are ours to delete. It is `library.ts`'s, because a projected
   skill carries the same one. */
/* `description` is the one frontmatter key every runtime that reads commands
   out of a directory agrees on. The argument hint is not: Claude Code names it
   `argument-hint`, OpenCode's command frontmatter has no such field, so the
   key is the layout's and a layout without one simply does not write it. */
function renderCommand(command: CommandDef, layout: WorkspaceLayout): string {
  const hintKey = layout.argumentHintKey;
  const frontmatter = [
    "---",
    `description: ${JSON.stringify(command.description)}`,
    ...(hintKey && command.argumentHint ? [`${hintKey}: ${JSON.stringify(command.argumentHint)}`] : []),
    "---",
  ].join("\n");
  return `${frontmatter}\n${MANAGED_MARKER}\n\n${command.content}\n`;
}

async function materializeCommands(commandsDir: string, layout: WorkspaceLayout): Promise<void> {
  const linked = await commandLibrary.list();
  mkdirSync(commandsDir, { recursive: true });
  for (const entry of readdirSync(commandsDir)) {
    if (!entry.endsWith(".md")) continue;
    const path = join(commandsDir, entry);
    try {
      if (lstatSync(path).isFile() && readFileSync(path, "utf8").includes(MANAGED_MARKER)) {
        rmSync(path);
      }
    } catch {
      // unreadable entry — not ours, leave it alone
    }
  }
  for (const command of linked) {
    const path = join(commandsDir, `${command.name}.md`);
    // A hand-made file with this name survived the sweep above — the user's
    // own command wins over the library's.
    if (existsSync(path)) continue;
    writeFileSync(path, renderCommand(command, layout));
  }
}
