/* ── The markdown renderer ──
   `Prose` is what every agent's words are drawn with, and it lives here rather
   than in `tool-parts.tsx` because it has a second caller now: a generated view
   draws its strings with the same pass, so `**Urgent**` and `` `cff4b18` `` read
   the same in a table cell as in an answer. It is not a tool part — it is the
   app's one markdown pipeline — and a module of its own is what lets the view
   import it without importing the whole tool-call surface (and the cycle that
   would close if it did).

   Nothing about the pass changed in the move. It is still react-markdown +
   remark-gfm + rehype-highlight, still block-split while a row streams so the
   settled blocks stop re-parsing, and still one `MarkdownLink` for every link
   the transcript draws. */
import * as React from "react"
import Markdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { splitBlocks } from "@/lib/markdown-blocks"
import { rehypeHighlight } from "@/lib/highlight"
import { HEADING_ID_PREFIX, rehypeHeadingIds } from "@/lib/heading-ids"
import { fencedBlock } from "@/lib/pretty"
import { PrettyButton, usePretty } from "@/components/ui/pretty-button"
import { WRAP_WORDS, createRunMemory, needsTail, readsPosition, rehypeStreamWords, type StreamEffect } from "@/lib/stream-words"
import { CheckIcon, CopyIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { writeClipboard } from "@/lib/clipboard"
import { useCoarsePointer } from "@/hooks/use-device"
import { FileLink } from "@/components/file-link"
import { USER_CHIP_COMPONENTS, remarkUserChips } from "@/components/thread-items/user-chips"
import { LinkChip } from "@/components/inline-chip"
import { dominantTextDir } from "@/lib/text-direction"

/* ── Direction, per block ──
   Every prose block (paragraph, heading, list item, quote, table cell) gets an
   explicit `dir` from `dominantTextDir` of its OWN text. `dir="auto"` cannot
   do this: it reads only the FIRST strong character, so an Arabic sentence
   that opens with a Latin identifier (`JSONRaw …`) resolves LTR and every
   line hugs the left edge — the exact failure this exists to prevent. Counting
   letters (`lib/text-direction`, the same reading the thread bubbles already
   pin) makes mixed prose follow its dominant script. Runs at the hast level,
   after highlight: component props can't see a block's text once ranges have
   split it into spans. `pre` is never touched — fenced code (and the
   `dir="ltr"` wrapper around it) stays LTR. */
const BLOCK_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "figcaption", "summary", "table", "th", "td"])
type HastNode = { type: string; tagName?: string; value?: string; children?: HastNode[]; properties?: Record<string, unknown> }
function hastText(node: HastNode): string {
  if (node.type === "text") return node.value ?? ""
  return (node.children ?? []).map(hastText).join("")
}
function rehypeBlockDir() {
  const visit = (node: HastNode): void => {
    if (node.tagName && BLOCK_TAGS.has(node.tagName)) {
      node.properties = { ...(node.properties ?? {}), dir: dominantTextDir(hastText(node)) }
    }
    for (const child of node.children ?? []) visit(child)
  }
  return (tree: HastNode) => visit(tree)
}

/** The plain pass. Exported for the one other place a fenced block is
    highlighted without being prose (a tool call's code preview). */
export const REHYPE = [rehypeHighlight, rehypeBlockDir] as never
/* The same pass with the sweep's tail wrapper appended, for the one row being
   written. Held as a constant rather than built per render, since a new array
   identity would make react-markdown rebuild its processor on every revealed
   word — the opposite of what the pacing is for. */
const REHYPE_STREAM = [rehypeHighlight, rehypeBlockDir, rehypeStreamWords] as never

/* The plugins for this row's reveal. An arrival effect (fade, typewriter) is
   drawn a commit at a time, which takes a memory of this answer's commits
   (`lib/stream-words`, "Runs"), so it gets a list of its own per effect —
   stable across renders, which the tail block's memo needs. */
function useStreamRehype(stream: StreamEffect | undefined): never {
  return React.useMemo(
    () =>
      !needsTail(stream)
        ? REHYPE
        : readsPosition(stream)
          ? REHYPE_STREAM
          : ([rehypeHighlight, rehypeBlockDir, [rehypeStreamWords, { runs: createRunMemory() }]] as never),
    [stream]
  )
}
const REMARK = [remarkGfm]

/* The two elements markdown cannot style from CSS alone.

   A table needs a scroll container that is NOT the table: the usual fix is
   `display: block` on the <table> itself, which does scroll but stops it being
   a table — a block box does not stretch to its container, so `width: 100%`
   silently does nothing and every table renders shrink-wrapped, and the header
   borders no longer line up with the body's. Wrapping keeps `display: table`
   and puts the overflow on a parent that is allowed to have it.

   A link needs the target the renderer will not add. The transcript is a
   long-lived surface — inside Electron and inside a PWA, following a link
   in-place would replace the app, and the turn behind it is not something you
   can navigate back to cheaply. Only absolute http(s) links: an in-page anchor
   (a GFM footnote is one) must stay in the page. */
/* A link is the composer's chip, everywhere `Prose` draws one: the pill says
   the page's title (fetched server-side, `link-preview.ts`) over its host, and
   opens in a new tab. Only a plain-text label chips — an authored `[**bold**]
   (https://…)` keeps its own markup as an ordinary link rather than losing it
   to a label string. */
const MarkdownLink = ({
  node: _node,
  href,
  children,
  ...props
}: React.ComponentProps<"a"> & { node?: unknown }) =>
  /^https?:\/\//i.test(href ?? "")
    ? typeof children === "string" || children === undefined ? (
        <LinkChip url={href ?? ""} text={children} />
      ) : (
        <a {...props} href={href} target="_blank" rel="noreferrer noopener">
          <bdi dir="auto" className="unicode-bidi-isolate">{children}</bdi>
        </a>
      )
    : (
        <a {...props} href={href}>
          <bdi dir="auto" className="unicode-bidi-isolate">{children}</bdi>
        </a>
      )

/* The fence's declared language, read off the <code> react-markdown nests in
   the <pre> (`language-x`, the same class `lib/highlight` reads). */
function fenceLanguage(children: React.ReactNode): string | undefined {
  const code = React.Children.toArray(children)[0]
  if (!React.isValidElement<{ className?: string }>(code)) return undefined
  return /(?:^|\s)(?:language|lang)-([\w+-]+)/.exec(code.props.className ?? "")?.[1]
}

/* A fenced code block floats a copy affordance over its corner. The text is
   read off the rendered <pre> at click time — rehype-highlight has already
   split it into spans, and a streaming tail keeps rewriting them, so a
   snapshot taken earlier would be stale. Hidden until hover for a fine
   pointer (a transcript is dense with blocks); always shown for touch, which
   has no hover. */
const MarkdownPre = ({
  node: _node,
  ...props
}: React.ComponentProps<"pre"> & { node?: unknown }) => {
  const coarse = useCoarsePointer()
  const [copied, setCopied] = React.useState(false)
  const ref = React.useRef<HTMLPreElement>(null)
  const language = fenceLanguage(props.children)
  const pretty = usePretty(language)

  const copy = async () => {
    try {
      await writeClipboard(pretty.text ?? ref.current?.textContent ?? "")
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* Clipboard is permission-gated; the code is on screen either way. */
    }
  }

  return (
    <div className="group/code relative" dir="ltr">
      {pretty.text !== null && language ? (
        /* The laid-out text goes back through the same highlighter, in a plain
           <pre> so the copy and pretty buttons are not drawn a second time. */
        <Markdown rehypePlugins={REHYPE}>{fencedBlock(pretty.text, language)}</Markdown>
      ) : (
        <pre ref={ref} {...props} />
      )}
      <PrettyButton
        language={language}
        pretty={pretty}
        source={() => ref.current?.textContent ?? ""}
        className="end-8"
      />
      <Button
        type="button"
        variant="outline"
        size="icon-xs"
        aria-label={copied ? "Copied" : "Copy code"}
        title={copied ? "Copied" : "Copy"}
        onClick={() => void copy()}
        className={cn(
          "absolute top-1 end-1 bg-popover",
          coarse ? "opacity-100" : "opacity-0 group-hover/code:opacity-100 focus-visible:opacity-100",
        )}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </div>
  )
}

/* Inline code that is an absolute path is a door to the file, like a `FileLink`
   elsewhere. Only a leading `/`: relative names in prose are too often not files.
   `FileLink` opens an outside path read-only where the server offers it, and a
   `:line` suffix is dropped because the preview opens the file, not a line. */
const ABS_PATH_RE = /^\/[\w@.+-]+(?:\/[\w@.+-]+)*$/
const MarkdownCode = ({
  node: _node,
  className,
  children,
  ...props
}: React.ComponentProps<"code"> & { node?: unknown }) => {
  /* Inline code is bidi-isolated (`dir="auto"` keeps an LTR token LTR inside RTL
     prose — and an RTL word inside an LTR sentence keeps its own marks in
     place) while a fenced block's <pre> stays LTR in `MarkdownPre`. The chip
     is an inline element of the line, so it takes the line's direction, never
     a block of its own. */
  const code = <code dir="auto" className={className} {...props}>{children}</code>
  if (className || typeof children !== "string") return code
  const path = children.replace(/:\d+(?:[-:]\d+)?$/, "")
  return ABS_PATH_RE.test(path) ? <FileLink path={path}>{code}</FileLink> : code
}

/* ── Per-block direction ──
   The wrappers below used to carry `dir="auto"`; direction now comes from
   `rehypeBlockDir` above, which sets an explicit dominant-script `dir` on the
   hast node before these components ever spread their props — so a component
   that restates one would only fight the plugin's reading. Kept as pass-throughs
   so `MARKDOWN_COMPONENTS` still names every block it dresses. */
const AutoP = ({ node: _node, ...props }: React.ComponentProps<"p"> & { node?: unknown }) => <p {...props} />
const AutoHeading = (level: number) => ({ node: _node, ...props }: React.ComponentProps<"h1"> & { node?: unknown }) => {
  const Tag = `h${level}` as "h1"
  return <Tag {...props} />
}
const AutoLi = ({ node: _node, ...props }: React.ComponentProps<"li"> & { node?: unknown }) => <li {...props} />
const AutoBlockquote = ({ node: _node, ...props }: React.ComponentProps<"blockquote"> & { node?: unknown }) => (
  <blockquote {...props} />
)
const AutoCaption = ({ node: _node, ...props }: React.ComponentProps<"figcaption"> & { node?: unknown }) => (
  <figcaption {...props} />
)
const AutoSummary = ({ node: _node, ...props }: React.ComponentProps<"summary"> & { node?: unknown }) => <summary {...props} />
const AutoTh = ({ node: _node, ...props }: React.ComponentProps<"th"> & { node?: unknown }) => <th {...props} />
const AutoTd = ({ node: _node, ...props }: React.ComponentProps<"td"> & { node?: unknown }) => <td {...props} />

/* Exported so the one markdown pass can be reused outside the transcript — the
   changelog dialog renders a release's own markdown, and a table or a link there
   should be the same box and the same target `Prose` gives it. */
export const MARKDOWN_COMPONENTS = {
  p: AutoP,
  h1: AutoHeading(1),
  h2: AutoHeading(2),
  h3: AutoHeading(3),
  h4: AutoHeading(4),
  h5: AutoHeading(5),
  h6: AutoHeading(6),
  li: AutoLi,
  blockquote: AutoBlockquote,
  figcaption: AutoCaption,
  summary: AutoSummary,
  table: ({ node: _node, ...props }: React.ComponentProps<"table"> & { node?: unknown }) => (
    <div className="harness-table">
      <table {...props} />
    </div>
  ),
  th: AutoTh,
  td: AutoTd,
  a: MarkdownLink,
  code: MarkdownCode,
  pre: MarkdownPre,
} as never

/* A user bubble's quotes, pastes and `@path` mentions, as the composer's chips
   (`thread-items/user-chips.tsx`). Constants, for the same processor-identity
   reason as the rehype pair above. */
const REMARK_MENTIONS = [remarkGfm, remarkUserChips] as never
const MENTION_COMPONENTS = {
  ...(MARKDOWN_COMPONENTS as object),
  ...USER_CHIP_COMPONENTS,
} as never

const INLINE_MARKDOWN_COMPONENTS = {
  p: ({ node: _node, ...props }: React.ComponentProps<"span"> & { node?: unknown }) => <span {...props} />,
  a: ({
    node: _node,
    href: _href,
    ...props
  }: React.ComponentProps<"a"> & { node?: unknown }) => (
    <span className="font-medium text-primary underline underline-offset-2" {...props} />
  ),
} as never

const INLINE_MARKDOWN_ELEMENTS = ["p", "strong", "em", "del", "code", "a"]

/* Memoized: a long transcript is a thousand of these, and they are the one
   component that runs a real markdown parse (react-markdown + remark-gfm +
   rehype-highlight) per render. The reducer keeps unchanged items referentially
   stable, so a streaming chunk only changes the tail — memo means the hundreds
   above it stop re-parsing their prose on every token. */
export const Prose = React.memo(function Prose({
  text,
  className,
  stream,
  mentions,
}: {
  text: string;
  className?: string;
  /** Set only on the row currently being written: the reveal to draw its tail
      with (`lib/stream-words`). Absent — and `"none"` — is prose painted whole,
      which is every settled row and every replayed one. The attribute is what
      the CSS matches, so it has to be on the element the spans are inside. */
  stream?: StreamEffect;
  /** Draw quotes, pastes and `@path` mentions as the composer's chips — a
      user bubble's, where the syntax is the person's. */
  mentions?: boolean;
}) {
  /* While the row is being written (`stream` set, `"none"` included) it is
     drawn a block at a time, so a painted word re-parses only the block it
     landed in — see `lib/markdown-blocks`. Each block is a fragment, so its
     elements are still direct children of `.prose` and the typography's
     sibling and first/last-child rules read them as one document. Only the
     tail carries the reveal: it is the only block whose words are new.
     Latched for the instance's life: a row that was ever drawn in blocks stays
     in blocks when it settles, so the settle reconciles in place rather than
     swapping the tree for a single <Markdown> — which rebuilt the whole answer
     and dropped any selection or focus in it. A row mounted settled (a replay)
     never streamed and keeps the one parse. */
  const streamed = React.useRef(false)
  if (stream !== undefined) streamed.current = true
  const streamRehype = useStreamRehype(stream)
  const blocks = streamed.current && !mentions ? splitBlocks(text) : null
  /* A tail shorter than the sweep's ramp folds back into the block before it:
     the ramp is the last `TAIL_WORDS` words of the document, and cutting a new
     paragraph's first word off as the tail snapped the previous one's still-
     fading words to rest all at once. Kept after the settle, so the blocks are
     the same shape either side of it. */
  if (blocks) {
    while (blocks.length > 1 && (blocks[blocks.length - 1].match(/\S+/g)?.length ?? 0) < WRAP_WORDS) {
      const tail = blocks.pop()!
      blocks[blocks.length - 1] += tail
    }
  }
  return (
    <div
      dir={dominantTextDir(text)}
      className={cn("prose prose-sm max-w-none", className)}
      data-stream={stream && stream !== "none" ? stream : undefined}
    >
      {blocks ? (
        blocks.map((block, index) => (
          <MarkdownBlock
            key={index}
            text={block}
            rehype={index === blocks.length - 1 ? streamRehype : REHYPE}
          />
        ))
      ) : (
        <Markdown
          remarkPlugins={mentions ? REMARK_MENTIONS : REMARK}
          rehypePlugins={streamRehype}
          components={mentions ? MENTION_COMPONENTS : MARKDOWN_COMPONENTS}
        >
          {text}
        </Markdown>
      )}
    </div>
  )
})
Prose.displayName = "Prose"

/* One settled block of a streaming answer: the memo is the whole point — a
   block behind the tail is the same string on every word. */
const MarkdownBlock = React.memo(function MarkdownBlock({ text, rehype }: { text: string; rehype: never }) {
  return (
    <Markdown remarkPlugins={REMARK} rehypePlugins={rehype} components={MARKDOWN_COMPONENTS}>
      {text}
    </Markdown>
  )
})

/* ── A markdown file, read as a document ──
   The Preview panel's markdown is the same pass as `Prose`, with two things a
   document has and a chat turn does not: headings carry GitHub's ids
   (`lib/heading-ids`), and a `#slug` link scrolls to its heading inside this
   panel instead of writing a hash to the app's URL — which the dock reads as
   the active tab's route. `harness-doc` widens the heading scale for a whole
   outline (index.css). */
const REHYPE_DOCUMENT = [rehypeHighlight, rehypeBlockDir, rehypeHeadingIds] as never

function decodeHash(hash: string): string {
  try {
    return decodeURIComponent(hash)
  } catch {
    // A malformed escape: match the text as written.
    return hash
  }
}

export const MarkdownDocument = React.memo(function MarkdownDocument({
  text,
  className,
}: {
  text: string
  className?: string
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  const onClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const root = ref.current
    const anchor = (event.target as Element).closest?.("a[href^='#']")
    if (!root || !anchor || !root.contains(anchor)) return
    const hash = decodeHash(anchor.getAttribute("href")!.slice(1))
    if (!hash) return
    // A TOC names the bare slug; a footnote's link already carries the prefix.
    const target =
      root.querySelector(`[id="${CSS.escape(HEADING_ID_PREFIX + hash)}"]`) ??
      root.querySelector(`[id="${CSS.escape(hash)}"]`)
    if (!target) return
    event.preventDefault()
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    target.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" })
  }
  return (
    <div ref={ref} dir={dominantTextDir(text)} onClick={onClick} className={cn("prose prose-sm harness-doc max-w-none", className)}>
      <Markdown remarkPlugins={REMARK} rehypePlugins={REHYPE_DOCUMENT} components={MARKDOWN_COMPONENTS}>
        {text}
      </Markdown>
    </div>
  )
})
MarkdownDocument.displayName = "MarkdownDocument"

/**
 * Inline markdown for a string drawn inside somebody else's type scale.
 *
 * `Prose` is a document: block elements, its own margins, `.prose` everywhere.
 * This is one line of it — a table cell, a list item, a row's body — so block
 * syntax is unwrapped (`allowedElements`), the `.prose` class is the caller's
 * to add or not, and `components` is how a surface supplies its own link: the
 * generated views pass an anchor that opens an address the reader can see and
 * never resolves a page title over the network (which `MarkdownLink` does).
 *
 * Same processor as prose on purpose: one way a `**bold**` is read, whether it
 * is in an answer or in a cell of the table beside it.
 */
export const InlineMarkdown = React.memo(function InlineMarkdown({
  text,
  components,
}: {
  text: string;
  components?: Components
}) {
  const set = React.useMemo(
    () => ({ ...(INLINE_MARKDOWN_COMPONENTS as object), ...(components as object) }) as never,
    [components]
  )
  return (
    <span dir={dominantTextDir(text)} className="unicode-bidi-isolate">
      <Markdown
        remarkPlugins={REMARK}
        rehypePlugins={REHYPE}
        components={set}
        allowedElements={INLINE_MARKDOWN_ELEMENTS}
        unwrapDisallowed
      >
        {text}
      </Markdown>
    </span>
  )
})
InlineMarkdown.displayName = "InlineMarkdown"

/** Markdown for a single-line step preview. Block syntax is unwrapped so the
    row keeps its compact geometry while inline emphasis, code and links render
    the same way they do in the expanded detail. */
export const ProsePreview = React.memo(function ProsePreview({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  return (
    <span dir={dominantTextDir(text)} className={cn("prose prose-sm max-w-none", className)}>
      <InlineMarkdown text={text} />
    </span>
  )
})
ProsePreview.displayName = "ProsePreview"
