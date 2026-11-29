/* ── Which project a new thread's first message belongs to ──
 *
 * The pipeline's third question (`classify/pipeline.ts`), and the one it never
 * applies. A wrong persona costs a tone and a wrong model costs money; a wrong
 * project costs edits in the wrong repository. So this one only ever
 * *suggests*: it is asked ahead of the send alone (`POST /api/classify`), its
 * answer goes back to the composer as a chip, and the draft moves only when the
 * reader presses it (`docs/plans/project-routing.md`). The send never reads it.
 *
 * The labels are the server's other projects; the current one is the escape,
 * `stay` — so agreeing with the reader is never a suggestion, and a near tie
 * with where they already are is no pick, judged by the same margin as every
 * other question.
 */
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { and, desc, eq, isNull, max } from "drizzle-orm";
import { db, sessions as sessionsTable } from "../db/index.js";
import { listProjects } from "../projects.js";
import type { DecisionQuestion } from "../decide.js";
import type { JudgeWords } from "./judge.js";

/** "The project the draft is in is right": the escape a `choice` answer needs. */
export const STAY_LABEL = "stay";

export const PROJECT_WORDS: JudgeWords = {
  escape: STAY_LABEL,
  escapeWins: "the current project fits",
  escapeName: "the current project",
  noun: "project",
};

/** What a project label is built from. */
export interface ProjectFacts {
  name: string;
  /** The reader's own words (`projects.description`) — the best label there is. */
  description?: string | null;
  /** The head of the folder's README or AGENT.md, when the description is empty. */
  readme?: string;
  /** Its most recent thread titles. */
  titles?: readonly string[];
  /** The folder's name, said when it differs from the project's. */
  folder?: string;
}

const README_CHARS = 300;

/** A project's criterion, in order of preference: the description, else what
    its folder says about itself and what it has been asked lately, else its
    name alone — a project with nothing else still competes, and loses honestly. */
export function describeProject(facts: ProjectFacts): string {
  const description = (facts.description ?? "").trim();
  if (description) return description;
  const parts: string[] = [];
  if (facts.folder && facts.folder !== facts.name) parts.push(`folder ${facts.folder}`);
  const readme = (facts.readme ?? "").trim();
  if (readme) parts.push(readme);
  const titles = (facts.titles ?? []).filter(Boolean);
  if (titles.length) parts.push(`recent threads: ${titles.join("; ")}`);
  return parts.join(". ");
}

/** The question. Each label reads `name - criteria`. */
export function projectQuestion(
  candidates: readonly { id: string; name: string; criteria: string }[],
  currentName: string,
): DecisionQuestion {
  const criteria: Record<string, string> = {
    [STAY_LABEL]: `Stay in ${currentName}: the message belongs here, is general, or no other project clearly fits`,
  };
  for (const c of candidates) {
    if (c.id === STAY_LABEL) continue;
    criteria[c.id] = c.criteria ? `${c.name} - ${c.criteria}` : c.name;
  }
  return {
    type: "choice",
    instructions: "Which project does this message belong to? Pick stay when it belongs in the current project, is general, or none clearly fits.",
    criteria,
  };
}

/** The README head: markup and blank lines folded away, the first few hundred
    characters kept. Nothing is stored — a project's description column is the
    one durable place a person can correct what the label says. */
export function readmeHead(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^[#>*\-\s]+/gm, "")
    .replace(/[`*_[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, README_CHARS);
}

/* ── Derived facts, cached ──
   The ask runs on a pause in typing, so it must not read every project's disk
   each time: the README is cached per project against its mtime, and the
   titles for a few minutes. A cwd that cannot be read is a project described
   by its name. */
const TITLES_TTL_MS = 5 * 60_000;
const README_NAMES = ["README.md", "readme.md", "AGENT.md", "AGENTS.md"];

interface Cached {
  readmeMtime: number;
  readme: string;
  titles: string[];
  titlesAt: number;
}
const cache = new Map<string, Cached>();

async function readReadme(cwd: string): Promise<{ mtime: number; path: string } | null> {
  for (const name of README_NAMES) {
    const path = join(cwd, name);
    try {
      const info = await stat(path);
      if (info.isFile()) return { mtime: info.mtimeMs, path };
    } catch {
      /* not this one */
    }
  }
  return null;
}

async function recentTitles(projectId: string): Promise<string[]> {
  const rows = await db
    .select({ title: sessionsTable.title })
    .from(sessionsTable)
    .where(and(eq(sessionsTable.projectId, projectId), isNull(sessionsTable.deletedAt), isNull(sessionsTable.parentSessionId)))
    .orderBy(desc(sessionsTable.lastActivityAt))
    .limit(6);
  return rows
    .map((r) => r.title.trim())
    .filter((t) => t && t !== "New thread")
    .slice(0, 3);
}

/** At most this many projects are offered: a `choice` answer sums to one, so
    each label added makes every other less sure. The most recently worked in
    win, because those are the places a message is likeliest to belong. */
export const MAX_PROJECT_LABELS = 8;

/** The projects a draft in `currentId` might belong to instead, with their
    criteria, or none when the server has only the one. */
export async function projectCandidates(currentId: string): Promise<{ id: string; name: string; criteria: string }[]> {
  const others = (await listProjects()).filter((p) => p.id !== currentId);
  if (others.length === 0) return [];
  let chosen = others;
  if (others.length > MAX_PROJECT_LABELS) {
    const activity = await db
      .select({ projectId: sessionsTable.projectId, at: max(sessionsTable.lastActivityAt) })
      .from(sessionsTable)
      .where(isNull(sessionsTable.deletedAt))
      .groupBy(sessionsTable.projectId);
    const at = new Map(activity.map((row) => [row.projectId, Number(row.at ?? 0)]));
    chosen = [...others].sort((a, b) => (at.get(b.id) ?? 0) - (at.get(a.id) ?? 0)).slice(0, MAX_PROJECT_LABELS);
  }
  return await Promise.all(
    chosen.map(async (p) => ({ id: p.id, name: p.name, criteria: await projectCriteria(p).catch(() => "") })),
  );
}

/** A project's criterion, read now: the description, else what its folder and
    its threads say. */
export async function projectCriteria(project: { id: string; name: string; cwd: string; description?: string | null }): Promise<string> {
  if ((project.description ?? "").trim()) return describeProject(project);
  const prior = cache.get(project.id);
  const file = await readReadme(project.cwd);
  let readme = prior?.readme ?? "";
  let readmeMtime = prior?.readmeMtime ?? -1;
  if ((file?.mtime ?? 0) !== readmeMtime) {
    readmeMtime = file?.mtime ?? 0;
    readme = file ? readmeHead(await readFile(file.path, "utf8").catch(() => "")) : "";
  }
  let titles = prior?.titles ?? [];
  let titlesAt = prior?.titlesAt ?? 0;
  if (Date.now() - titlesAt > TITLES_TTL_MS) {
    titles = await recentTitles(project.id);
    titlesAt = Date.now();
  }
  cache.set(project.id, { readme, readmeMtime, titles, titlesAt });
  return describeProject({ name: project.name, readme, titles, folder: basename(project.cwd) });
}
