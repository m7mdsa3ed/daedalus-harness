/**
 * What a parity run compares with: this one, and `server-rust/tests/parity`.
 *
 * Two runs of one conversation differ in their ids, times and places. Those are
 * named by order of appearance; everything else has to match.
 */

/** `places` are `[text, name]` pairs: the folders and addresses that are each side's own. */
export function namer(places) {
  const ids = new Map();
  const counts = {};
  const name = (kind, id) => {
    if (!ids.has(id)) ids.set(id, `<${kind}${(counts[kind] = (counts[kind] ?? 0) + 1)}>`);
    return ids.get(id);
  };
  /** The first eight of an id, which is how it is told to a person. */
  const short = (start) => {
    const id = [...ids.keys()].find((k) => k.startsWith(start));
    return id ? `${ids.get(id)}~` : start;
  };
  const rename = (text, named) => {
    for (const [from, to] of places) text = text.replaceAll(from, to);
    return text
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => named(id, "id"))
      .replace(/(?<![0-9a-zA-Z])[0-9a-f]{8}(?![0-9a-zA-Z])/g, short)
      .replace(/(?<![0-9a-zA-Z])[0-9a-f]{12}(?![0-9a-zA-Z])/g, (rev) => named(rev, "rev"))
      .replace(/\b1[78]\d{11}\b/g, "<ms>")
      .replace(/\b1\d{18}\b/g, "<ns>")
      .replace(/\bpid=\d+/g, "pid=<n>")
      .replace(/\bcall-[0-9a-zA-Z]{20,}/g, "<call>")
      .replace(/\b20\d\d-\d\d-\d\d(T[\d:.]+Z|-\d\d-\d\d-\d\d\b)/g, "<time>")
      .replace(/\b\d+(\.\d+)?(ms|s)\b/g, "<took>")
      .replace(/<duration_ms>\d+/g, "<duration_ms><n>");
  };
  return Object.assign((text) => rename(text, (id, kind) => name(kind, id)), {
    /** An id by where it stands, for one that looks like any other word. */
    id: (text) => name("id", text),
    /** The same without naming anything new, for putting things in order first. */
    peek: (text) => rename(text, (id) => ids.get(id) ?? "<id>"),
  });
}

/** Figures a clock wrote. Whether one is there is compared, not what it says. */
const CLOCKED = /^(.*(Ms|At|_ms|_at|Seconds|seconds)|at|ms|tps|time|startTime|endTime|updated|created|timestamp|pid)$/;

/** Where the AI SDK puts an id of its own making: sixteen letters and digits. */
const MADE = /^(id|messageId|x-helper-run)$/;

export function plain(value, rename, key = "") {
  if (typeof value === "string") return rename.id && MADE.test(key) && /^[0-9a-zA-Z]{16}$/.test(value) ? rename.id(value) : rename(value);
  if (typeof value === "number") return CLOCKED.test(key) ? "<n>" : value;
  if (Array.isArray(value)) return value.map((v) => plain(v, rename));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [rename(k), plain(v, rename, k)]));
  return value;
}

/** Every place two values part, as `[path, a, b]`. */
export function differ(a, b, path = "", out = []) {
  if (Object.is(a, b)) return out;
  const both = [a, b];
  if (both.every(Array.isArray) || both.every((v) => v && typeof v === "object" && !Array.isArray(v))) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) differ(a[key], b[key], path ? `${path}.${key}` : key, out);
    return out;
  }
  out.push([path, a, b]);
  return out;
}

const clip = (v) => {
  const text = v === undefined ? "(absent)" : JSON.stringify(v);
  return text.length > 600 ? `${text.slice(0, 600)}... (${text.length})` : text;
};
/** Two long strings are shown from where they part. */
function pair(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length + b.length < 300) return [clip(a), clip(b)];
  let at = 0;
  while (a[at] === b[at]) at += 1;
  const from = Math.max(0, at - 60);
  return [`...${clip(a.slice(from, at + 240))}`, `...${clip(b.slice(from, at + 240))}`];
}

/** What `differ` found, as lines to print. `names` are the two sides'. */
export function told(parts, names) {
  const wide = Math.max(...names.map((n) => n.length));
  const lines = parts.slice(0, 40).flatMap(([path, a, b]) => {
    const [left, right] = pair(a, b);
    return [`      ${path}`, `        ${names[0].padEnd(wide)} ${left}`, `        ${names[1].padEnd(wide)} ${right}`];
  });
  return parts.length > 40 ? [...lines, `      and ${parts.length - 40} more`] : lines;
}
