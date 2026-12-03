/* The setting-change diff behind `config_notice`.
 *
 * The rule that matters is the one a string comparison got wrong: tool links
 * are SETS, and a reorder is not a change. Left to the joined text, two
 * readings of the same links in another order differ, and the transcript said
 * so — every name twice, to report nothing.
 *
 *     DAEDALUS_DATA_DIR=/tmp/x tsx test/config-diff.test.ts
 */
import assert from "node:assert";

import { diffConfig } from "../src/config-diff.js";

/* A reorder is not a change: same members, different order, different text. */
const reordered = diffConfig(
  { text: "brand-guidelines, canvas-design, algorithmic-art", names: ["brand-guidelines", "canvas-design", "algorithmic-art"] },
  { text: "algorithmic-art, brand-guidelines, canvas-design", names: ["algorithmic-art", "brand-guidelines", "canvas-design"] },
);
assert.equal(reordered, null, "the same links in another order are not a change");

/* Adding one says that one, not the catalogue. */
const added = diffConfig(
  { text: "Harness, Autosense, Trackright", names: ["Harness", "Autosense", "Trackright"] },
  { text: "Harness, Autosense, Trackright, Bugsnag", names: ["Harness", "Autosense", "Trackright", "Bugsnag"] },
);
assert.deepEqual(added, {
  from: "Harness, Autosense, Trackright",
  to: "Harness, Autosense, Trackright, Bugsnag",
  added: ["Bugsnag"],
  removed: [],
});

/* Removal and addition in one move are both said. */
const mixed = diffConfig(
  { text: "a, b", names: ["a", "b"] },
  { text: "b, c", names: ["b", "c"] },
);
assert.deepEqual(mixed?.added, ["c"]);
assert.deepEqual(mixed?.removed, ["a"]);

/* The names listed are the NEW reading's order, so what is drawn matches the
   set the thread now carries. */
const order = diffConfig(
  { text: "z", names: ["z"] },
  { text: "y, x", names: ["y", "x"] },
);
assert.deepEqual(order?.added, ["y", "x"]);

/* Emptying a set is a change, and says nothing was added. */
const emptied = diffConfig({ text: "a", names: ["a"] }, { text: "none", names: [] });
assert.deepEqual(emptied?.removed, ["a"]);
assert.deepEqual(emptied?.added, []);

/* A value is one string and differs when it does; equal values are no change. */
assert.deepEqual(diffConfig({ text: "Fast" }, { text: "Smart" }), { from: "Fast", to: "Smart" });
assert.equal(diffConfig({ text: "Fast" }, { text: "Fast" }), null);

console.log("config-diff: ok");
