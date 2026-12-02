import type { Hono } from "hono";
import { z } from "zod";
import { CDP_RELAY_PREFIX } from "../browser-cdp.js";
import type {
  BrowserTabCreateResponse,
  BrowserTabDeleteResponse,
  BrowserTabsResponse,
} from "../browser-protocol.js";
import { getBrowserStatus } from "../browser-status.js";
import { closeTab, listTabs, openTab, profileDir } from "../browsers.js";
import { getDevtoolsMcpStatus } from "../devtools-mcp-status.js";
import { getProject } from "../projects.js";
import type { Session } from "../sessions.js";
import { flag } from "./helpers.js";

const CreateSchema = z.object({ url: z.string().min(1).max(32_768).optional() });

/** What the `/cdp` discovery route needs: the workflow engine's caller
    resolution (the loopback key is the credential). */
export interface BrowserCdpDeps {
  runner: { resolveCaller(key: string, sessionId: string): Pick<Session, "id" | "projectId"> | null };
}

/** The browser panel's REST half (docs/plans/browser.md, `browser-protocol.ts`).
    A refusal is a `BrowserError` with its status, which `app.onError` answers
    as `{ error }`. GET never launches a browser; POST and the socket do.
    Given `cdp`, also the `/cdp` relay's HTTP discovery. */
export function browserRoutes(app: Hono, cdp?: BrowserCdpDeps): void {
  app.get("/api/browser/status", async (c) => {
    const refresh = flag(c, "refresh");
    const [chrome, devtoolsMcp] = await Promise.all([getBrowserStatus({ refresh }), getDevtoolsMcpStatus({ refresh })]);
    return c.json({ ...chrome, devtoolsMcp });
  });

  app.get("/api/projects/:id/browser/tabs", async (c) => {
    const id = c.req.param("id");
    if (!(await getProject(id))) return c.json({ error: "unknown project" }, 404);
    profileDir(id);
    return c.json(listTabs(id) satisfies BrowserTabsResponse);
  });

  app.post("/api/projects/:id/browser/tabs", async (c) => {
    const id = c.req.param("id");
    const parsed = CreateSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "bad request" }, 400);
    if (!(await getProject(id))) return c.json({ error: "unknown project" }, 404);
    const tab = await openTab(id, { url: parsed.data.url, openedBy: { kind: "user" } });
    return c.json({ tab } satisfies BrowserTabCreateResponse, 201);
  });

  app.delete("/api/projects/:id/browser/tabs/:tabId", async (c) => {
    const id = c.req.param("id");
    if (!(await getProject(id))) return c.json({ error: "unknown project" }, 404);
    if (!(await closeTab(id, c.req.param("tabId")))) return c.json({ error: "no such tab" }, 404);
    return c.json({ ok: true } satisfies BrowserTabDeleteResponse);
  });

  if (cdp) cdpDiscoveryRoutes(app, cdp);
}

/**
 * `GET /cdp/<key>/<sessionId>/json/version` — the HTTP discovery a CDP client
 * asks first when it is given `--browserUrl` instead of `--wsEndpoint`. It
 * answers with the relay's own websocket, never Chrome's: the port behind the
 * relay is not anyone's to dial. Same key check as the relay's upgrade.
 */
function cdpDiscoveryRoutes(app: Hono, { runner }: BrowserCdpDeps): void {
  app.get("/cdp/:key/:sessionId/json/version", (c) => {
    const key = c.req.param("key") ?? "";
    const sessionId = c.req.param("sessionId") ?? "";
    if (!runner.resolveCaller(key, sessionId)) return c.json({ error: "not found" }, 404);
    const host = c.req.header("host") ?? "127.0.0.1";
    return c.json({
      Browser: "Chrome (Daedalus relay)",
      "Protocol-Version": "1.3",
      webSocketDebuggerUrl: `ws://${host}${CDP_RELAY_PREFIX}${key}/${sessionId}`,
    });
  });
}
