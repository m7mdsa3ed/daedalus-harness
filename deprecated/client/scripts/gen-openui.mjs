/* ── OpenUI prompt generator ──
   Writes ../../server/src/openui-prompt.ts, the server's copy of the generated
   OpenUI system prompt — folded into every runtime's spawn instructions as the
   drawn-answers trailer (server/src/personas.ts). Run with `pnpm openui` (or `pnpm openui --check` to
   fail if the checked-in copy has drifted).

   Why this crosses the repo boundary at all: the component table lives in
   `src/lib/openui/library.tsx` because that is where the *renderers* are, and
   the prompt the model is given must be generated from that same table —
   `defineComponent` keeps only the spec in a form Node can read, which is what
   makes running it under the client's own esbuild possible. The server cannot
   import the file itself (it is React, TSX, and a different project), so the
   generated text travels as a plain `.ts` string the server compiles.

   This is the `gen-themes.mjs` shape: the input is code, the output is checked
   in, and the transformation is this script rather than the build. It is not
   part of `scripts/build.sh` — a component is added by editing the library and running
   `pnpm openui`, so the diff that adds a component and the diff that changes
   the prompt are one commit.

   Pinned to the versions in `client/package.json`: the language has moved
   between minor versions (v0.5 adds reactive state), so a floating range would
   make the generated prompt drift without a diff. */

import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const OUT = join(ROOT, "..", "..", "server", "src", "openui-prompt.ts")
/* Inside `node_modules`: the bundle keeps its imports external (so it links
   against the client's own copies of the language, zod and react), which means
   Node resolves them from wherever the file sits — so it has to sit here. */
const TMP_DIR = join(ROOT, "node_modules", ".cache")
const TMP = join(TMP_DIR, "openui-prompt.mjs")

/* ── The prompt's options ──
   Every flag here decides what the model is told it may write, and the client
   only draws a subset of it:

   — `preamble` replaces the library's, which opens "You are an AI assistant
     that responds using openui-lang… Your ENTIRE response must be valid
     openui-lang code — no markdown, no explanations". That is an identity
     claim folded into somebody else's system prompt, and it contradicts the
     lane outright: this harness wants prose with a fence in it;
   — `inlineMode: false`, though answers ARE inline: the library's inline
     section says a QUESTION gets plain text and "NO code", that a change is
     "ONLY the changed/new statements", and that "the existing dashboard stays
     unchanged" — a chat-over-one-dashboard product, and three contradictions
     of the rules below (drawn by default, a fresh view per answer). The fence
     rules it carried live in our preamble instead. It changes nothing else in
     the generated text;
   — `toolCalls: false` is the inertness guarantee. No `Query`/`Mutation` is
     advertised, so the language has no way to name a tool — and the renderer
     passes no `toolProvider`, so one could not run if it did. A view composes
     what the model already knows and asks for words; every tool call stays an
     ACP one, with a permission in front of it;
   — `bindings: true` is the other half of that bargain: `$variables`, the
     expressions over them, and `@Set`/`@Reset` steps. It is what a field can
     hold and what a button may change. It costs the Built-in Functions section
     on every thread the lane is on (the flag is the library's, not a group's),
     which is the price of a view that can hold a choice at all.
     `toolCalls` stays false with it: `interactiveFiltersSection` — the only
     Forms documentation the generator has — is gated on both, so the form
     paragraph is ours in `additionalRules` below;
   — `editMode: false`: each answer draws its own view, so there is no previous
     program to patch. */
const PROMPT_OPTIONS = {
  /* Addressed to an agent that already has an identity and a job: this says
     what the lane is and what one answer looks like, and leaves who the model
     is to the instructions it is folded into. */
  preamble: `openui-lang is a small declarative language this client draws as real UI. You keep answering as you normally do, and when an answer has shape you write a fenced \`openui-lang\` program where that part of the answer goes. An answer that draws reads like this:

One short sentence of lead-in.

\`\`\`openui-lang
root = Stack([first, second])
first = ...
second = ...
\`\`\`

An optional short close.

The fence holds one program and nothing else. Draw in the answer that closes a turn, not in progress notes between tool calls, and draw a fresh, complete program every time: there is no earlier view to patch.`,
  inlineMode: false,
  toolCalls: false,
  bindings: true,
  editMode: false,
  additionalRules: [
    /* The first rule earns its place: a model asked for a UI reaches for
       `name = value` arguments, because that is how every other structured lane
       in this harness (JSON tool calls, an XML-ish tag, a fenced YAML block)
       spells a field. The language has NO named arguments — they are read as
       extra positional args, the prop comes out null, and the component is
       dropped with a validation error. Leading with the prohibition and a
       worked counter-example is the only thing that has held. */
    "Arguments are POSITIONAL ONLY. Write `Heading(\"Builds today\", 2)` — NEVER `Heading(text=\"Builds today\", level=2)` and never with `:` either. A name= or name: inside a call is dropped as an extra argument and that component's props come out empty. Order follows each signature above, and optional arguments are simply omitted from the end.",
    /* The lane is on because the reader switched it on, so what has to be said
       is WHEN prose is still right — not whether to draw at all. The old wording
       ("reach for a fenced block ONLY when…") was read as permission to keep
       answering in markdown, and a reader who selected the components got pipe
       tables and heading trees back. Drawn by default, prose named as the narrow
       exception, is the only phrasing that has held. */
    "Drawn answers are ON for this thread: the reader switched these components on and expects them used. Any answer with shape at all — two or more of anything, a result, a list, a set of steps, a status, a comparison, a set of files, a decision to confirm — is a fenced `openui-lang` program instead of prose. A markdown heading tree, a pipe table or a bulleted report in your prose is the thing this lane replaces, and code the reader should copy goes inside the view too when it is part of a drawn answer.",
    "Prose is right for exactly three things: a one-sentence answer with no shape, a clarifying question back to the reader, and the short lead-in or close around a fence. Never put a markdown table, a heading tree or a bulleted report beside a view.",
    "Put the complete program inside exactly one fenced code block tagged `openui-lang`; never emit OpenUI statements as unfenced prose. The first line INSIDE the fence must be `root = Stack([...])` (with the equals sign), followed by any component definitions. Do not write `root Stack(...)`, and do not put prose inside the fence.",
    /* The failure the language's own syntax rules do not name: a code snippet,
       a log line or a quoted sentence put inside a string. An unescaped `"`
       ends the string mid-snippet and the rest of the line is read as
       program. A raw newline inside a string parses; a quote does not. */
    "Every string is double-quoted: write a double quote inside one as \\\" and a backslash as \\\\. This matters most for code, logs and quoted words, where an unescaped quote ends the string early and the rest of the line is read as program.",
    /* The language's Built-in Functions section says "Do NOT hardcode computed
       values" — written for Query results that refresh, which this lane does
       not have. Read literally it turns a status board into arithmetic over
       arrays the model typed itself. */
    "Write the values you know as literals. The built-in functions are for a list the program already holds and a $variable changes (a filter, a count of what is shown), not a way to recompute numbers you already have. Every figure, state and name in a view must come from this conversation or a tool result: never draw a check that was not run, a number you did not see or a link you were not given.",
    /* The shape a brief takes, named, because it is the one that gets answered
       as markdown headings and pipe tables by a model that read the rules above
       as being about dashboards only. A report with sections, counts and a list
       of items each carrying a state is a status board. */
    "A brief or a report — a heading, a few counts and a list of items that each have a state, a fact and a next step — is a status board: draw it, never markdown headings and pipe tables.",
    /* The boundary, stated as what a program may do rather than as what it may
       not: never a Query or a Mutation (there is no tool behind one), and an
       Action only ever asks the reader's behalf — for words, for a tab, or for a
       change to the view's own state. A click fills the composer, unsent. */
    "Nothing in a generated program can read a file, run a command or fetch anything: never write a Query or a Mutation. An Action may only ask for words (@ToAssistant), open a URL you were given (@OpenUrl), or change the view's own $variables (@Set/@Reset). A button's click fills the reader's composer, unsent, so write the sentence they would have typed.",
    /* The one place a model's markdown habit is asked for rather than forbidden:
       a cell, a line and a row are strings, and the library draws the inline
       subset of them. It is what lets a table of tickets carry links at all —
       a cell of plain text forced the whole table back to markdown. */
    "The text of a table cell, a list line, a Section's text, a Rows row or a Callout is inline markdown: **bold**, *italic*, `code` and [words](https://...) all draw. Use [words](https://...) for a link inside one of them, and only for an address you were given.",
    "Keep the prose around a fence short: the block is drawn inline, in the answer it belongs to.",
    "Write plain ASCII in the program. No smart quotes or arrows inside the fence.",
    /* The model composes for a wall and the reader is often on a phone. These
       are composition rules, not layout instructions: the components already
       reflow themselves (`@panel-*`), so all the model has to get right is the
       shape and the size. */
    "Every standalone component fills the available width. Use side-by-side layouts only for an intentional comparison or a small related group; otherwise keep components full-width and stacked.",
    /* No component names: a thread may switch groups off (`uiGroups`), and a rule that
       names one would teach it to a model that was told it does not exist. */
    "The view may be read on a phone. Prefer shapes that survive a narrow column, rather than a wide custom layout. Keep every label and title short.",
    /* Composition, again without a component name. These are the habits the
       recent threads showed: a conclusion buried under the evidence, a pipe
       table for every shape, and a view that is three tables stacked. */
    "Lead with the conclusion: the first thing in the view answers the question, and the evidence follows it. Do not open with a title that only restates the request.",
    "Compose from the pieces you were given, following their notes: a review, a set of results, a ranking and a yes/no grid each have a recipe there. A plain table is for values no recipe fits.",
    "One view says one thing. Two unrelated answers are two short fences, one program each, with a line of prose between them, not one tall stack; three tables in a row is a sign the content wanted a different component.",
    "Keep the program to roughly a dozen statements. A long fence is harder to follow and likelier to be cut off before `root` — and a program with no `root` draws nothing at all.",
  ],
  /* Layout-only: the example is shown whatever groups are on, and `layout` is the one
     group that always is. It does what the rules ask — conclusion first, as a
     toned tile, then the figures, then the detail folded — because a model
     copies the example's shape before it reads a rule. It used to open on a
     title restating the request, which is the habit a rule forbids. Parsed
     against the library at generation time (`checkExamples`), so an example
     that would not draw cannot ship. */
  examples: [
    `root = Stack([verdict, counts, detail])
verdict = Card("Build is red", "CI run 4812", [reason], "error")
reason = Text("Two of five checks fail, both the e2e stage timing out after the auth change.")
counts = Grid([passed, failed], 2)
passed = Card("Passed", "", [Heading("3", 1)], "success")
failed = Card("Failed", "", [Heading("2", 1)], "error")
detail = Accordion([{title: "What failed", children: [cause]}])
cause = Text("\`e2e/login\` and \`e2e/checkout\` hit the 30s timeout.")`,
  ],
}

/* Each example is parsed with the parser the renderer uses, over the same
   schema: an example the reader's app could not draw is a generation error. */
const ENTRY = `
import { createParser } from "@openuidev/react-lang"
import { openuiLibrary } from "@/lib/openui/library"
import { UI_GROUPS } from "@/lib/openui/groups"
const options = ${JSON.stringify(PROMPT_OPTIONS)}
const parser = createParser(openuiLibrary.toJSONSchema(), openuiLibrary.root)
const exampleErrors = options.examples.flatMap((source, i) => {
  const result = parser.parse(source)
  const errors = result.meta.errors.map((e) => e.message)
  if (!result.root) errors.push("no root")
  if (result.meta.orphaned.length) errors.push("unreachable: " + result.meta.orphaned.join(", "))
  return errors.map((e) => "example " + (i + 1) + ": " + e)
})
process.stdout.write(JSON.stringify({ prompt: openuiLibrary.prompt(options), groups: UI_GROUPS.map(({ id, label }) => ({ id, label })), exampleErrors }))
`

async function generate() {
  mkdirSync(TMP_DIR, { recursive: true })
  const built = await build({
    stdin: { contents: ENTRY, resolveDir: ROOT, loader: "ts" },
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    /* External: the language and recharts are the client's own copies, and a
       second bundled react would be a second React. Only the entry and its
       local imports are compiled. */
    packages: "external",
    alias: {
      "@": join(ROOT, "src"),
      "@daedalus/delivery": join(ROOT, "../../server/src/delivery.ts"),
      "@daedalus/compat": join(ROOT, "../../server/src/compat.ts"),
      "@daedalus/tps": join(ROOT, "../../server/src/tps.ts"),
      "@daedalus/peak": join(ROOT, "../../server/src/peak.ts"),
    },
    logLevel: "silent",
    write: false,
  })
  writeFileSync(TMP, built.outputFiles[0].text)
  try {
    return execFileSync(process.execPath, [TMP], { encoding: "utf8" })
  } finally {
    rmSync(TMP, { force: true })
  }
}

/** Cut the prompt where a thread's `uiGroups` can cut it: a frame head, one
    "### <label>" section per group (signatures, then that group's notes) and a
    tail. The walk is over the known labels and never a generic "### " match,
    because the tail has "###" headings of its own. A label that is missing or out
    of order throws — the split must never quietly drop a group. */
function split(prompt, groups) {
  let from = -1
  const starts = groups.map(({ id, label }) => {
    const at = prompt.indexOf(`\n### ${label}\n`, from + 1)
    if (at < 0) throw new Error(`group "${id}": no "### ${label}" heading in the generated prompt (or out of order)`)
    from = at
    return at + 1
  })
  const last = starts[starts.length - 1]
  const tailAt = prompt.indexOf("\n## ", last)
  if (tailAt < 0) throw new Error("no section after the last group: the tail was not found")
  const sections = Object.fromEntries(
    groups.map(({ id }, i) => [id, prompt.slice(starts[i], i + 1 < groups.length ? starts[i + 1] : tailAt + 1)]),
  )
  return { head: prompt.slice(0, starts[0]), sections, tail: prompt.slice(tailAt + 1), order: groups.map(({ id }) => id) }
}

/** The file as it would be written, so `--check` and the write agree. */
function render(prompt, parts) {
  return `/* GENERATED by client/scripts/gen-openui.mjs — do not edit.
 *
 * The server's copy of the OpenUI system prompt, generated from the component
 * library the client draws it with (client/src/lib/openui/library.tsx), and
 * folded into every runtime's spawn instructions (personas.ts). Re-run
 * \`pnpm openui\` in client/ after any change to that library; the generated
 * text must describe exactly the components the reader will get.
 *
 * It is a string and not a runtime import on purpose: the library is React,
 * TSX and a different project, and this file is compiled into the server's
 * dist/ like any other module.
 *
 * Frame is English and stays English: it is addressed to the model, and the
 * rest of the prompt it is folded into is English too.
 */
export const OPENUI_PROMPT = ${JSON.stringify(prompt)};

/* The same prompt cut for a thread's \`uiGroups\`: head + the chosen sections in
 * OPENUI_GROUP_ORDER + tail is OPENUI_PROMPT when every group is chosen. */
export const OPENUI_FRAME_HEAD = ${JSON.stringify(parts.head)};
export const OPENUI_GROUPS: Record<string, string> = ${JSON.stringify(parts.sections, null, 2)};
export const OPENUI_FRAME_TAIL = ${JSON.stringify(parts.tail)};
export const OPENUI_GROUP_ORDER: string[] = ${JSON.stringify(parts.order)};
`
}

const { prompt, groups, exampleErrors } = JSON.parse(await generate())
if (exampleErrors.length) throw new Error(`an example does not draw:\n${exampleErrors.join("\n")}`)
const parts = split(prompt, groups)
/* The cut loses nothing: the pieces, joined, are the prompt. */
if (parts.head + parts.order.map((id) => parts.sections[id]).join("") + parts.tail !== prompt) throw new Error("the split does not reassemble into the prompt")
const rendered = render(prompt, parts)

if (process.argv.includes("--check")) {
  const current = existsSync(OUT) ? readFileSync(OUT, "utf8") : ""
  if (current !== rendered) {
    console.error("openui-prompt.ts is out of date. Run `pnpm openui` in client/.")
    process.exit(1)
  }
  console.log(`openui-prompt.ts ok (${prompt.length} chars)`)
} else {
  writeFileSync(OUT, rendered)
  console.log(`openui-prompt.ts written (${prompt.length} chars)`)
}
