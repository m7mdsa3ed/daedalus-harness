import vm from "node:vm";

/**
 * The `script` step's runner: a JavaScript function body over a run's data, in
 * a fresh `node:vm` context per visit, JSON in and JSON out.
 *
 * Like the workflow sandbox (workflows/sandbox.ts), this is NOT a security
 * boundary: the person or agent writing a signal can already run shell
 * commands here. It is a guard against accidents and a way to make a failure
 * legible. What it does guarantee:
 *
 * - **Pure.** The script sees a JSON copy of the run (no host objects, so no
 *   host prototypes) and has no I/O: no require, fetch, timers, tools or state
 *   writes. Changing `state` changes its copy only. Side effects stay in steps,
 *   where dry runs and the simulator can see them.
 * - **Bounded.** One synchronous evaluation under a timeout that also stops a
 *   regex that backtracks forever, microtasks included (`afterEvaluate`), and a
 *   cap on the result's size, because the result is saved in the run.
 * - **On the run's clock.** `now` is the run's ISO time, and `Date.now()` /
 *   `new Date()` read the same instant, so a simulation sees simulated time.
 *   `Math.random()` throws: a script gives the same answer every visit.
 */

export const SCRIPT_STEP_LIMITS = {
  sourceBytes: 32 * 1024,
  timeoutMs: 500,
  outputBytes: 64 * 1024,
  logLines: 20,
  logChars: 500,
} as const;

/** What the script reads, in parameter order. */
export const SCRIPT_PARAMS = ["input", "state", "settings", "nodes", "last", "event", "subject", "instance", "now"] as const;

const FILENAME = "signal-script.js";

export type ScriptData = Partial<Record<(typeof SCRIPT_PARAMS)[number], unknown>>;

export type ScriptOutcome = { ok: true; value: unknown; logs: string[] } | { ok: false; error: string; logs: string[] };

function sourceProblem(source: unknown): string | null {
  if (typeof source !== "string" || !source.trim()) return "the script is empty";
  if (Buffer.byteLength(source, "utf8") > SCRIPT_STEP_LIMITS.sourceBytes) return `the script is over ${SCRIPT_STEP_LIMITS.sourceBytes / 1024} KB`;
  return null;
}

/** An error's fields, read without instanceof: what the vm throws comes from the sandbox's realm. */
function errorField(err: unknown, key: "message" | "stack" | "code"): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const v = (err as Record<string, unknown>)[key];
  return typeof v === "string" ? v : undefined;
}

function syntaxMessage(err: unknown): string {
  const message = errorField(err, "message");
  if (!message) return "the script does not parse";
  const line = new RegExp(`${FILENAME.replace(".", "\\.")}:(\\d+)`).exec(errorField(err, "stack") ?? "")?.[1];
  return `the script does not parse: ${message}${line ? ` (line ${line})` : ""}`;
}

function compile(source: string, context: vm.Context): Function {
  // Compiled as a function body, so `return` is the answer and the text cannot close the wrapper around it.
  return vm.compileFunction(`"use strict"; ${source}`, [...SCRIPT_PARAMS], { parsingContext: context, filename: FILENAME });
}

function newContext(): { sandbox: Record<string, unknown>; context: vm.Context } {
  // A null-prototype global: nothing in the realm leads back to a host Object.
  const sandbox = Object.create(null) as Record<string, unknown>;
  const context = vm.createContext(sandbox, {
    name: "signal-script",
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: "afterEvaluate",
  });
  return { sandbox, context };
}

/** Parse only, for validation. Returns the problem or null. */
export function checkScript(source: unknown): string | null {
  const problem = sourceProblem(source);
  if (problem) return problem;
  try {
    compile(source as string, newContext().context);
    return null;
  } catch (err) {
    return syntaxMessage(err);
  }
}

/*
 * Runs inside the realm, under the timeout. It captures JSON before the script
 * can replace it, catches everything the script throws (reading a thrown
 * value's message can run the script's own getters, so that too happens here),
 * and hands back one string: the only thing that crosses back to the host.
 */
const DRIVER = `(() => {
  const stringify = JSON.stringify, parse = JSON.parse;
  const fn = globalThis.__fn, raw = globalThis.__input;
  delete globalThis.__fn; delete globalThis.__input;
  const logs = [];
  const lineOf = (e) => { try { const m = /${FILENAME.replace(".", "\\.")}:(\\d+)/.exec(String(e && e.stack)); return m ? " (line " + m[1] + ")" : ""; } catch { return ""; } };
  const say = (e) => { try { return (e instanceof Error ? e.name + ": " + e.message : "threw " + String(e)) + lineOf(e); } catch { return "threw a value that cannot be read"; } };
  const show = (v) => { try { return typeof v === "string" ? v : (stringify(v) ?? String(v)); } catch { return String(v); } };
  const log = (...a) => { if (logs.length < ${SCRIPT_STEP_LIMITS.logLines}) logs.push(a.map(show).join(" ").slice(0, ${SCRIPT_STEP_LIMITS.logChars})); };
  globalThis.console = { log, info: log, warn: log, error: log, debug: log };
  const s = parse(raw);
  const nowMs = s.nowMs;
  Math.random = () => { throw new Error("Math.random() is not available: a script gives the same answer every time it runs"); };
  const Real = Date;
  const RunDate = new Proxy(Real, {
    apply: () => new Real(nowMs).toString(),
    construct: (target, argv, newTarget) => Reflect.construct(target, argv.length ? argv : [nowMs], newTarget === RunDate ? target : newTarget),
    get: (target, key) => (key === "now" ? () => nowMs : Reflect.get(target, key)),
  });
  Object.defineProperty(Real.prototype, "constructor", { value: RunDate, writable: true, configurable: true });
  globalThis.Date = RunDate;
  let value;
  try {
    value = fn(${SCRIPT_PARAMS.map((p) => `s.data.${p}`).join(", ")});
  } catch (e) {
    return stringify({ ok: false, error: say(e), logs });
  }
  try {
    if (value !== null && typeof value === "object" && typeof value.then === "function") {
      return stringify({ ok: false, error: "the script returned a promise: it runs synchronously, so return the value itself", logs });
    }
    const out = stringify(value === undefined ? null : value);
    return stringify({ ok: true, out: out === undefined ? "null" : out, logs });
  } catch (e) {
    return stringify({ ok: false, error: "the result is not JSON: " + say(e), logs });
  }
})()`;

const driver = new vm.Script(DRIVER, { filename: "signal-script-driver.js" });

/** Run a script body over the run's data. Never throws: a failure is an outcome. */
export function runScript(source: unknown, data: ScriptData, nowMs: number): ScriptOutcome {
  const problem = sourceProblem(source);
  if (problem) return { ok: false, error: problem, logs: [] };
  const { sandbox, context } = newContext();
  try {
    sandbox.__fn = compile(source as string, context);
  } catch (err) {
    return { ok: false, error: syntaxMessage(err), logs: [] };
  }
  let input: string;
  try {
    input = JSON.stringify({ nowMs, data });
  } catch (err) {
    return { ok: false, error: `the run's data could not be handed to the script: ${err instanceof Error ? err.message : String(err)}`, logs: [] };
  }
  sandbox.__input = input;

  let raw: unknown;
  try {
    raw = driver.runInContext(context, { timeout: SCRIPT_STEP_LIMITS.timeoutMs });
  } catch (err) {
    if (errorField(err, "code") === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
      return { ok: false, error: `the script ran past its ${SCRIPT_STEP_LIMITS.timeoutMs} ms limit (a loop that never ends, or a regex that backtracks)`, logs: [] };
    }
    return { ok: false, error: errorField(err, "message") ?? "the script failed", logs: [] };
  }
  if (typeof raw !== "string") return { ok: false, error: "the script did not finish normally", logs: [] };

  const res = JSON.parse(raw) as { ok: boolean; out?: string; error?: string; logs: string[] };
  if (!res.ok) return { ok: false, error: res.error ?? "the script failed", logs: res.logs };
  const out = res.out ?? "null";
  const bytes = Buffer.byteLength(out, "utf8");
  if (bytes > SCRIPT_STEP_LIMITS.outputBytes) {
    return {
      ok: false,
      error: `the result is ${Math.ceil(bytes / 1024)} KB, over the ${SCRIPT_STEP_LIMITS.outputBytes / 1024} KB limit: return only what the next steps need`,
      logs: res.logs,
    };
  }
  return { ok: true, value: JSON.parse(out), logs: res.logs };
}
