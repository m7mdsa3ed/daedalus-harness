/* Trunk's post_build hook: put the overlay into the page `serve.mjs` serves. Every other build is left as it is. */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

if (process.env.DAEDALUS_BUILD_STATUS) {
  const page = join(process.env.TRUNK_STAGING_DIR, "index.html")
  const overlay = readFileSync(new URL("overlay.js", import.meta.url), "utf8")
  const html = readFileSync(page, "utf8")
  const end = html.lastIndexOf("</body>")
  if (end < 0) throw new Error("index.html has no </body> to put the build overlay before")
  writeFileSync(page, html.slice(0, end) + "<script>" + overlay + "</script>" + html.slice(end))
}
