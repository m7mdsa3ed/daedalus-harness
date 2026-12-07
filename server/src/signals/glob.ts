/**
 * A path glob, compiled.
 *
 * `*` does not cross a separator and `**` does, which is the convention every
 * ignore file and CI path filter already uses, so a pattern a person types from
 * habit means what they expect. `**` followed by a separator also matches zero
 * segments, so `**\/*.ts` matches `index.ts` at the root — without that, the
 * most obvious pattern anyone writes silently misses the top level. A trailing
 * `/` means "anything under this directory".
 *
 * Hand-rolled rather than a dependency: this is the whole of what is needed,
 * and a glob library is a parser reading strings out of the database.
 * (Moved from the routine git trigger, where it filtered `paths`.)
 */
const compiled = new Map<string, RegExp>();

export function globToRegExp(pattern: string): RegExp {
  const cached = compiled.get(pattern);
  if (cached) return cached;
  const source = pattern.endsWith("/") ? `${pattern}**` : pattern;
  let out = "";
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (c === "*") {
      if (source[i + 1] === "*") {
        i += 1;
        if (source[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  const re = new RegExp(`^${out}$`);
  /* Patterns come from definitions a person wrote, so the cache is bounded by
     them and not by traffic, but one edited in a loop would still grow it
     forever, and a cleared cache costs one recompile. */
  if (compiled.size > 500) compiled.clear();
  compiled.set(pattern, re);
  return re;
}

/** Whether any of `paths` matches any of `patterns`. */
export function matchesAnyGlob(paths: string[], patterns: string[]): boolean {
  return paths.some((path) => patterns.some((p) => globToRegExp(p).test(path)));
}
