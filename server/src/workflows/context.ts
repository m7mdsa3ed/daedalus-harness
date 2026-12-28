/*
 * `context`: what the caller already knows, put in front of a worker's brief.
 *
 * A worker sees nothing of the conversation that started it, so it used to
 * begin by searching for files its caller had just read. Naming them here hands
 * them over. Nothing is shared with siblings: a wrong finding only reaches a
 * worker it was passed to.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { thrownMessage } from "../thrown.js";
import { resolveInProject } from "../workspace-fs.js";
import { ENGINE_LIMITS, type HandedContext } from "./types.js";

const LIMITS = ENGINE_LIMITS.context;

/** A finished run's result in words, or null when the thread has no such run. */
export type RunText = (id: string) => Promise<{ name: string; status: string; text: string } | null>;

/** The block for a worker's prompt, "" when there is nothing to hand over. Throws a sentence
    naming what could not be read: a worker told of a file it did not get would trust a gap. */
export async function handedContext(context: HandedContext | undefined, cwd: string, runText?: RunText): Promise<string> {
  if (!context?.files?.length && !context?.fromRuns?.length) return "";
  const inlined: string[] = [];
  const named: string[] = [];
  let room: number = LIMITS.totalBytes;
  const root = context.files?.length ? realpathSync(cwd) : cwd;
  for (const path of [...new Set(context.files ?? [])]) {
    let target: string;
    let size: number;
    try {
      target = resolveInProject(root, isAbsolute(path) ? relative(root, path) : path);
      const stat = statSync(target);
      if (!stat.isFile()) throw new Error("not a file");
      size = stat.size;
    } catch (error) {
      throw new Error(`context.files: "${path}": ${thrownMessage(error)}`);
    }
    if (size > LIMITS.fileBytes || size > room) {
      named.push(`- ${path} (${Math.ceil(size / 1024)} KB)`);
      continue;
    }
    const bytes = readFileSync(target);
    if (bytes.includes(0)) throw new Error(`context.files: "${path}" is a binary file`);
    room -= size;
    inlined.push(`<file path=${JSON.stringify(path)}>\n${bytes.toString("utf8")}\n</file>`);
  }
  const runs: string[] = [];
  for (const id of [...new Set(context.fromRuns ?? [])]) {
    const run = await runText?.(id);
    if (!run) throw new Error(`context.fromRuns: no run "${id}" on this thread`);
    runs.push(`<result run=${JSON.stringify(run.name)} status="${run.status}">\n${run.text}\n</result>`);
  }
  return [
    "Context from the agent that started you, read just before you began. Build on it instead of looking it up again; if a file on disk differs, the disk is right.",
    ...inlined,
    ...(named.length ? [`Too large to include. Read the parts you need:\n${named.join("\n")}`] : []),
    ...runs,
    "Your task:",
  ].join("\n\n");
}
