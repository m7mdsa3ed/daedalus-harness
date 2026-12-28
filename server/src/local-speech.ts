import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { DATA_DIR } from "./config.js";
import { HttpError } from "./http-error.js";

/* ── Local speech ──
 *
 * The speech-to-text models that run on this machine: `scripts/asr-sidecar`, one
 * Python process per model, all behind the same OpenAI-shaped API. Nobody starts
 * them. The first recording sent to one does, and it is stopped again when nothing
 * has been sent for a while, so a model costs memory only while it is used.
 *
 * What is offered is `models.json` beside the sidecar: a model added there, with an
 * engine that reads it, is offered here with no change to this file. Each engine is
 * installed (`uv sync`) into an environment of its own under `data/speech`, where the
 * model files are kept too.
 *
 * A process listens on loopback only, on a free port, behind a token made for it.
 * It ends when its stdin closes, so it does not outlive a server that was killed.
 * See docs/plans/dictation-providers.md, "Local speech".
 */

export const LOCAL_SPEECH_PROFILE_ID = "builtin:local-speech";

export interface SpeechModel {
  id: string;
  label: string;
  description: string;
  /** The extra in the sidecar's pyproject.toml, and the name of its environment. */
  engine: string;
}

export type SpeechState = "stopped" | "installing" | "starting" | "ready";

export interface SpeechStatus {
  id: string;
  label: string;
  description: string;
  state: SpeechState;
  /** What it is doing while it starts, in words. */
  detail: string | null;
  /** Why it last failed; null once it has started again. */
  error: string | null;
}

export interface SpeechEndpoint {
  baseUrl: string;
  token: string;
}

/** How one model is put on the machine and run. The seam the tests replace. */
export interface SpeechRunner {
  models(): SpeechModel[];
  /** Why nothing can be started here, or null when it can. */
  unavailable(): string | null;
  /** Make sure the model's environment is there. `onInstall` is called if that takes work. */
  prepare(model: SpeechModel, signal: AbortSignal, onInstall: () => void): Promise<void>;
  start(model: SpeechModel, token: string): ChildProcess;
}

export interface SpeechTimings {
  /** Stopped after this long with nothing to do. */
  idleMs: number;
  /** How long a recording waits for a model that is not up yet. Shorter than a proxy's own patience. */
  waitMs: number;
  /** Installing, downloading and loading, in all. */
  startMs: number;
  /** From SIGTERM to SIGKILL. */
  killMs: number;
}

interface Running extends SpeechEndpoint {
  child: ChildProcess;
  exited: Promise<void>;
}

interface Slot {
  model: SpeechModel;
  state: SpeechState;
  detail: string | null;
  error: string | null;
  running: Running | null;
  starting: Promise<Running> | null;
  abort: AbortController | null;
  /** Recordings being read or waiting for it to start. */
  users: number;
  idle: NodeJS.Timeout | null;
}

const idleMinutes = Number(process.env.DAEDALUS_SPEECH_IDLE_MINUTES);
const TIMINGS: SpeechTimings = {
  idleMs: (idleMinutes > 0 ? idleMinutes : 5) * 60_000,
  waitMs: 80_000,
  startMs: 30 * 60_000,
  killMs: 3_000,
};

const TAIL_LINES = 12;

export class LocalSpeech {
  private readonly slots = new Map<string, Slot>();
  private readonly timings: SpeechTimings;
  private closed = false;

  constructor(
    private readonly runner: SpeechRunner,
    timings: Partial<SpeechTimings> = {},
  ) {
    this.timings = { ...TIMINGS, ...timings };
  }

  /** The models this machine can run; none where it cannot run any. */
  models(): SpeechModel[] {
    return this.unavailable() === null ? this.runner.models() : [];
  }

  unavailable(): string | null {
    return this.runner.unavailable();
  }

  status(): SpeechStatus[] {
    return this.runner.models().map((model) => {
      const slot = this.slots.get(model.id);
      return {
        id: model.id,
        label: model.label,
        description: model.description,
        state: slot?.state ?? "stopped",
        detail: slot?.detail ?? null,
        error: slot?.error ?? null,
      };
    });
  }

  /** Bring a model up without waiting for it. Its idle time starts when it is ready. */
  start(id: string): void {
    const slot = this.slot(id);
    // The failure is on the slot, where the status says it.
    if (!slot.running) this.launch(slot).catch(() => {});
  }

  async stop(id: string): Promise<void> {
    await this.end(this.slot(id));
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.slots.values()].map((slot) => this.end(slot)));
  }

  /**
   * Run `call` against a model, starting it first when it is not up.
   *
   * A caller that gives up does not stop a start under way: what was downloaded is
   * wanted by the next try, which is usually the same person pressing Retry.
   */
  async use<T>(id: string, signal: AbortSignal | undefined, call: (at: SpeechEndpoint) => Promise<T>): Promise<T> {
    const slot = this.slot(id);
    slot.users += 1;
    this.stayUp(slot);
    try {
      const running = slot.running ?? (await this.startedInTime(slot, signal));
      try {
        return await call({ baseUrl: running.baseUrl, token: running.token });
      } catch (err) {
        // An answer with a status came from a process that is alive.
        const answered = typeof (err as { statusCode?: unknown }).statusCode === "number";
        if (!signal?.aborted && !answered && (await settled(running.exited, 500))) {
          throw new HttpError(slot.error ?? `${slot.model.label} stopped while it was reading the recording`, 502);
        }
        throw err;
      }
    } finally {
      slot.users -= 1;
      this.rest(slot);
    }
  }

  private slot(id: string): Slot {
    const known = this.slots.get(id);
    if (known) return known;
    const model = this.runner.models().find((m) => m.id === id);
    if (!model) throw new HttpError(`there is no local speech model "${id}"`, 404);
    const slot: Slot = { model, state: "stopped", detail: null, error: null, running: null, starting: null, abort: null, users: 0, idle: null };
    this.slots.set(id, slot);
    return slot;
  }

  private stayUp(slot: Slot): void {
    if (slot.idle) clearTimeout(slot.idle);
    slot.idle = null;
  }

  /** Nothing to do right now: stop later, or at once when another model is up. One at a time is what keeps
      switching between them from costing the memory of both. */
  private rest(slot: Slot): void {
    if (slot.users > 0 || !slot.running) return;
    this.stayUp(slot);
    const another = [...this.slots.values()].some((s) => s !== slot && (s.running || s.starting));
    if (another) return void this.end(slot);
    slot.idle = setTimeout(() => void this.end(slot), this.timings.idleMs);
    slot.idle.unref();
  }

  private launch(slot: Slot): Promise<Running> {
    slot.starting ??= this.bringUp(slot)
      .catch((err: unknown) => {
        slot.state = "stopped";
        // Stopped on purpose is not a failure to show.
        slot.error = slot.abort?.signal.aborted ? null : err instanceof Error ? err.message : String(err);
        throw err;
      })
      .finally(() => {
        slot.starting = null;
        slot.abort = null;
        slot.detail = null;
        this.rest(slot);
      });
    return slot.starting;
  }

  private async bringUp(slot: Slot): Promise<Running> {
    if (this.closed) throw new HttpError("the server is stopping", 503);
    const reason = this.unavailable();
    if (reason) throw new HttpError(reason, 503);
    for (const other of this.slots.values()) if (other !== slot && other.users === 0) void this.end(other);

    const abort = new AbortController();
    slot.abort = abort;
    slot.error = null;
    slot.state = "starting";
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(this.timings.startMs)]);
    await this.runner.prepare(slot.model, signal, () => {
      slot.state = "installing";
      slot.detail = "installing what it needs";
    });
    if (signal.aborted) throw stopped(slot, signal);
    slot.state = "starting";
    slot.detail = "loading";

    const token = randomBytes(24).toString("hex");
    const child = this.runner.start(slot.model, token);
    const tail: string[] = [];
    if (child.stderr) {
      createInterface({ input: child.stderr }).on("line", (line) => {
        tail.push(line);
        if (tail.length > TAIL_LINES) tail.shift();
        if (line.startsWith("[asr] ")) console.log(line);
      });
    }
    // Written to only by closing: a dead child must not take the server with it.
    child.stdin?.on("error", () => {});

    let gone!: () => void;
    const exited = new Promise<void>((resolve) => (gone = resolve));
    let wanted = false;
    return await new Promise<Running>((resolve, reject) => {
      let up: Running | null = null;
      const cancel = () => {
        wanted = true;
        void this.kill(child, exited).then(() => reject(stopped(slot, signal)));
      };
      signal.addEventListener("abort", cancel, { once: true });
      child.once("error", (err) => {
        signal.removeEventListener("abort", cancel);
        gone();
        reject(new HttpError(`${slot.model.label} could not be started: ${err.message}`, 502));
      });
      child.once("close", (code, by) => {
        signal.removeEventListener("abort", cancel);
        gone();
        const why = `${slot.model.label} stopped (${by ?? `exit ${code}`})${lastWords(tail)}`;
        if (up && slot.running === up) {
          this.stayUp(slot);
          slot.running = null;
          slot.state = "stopped";
          slot.error = why;
          console.error(`[speech] ${why}`);
        }
        if (!up && !wanted) reject(new HttpError(why, 502));
      });
      if (!child.stdout) return;
      createInterface({ input: child.stdout }).on("line", (line) => {
        const event = parse(line);
        if (event?.event === "download" && event.total > 0) {
          slot.detail = `downloading ${event.file}, ${Math.min(100, Math.floor((event.done / event.total) * 100))}%`;
          if (event.done >= event.total) slot.detail = "loading";
        } else if (event?.event === "ready" && !up && !signal.aborted) {
          signal.removeEventListener("abort", cancel);
          up = { child, exited, token, baseUrl: `http://127.0.0.1:${event.port}/v1` };
          slot.running = up;
          slot.state = "ready";
          resolve(up);
        }
      });
    });
  }

  private async startedInTime(slot: Slot, signal: AbortSignal | undefined): Promise<Running> {
    const start = this.launch(slot);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        start,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new HttpError(`${slot.model.label} is still being set up (${slot.detail ?? "starting"}). Try again in a minute.`, 503)),
            this.timings.waitMs,
          );
          onAbort = () => reject(signal!.reason);
          if (signal?.aborted) onAbort();
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      // Lost the race: its failure is on the slot, and nobody is left here to hear it.
      start.catch(() => {});
    }
  }

  private async end(slot: Slot): Promise<void> {
    this.stayUp(slot);
    slot.abort?.abort();
    // Its own failure is told to whoever waits for it.
    await slot.starting?.catch(() => {});
    const running = slot.running;
    if (!running) return;
    slot.running = null;
    slot.state = "stopped";
    await this.kill(running.child, running.exited);
  }

  private async kill(child: ChildProcess, exited: Promise<void>): Promise<void> {
    child.kill("SIGTERM");
    if (await settled(exited, this.timings.killMs)) return;
    child.kill("SIGKILL");
    await settled(exited, 1_000);
  }
}

const stopped = (slot: Slot, signal: AbortSignal) =>
  new HttpError(
    (signal.reason as Error | undefined)?.name === "TimeoutError"
      ? `${slot.model.label} took too long to start`
      : `${slot.model.label} was stopped while it was starting`,
    503,
  );

const lastWords = (tail: string[]): string => {
  const line = tail.findLast((l) => l.trim() && !l.startsWith("[asr] "));
  return line ? `: ${line.trim().slice(0, 300)}` : "";
};

type SidecarEvent = { event: "ready"; port: number } | { event: "download"; file: string; done: number; total: number };

function parse(line: string): SidecarEvent | null {
  try {
    return JSON.parse(line) as SidecarEvent;
  } catch {
    return null;
  }
}

/** Whether `promise` is done within `ms`. */
async function settled(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  try {
    return await Promise.race([promise.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/* ── On this machine ── */

/** The same from `src/` and from `dist/`: both are one level under `server/`. */
const SIDECAR_DIR = process.env.DAEDALUS_SPEECH_DIR || join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "asr-sidecar");
const SPEECH_DATA = join(DATA_DIR, "speech");
const PYTHON = "3.12";
const WINDOWS = process.platform === "win32";

/** What a child is given of this process's environment. The rest holds the database URL and provider keys. */
const PASSED = /^(PATH|HOME|USER|LANG|LC_.*|TMPDIR|TEMP|TMP|SYSTEMROOT|USERPROFILE|LOCALAPPDATA|APPDATA|(HTTPS?|ALL|NO)_PROXY|SSL_CERT_(FILE|DIR)|UV_.*|HF_(TOKEN|ENDPOINT)|ASR_(PRECISION|THREADS))$/i;
const childEnv = (extra: Record<string, string>): Record<string, string> => ({
  ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && PASSED.test(e[0]))),
  ...extra,
});

/** `uv`, from the PATH or where its installer puts it: a server started by pm2 or systemd often lacks the latter. */
function findUv(): string | null {
  if (process.env.DAEDALUS_UV) return existsSync(process.env.DAEDALUS_UV) ? process.env.DAEDALUS_UV : null;
  const name = WINDOWS ? "uv.exe" : "uv";
  const places = [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), join(homedir(), ".local", "bin"), join(homedir(), ".cargo", "bin")];
  return places.map((dir) => join(dir, name)).find((path) => existsSync(path)) ?? null;
}

const environmentOf = (model: SpeechModel) => join(SPEECH_DATA, "envs", model.engine);
const pythonOf = (model: SpeechModel) => join(environmentOf(model), ...(WINDOWS ? ["Scripts", "python.exe"] : ["bin", "python"]));

/** What an environment was installed from. Another lock file is another install. */
const recipeOf = (model: SpeechModel) =>
  createHash("sha256")
    .update(readFileSync(join(SIDECAR_DIR, "uv.lock")))
    .update(readFileSync(join(SIDECAR_DIR, "pyproject.toml")))
    .update(`${model.engine} ${PYTHON}`)
    .digest("hex");

const uvRunner: SpeechRunner = {
  models: (() => {
    let read: SpeechModel[] | null = null;
    return () => {
      if (read) return read;
      const path = join(SIDECAR_DIR, "models.json");
      return (read = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { models: SpeechModel[] }).models : []);
    };
  })(),

  unavailable() {
    if (this.models().length === 0) return "this server has no local speech models";
    return findUv() ? null : "local speech needs uv, which is not installed on the server: https://docs.astral.sh/uv/";
  },

  async prepare(model, signal, onInstall) {
    const environment = environmentOf(model);
    const stamp = join(environment, ".daedalus-recipe");
    const recipe = recipeOf(model);
    if (existsSync(pythonOf(model)) && existsSync(stamp) && readFileSync(stamp, "utf8") === recipe) return;
    const uv = findUv();
    if (!uv) throw new HttpError(this.unavailable() ?? "uv is not installed", 503);
    onInstall();
    mkdirSync(dirname(environment), { recursive: true });
    await run(uv, ["sync", "--project", SIDECAR_DIR, "--frozen", "--no-dev", "--extra", model.engine, "--python", PYTHON], {
      env: childEnv({ UV_PROJECT_ENVIRONMENT: environment, UV_HTTP_TIMEOUT: process.env.UV_HTTP_TIMEOUT ?? "120" }),
      signal,
      failed: `${model.label} could not be installed`,
    });
    writeFileSync(stamp, recipe);
  },

  start(model, token) {
    return spawn(pythonOf(model), ["-m", "asr_sidecar", "--model", model.id, "--supervised"], {
      cwd: SIDECAR_DIR,
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv({
        ASR_TOKEN: token,
        ASR_CACHE: join(SPEECH_DATA, "cache"),
        PYTHONUNBUFFERED: "1",
        PYTHONDONTWRITEBYTECODE: "1",
        HF_HUB_DISABLE_TELEMETRY: "1",
        HF_HUB_DISABLE_PROGRESS_BARS: "1",
        // Threads otherwise keep freed memory in an arena each.
        MALLOC_ARENA_MAX: "2",
      }),
    });
  },
};

function run(command: string, args: string[], opts: { env: Record<string, string>; signal: AbortSignal; failed: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: opts.env, stdio: ["ignore", "ignore", "pipe"], signal: opts.signal });
    let err = "";
    child.stderr.on("data", (chunk: Buffer) => (err = (err + chunk.toString()).slice(-2_000)));
    child.once("error", (e) => reject(new HttpError(`${opts.failed}: ${e.message}`, 502)));
    child.once("close", (code) => (code === 0 ? resolve() : reject(new HttpError(`${opts.failed}: ${err.trim() || `exit ${code}`}`, 502))));
  });
}

export const localSpeech = new LocalSpeech(uvRunner);
