/*
 * A result cut to fit, for a reader who can ask for the rest.
 *
 * Cutting the JSON at a byte count kept the first step whole and lost the last
 * one, which is usually the synthesis. So the room is shared: every part gets
 * an equal share, and what a short part does not use goes to the longer ones.
 * Pure: the engine's notifications and the `agents` MCP server both use it.
 */

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const asText = (v: unknown): string => (typeof v === "string" ? v : (JSON.stringify(v, null, 2) ?? ""));

/** Parts shown at most; past it the share of each says nothing. */
const MAX_PARTS = 24;

/** The head and the tail of a text: a report leads with its answer or ends on it. */
export function cutText(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const head = Math.floor(cap * 0.7);
  return `${text.slice(0, head)}\n[… ${text.length - cap} characters cut …]\n${text.slice(text.length - (cap - head))}`;
}

export function excerpt(value: unknown, cap: number): { text: string; cut: boolean } {
  const whole = asText(value);
  if (whole.length <= cap) return { text: whole, cut: false };
  // A compiled definition answers `{steps: {name: output}}`: the parts are the steps.
  const inner = isObject(value) && Object.keys(value).length === 1 && isObject(value.steps) ? value.steps : value;
  const parts = isObject(inner)
    ? Object.entries(inner).map(([name, v]) => ({ name, text: asText(v) }))
    : Array.isArray(inner)
      ? inner.map((v, i) => ({ name: String(i), text: asText(v) }))
      : [];
  if (parts.length < 2) return { text: cutText(whole, cap), cut: true };
  const shown = parts.slice(0, MAX_PARTS);
  const share = new Map<string, number>();
  let room = cap;
  let left = shown.length;
  for (const part of [...shown].sort((a, b) => a.text.length - b.text.length)) {
    const mine = Math.min(part.text.length, Math.floor(room / left));
    share.set(part.name, mine);
    room -= mine;
    left -= 1;
  }
  const lines = shown.map((part) => `[${part.name}]\n${cutText(part.text, share.get(part.name)!)}`);
  if (parts.length > shown.length) lines.push(`[… ${parts.length - shown.length} more parts …]`);
  return { text: lines.join("\n\n"), cut: true };
}
