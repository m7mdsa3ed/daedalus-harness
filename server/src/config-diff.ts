/**
 * One setting, read twice, compared.
 *
 * `config_notice` says a setting moved. It used to say it by printing the two
 * readings joined by an arrow — `MCP: Harness, Autosense, …, Trackright →
 * Harness, Autosense, …, Trackright, Bugsnag` — which is the whole catalogue
 * twice to report one addition, and which also announced a *reorder*: the tool
 * links are sets, the reading of a set was a joined string, and two strings
 * differ whenever the ids arrive in a different order. A thread that reordered
 * its skills said every name twice to report nothing.
 *
 * So a reading keeps the names it is made of (`names`) beside the text it would
 * print (`text`), and two readings of a set are compared by membership. What
 * comes back is the delta, which is what the transcript draws.
 */

/** One setting as the diff sees it: the words a row would print, and — when the
    setting is a set — the names it is made of. */
export interface ConfigReading {
  text: string;
  names?: string[];
}

/** What actually moved. A set says its members; a value says the pair. */
export interface ConfigDelta {
  from: string;
  to: string;
  /** Present only for a set. Empty is a real answer: `[]` added and `[]`
      removed is the reorder that is not a change, and `undefined` never
      reaches a caller (`diffConfig` drops it). */
  added?: string[];
  removed?: string[];
}

/**
 * The change between two readings of one setting, or null when there is none.
 *
 * A set is diffed by membership, so order alone is not a change. Anything else
 * is one value and differs when its text does.
 */
export function diffConfig(before: ConfigReading, after: ConfigReading): ConfigDelta | null {
  const was = before.names;
  const now = after.names;
  if (was && now) {
    const had = new Set(was);
    const has = new Set(now);
    const added = now.filter((name) => !had.has(name));
    const removed = was.filter((name) => !has.has(name));
    if (added.length === 0 && removed.length === 0) return null;
    return { from: before.text, to: after.text, added, removed };
  }
  return before.text === after.text ? null : { from: before.text, to: after.text };
}
