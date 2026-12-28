/* ── Panel keyboard checks ──
   The pure half of the panel's key handling (ui/panel), driven with plain
   values the way the DOM handler drives it: a key, the row in front, the
   rows in the view. Run with `pnpm test:panel-keys` in client/. */
import assert from "node:assert/strict"
import {
  PANEL_PAGE,
  PANEL_TYPEAHEAD_MS,
  isTypeaheadKey,
  nextRow,
  panelRowLabel,
  typeaheadBuffer,
  typeaheadIndex,
} from "../components/ui/panel.tsx"

const N = 25

/* ── Walking ── */
// Arrows step and wrap at both ends, from a row and from nowhere (a filter box).
assert.equal(nextRow("ArrowDown", 0, N), 1, "down steps")
assert.equal(nextRow("ArrowDown", N - 1, N), 0, "down wraps past the end")
assert.equal(nextRow("ArrowDown", -1, N), 0, "down from the filter box lands on the first row")
assert.equal(nextRow("ArrowUp", N - 1, N), N - 2, "up steps")
assert.equal(nextRow("ArrowUp", 0, N), N - 1, "up wraps to the last row")
assert.equal(nextRow("ArrowUp", -1, N), N - 1, "up from the filter box lands on the last row")
assert.equal(nextRow("Home", 7, N), 0, "home jumps to the first row")
assert.equal(nextRow("End", 7, N), N - 1, "end jumps to the last row")
assert.equal(nextRow("ArrowDown", 0, 0), -1, "an empty view has nowhere to go")
assert.equal(nextRow("Home", 0, 0), -1, "an empty view has nowhere to go")

/* ── Paging ── */
// A screenful at a time, clamped at both ends rather than wrapping.
assert.equal(nextRow("PageDown", 0, N), PANEL_PAGE, "page down moves a screenful")
assert.equal(nextRow("PageDown", N - 3, N), N - 1, "page down clamps at the last row")
assert.equal(nextRow("PageUp", N - 1, N), N - 1 - PANEL_PAGE, "page up moves a screenful")
assert.equal(nextRow("PageUp", 3, N), 0, "page up clamps at the first row")
assert.equal(nextRow("PageDown", -1, N), PANEL_PAGE - 1, "page down from the filter box: a screenful from before the first row")
assert.equal(nextRow("PageUp", -1, N), N - PANEL_PAGE, "page up from the filter box")

/* ── Typeahead: which characters count ── */
assert.equal(isTypeaheadKey("a", {}), true, "a letter begins a string")
assert.equal(isTypeaheadKey("3", {}), true, "a digit begins a string")
assert.equal(isTypeaheadKey(" ", {}), false, "space stays the button's own activation")
assert.equal(isTypeaheadKey("Enter", {}), false, "enter is not a character")
assert.equal(isTypeaheadKey("a", { ctrl: true }), false, "a chord is not typeahead")
assert.equal(isTypeaheadKey("a", { meta: true }), false, "a chord is not typeahead")
assert.equal(isTypeaheadKey("a", { alt: true }), false, "a chord is not typeahead")

/* ── Typeahead: the string ── */
// Inside the window characters accumulate; after it, the string restarts.
assert.equal(typeaheadBuffer("", "S", 0, 100), "s", "the first character starts it, lowercased")
assert.equal(typeaheadBuffer("se", "t", 100, 100 + PANEL_TYPEAHEAD_MS), "set", "inside the window it grows")
assert.equal(typeaheadBuffer("se", "t", 100, 100 + PANEL_TYPEAHEAD_MS + 1), "t", "after the window it restarts")
assert.equal(typeaheadBuffer("sss", "s", 100, 200), "ssss", "a repeated character grows the buffer")

const labels = ["settings", "search", "shortcuts", "threads", "the hague", "harness"].map((text) =>
  panelRowLabel(undefined, text)
)

/* ── Typeahead: the match ── */
// A prefix is matched from just after the row in front, wrapping once. The
// handler re-asks after every keystroke from the row it just landed on, so
// typing "se" from "settings" walks "search" and then wraps back to
// "settings" — "shortcuts" never matches "se" and is skipped between them.
assert.equal(typeaheadIndex(labels, "se", 0), 1, "the next row with the prefix")
assert.equal(typeaheadIndex(labels, "se", 1), 0, "typing on from search wraps back to settings")
assert.equal(typeaheadIndex(labels, "se", 2), 0, "shortcuts is not an se-row, so the search wraps to settings")
assert.equal(typeaheadIndex(labels, "sh", 1), 2, "sh finds shortcuts, the row se skipped")
assert.equal(typeaheadIndex(labels, "th", -1), 3, "from the filter box, the first th-row is threads, ahead of hague")
assert.equal(typeaheadIndex(labels, "ha", 3), 4, "ha finds the hague, its leading the skipped")
assert.equal(typeaheadIndex(labels, "the", 3), 4, "the full word finds the hague ahead of threads (thr, not the)")
assert.equal(typeaheadIndex(labels, "the", 4), 4, "the only the-row left is this one, so it stays rather than wrapping onto itself")
assert.equal(typeaheadIndex(labels, "th", 4), 3, "th wraps to threads")
assert.equal(typeaheadIndex(labels, "zz", 0), -1, "no match stays put")
assert.equal(typeaheadIndex(labels, "", 0), -1, "no string, no move")
assert.equal(typeaheadIndex([], "s", -1), -1, "no rows, no move")

/* ── Typeahead: a repeated character cycles ── */
// "sss" is not a label prefix; it is the "s" rows taken in turns.
assert.equal(typeaheadIndex(labels, "sss", 0), 1, "the next s-row")
assert.equal(typeaheadIndex(labels, "sss", 1), 2, "and the next")
assert.equal(typeaheadIndex(labels, "sss", 2), 0, "then back to the first s-row")
assert.equal(typeaheadIndex(labels, "ss", 4), 0, "a doubled character already cycles")

/* ── What a row is found by ── */
assert.equal(panelRowLabel(undefined, "  Settings   ›  General "), "settings › general", "words collapse and lowercase")
assert.equal(panelRowLabel(undefined, "The Hague"), "the hague", "the label keeps its the; skipping it is the matcher's")
assert.equal(panelRowLabel("Model", "gpt-5 · 200k context"), "model", "its own label wins over its words")
assert.equal(panelRowLabel("  ", "Threads"), "threads", "a blank label falls back to the words")

console.log("panel-keys.check.mjs: all checks pass")
