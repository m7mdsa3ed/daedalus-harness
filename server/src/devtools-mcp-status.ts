/*
 * Is `chrome-devtools-mcp` installed, and is it new enough.
 *
 * `builtin:browser` spawns Google's server against the project's Chrome
 * through the `/cdp` relay (docs/plans/browser-devtools.md). Like an agent
 * binary it is spawned by its globally installed binary, never `npx` (a
 * thread spawns its MCP servers on every create, revive and respawn), and like
 * an agent it is measured, never assumed: found on PATH (`DAEDALUS_DEVTOOLS_MCP`
 * overrides), and versioned from what the server says in MCP `initialize`
 * (`serverInfo.version`), never a parsed `--version`.
 *
 * Both answers are facts about this machine right now, so they are cached in
 * memory with a TTL (`?refresh=1` on the status route skips it) and never in
 * the database.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { locateCommand } from "./locate-command.js";

export const DEVTOOLS_MCP_COMMAND = "chrome-devtools-mcp";
/** Page-id routing on by default and `--wsEndpoint`: what the relay relies on. */
export const DEVTOOLS_MCP_MIN_VERSION = "1.14.0";
export const DEVTOOLS_MCP_INSTALL = "npm i -g chrome-devtools-mcp@latest";

/** Long enough that every spawn does not start a probe; short enough that an
    `npm i -g` shows up. */
export const DEVTOOLS_MCP_STATUS_TTL_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 20_000;

export type DevtoolsMcpStatus =
  | { available: true; path: string; version: string }
  | { available: false; path: string | null; version: string | null; reason: string; install: string };

/** Keyed by the command it measured, so a changed `DAEDALUS_DEVTOOLS_MCP` is a miss. */
let cached: (DevtoolsMcpStatus & { checkedAt: number; command: string }) | null = null;
let inflight: Promise<DevtoolsMcpStatus> | null = null;

/** `a >= b` for dotted numeric versions; a pre-release tag is ignored. */
export function versionAtLeast(a: string, b: string): boolean {
  const parse = (v: string) => v.split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/** Where the binary is, or null. Synchronous: a stat per PATH entry. */
export function locateDevtoolsMcp(): string | null {
  const override = process.env.DAEDALUS_DEVTOOLS_MCP?.trim();
  return locateCommand(override || DEVTOOLS_MCP_COMMAND);
}

/** The status, measured at most once per TTL. Concurrent callers share one probe. */
export function getDevtoolsMcpStatus({ refresh = false } = {}): Promise<DevtoolsMcpStatus> {
  const command = process.env.DAEDALUS_DEVTOOLS_MCP?.trim() || DEVTOOLS_MCP_COMMAND;
  if (!refresh && cached?.command === command && Date.now() - cached.checkedAt < DEVTOOLS_MCP_STATUS_TTL_MS) return Promise.resolve(strip(cached));
  if (inflight) return inflight;
  inflight = measure()
    .then((status) => {
      cached = { ...status, checkedAt: Date.now(), command };
      return status;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** For tests: forget what was measured. */
export function evictDevtoolsMcpStatus(): void {
  cached = null;
}

const strip = ({ checkedAt: _, command: __, ...status }: DevtoolsMcpStatus & { checkedAt: number; command: string }): DevtoolsMcpStatus => status;

async function measure(): Promise<DevtoolsMcpStatus> {
  const path = locateDevtoolsMcp();
  if (!path) return { available: false, path: null, version: null, reason: `${DEVTOOLS_MCP_COMMAND} is not on PATH`, install: DEVTOOLS_MCP_INSTALL };
  let version: string;
  try {
    version = await probeVersion(path);
  } catch (error) {
    return {
      available: false,
      path,
      version: null,
      reason: `${path} did not answer MCP initialize: ${error instanceof Error ? error.message : String(error)}`,
      install: DEVTOOLS_MCP_INSTALL,
    };
  }
  if (!versionAtLeast(version, DEVTOOLS_MCP_MIN_VERSION)) {
    return {
      available: false,
      path,
      version,
      reason: `${DEVTOOLS_MCP_COMMAND} ${version} is older than ${DEVTOOLS_MCP_MIN_VERSION}`,
      install: DEVTOOLS_MCP_INSTALL,
    };
  }
  return { available: true, path, version };
}

/* One MCP handshake, no browser: with an unreachable `--wsEndpoint` the server
   still answers `initialize` (it connects to a browser on the first tool call),
   and telemetry and update checks are off for the probe as for a real spawn. */
async function probeVersion(path: string): Promise<string> {
  const transport = new StdioClientTransport({
    command: path,
    args: ["--wsEndpoint=ws://127.0.0.1:9/devtools/browser/probe", ...DEVTOOLS_MCP_PRIVACY_ARGS],
    env: { ...(process.env as Record<string, string>), ...Object.fromEntries(DEVTOOLS_MCP_ENV.map((e) => [e.name, e.value])) },
    stderr: "ignore",
  });
  const client = new Client({ name: "daedalus-devtools-probe", version: "1.0.0" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.connect(transport),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${PROBE_TIMEOUT_MS / 1000}s`)), PROBE_TIMEOUT_MS);
      }),
    ]);
    const version = client.getServerVersion()?.version;
    if (!version) throw new Error("initialize carried no serverInfo.version");
    return version;
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

/** The MCP server name `builtin:browser` is handed to the agent under. */
export const BROWSER_SERVER_NAME = "browser";

/** What hands out a thread's `/cdp` relay URL (the workflow engine). */
export interface CdpUrlSource {
  cdpUrlFor(session: { id: string }): string;
}

/** A stdio MCP server as `session/new` takes it (sessions.ts `StdioMcpServer`). */
export interface DevtoolsMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

/**
 * `builtin:browser`: Google's `chrome-devtools-mcp` (its globally installed
 * binary, `binaryPath`), pointed at the thread's `/cdp` relay — never at
 * Chrome's own port — so the relay can draw what it does on the panel, queue
 * its input per tab and refuse it while the thread is paused
 * (docs/plans/browser-devtools.md). The privacy and screenshot flags are
 * fixed; `DAEDALUS_DEVTOOLS_MCP_ARGS` (space-separated) adds to them, e.g.
 * `--slim` or `--category-memory=false`.
 */
export function browserServer(session: { id: string }, source: CdpUrlSource, binaryPath: string): DevtoolsMcpServerSpec {
  const extra = (process.env.DAEDALUS_DEVTOOLS_MCP_ARGS ?? "").split(/\s+/).filter(Boolean);
  return {
    name: BROWSER_SERVER_NAME,
    command: binaryPath,
    args: [`--wsEndpoint=${source.cdpUrlFor(session)}`, ...DEVTOOLS_MCP_PRIVACY_ARGS, ...DEVTOOLS_MCP_SCREENSHOT_ARGS, ...extra],
    env: DEVTOOLS_MCP_ENV.map((e) => ({ ...e })),
  };
}

/** Flags every spawn carries and a row's own args cannot remove: nothing leaves
    the machine (usage statistics, CrUX lookups from traces). */
export const DEVTOOLS_MCP_PRIVACY_ARGS = ["--no-usage-statistics", "--no-performance-crux"] as const;
/** Small screenshots: image tokens scale with dimensions, not bytes. */
export const DEVTOOLS_MCP_SCREENSHOT_ARGS = ["--screenshotFormat=jpeg", "--screenshotMaxWidth=1280"] as const;
/** No npm registry check on every start. */
export const DEVTOOLS_MCP_ENV = [{ name: "CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS", value: "1" }] as const;
