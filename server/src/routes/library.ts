import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Hono } from "hono";
import { z } from "zod";
import {
  CommandInputSchema,
  McpServerInputSchema,
  PersonaInputSchema,
  SkillInputSchema,
  commands,
  managedSkillDir,
  mcpServers,
  personas,
  skills,
  isBuiltinMcp,
  isThreadScopedBuiltin,
} from "../library.js";
import { discoverCommands, discoverMcpServers, discoverSkills } from "../discover.js";
import {
  askForRefreshToken,
  authStateOf,
  authStates,
  clientInfoOf,
  completeAuthorization,
  disconnectServer,
  mcpOauth,
  newFlowState,
  parkPendingFlow,
  probeMcpAuth,
  registerMcpClient,
  takePendingFlow,
} from "../mcp-oauth.js";
import { startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { getConfig } from "../config.js";
import { threadMcpServers } from "../thread-mcp.js";
import { completeMcp, invokeMcp, mcpCatalogFor } from "../mcp-check.js";
import { registryDetail, searchRegistry } from "../mcp-registry.js";
import { mcpServersFor, threadCwd, type SessionManager } from "../sessions.js";
import { getProject, listProjects, type Project } from "../projects.js";

/** The library: MCP servers, skills, slash commands and personas, shared across
    projects — plus the import scan over the agents' own configs. */
export function libraryRoutes(app: Hono, deps: { sessions: SessionManager }): void {
  for (const [base, reg, schema] of [
    ["mcp-servers", mcpServers, McpServerInputSchema],
    ["skills", skills, SkillInputSchema],
    ["commands", commands, CommandInputSchema],
    ["personas", personas, PersonaInputSchema],
  ] as const) {
    /* The MCP list is the one that says more than the row holds: each `http`
       row carries its OAuth state, computed from the join. Tokens never leave
       the server, exactly as `profiles.apiKey` never does — what goes out is
       whether it is connected, until when, and why the last attempt failed. */
    app.get(`/api/${base}`, async (c) => {
      if (base !== "mcp-servers") return c.json(await reg.list());
      const states = await authStates();
      return c.json(
        (await mcpServers.list()).map((s) => ({ ...s, authState: states.get(s.id) ?? { kind: "none" as const } })),
      );
    });
    app.post(`/api/${base}`, async (c) => {
      const parsed = schema.safeParse(await c.req.json());
      if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
      const created = await reg.create(parsed.data as never);
      if (base === "skills" && "source" in parsed.data && parsed.data.source === "managed") await deps.sessions.refreshSkillWorkspaces();
      return c.json(created, 201);
    });
    app.put(`/api/${base}/:id`, async (c) => {
      const parsed = schema.safeParse(await c.req.json());
      if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
      const updated = await reg.update(c.req.param("id"), parsed.data as never);
      if (updated && base === "skills") await deps.sessions.refreshSkillWorkspaces();
      return updated ? c.json(updated) : c.json({ error: "not found" }, 404);
    });
    app.delete(`/api/${base}/:id`, async (c) => {
      const removed = await reg.remove(c.req.param("id"));
      if (removed && base === "skills") await deps.sessions.refreshSkillWorkspaces();
      return removed ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
    });
  }

  /* ── A skill's body ──
   *
   * The library list carries names and paths, never the text: a settings table
   * does not need every SKILL.md, and an external skill's directory may be
   * large. These two routes are the editor's load and save, and the save is a
   * full replacement of the row — a managed skill is edited as one document,
   * where a `PUT /api/skills/:id` that left `content` out would silently blank
   * it.
   */
  app.get("/api/skills/:id/content", async (c) => {
    const skill = await skills.full(c.req.param("id"));
    if (!skill) return c.json({ error: "not found" }, 404);
    /* An external skill's body is read from where it lives, so the editor shows
       the truth on disk rather than a cached copy that has since been edited by
       hand. */
    if (skill.source === "external" && skill.path) {
      try {
        return c.json({ ...skill, content: await readFile(join(skill.path, "SKILL.md"), "utf8"), editable: false });
      } catch {
        return c.json({ ...skill, content: null, editable: false });
      }
    }
    return c.json({ ...skill, editable: true });
  });

  /** Dry-run a SKILL.md without saving it: the form's Check. Answers what both
      readers will see — a name, a description — so a skill that would appear in
      the agent's listing with no description is caught here rather than by a
      puzzled reader later. */
  app.post("/api/skills/check", async (c) => {
    const parsed = z
      .object({ name: z.string().default(""), description: z.string().default(""), content: z.string().default("") })
      .safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const problems: string[] = [];
    if (!parsed.data.description.trim()) problems.push("no description — the agent's Skills listing would show it as (no description)");
    if (!parsed.data.content.trim()) problems.push("an empty body — the agent has nothing to read");
    return c.json({ ok: problems.length === 0, problems });
  });

  /** The SKILL.md a thread's "Load skill" row loaded, found by name — the tool's own output is
      only an acknowledgement. Looked for where a runtime would have: the thread's own workspace,
      the library, then the agents' own skill directories (`~/.claude/skills`, …). */
  app.get("/api/sessions/:id/skills/:name/content", async (c) => {
    const session = deps.sessions.get(c.req.param("id"));
    if (!session) return c.json({ error: "no such thread" }, 404);
    const project: Project | undefined = session.project ?? (await getProject(session.projectId));
    const name = c.req.param("name");
    const bare = name.slice(name.lastIndexOf(":") + 1); // plugin skills are `plugin:skill`
    const dirs = [
      ...(project ? [".claude", ".opencode"].map((d) => join(threadCwd(session, project), d, "skills", bare)) : []),
      /* A managed skill's directory is derived from its id, so `path` is null:
         the reader is the row's own. An external row and anything discovered
         still read their directory. */
      ...[...(await skills.list()), ...(await discoverSkills())]
        .filter((s) => s.name === name || s.name === bare)
        .flatMap((s) => {
          /* A discovered entry is always an external directory; only a library
             row can be managed, and only then is its directory derived. */
          if (s.source === "managed") return "id" in s ? [managedSkillDir(s.id)] : [];
          const path: string | null = "path" in s ? s.path : null;
          return path ? [path] : [];
        }),
    ];
    for (const dir of dirs) {
      try {
        return c.json({ content: await readFile(join(dir, "SKILL.md"), "utf8") });
      } catch {
        /* not here — next candidate */
      }
    }
    return c.json({ error: "skill not found" }, 404);
  });

  /** Put one of the harness's own MCP servers in the library. Idempotent — the
      row has a fixed id — so the button is safe to press again. */
  /**
   * Check one stored row: connect as the agent would and report what it
   * advertises — tools, prompts and resources.
   *
   * The def is resolved through `mcpServersFor`, the one function a spawn uses,
   * so a builtin is checked as the synthesized server it becomes and an OAuth
   * row as the shim URL the child is actually handed. A row that resolves to
   * nothing is the two cases worth naming rather than reporting as a failure:
   * an OAuth server nobody has connected, and a builtin whose backend is not
   * configured.
   */
  /**
   * The server as a thread's agent would be handed it — the one resolution the
   * listing stands on.
   *
   * A builtin's env carries the *calling thread's* project, and there is no
   * thread behind a settings screen, so one is named or the first stands in.
   * For a listing which project it is changes what the tools answer and never
   * what they are; the `project` query is what names it.
   */
  async function resolveMcpDef(id: string, projectId?: string) {
    const row = (await mcpServers.list()).find((s) => s.id === id);
    if (!row) return { error: "not found", status: 404 as const };
    const projects = await listProjects();
    const project = (projectId && projects.find((p) => p.id === projectId)) || projects[0];
    if (!project) return { error: "add a project first", status: 400 as const };
    const { servers } = await mcpServersFor({ mcpServerIds: [id] }, project);
    const def = servers[0];
    if (def) return { def, project };
    /* The cases worth naming rather than reporting as a failure: a builtin whose
       server is a thread's own (so no session means nothing to connect to), a
       builtin whose backend is unconfigured, and an OAuth server nobody has
       connected. */
    if (row.type === "builtin" && row.builtin && isThreadScopedBuiltin(row.builtin)) {
      return {
        unavailable: `The ${row.builtin} server is resolved at spawn, on the thread that links it — there is no such server without a thread, so it cannot be listed from Settings.`,
      };
    }
    return {
      unavailable:
        row.type === "builtin"
          ? `The ${row.builtin} server is not configured, so no thread is given it.`
          : "Not connected — authorize this server first.",
    };
  }

  /* Both doors are the same read; they differ only in whether a remembered
     listing is allowed to answer. GET is what the list draws itself from, so
     every row says what it offers without anybody pressing anything; POST is
     the Check button, which means "connect now". */
  app.on(["GET", "POST"], ["/api/mcp-servers/:id/catalog", "/api/mcp-servers/:id/check"], async (c) => {
    const id = c.req.param("id");
    const resolved = await resolveMcpDef(id, c.req.query("project"));
    if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);
    if ("unavailable" in resolved) {
      return c.json({ ok: false, ms: 0, tools: [], prompts: [], resources: [], error: resolved.unavailable });
    }
    return c.json(await mcpCatalogFor(id, resolved.def, c.req.method === "POST"));
  });

  /* ── A thread's MCP servers, for the composer ──

     The harness's own client reads what a thread's servers offer, so every
     runtime gets MCP prompts as `/` commands and resources as `@` attachments —
     not only the runtimes whose own MCP client surfaces them. Scoped to the
     thread and resolved through `mcpServersFor`, the function its spawn uses,
     so the composer offers exactly the servers the agent was handed (a
     workflow server is not among them: it has no prompts or resources). */
  const threadServers = (sessionId: string) => threadMcpServers(deps.sessions, sessionId);

  app.get("/api/sessions/:id/mcp", async (c) => {
    const servers = await threadServers(c.req.param("id"));
    if (!servers) return c.json({ error: "no such thread" }, 404);
    /* The stored listing where it is fresh — this is read when a composer
       opens, and a connect per server per open would be the cost of typing. */
    const listed = await Promise.all(
      servers.map(async ({ id, def }) => {
        const catalog = await mcpCatalogFor(id, def);
        return {
          id,
          name: def.name,
          ok: catalog.ok,
          prompts: catalog.prompts,
          resources: catalog.resources,
          resourceTemplates: catalog.resourceTemplates ?? [],
          completions: Boolean(catalog.capabilities?.completions),
        };
      }),
    );
    return c.json(listed);
  });

  /* Rendering a prompt or reading a resource for the composer. Tools are not
     offered here: a tool call is the agent's, behind its permission gate. */
  app.post("/api/sessions/:id/mcp/:serverId/invoke", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { kind?: string; name?: string; args?: unknown };
    if (body.kind !== "prompt" && body.kind !== "resource") {
      return c.json({ error: "kind must be prompt or resource" }, 400);
    }
    if (!body.name) return c.json({ error: "name is required" }, 400);
    const servers = await threadServers(c.req.param("id"));
    if (!servers) return c.json({ error: "no such thread" }, 404);
    const server = servers.find((s) => s.id === c.req.param("serverId"));
    if (!server) return c.json({ error: "that server is not linked to this thread" }, 404);
    const args =
      body.args && typeof body.args === "object" && !Array.isArray(body.args)
        ? (body.args as Record<string, unknown>)
        : {};
    return c.json(await invokeMcp(server.id, server.def, { kind: body.kind, name: body.name, args }));
  });

  /* Suggestions for one variable of a resource template, for `@mcp:` — the
     server's own `completion/complete`. Empty is an answer (no completion, or
     nothing matches), so the composer can still take a hand-typed id. */
  app.get("/api/sessions/:id/mcp/:serverId/complete", async (c) => {
    const template = c.req.query("template") ?? "";
    const argument = c.req.query("argument") ?? "";
    if (!template || !argument) return c.json({ error: "template and argument are required" }, 400);
    const servers = await threadServers(c.req.param("id"));
    if (!servers) return c.json({ error: "no such thread" }, 404);
    const server = servers.find((s) => s.id === c.req.param("serverId"));
    if (!server) return c.json({ error: "that server is not linked to this thread" }, 404);
    return c.json({ values: await completeMcp(server.id, server.def, template, argument, c.req.query("value") ?? "") });
  });

  app.post("/api/mcp-servers/builtin/:kind", async (c) => {
    const kind = c.req.param("kind");
    if (!isBuiltinMcp(kind)) return c.json({ error: "unknown builtin" }, 404);
    return c.json(await mcpServers.ensureBuiltin(kind), 201);
  });

  /* The marketplace. A proxy and nothing else — no row is written here, and
     what comes back is already `McpServerInput`-shaped, so installing one is
     the ordinary `POST /api/mcp-servers` every other door uses. Uncached: a
     search is a keystroke's answer, and the registry is the thing that knows
     what it holds. */
  app.get("/api/mcp-registry/detail", async (c) =>
    c.json(await registryDetail(c.req.query("source") ?? "", c.req.query("name") ?? "", c.req.query("repo") || null)),
  );
  app.get("/api/mcp-registry", async (c) =>
    c.json(await searchRegistry(c.req.query("q") ?? "", c.req.query("cursor") || undefined, c.req.query("source") || undefined)),
  );

  // Importable entries from the agents' own configs, minus what the library already has.
  app.get("/api/import", async (c) => {
    const haveMcp = new Set((await mcpServers.list()).map((s) => s.name));
    /* Only an external row can already hold an imported path; a managed one has
       none, so a skill authored here is never offered as "already in the
       library" when the same directory turns up in an agent's own config. */
    const havePaths = new Set((await skills.list()).flatMap((s) => (s.path ? [s.path] : [])));
    const haveCommands = new Set((await commands.list()).map((s) => s.name));
    return c.json({
      mcpServers: (await discoverMcpServers()).filter((s) => !haveMcp.has(s.name)),
      skills: (await discoverSkills()).filter((s) => s.source !== "managed" && !havePaths.has(s.path)),
      commands: (await discoverCommands()).filter((s) => !haveCommands.has(s.name)),
    });
  });

  mcpOauthRoutes(app);
}

/* ── OAuth for HTTP MCP servers ──────────────────────────────────────────
 *
 * Three routes and a callback page. The tokens are the server's: the agent is
 * handed the shim's loopback URL and never learns that any of this happened
 * (see mcp-shim.ts), which is what makes refresh transparent mid-turn and
 * revocation immediate.
 */
function mcpOauthRoutes(app: Hono): void {
  /** Does this URL demand OAuth? The form's Check button, and what the form
      runs on save so an `http` row that answers 401 is stored as `oauth` and
      can offer Connect right there. A network call behind a button somebody
      is watching — never on the spawn path. */
  app.post("/api/mcp-servers/probe", async (c) => {
    const parsed = z
      .object({ url: z.string().url(), headers: z.array(z.object({ name: z.string(), value: z.string() })).optional() })
      .safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    return c.json(await probeMcpAuth(parsed.data.url, Object.fromEntries((parsed.data.headers ?? []).map((h) => [h.name, h.value]))));
  });

  /**
   * Start the browser half of the flow.
   *
   * Probes when the row has no connection yet, registers the client with DCR
   * when there is none (or when the redirect base has moved — an AS refusing a
   * redirect it never saw is a dead end nobody can diagnose, and registration
   * is free), then mints PKCE + a `state` and hands back the URL for the
   * client to open in a popup.
   */
  app.post("/api/mcp-servers/:id/authorize", async (c) => {
    const id = c.req.param("id");
    const server = (await mcpServers.list()).find((s) => s.id === id);
    if (!server) return c.json({ error: "not found" }, 404);
    if (server.type !== "http") return c.json({ error: "only an HTTP MCP server can use OAuth" }, 400);

    const redirectUri = `${redirectBase(c.req.raw)}/oauth/mcp/callback`;
    let row = await mcpOauth.get(id);
    const stored = await mcpServers.oauthClient(id);

    /* Discovery, when this row has never been connected — or when it was
       connected against a different authorization server, which is what a
       changed URL means. */
    if (!row) {
      const probe = await probeMcpAuth(server.url, Object.fromEntries(server.headers.map((h) => [h.name, h.value])), { signIn: true });
      if (probe.kind === "none") {
        /* It answers unauthenticated after all: record that rather than
           starting a flow nothing is waiting for. */
        await mcpServers.update(id, { ...server, auth: "none" });
        return c.json({ error: "this server does not ask for OAuth" }, 400);
      }
      if (probe.kind === "unknown") {
        return c.json({ error: `couldn't work out how this server authenticates: ${probe.detail}` }, 502);
      }
      await mcpServers.update(id, { ...server, auth: "oauth" });
      /* Scopes: everything the resource advertises, which is what the
         reference clients do and the least surprising. A per-row scope field
         is a later refinement. */
      const scope = probe.scopesSupported.length ? probe.scopesSupported.join(" ") : null;
      if (stored) {
        /* A pre-registered client the person created at the authorization
           server's own console — the only door when the AS publishes no
           registration endpoint (Google Workspace MCP servers). Registration
           is skipped whole; discovery above already named the resource,
           issuer and metadata the flow needs. */
        row = await mcpOauth.put({
          mcpServerId: id,
          resource: probe.resource,
          issuer: probe.issuer,
          metadata: probe.metadata,
          ...stored,
          redirectUri,
          scope,
          accessToken: null,
          refreshToken: null,
          expiresAt: null,
          lastError: null,
        });
      } else {
        const client = await registerMcpClient(probe.metadata, redirectUri, scope);
        row = await mcpOauth.put({
          mcpServerId: id,
          resource: probe.resource,
          issuer: probe.issuer,
          metadata: probe.metadata,
          clientId: client.client_id,
          clientSecret: client.client_secret ?? null,
          redirectUri,
          scope: client.scope ?? scope,
          accessToken: null,
          refreshToken: null,
          expiresAt: null,
          lastError: null,
        });
      }
    } else if (stored) {
      /* A stored client is registered at the AS's console with the redirect
         URI the person typed there, so a moved base cannot re-register it. It
         is read again on every Connect, or a corrected secret would never be
         used; tokens of another client go, since this one cannot renew them. */
      row = (await mcpOauth.patch(id, {
        ...stored,
        redirectUri,
        ...(row.clientId !== stored.clientId ? { accessToken: null, refreshToken: null, expiresAt: null } : {}),
      }))!;
    } else if (row.redirectUri !== redirectUri) {
      const client = await registerMcpClient(row.metadata, redirectUri, row.scope);
      row = (await mcpOauth.patch(id, {
        clientId: client.client_id,
        clientSecret: client.client_secret ?? null,
        redirectUri,
        scope: client.scope ?? row.scope,
      }))!;
    }

    /* The state is minted first because `startAuthorization` takes it as
       input and hands the PKCE verifier back; the flow is parked once both
       exist, so a parked entry is never half a flow. */
    const state = newFlowState();
    const { authorizationUrl, codeVerifier } = await startAuthorization(row.issuer, {
      metadata: row.metadata,
      clientInformation: clientInfoOf(row),
      redirectUrl: redirectUri,
      state,
      resource: new URL(row.resource),
      ...(row.scope ? { scope: row.scope } : {}),
    });
    askForRefreshToken(authorizationUrl, row.issuer);
    parkPendingFlow(state, {
      serverId: id,
      verifier: codeVerifier,
      redirectUri,
      resource: row.resource,
      issuer: row.issuer,
    });
    return c.json({ authorizeUrl: authorizationUrl.toString(), redirectUri });
  });

  /**
   * Where the authorization server sends the browser back.
   *
   * Outside `/api`, and unauthenticated **by necessity**: no bearer survives a
   * redirect. The `state` is therefore the credential — 32 random bytes,
   * single-use, ten-minute TTL, and it *names* the parked flow rather than
   * being reflected into it. Answers a small self-closing page, the same shape
   * `/ide` already serves; no client bundle is involved.
   */
  app.get("/oauth/mcp/callback", async (c) => {
    const url = new URL(c.req.url);
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const asError = url.searchParams.get("error");
    const pending = state ? takePendingFlow(state) : undefined;
    if (!pending) return c.html(callbackPage({ ok: false, message: "This authorization link has expired or was already used. Start again from Settings › MCP servers." }), 400);
    const row = await mcpOauth.get(pending.serverId);
    if (!row) return c.html(callbackPage({ ok: false, message: "That MCP server is no longer connected here." }), 404);
    if (asError) {
      const detail = url.searchParams.get("error_description") || asError;
      await mcpOauth.patch(pending.serverId, { lastError: detail });
      return c.html(callbackPage({ ok: false, message: `The authorization server refused: ${detail}` }), 400);
    }
    if (!code) return c.html(callbackPage({ ok: false, message: "The authorization server sent no code." }), 400);
    try {
      await completeAuthorization(row, code, pending.verifier, pending.redirectUri);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await mcpOauth.patch(pending.serverId, { lastError: detail });
      return c.html(callbackPage({ ok: false, message: `The token exchange failed: ${detail}` }), 502);
    }
    return c.html(callbackPage({ ok: true, message: "Connected. You can close this window." }));
  });

  /** Disconnect: revoke where the AS advertises an endpoint (RFC 7009,
      best-effort) and drop the tokens. The local delete succeeds even when the
      revocation call does not — a dead AS must not make a server permanently
      un-disconnectable. */
  app.delete("/api/mcp-servers/:id/authorize", async (c) => {
    const id = c.req.param("id");
    const server = (await mcpServers.list()).find((s) => s.id === id);
    if (!server) return c.json({ error: "not found" }, 404);
    const result = await disconnectServer(id);
    return c.json({ ok: true, ...result, authState: await authStateOf(id, server.type === "http" ? server.auth : "none") });
  });
}

/**
 * Where an authorization server should send the browser back to.
 *
 * `config.json`'s `mcpOauthRedirectBase` when set — the answer for a named
 * tunnel, a reverse proxy, or an authorization server that only accepts a
 * loopback redirect. Otherwise derived from the request that started the flow,
 * which is sound because the browser is already talking to *this* server:
 * whatever host it reached it on is reachable by definition.
 *
 * `X-Forwarded-Proto`/`X-Forwarded-Host` first, since a proxy knows the public
 * scheme and host where the `Host` header may not, then `Host` itself.
 * **Never `Origin`** — that is the *client bundle's* origin, which in dev is
 * the Vite server on 5173 while the callback route lives here on the API's
 * port, and the redirect has to land on a route this server serves.
 */
export function redirectBase(req: Request): string {
  const configured = getConfig().mcpOauthRedirectBase?.replace(/\/+$/, "");
  if (configured) return configured;
  const headers = req.headers;
  const forwardedHost = headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const forwardedProto = headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (forwardedHost) return `${forwardedProto || "https"}://${forwardedHost}`;
  /* A Cloudflare tunnel keeps the public name in `Host` and forwards only the
     scheme, so the scheme counts without a forwarded host too. */
  const host = headers.get("host");
  if (host) return `${forwardedProto || new URL(req.url).protocol.slice(0, -1)}://${host}`;
  return new URL(req.url).origin;
}

/** The page the authorization server's redirect lands on. Self-closing, and it
    posts to its opener first so the settings page can refresh without waiting
    for the poll. No client bundle: this is a leaf the browser reaches once. */
function callbackPage({ ok, message }: { ok: boolean; message: string }): string {
  const escaped = message.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch]!);
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${ok ? "Connected" : "Couldn't connect"}</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; margin: 0; display: grid; place-items: center;
         min-height: 100vh; background: #0b0b0c; color: #e7e7ea; padding: 2rem; }
  .card { max-width: 34rem; text-align: center; }
  h1 { font-size: 1.1rem; margin: 0 0 .5rem; color: ${ok ? "#7ee2a8" : "#ff8f8f"}; }
  p { margin: 0; opacity: .85; }
</style></head>
<body><div class="card"><h1>${ok ? "Connected" : "Couldn't connect"}</h1><p>${escaped}</p></div>
<script>
  try { window.opener && window.opener.postMessage({ source: "daedalus-mcp-oauth", ok: ${ok} }, "*") } catch (e) {}
  ${ok ? "setTimeout(function () { window.close() }, 1200)" : ""}
</script></body></html>`;
}
