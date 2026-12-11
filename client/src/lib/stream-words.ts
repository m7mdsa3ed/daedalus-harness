/* ── The streaming reveal ──
   The pacer (`hooks/use-streamed-text`) decides *when* each word of a live turn
   appears; this decides what appearing looks like. The reader picks the effect
   in View options (`streamEffect`) — the sweep, a soft edge over the newest
   words that travels forward as they arrive, by default — and calm motion
   overrides any of them to `none` (`resolveStreamEffect`). Every effect
   but `none` wraps the same tail; only the CSS that draws it differs.

   The softness is a property of *position*, not of arrival, so only the last
   `TAIL_WORDS` words are wrapped, `--tail` (0 = newest) is stamped on them, the
   ramp is CSS's, and a transition on the derived opacity/filter turns a
   discrete shift into a moving edge. Words behind the ramp are at rest and get
   no node at all — a word leaves by having its span unmounted and its text
   folded back into the plain text node in front of it, which is invisible
   because the ramp ends on the resting appearance. A 900-word answer stays a
   text node plus eight spans, and only eight words ever carry a `filter`.

   `pre`/`code` subtrees are skipped: a fence completing rewrites that whole
   subtree, so every token in it would remount and the block would flash as
   one — and rehype-highlight has already split it into spans that mean
   something else. */

/** `none` is prose painted as it arrives (and the reveal under calm motion). */
export type StreamEffect =
  | "sweep"
  | "fade"
  | "typewriter"
  | "shimmer"
  | "rise"
  | "blur"
  | "glow"
  | "highlight"
  | "wave"
  | "none"

/** Does this effect wrap the tail? Every one but `none`. */
export function needsTail(effect: StreamEffect | undefined): boolean {
  return effect !== undefined && effect !== "none"
}

/** The sweep's gradient length, in words. Mirrored by `--stream-ramp` in
 *  index.css, which is what divides `--tail` back down into a 0…1 position, so
 *  the two have to move together. */
export const TAIL_WORDS = 8

/** How many of the newest words keep a node of their own. Longer than the ramp
 *  on purpose: `fade` is the prototypes' stream, where a word fades in once, on
 *  its own clock, from the moment it arrives — and at a brisk pace eight words
 *  go by in less time than that fade takes, so a word unmounted at the ramp's
 *  end would be cut off mid-fade and pop. Only the first `TAIL_WORDS` carry
 *  `data-tail`, which is what every position-based effect selects on, so the
 *  ramp those draw is exactly as long as it was. */
export const WRAP_WORDS = 20

/** Minimal hast, spelled locally: the pass touches four fields, and taking a
 *  dependency on `@types/hast` for them would be the larger commitment. */
interface Node {
  type: string
  tagName?: string
  value?: string
  children?: Node[]
  properties?: Record<string, unknown>
}

/** Subtrees whose text is not prose being written a word at a time. */
const SKIP = new Set(["pre", "code"])

/** Words and the whitespace between them, kept apart: a span per space would
 *  double the node count for nothing, and whitespace collapsing around an
 *  inline box is subtler than it looks. */
const TOKENS = /\S+|\s+/g

interface Slot {
  parent: Node
  index: number
  value: string
}

/** Every text node that is prose, in document order. */
function collect(node: Node, out: Slot[]): void {
  const children = node.children
  if (!children) return
  if (node.tagName && SKIP.has(node.tagName)) return
  children.forEach((child, index) => {
    if (child.type === "text") {
      if (child.value) out.push({ parent: node, index, value: child.value })
    } else {
      collect(child, out)
    }
  })
}

/* Each tail word's element name carries its absolute position in the document
   (mod `IDENTITY_CYCLE`), because react-markdown keys an element by its tag
   name and its count among same-named siblings. As plain `span`s the keys were
   `span-0`..`span-7` by *slot*, so when a word arrived every node was handed
   the next word over while its `--tail` stayed put: the ramp stood still, the
   words jumped through it a slot at a time, and no transition ever ran — the
   lag. Named by the word, a word keeps its DOM node from arrival to rest, its
   `--tail` changes under it, and the CSS transition glides. A custom element
   (the hyphen) renders inline like a span and takes the same class. The cycle
   is wider than the ramp so no two live tail words share a name. */
const IDENTITY_CYCLE = 48
/** The phase cycle looping effects were tuned on (`--w`). */
const PHASE_CYCLE = TAIL_WORDS * 2

const wordSpan = (word: string, tail: number, absolute: number): Node => ({
  type: "element",
  tagName: `t-w${absolute % IDENTITY_CYCLE}`,
  properties: {
    className: ["t-stream-w"],
    /* `--tail` is what CSS divides down into a 0…1 position; the attribute is
       what the selector matches, so words past the ramp carry no filter. */
    ...(tail < TAIL_WORDS ? { "data-tail": String(tail) } : {}),
    /* `--w` is the word's own identity, fixed for its whole life in the ramp:
       an animation phased on it (wave, shimmer) keeps its phase as `--tail`
       moves, where phasing on `--tail` would jump every word one beat on
       every arrival. */
    style: `--tail:${Math.min(tail, TAIL_WORDS)};--w:${absolute % PHASE_CYCLE}`,
  },
  children: [{ type: "text", value: word }],
})

/**
 * Wrap the last `TAIL_WORDS` words, walking from the end of the tree backwards.
 *
 * Slots are rewritten back to front, which is also why the recorded indices stay
 * valid: splicing a later slot cannot move an earlier one, even when both sit in
 * the same parent.
 */
function wrapTail(tree: Node): void {
  const slots: Slot[] = []
  collect(tree, slots)

  const budget = WRAP_WORDS
  let taken = 0
  /* Words in the document, so each tail word's absolute index is known. */
  let total = 0
  for (const slot of slots) total += slot.value.match(/\S+/g)?.length ?? 0
  for (let s = slots.length - 1; s >= 0 && taken < budget; s--) {
    const slot = slots[s]!
    const tokens = [...slot.value.matchAll(TOKENS)].map(([token]) => token)
    const replacement: Node[] = []
    let cut = tokens.length

    for (let t = tokens.length - 1; t >= 0; t--) {
      const token = tokens[t]!
      if (/^\s/.test(token)) {
        replacement.unshift({ type: "text", value: token })
      } else {
        if (taken >= budget) break
        replacement.unshift(wordSpan(token, taken, total - 1 - taken))
        taken++
      }
      cut = t
    }

    // Everything the budget did not reach stays one plain text node, so the
    // body of a long message is never split into nodes at all.
    if (cut > 0) replacement.unshift({ type: "text", value: tokens.slice(0, cut).join("") })
    slot.parent.children!.splice(slot.index, 1, ...replacement)
  }
}

/** Rehype plugin. Runs last, after highlighting, so it sees the final tree. */
export function rehypeStreamWords() {
  return (tree: Node) => {
    wrapTail(tree)
  }
}
