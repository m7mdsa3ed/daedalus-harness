/* What `serve.mjs` puts in front of Trunk, which sends everything as it is: the same answers, compressed for another device. */
import { createServer, request } from "node:http"
import { connect } from "node:net"
import { pipeline } from "node:stream"
import { constants, createBrotliCompress, createGzip } from "node:zlib"

const TEXT = /^(text\/|font\/ttf|image\/svg|application\/(wasm|javascript|json|manifest\+json))/
const HERE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i

/** Nothing on this machine, where the bytes are free and compressing them is the wait. */
function encoding({ method, headers }) {
  if (method !== "GET" || headers.range || HERE.test(headers.host ?? "")) return
  const takes = (headers["accept-encoding"] ?? "").split(",").map((one) => one.trim()).filter((one) => !/;\s*q=0(\.0*)?$/.test(one)).map((one) => one.split(";")[0])
  return ["br", "gzip"].find((one) => takes.includes(one))
}

// Quality 4 is a second for a debug build; the default, 11, is minutes.
const compressor = (name) => (name === "br" ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }) : createGzip())

export function front(port) {
  const host = "127.0.0.1"
  const server = createServer((asked, answer) => {
    const headers = { ...asked.headers }
    if (headers["if-none-match"]) headers["if-none-match"] = headers["if-none-match"].replace(/W\//g, "")
    const inner = request({ host, port, method: asked.method, path: asked.url, headers }, (got) => {
      const out = { ...got.headers }
      const packs = got.statusCode === 200 && TEXT.test(out["content-type"] ?? "") && !out["content-encoding"]
      const name = packs && encoding(asked)
      if (packs) out.vary = out.vary ? `${out.vary}, accept-encoding` : "accept-encoding"
      if (name) {
        delete out["content-length"]
        delete out["accept-ranges"]
        out["content-encoding"] = name
        if (out.etag && !out.etag.startsWith("W/")) out.etag = `W/${out.etag}`
      }
      answer.writeHead(got.statusCode, out)
      pipeline(name ? [got, compressor(name), answer] : [got, answer], () => {})
    })
    // As with no server there: the page's worker then opens what it has, and Trunk's script tries again.
    inner.on("error", () => answer.destroy())
    answer.on("close", () => inner.destroy())
    asked.pipe(inner)
  })
  // Trunk's own socket, the one that reloads the page. Handed over as it came.
  server.on("upgrade", (asked, socket, head) => {
    const inner = connect(port, host, () => {
      const lines = [`${asked.method} ${asked.url} HTTP/1.1`]
      for (let i = 0; i < asked.rawHeaders.length; i += 2) lines.push(`${asked.rawHeaders[i]}: ${asked.rawHeaders[i + 1]}`)
      inner.write(lines.join("\r\n") + "\r\n\r\n")
      inner.write(head)
    })
    pipeline(socket, inner, socket, () => {})
  })
  return server
}
