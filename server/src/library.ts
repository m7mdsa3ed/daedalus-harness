import type { BuiltinMcp } from "./db/schema.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { DATA_DIR } from "./config.js";
import {
  commands as commandsTable,
  db,
  mcpServers as mcpServersTable,
  personas as personasTable,
  skills as skillsTable,
} from "./db/index.js";

// Reusable building blocks projects link to by id: MCP servers are sent to the
// agent in ACP session/new (see sessions.mcpServersFor); skills are symlinked
// into the project cwd at spawn and slash commands written into
// <cwd>/.claude/commands (see materialize.ts).
//
// Projects reference these through join tables, so deleting one here removes
// the link everywhere it was used rather than leaving a dangling id behind.

/**
 * The harness's own servers, offered to the library as rows with nothing in
 * them but a name and which one they are. Fixed ids, so injecting one twice is
 * one row — and so a migration could link profiles to them by name.
 */
export const BUILTIN_MCP: Record<BuiltinMcp, { id: string; name: string; description: string }> = {
  "web-search": {
    id: "builtin:web-search",
    name: "Web search",
    description:
      "The harness's web search + fetch tools, on the backend in Settings › Web search. Replaces Claude Code's built-in WebSearch/WebFetch on threads that link it.",
  },
  knowledge: {
    id: "builtin:knowledge",
    name: "Knowledge base",
    description: "A per-project knowledge base the agent can read and write, scoped to the thread's project.",
  },
  agents: {
    id: "builtin:agents",
    name: "Agents",
    description:
      "Hand work to another worker with one tool: a subagent on this thread's own model, an ask of another profile and agent pair, or a multi-step workflow where every step is a real thread of this project. Its answer comes back to the caller, drawn as a subagent; the Daedalus agent always has this server, because it is that runtime's only way to delegate.",
  },
  harness: {
    id: "builtin:harness",
    name: "Harness",
    description:
      "Manage this harness from the agent — projects, spaces, profiles and agents, the task board, the library (MCP servers, skills, commands, model prompts), rules, themes, knowledge, signals and threads, on the same routes the app itself calls. A thread's own plan and todos are the plan server's, not this one's.",
  },
  plan: {
    id: "builtin:plan",
    name: "Plan",
    description:
      "Keep this thread's plan and todos where a person can follow them: four tools (plan_get, plan_set, plan_step, plan_note) that write to a task on the board — the thread's own, or one made for the plan — so it survives a respawn and shows beside the work. Replaces the runtime's own todo list where it can be switched off; the Daedalus agent always has this server.",
  },
  inbox: {
    id: "builtin:inbox",
    name: "Inbox",
    description:
      "Let the agent post decisions, findings, milestones, blockers and answers while it works, without ending its turn (inbox_post). The full feed stays with the thread; answers and blockers also reach the main inbox.",
  },
  browser: {
    id: "builtin:browser",
    name: "Browser",
    description:
      "Drive the project's own browser — the one in the Browser panel — with Chrome DevTools: accessibility snapshots, real clicks and typing, screenshots, console and network, performance traces and Lighthouse. Needs Chrome and chrome-devtools-mcp 1.14 or newer on the server.",
  },
};

/**
 * The built-ins whose stdio server is synthesized from a *thread*: its env
 * names the calling session's own loopback URL (`agents`, `harness`, `plan`, `inbox` and
 * `browser`, whose `/cdp` relay maps the thread to its project's browser). There is no such
 * server without a thread, so a settings screen — or any caller with no session
 * behind it — can neither connect to one nor list its tools. The two that
 * resolve without a thread are `web-search` (on the stored search backend) and
 * `knowledge` (on the project). Kept here, beside `BUILTIN_MCP`, in the module
 * that owns the built-in kinds and low enough that nothing imports it upward.
 */
const THREAD_SCOPED_BUILTINS = new Set<BuiltinMcp>(["agents", "harness", "browser", "plan", "inbox"]);

/** Whether a built-in only exists as a thread's own server — see above. */
export function isThreadScopedBuiltin(kind: BuiltinMcp): boolean {
  return THREAD_SCOPED_BUILTINS.has(kind);
}

/**
 * Built-ins were injected under their kind slug ("web-search") before they had
 * titles. Only that exact value is replaced — like seeding, a name the user
 * chose is theirs. Cheap enough to run on every boot.
 */
export async function retitleBuiltinMcp(): Promise<void> {
  // `builtin:video` (video-mcp) was removed too; its links cascade.
  await db.delete(mcpServersTable).where(eq(mcpServersTable.id, "builtin:video"));
  /* `builtin:workflow` is the same removal one release on: its three tools moved
     under the `agents` server's one `agent` tool (docs/plans/agent-tool.md), so
     the row nobody can link any more is dropped and its links cascade. A thread
     that had it keeps working — `agents` is a row of its own, and the Daedalus
     agent requires it. */
  await db.delete(mcpServersTable).where(eq(mcpServersTable.id, "builtin:workflow"));
  for (const [kind, { id, name }] of Object.entries(BUILTIN_MCP)) {
    await db.update(mcpServersTable).set({ name })
      .where(and(eq(mcpServersTable.id, id), eq(mcpServersTable.name, kind)));
  }
}

/** The built-in kind a library row id names (`builtin:plan` → `plan`), or undefined. */
export function builtinKindOfId(id: string): BuiltinMcp | undefined {
  return (Object.keys(BUILTIN_MCP) as BuiltinMcp[]).find((kind) => BUILTIN_MCP[kind].id === id);
}

export function isBuiltinMcp(kind: string): kind is BuiltinMcp {
  return Object.hasOwn(BUILTIN_MCP, kind);
}

/** The heading an added server is listed under. Absent on an update keeps the
    stored one, so a client that does not know groups cannot undo them; "" clears it. */
const McpGroup = z.string().trim().max(60).optional();

export const McpServerInputSchema = z.union([
  z.object({
    type: z.literal("builtin"),
    name: z.string().min(1),
    builtin: z.enum(["web-search", "knowledge", "agents", "harness", "browser", "plan", "inbox"]),
  }),
  z.object({
    type: z.literal("http"),
    name: z.string().min(1),
    logoUrl: z.string().url().max(150_000).optional(),
    group: McpGroup,
    url: z.string().url(),
    headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
    /* How the row authenticates. A stored answer, not a typed one: the client
       gets it from `POST /api/mcp-servers/probe` (the form's Check, and the
       probe it runs on save) and sends back what the server told it, because
       a spawn must not make a network call to find out what to hand the
       agent. Defaults to "none", which is every row written before OAuth
       existed and every server that answers unauthenticated. */
    auth: z.enum(["none", "oauth"]).default("none"),
    /* A pre-registered OAuth client (see `mcp_servers.oauth_client_*`): for
       authorization servers with no registration endpoint. The secret follows
       the profile-key rule — blank/absent on update keeps the stored one, so
       the settings form can round-trip without holding it. */
    oauthClientId: z.string().max(500).optional(),
    oauthClientSecret: z.string().max(500).optional(),
  }),
  z.object({
    type: z.literal("stdio").default("stdio"),
    name: z.string().min(1),
    logoUrl: z.string().url().max(150_000).optional(),
    group: McpGroup,
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
  }),
]);

/**
 * A skill is one of two things, and which is the `source` field's answer.
 *
 * `external` is a directory that already exists on the server: the harness
 * symlinks it into a project and never writes to it (today's behaviour, and
 * what every row written before this existed migrates to). `managed` is
 * authored here — the row holds the text, `data/skills/<id>` is the copy of
 * record, and a project gets files rather than a link.
 *
 * A discriminated union and not one object with both fields optional, because
 * "a path with no content" and "content with no path" are the two rows, and a
 * schema that allowed either on either would make the materialiser guess.
 */
export const SkillInputSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("external"),
    name: z.string().min(1),
    description: z.string().default(""),
    /** Directory on the server holding SKILL.md. */
    path: z.string().min(1),
  }),
  z.object({
    source: z.literal("managed"),
    name: z.string().min(1),
    description: z.string().min(1, "a managed skill needs a description — it is what the agent's listing shows"),
    /** The SKILL.md body, frontmatter excluded; `renderSkillMd` adds it back. */
    content: z.string().min(1),
    files: z.array(z.object({
      path: z.string().min(1).regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[\w./-]+$/, "a relative path inside the skill directory"),
      content: z.string(),
    })).default([]),
  }),
]);

export const CommandInputSchema = z.object({
  /** Becomes `/name` and `<name>.md` in <cwd>/.claude/commands — so it has to
      be a safe filename, not just non-empty. */
  name: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i, "letters, digits, . _ - only"),
  description: z.string().min(1),
  argumentHint: z.string().nullable().default(null),
  /** Markdown prompt body; `$ARGUMENTS` receives the typed arguments. */
  content: z.string().min(1),
});

/** A persona (`personas` table): instruction text a whole thread runs under. */
export const PersonaInputSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  /** Appended to the agent's own prompt, above the rules (`personas.ts`). */
  prompt: z.string().min(1),
  /** Order in every menu; ties break by name. */
  sortOrder: z.number().int().default(0),
});

export type McpServerInput = z.infer<typeof McpServerInputSchema>;
export type SkillInput = z.infer<typeof SkillInputSchema>;
/** A skill row as the API hands it out: `path` is null on a managed one, and
    `content`/`files` are only ever read through the content routes — the list
    carries them empty so a settings table is not megabytes of SKILL.md. */
export type SkillDef = Omit<SkillInput, "content" | "files"> & {
  id: string;
  path: string | null;
  /** Managed only: whether a body is stored, so a row can say so without the
      text travelling. */
  hasContent?: boolean;
};
export type CommandInput = z.infer<typeof CommandInputSchema>;
/** `threadScoped` rides only on a `builtin` row: the ones whose server is a
    thread's own, so a caller with no session resolves them to nothing. */
/** `hasOauthClient` rides only on an `http` def: whether a pre-registered
    OAuth client secret is stored — off the secret column, so a replaced id
    with no secret yet reads false (the secret itself never leaves). */
export type McpServerDef = McpServerInput & { id: string; threadScoped?: boolean; hasOauthClient?: boolean };
export type CommandDef = CommandInput & { id: string };
export type PersonaInput = z.infer<typeof PersonaInputSchema>;
export type PersonaDef = PersonaInput & { id: string };

type McpRow = typeof mcpServersTable.$inferSelect;

/** The table holds both variants in one row shape — the columns the other
    variant uses are null. These two functions are the only place that knows. */
function toDef(row: McpRow): McpServerDef {
  if (row.type === "builtin") {
    const builtin = row.builtin ?? "web-search";
    return { id: row.id, type: "builtin", name: row.name, builtin, threadScoped: isThreadScopedBuiltin(builtin) };
  }
  return row.type === "http"
    ? {
        id: row.id,
        type: "http",
        name: row.name,
        logoUrl: row.logoUrl ?? undefined,
        group: row.group ?? undefined,
        url: row.url ?? "",
        headers: row.headers ?? [],
        auth: row.auth,
        /* The id may travel (it is not a secret); the secret never does — the
           boolean is what the settings form draws. */
        oauthClientId: row.oauthClientId ?? undefined,
        /* Whether a secret is stored — read off the secret column itself,
           never the id's (a replaced id legitimately has none yet). */
        hasOauthClient: Boolean(row.oauthClientSecret),
      }
    : {
        id: row.id,
        type: "stdio",
        name: row.name,
        logoUrl: row.logoUrl ?? undefined,
        group: row.group ?? undefined,
        command: row.command ?? "",
        args: row.args ?? [],
        env: row.env ?? [],
      };
}

/** Undefined where the input does not name one, which an update leaves alone. */
const groupOf = (input: { group?: string }): string | null | undefined => (input.group === undefined ? undefined : input.group || null);

function toRow(id: string, input: McpServerInput): typeof mcpServersTable.$inferInsert {
  const blank = { logoUrl: null, url: null, headers: null, command: null, args: null, env: null, builtin: null, auth: "none" as const, oauthClientId: null, oauthClientSecret: null };
  if (input.type === "builtin") {
    return { ...blank, id, type: "builtin", name: input.name, builtin: input.builtin };
  }
  return input.type === "http"
    ? {
        ...blank,
        id,
        type: "http",
        name: input.name,
        logoUrl: input.logoUrl ?? null,
        group: groupOf(input),
        url: input.url,
        headers: input.headers,
        auth: input.auth,
        oauthClientId: input.oauthClientId?.trim() || null,
        oauthClientSecret: input.oauthClientSecret?.trim() || null,
      }
    : {
        ...blank,
        id,
        type: "stdio",
        name: input.name,
        logoUrl: input.logoUrl ?? null,
        group: groupOf(input),
        command: input.command,
        args: input.args,
        env: input.env,
      };
}

export const mcpServers = {
  list: async (): Promise<McpServerDef[]> => await (await db.select().from(mcpServersTable)).map(toDef),
  /** The pre-registered OAuth client a row carries, secret included. For the
      Connect flow alone: a def never holds the secret (`toDef`). */
  async oauthClient(id: string): Promise<{ clientId: string; clientSecret: string | null } | null> {
    const [row] = await db.select({ clientId: mcpServersTable.oauthClientId, clientSecret: mcpServersTable.oauthClientSecret })
      .from(mcpServersTable).where(eq(mcpServersTable.id, id)).limit(1);
    return row?.clientId ? { clientId: row.clientId, clientSecret: row.clientSecret } : null;
  },
  async create(input: McpServerInput): Promise<McpServerDef> {
    // A built-in goes through `ensureBuiltin`: it has one id, not a fresh one.
    if (input.type === "builtin") return mcpServers.ensureBuiltin(input.builtin);
    const row = toRow(randomUUID(), input);
    await db.insert(mcpServersTable).values(row);
    return toDef(row as McpRow);
  },
  /** Put one of the harness's own servers in the library — the "inject"
      action on the MCP page. Idempotent by fixed id: asking twice is one row,
      and a row the user renamed keeps its name. */
  async ensureBuiltin(kind: BuiltinMcp): Promise<McpServerDef> {
    const { id, name } = BUILTIN_MCP[kind];
    await db.insert(mcpServersTable)
      .values(toRow(id, { type: "builtin", name, builtin: kind }))
      .onConflictDoNothing();
    return toDef((await db.select().from(mcpServersTable).where(eq(mcpServersTable.id, id)).limit(1))[0]!);
  },
  async update(id: string, input: McpServerInput): Promise<McpServerDef | undefined> {
    const row = toRow(id, input);
    /* The stored-client secret follows the profile-key rule: a blank on update
       keeps what is stored, so the settings form (which never receives the
       secret) can save other fields without erasing it. Clearing it takes an
       explicit empty id alongside — a new client replaces the old one whole. */
    if (input.type === "http" && row.type === "http" && !row.oauthClientSecret && row.oauthClientId) {
      const [stored] = await db.select({ oauthClientId: mcpServersTable.oauthClientId, oauthClientSecret: mcpServersTable.oauthClientSecret })
        .from(mcpServersTable).where(eq(mcpServersTable.id, id)).limit(1);
      /* Only the same client inherits its secret: a new id is a new client,
         and pairing it with the old secret would authenticate as neither. */
      if (stored?.oauthClientSecret && stored.oauthClientId === row.oauthClientId) row.oauthClientSecret = stored.oauthClientSecret;
    }
    const changed = ((await db.update(mcpServersTable).set(row).where(eq(mcpServersTable.id, id))).rowCount ?? 0);
    if (changed === 0) return undefined;
    /* Read back rather than answering from the input row: the blank-keeps-
       stored rule above may have kept a secret the input never carried, and
       the def must say so (hasOauthClient) truthfully. */
    const [stored] = await db.select().from(mcpServersTable).where(eq(mcpServersTable.id, id)).limit(1);
    return stored ? toDef(stored) : undefined;
  },
  remove: async (id: string): Promise<boolean> =>
    ((await db.delete(mcpServersTable).where(eq(mcpServersTable.id, id))).rowCount ?? 0) > 0,
};

export const commands = {
  list: async (): Promise<CommandDef[]> => await db.select().from(commandsTable),
  async create(input: CommandInput): Promise<CommandDef> {
    const command: CommandDef = { id: randomUUID(), ...input };
    await db.insert(commandsTable).values(command);
    return command;
  },
  async update(id: string, input: CommandInput): Promise<CommandDef | undefined> {
    const changed = ((await db.update(commandsTable).set(input).where(eq(commandsTable.id, id))).rowCount ?? 0);
    return changed > 0 ? { id, ...input } : undefined;
  },
  remove: async (id: string): Promise<boolean> =>
    ((await db.delete(commandsTable).where(eq(commandsTable.id, id))).rowCount ?? 0) > 0,
};

const personaColumns = {
  id: personasTable.id,
  name: personasTable.name,
  description: personasTable.description,
  prompt: personasTable.prompt,
  sortOrder: personasTable.sortOrder,
};

export const personas = {
  list: async (): Promise<PersonaDef[]> =>
    await db.select(personaColumns).from(personasTable).orderBy(asc(personasTable.sortOrder), asc(personasTable.name)),
  get: async (id: string): Promise<PersonaDef | undefined> =>
    (await db.select(personaColumns).from(personasTable).where(eq(personasTable.id, id)).limit(1))[0],
  async create(input: PersonaInput): Promise<PersonaDef> {
    const persona: PersonaDef = { id: randomUUID(), ...input };
    await db.insert(personasTable).values(persona);
    return persona;
  },
  async update(id: string, input: PersonaInput): Promise<PersonaDef | undefined> {
    const changed = ((await db.update(personasTable).set(input).where(eq(personasTable.id, id))).rowCount ?? 0);
    return changed > 0 ? { id, ...input } : undefined;
  },
  remove: async (id: string): Promise<boolean> =>
    ((await db.delete(personasTable).where(eq(personasTable.id, id))).rowCount ?? 0) > 0,
};

/* ── The managed copy of record ──
 *
 * A managed skill's directory is derived from its id, never from its name: a
 * rename must not move the files out from under a thread that is already
 * running, and a name is the one field a person edits freely. `data/` is
 * already the gitignored home of everything the harness owns on this machine,
 * so a skill it authored belongs there rather than in a project's cwd — which
 * is a projection that gets swept, and is shared with the user's own work.
 */
const MANAGED_SKILLS_DIR = join(DATA_DIR, "skills");

export function managedSkillDir(id: string): string {
  return join(MANAGED_SKILLS_DIR, id);
}

/**
 * The SKILL.md text for a skill, frontmatter included.
 *
 * Both readers of a skill — `discover.ts` for an import and the Daedalus
 * agent's `scanSkills` — parse this by hand, line by line, and both read
 * `name` and `description`. So the frontmatter is written for them rather than
 * left to whoever typed the body: a managed skill cannot be saved with a
 * description its own file does not carry.
 */
/** The marker a projected command and a projected skill both carry: what makes
    a file in a shared directory ours to sweep. */
export const MANAGED_MARKER = "<!-- managed by daedalus-harness; edits are overwritten at spawn -->";

export function renderSkillMd(input: {
  name: string;
  description: string;
  content: string;
  /** Written under the frontmatter. Set by a projection, never by the copy
      under `data/` — that one is the record, and an editor saving over it must
      not have to keep a comment it did not write. */
  marker?: string;
}): string {
  return [
    "---",
    `name: ${JSON.stringify(input.name)}`,
    `description: ${JSON.stringify(input.description)}`,
    "---",
    ...(input.marker ? [input.marker] : []),
    "",
    input.content.trim(),
    "",
  ].join("\n");
}

/** Write a managed skill's files, replacing whatever the directory held.
    Wholesale on purpose: the row is the record, and a file the row no longer
    lists is one that was deleted in the editor. */
function writeManagedFiles(id: string, input: Extract<SkillInput, { source: "managed" }>): void {
  const dir = managedSkillDir(id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), renderSkillMd(input));
  for (const file of input.files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
}

const skillColumns = {
  id: skillsTable.id,
  name: skillsTable.name,
  description: skillsTable.description,
  source: skillsTable.source,
  path: skillsTable.path,
  content: skillsTable.content,
};

const toSkillDef = (row: { id: string; name: string; description: string; source: "external" | "managed"; path: string | null; content: string | null }): SkillDef => ({
  id: row.id,
  name: row.name,
  description: row.description,
  source: row.source,
  path: row.path,
  ...(row.source === "managed" ? { hasContent: Boolean(row.content) } : {}),
});

export const skills = {
  list: async (): Promise<SkillDef[]> =>
    (await db.select(skillColumns).from(skillsTable)).map(toSkillDef),
  get: async (id: string): Promise<SkillDef | undefined> => {
    const [row] = await db.select(skillColumns).from(skillsTable).where(eq(skillsTable.id, id)).limit(1);
    return row ? toSkillDef(row) : undefined;
  },
  /** The row with its body — the editor's load, and never the list. */
  full: async (id: string): Promise<(SkillDef & { content: string | null; files: { path: string; content: string }[] }) | undefined> => {
    const [row] = await db.select().from(skillsTable).where(eq(skillsTable.id, id)).limit(1);
    return row ? { ...toSkillDef(row), content: row.content, files: row.files ?? [] } : undefined;
  },
  async create(input: SkillInput): Promise<SkillDef> {
    const id = randomUUID();
    const row: typeof skillsTable.$inferInsert = {
      id,
      name: input.name,
      description: input.description,
      source: input.source,
      path: input.source === "external" ? input.path : null,
      content: input.source === "managed" ? input.content : null,
      files: input.source === "managed" ? input.files : null,
    };
    await db.insert(skillsTable).values(row);
    /* After the row, not before: a write that fails leaves a skill the editor
       can still save again, where a directory with no row is a skill nobody
       can see or delete. */
    if (input.source === "managed") writeManagedFiles(id, input);
    return (await skills.get(id))!;
  },
  async update(id: string, input: SkillInput): Promise<SkillDef | undefined> {
    const row: Partial<typeof skillsTable.$inferInsert> = {
      name: input.name,
      description: input.description,
      source: input.source,
      path: input.source === "external" ? input.path : null,
      content: input.source === "managed" ? input.content : null,
      files: input.source === "managed" ? input.files : null,
    };
    const changed = ((await db.update(skillsTable).set(row).where(eq(skillsTable.id, id))).rowCount ?? 0);
    if (changed === 0) return undefined;
    if (input.source === "managed") writeManagedFiles(id, input);
    /* A row that was managed and is now external gives its files back: the
       directory under data/ is the harness's own, so leaving it would be a
       copy of a skill that can never be linked again. */
    else rmSync(managedSkillDir(id), { recursive: true, force: true });
    return skills.get(id);
  },
  async remove(id: string): Promise<boolean> {
    const [row] = await db.select({ source: skillsTable.source }).from(skillsTable).where(eq(skillsTable.id, id)).limit(1);
    const changed = ((await db.delete(skillsTable).where(eq(skillsTable.id, id))).rowCount ?? 0) > 0;
    /* Only a managed row's directory is ours to remove; an external path is
       the user's and deleting the library row only unlinks it. */
    if (changed && row?.source === "managed") rmSync(managedSkillDir(id), { recursive: true, force: true });
    return changed;
  },
};
