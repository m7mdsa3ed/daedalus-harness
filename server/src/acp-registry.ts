import { join } from "node:path";
import { getConfig, DATA_DIR } from "./config.js";
import { HttpError } from "./http-error.js";

/*
 * The ACP Agent Registry (agentclientprotocol.com/rfds/acp-agent-registry):
 * one static `registry.json` listing agents and how to obtain each — a
 * platform `binary` archive, an `npx` package or a `uvx` package.
 *
 * **We index nothing**, as with the MCP marketplace: the browse page reads the
 * registry through this proxy and an add maps one entry onto an agent row. The
 * mapping is the whole feature, and it keeps the harness's spawn rules:
 *
 *  - `npx`: never spawned through `npx` (a thread spawns on create, revive and
 *    every config change, and `npx` costs seconds each time). The install line
 *    is `npm install -g <package>` and the command is the package's own `bin`,
 *    read off the npm registry — the same shape the built-ins have, so the
 *    status probe's "newer on npm" reading works for these rows unchanged.
 *  - `binary`: the archive for *this* server's OS and arch is downloaded,
 *    checked against the registry's sha256 when it gives one, and unpacked
 *    under `data/acp-agents/<id>/`; the command is the absolute path to `cmd`.
 *    The install line is the shell that does exactly that, so Install and
 *    Update on Settings › Agents run it through the existing door.
 *  - `uvx`: PyPI does not say what a package's executables are called, so the
 *    one honest spawn is `uvx <package>`; uv caches the environment, so only
 *    the first spawn pays.
 *
 * Everything an entry says is untrusted: URLs must be https, a `cmd` must stay
 * inside its install directory, and every value reaching the install line is
 * single-quoted.
 */

const DEFAULT_REGISTRY = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const CACHE_MS = 10 * 60_000;
/** Where `binary` agents are unpacked, one directory per agent id. */
export const ACP_AGENTS_DIR = join(DATA_DIR, "acp-agents");

const ID = /^[a-z][a-z0-9-]*$/;

interface PackageDist {
  package: string;
  args?: string[];
  env?: Record<string, string>;
}
interface BinaryTarget {
  archive: string;
  cmd: string;
  args?: string[];
  env?: Record<string, string>;
  sha256?: string;
}
interface Manifest {
  id: string;
  name: string;
  version: string;
  description: string;
  repository?: string;
  website?: string;
  authors?: string[];
  license?: string;
  icon?: string;
  distribution: { binary?: Record<string, BinaryTarget>; npx?: PackageDist; uvx?: PackageDist };
}

/** The agent row an entry becomes — `AgentInputSchema`'s shape. */
export interface RegistryAgentRow {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  install: string;
  icon: string | null;
}

export type Via = "binary" | "npx" | "uvx";

export interface AcpRegistryEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  repositoryUrl: string | null;
  websiteUrl: string | null;
  license: string | null;
  authors: string[];
  icon: string | null;
  /** Every distribution the entry lists. */
  distributions: Via[];
  /** The one this server would use, or null when none runs here. */
  via: Via | null;
  /** Why `via` is null, in words. */
  unsupported: string | null;
  /** Env keys the entry leaves empty — values the person must supply. */
  needs: string[];
}

export interface AcpRegistryPage {
  /** The registry's own schema version. */
  version: string;
  /** The OS-arch target this server matched binaries against. */
  platform: string | null;
  entries: AcpRegistryEntry[];
}

let cache: { at: number; url: string; manifests: Manifest[]; version: string } | null = null;

function registryUrl(): string {
  return getConfig().acpRegistryUrl ?? DEFAULT_REGISTRY;
}

async function readRegistry(refresh = false): Promise<{ manifests: Manifest[]; version: string }> {
  const url = registryUrl();
  if (!refresh && cache && cache.url === url && Date.now() - cache.at < CACHE_MS) return cache;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new HttpError(`Couldn't reach the ACP registry: ${(err as Error).message}`, 502);
  }
  if (!res.ok) throw new HttpError(`The ACP registry answered ${res.status}`, 502);
  const body = (await res.json()) as { version?: unknown; agents?: unknown };
  if (!Array.isArray(body.agents)) throw new HttpError("The ACP registry answered without an agents list", 502);
  const manifests = body.agents.filter(isManifest);
  cache = { at: Date.now(), url, manifests, version: typeof body.version === "string" ? body.version : "" };
  return cache;
}

function isManifest(value: unknown): value is Manifest {
  const m = value as Manifest;
  return (
    !!m &&
    typeof m.id === "string" &&
    ID.test(m.id) &&
    typeof m.name === "string" &&
    typeof m.version === "string" &&
    typeof m.distribution === "object" &&
    m.distribution !== null
  );
}

/** The registry's `<os>-<arch>` key for the machine this server runs on. */
export function platformTarget(platform: string = process.platform, arch: string = process.arch): string | null {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : null;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : null;
  return os && cpu ? `${os}-${cpu}` : null;
}

function httpsUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/** Which distribution this server would use: a binary for this platform first
    (no runtime to depend on), then npx, then uvx. Windows binaries are not
    installed — the install line is POSIX shell. */
function chooseVia(m: Manifest, target: string | null): { via: Via | null; unsupported: string | null } {
  const d = m.distribution;
  const bin = target && !target.startsWith("windows") ? d.binary?.[target] : undefined;
  if (bin && httpsUrl(bin.archive) && safeCmd(bin.cmd)) return { via: "binary", unsupported: null };
  if (d.npx?.package) return { via: "npx", unsupported: null };
  if (d.uvx?.package) return { via: "uvx", unsupported: null };
  if (d.binary) {
    return {
      via: null,
      unsupported: target?.startsWith("windows")
        ? "Only a binary, and binaries are not installed on a Windows server."
        : `No build for this server (${target ?? process.platform + "-" + process.arch}).`,
    };
  }
  return { via: null, unsupported: "No distribution this server can run." };
}

function distOf(m: Manifest, via: Via, target: string | null): { args: string[]; env: Record<string, string> } {
  const src = via === "binary" ? m.distribution.binary![target!]! : m.distribution[via]!;
  return { args: (src.args ?? []).filter((a) => typeof a === "string"), env: stringRecord(src.env) };
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (e): e is [string, string] => /^[A-Za-z_][A-Za-z0-9_]*$/.test(e[0]) && typeof e[1] === "string",
    ),
  );
}

function toEntry(m: Manifest, target: string | null): AcpRegistryEntry {
  const { via, unsupported } = chooseVia(m, target);
  const distributions = (["binary", "npx", "uvx"] as const).filter((k) => m.distribution[k]);
  const env = via ? distOf(m, via, target).env : {};
  return {
    id: m.id,
    name: m.name,
    version: m.version,
    description: typeof m.description === "string" ? m.description : "",
    repositoryUrl: httpsUrl(m.repository),
    websiteUrl: httpsUrl(m.website),
    license: typeof m.license === "string" ? m.license : null,
    authors: Array.isArray(m.authors) ? m.authors.filter((a) => typeof a === "string") : [],
    icon: httpsUrl(m.icon),
    distributions,
    via,
    unsupported,
    needs: Object.entries(env)
      .filter(([, v]) => v === "")
      .map(([k]) => k),
  };
}

export async function listAcpRegistry(refresh = false): Promise<AcpRegistryPage> {
  const { manifests, version } = await readRegistry(refresh);
  const target = platformTarget();
  return {
    version,
    platform: target,
    entries: manifests.map((m) => toEntry(m, target)).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// ---------------------------------------------------------------------------
// Entry -> agent row
// ---------------------------------------------------------------------------

/** POSIX single-quoting: the only quoting that leaves nothing to interpret. */
export function sh(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A `cmd` is relative to the archive's root and may not climb out of it. */
function safeCmd(cmd: unknown): cmd is string {
  if (typeof cmd !== "string" || !cmd || cmd.startsWith("/") || cmd.includes("\\")) return false;
  return !cmd.split("/").some((part) => part === "..");
}

/** `@scope/pkg@1.2.3` -> `{ name: "@scope/pkg", spec: "1.2.3" }`. */
export function splitPackage(pkg: string): { name: string; spec: string | null } {
  const at = pkg.lastIndexOf("@");
  return at > 0 ? { name: pkg.slice(0, at), spec: pkg.slice(at + 1) || null } : { name: pkg, spec: null };
}

const NPM_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

/** The executable an npm package installs, from the registry's `bin` field. A
    package with several picks the one named for the package, then one with
    `acp` in it — what ACP adapters call their entry point. */
export function pickBin(name: string, bin: unknown): string | null {
  const base = name.replace(/^@[^/]+\//, "");
  if (typeof bin === "string") return base;
  if (!bin || typeof bin !== "object") return null;
  const keys = Object.keys(bin);
  return keys.find((k) => k === base) ?? keys.find((k) => k.includes("acp")) ?? keys[0] ?? null;
}

async function npmBin(name: string, spec: string | null): Promise<string> {
  const url = `https://registry.npmjs.org/${name.replace("/", "%2F")}/${encodeURIComponent(spec ?? "latest")}`;
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    throw new HttpError(`Couldn't read ${name} from npm: ${(err as Error).message}`, 502);
  }
  if (!res.ok) throw new HttpError(`npm answered ${res.status} for ${name}`, 502);
  const bin = pickBin(name, ((await res.json()) as { bin?: unknown }).bin);
  if (!bin || !/^[\w.@-]+$/.test(bin)) throw new HttpError(`${name} does not declare an executable to run`, 422);
  return bin;
}

/** The archive's kind, read from the URL's path (some carry the file name in
    the query, e.g. `?file=muse-x86-linux`). Null is a bare executable. */
function archiveKind(url: string): "zip" | "tar" | null {
  const u = new URL(url);
  const name = `${u.pathname} ${u.search}`.toLowerCase();
  if (/\.zip\b/.test(name)) return "zip";
  if (/\.(tar\.gz|tgz|tar\.bz2|tbz2?|tar\.xz|txz|tar)\b/.test(name)) return "tar";
  return null;
}

/** The shell that puts a binary distribution in place: download, verify,
    unpack, mark executable. Re-running it is the update. */
export function binaryInstallLine(dir: string, target: BinaryTarget, platform: string = process.platform): string {
  const file = join(dir, ".download");
  const cmd = join(dir, target.cmd);
  const kind = archiveKind(target.archive);
  const steps = [
    `rm -rf ${sh(dir)}`,
    `mkdir -p ${sh(dir)}`,
    `curl -fsSL ${sh(target.archive)} -o ${sh(file)}`,
  ];
  if (target.sha256 && /^[a-f0-9]{64}$/i.test(target.sha256)) {
    const check = platform === "darwin" ? "shasum -a 256 -c -" : "sha256sum -c -";
    steps.push(`echo ${sh(`${target.sha256.toLowerCase()}  ${file}`)} | ${check}`);
  }
  if (kind === "zip") steps.push(`unzip -oq ${sh(file)} -d ${sh(dir)}`, `rm -f ${sh(file)}`);
  else if (kind === "tar") steps.push(`tar -xf ${sh(file)} -C ${sh(dir)}`, `rm -f ${sh(file)}`);
  else steps.push(`mkdir -p "$(dirname ${sh(cmd)})"`, `mv ${sh(file)} ${sh(cmd)}`);
  steps.push(`chmod +x ${sh(cmd)}`);
  return steps.join(" && ");
}

/** The directory a binary agent is unpacked into — what removing the row
    deletes, and nothing outside it. */
export function agentInstallDir(id: string): string {
  return join(ACP_AGENTS_DIR, id);
}

/** Map a registry entry to the row `POST /api/agents` writes. Re-reads the
    registry: the client names an id, never a row, so nothing it sends reaches
    the install line. */
export async function registryAgentRow(id: string): Promise<{ entry: AcpRegistryEntry; row: RegistryAgentRow }> {
  const { manifests } = await readRegistry();
  const m = manifests.find((x) => x.id === id);
  if (!m) throw new HttpError(`The ACP registry has no agent "${id}"`, 404);
  const target = platformTarget();
  const entry = toEntry(m, target);
  if (!entry.via) throw new HttpError(entry.unsupported ?? "This agent cannot run on this server", 422);
  const { args, env } = distOf(m, entry.via, target);
  const base = { name: m.name, env, icon: entry.icon };

  if (entry.via === "binary") {
    const bin = m.distribution.binary![target!]!;
    const dir = agentInstallDir(m.id);
    return { entry, row: { ...base, command: join(dir, bin.cmd), args, install: binaryInstallLine(dir, bin) } };
  }
  const pkg = m.distribution[entry.via]!.package;
  const { name, spec } = splitPackage(pkg);
  if (entry.via === "npx") {
    if (!NPM_NAME.test(name)) throw new HttpError(`"${pkg}" is not an npm package name`, 422);
    const command = await npmBin(name, spec);
    /* Unpinned: Install and Update are one command on Settings › Agents, and a
       pinned spec would make Update reinstall the same version. */
    return { entry, row: { ...base, command, args, install: `npm install -g ${sh(name)}` } };
  }
  if (!/^[\w.\-[\]=<>!~,@]+$/.test(pkg)) throw new HttpError(`"${pkg}" is not a Python package spec`, 422);
  return {
    entry,
    row: { ...base, command: "uvx", args: [pkg, ...args], install: `uv tool install --force ${sh(pkg)}` },
  };
}
