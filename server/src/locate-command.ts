/*
 * Resolve a command the way `spawn` will. Its own module, with no imports
 * from the harness, so a caller that must not open the database (a status
 * probe, a test) can find a binary without pulling in the registry.
 */
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

/** A regular file that may be run — what PATH lookup wants. */
const isExecutable = (p: string): boolean => {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Resolve a command the way `spawn` will: a name is looked up on PATH (with
 * PATHEXT on Windows), anything with a separator in it is a path relative to
 * the cwd. Pure — PATH and cwd are arguments — so the registry test can drive
 * it without a real filesystem layout.
 */
export function locateCommand(
  command: string,
  { path = process.env.PATH ?? "", cwd = process.cwd(), exts = pathExts() } = {},
): string | null {
  const candidates = (base: string) => (exts.length ? [base, ...exts.map((e) => base + e)] : [base]);
  if (command.includes("/") || command.includes("\\")) {
    const abs = isAbsolute(command) ? command : resolve(cwd, command);
    return candidates(abs).find(isExecutable) ?? null;
  }
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const hit = candidates(join(dir, command)).find(isExecutable);
    if (hit) return hit;
  }
  return null;
}

export function pathExts(): string[] {
  if (process.platform !== "win32") return [];
  return (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean);
}
