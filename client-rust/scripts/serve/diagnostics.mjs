const HEAD = /^(error|warning)(?:\[(\w+)\])?: (.*)$/
// What cargo says of its own progress, and rustc's closing words: neither belongs to the error above it.
const BETWEEN = /^(\s+(Compiling|Checking|Building|Finished|Blocking|Fresh|Running) |Some errors have detailed|For more information about)/
const SUMMARY = /^(could not compile|aborting due to)/
const MOST = 50
const LONGEST = 8000

/** The errors in what cargo wrote, as `{ code, title, at, body }`, and how many warnings came with them. */
export function diagnostics(text) {
  const found = []
  let open
  for (const line of text.split(/\r?\n/)) {
    const head = HEAD.exec(line)
    if (head) found.push((open = { level: head[1], code: head[2], title: head[3], lines: [] }))
    else if (BETWEEN.test(line)) open = undefined
    else open?.lines.push(line)
  }
  const all = found.filter((one) => one.level === "error")
  const own = all.filter((one) => !SUMMARY.test(one.title))
  // A compiler that was killed leaves only the summary, and that names the signal.
  const errors = own.length ? own : all
  return {
    total: errors.length,
    warnings: found.filter((one) => one.level === "warning" && !/ generated \d+ warnings?/.test(one.title)).length,
    errors: errors.slice(0, MOST).map(({ code, title, lines }) => ({
      code,
      title,
      at: lines.map((line) => /^\s*--> (.+:\d+:\d+)$/.exec(line)?.[1]).find(Boolean),
      body: lines.join("\n").trimEnd().slice(0, LONGEST),
    })),
  }
}
