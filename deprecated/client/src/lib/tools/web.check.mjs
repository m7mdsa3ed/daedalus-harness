/* The runnable check behind a web search's one-line results: a plain
   `Title (url)` and a markdown link, on its own or as a list item.

     pnpm exec tsx src/lib/tools/web.check.mjs   (from deprecated/client/)
*/
import assert from "node:assert"

import { parseWebResults } from "./web.ts"

assert.deepEqual(parseWebResults("One (https://a.dev/x)\n- [Two](https://b.dev)\n2. [Three](https://c.dev)\n[Four](https://d.dev) more"), [
  { title: "One", url: "https://a.dev/x" },
  { title: "Two", url: "https://b.dev" },
  { title: "Three", url: "https://c.dev" },
  { title: "Four", url: "https://d.dev" },
])
assert.deepEqual(parseWebResults("A page of plain words."), [])

console.log("web: ok")
