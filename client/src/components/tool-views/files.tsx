/* ── The filesystem and command views ──
   What the agent did to the machine in front of it: a shell run (through the
   ordinary channel or through Codex's terminal one), a file read, a search,
   a write. See `./index.tsx` for the rule these all obey — nothing here
   matches on a vendor tool name. */
import * as React from "react"
import { Badge } from "@/components/ui/badge"
import { CopyButton } from "@/components/ui/copy-button"
import { DiffView } from "@/components/ui/diff-view"
import { ToolCallSkeleton } from "@/components/ui/skeletons"
import { ShellOutput } from "@/components/shell-output"
import {
  CHIP,
  CodeBlock,
  DetailSection,
  Highlighted,
  LABEL,
  PANE,
  PANE_MAX_H,
  SHELL_COMMAND,
  SHELL_FOOTER,
  ShellWaiting,
  ShellPane,
  ShellScript,
  ShowAll,
  SmartBlock,
  ToolContentBlocks,
  useShowAll,
} from "@/components/tool-parts"
import { Panel, PanelContent, PanelTrigger } from "@/components/ui/panel"
import { SquareCodeIcon } from "lucide-react"
import {
  extractCodeRun,
  extractEdits,
  searchFlags,
  shortPath,
  toolLanguage,
  toolOutputText,
  toolPrimaryText,
  toolLeafName,
  toolTarget,
  type CodeRun,
} from "@/lib/tools"
import type { ToolItem } from "@/lib/store"
import { cn } from "@/lib/utils"
import { useLayoutOptionsContext } from "@/lib/layout-options"

/**
 * A shell run: the command on a `$` line, its stream underneath behind a
 * hairline. One pane, so the command and what it printed read as one event —
 * which is what a shell run is.
 */
export function RunDetail({ item, active }: { item: ToolItem; active: boolean }) {
  /* The pane itself is shared with the reader's own `!` command — see
     `ShellPane` in tool-parts, which is what makes the two read as one act. */
  return (
    <ShellPane
      command={toolPrimaryText(item) ?? toolTarget(item)}
      output={toolOutputText(item, 200_000).text}
      failed={item.status === "failed"}
      running={active}
    />
  )
}

/**
 * The tools a `repl` script called, as a strip under its row — drawn whether
 * the row is open or not, because which tools a script reached for is the one
 * thing about it worth seeing without opening it. The calls themselves are the
 * steps after it on the script's group (`ScriptGroup`); this is the count.
 */
export function CodeRunTools({ item }: { item: ToolItem }) {
  const calls = extractCodeRun(item)?.calls ?? []
  if (calls.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1 pt-1" aria-label="Tools the script called">
      {calls.map((call) => (
        /* The app's own chip (`CHIP`), the shape every file and path in a
           step's line wears — a bold pill here read as a second kind of thing. */
        <span key={call.name} className={cn(CHIP, "text-foreground/80")} title={call.name}>
          {toolLeafName(call.name)}
          <span className="tabular-nums text-muted-foreground">×{call.count}</span>
        </span>
      ))}
    </div>
  )
}

/**
 * A script that made tool calls (`repl`). The calls themselves are drawn
 * after it on the script's group (`ScriptGroup`), so this holds what only it knows: the code,
 * highlighted, and what the script handed back — its value, its console, or
 * why it stopped.
 */
export function CodeRunDetail({ item }: { item: ToolItem }) {
  const run = extractCodeRun(item)
  if (!run) return null
  return <CodeRunBody run={run} />
}

/** The script's own body: the code and what it handed back. Shared by the
    step's detail (`CodeRunDetail`) and the group header's popover
    (`CodeRunScript`), so the two cannot drift apart. */
function CodeRunBody({ run }: { run: CodeRun }) {
  return (
    <div className="min-w-0 space-y-2">
      <DetailSection label="Script">
        <CodeBlock language={run.language}>{run.code}</CodeBlock>
      </DetailSection>
      {run.error !== null && (
        <DetailSection label={run.stopped ? "Stopped" : "Threw"}>
          <CodeBlock tone="error">{run.error}</CodeBlock>
        </DetailSection>
      )}
      {run.result !== null && run.result.trim() && (
        <DetailSection label="Returned">
          <SmartBlock text={run.result} />
        </DetailSection>
      )}
      {run.logs.length > 0 && (
        <DetailSection label="Console">
          <CodeBlock>{run.logs.join("\n")}</CodeBlock>
        </DetailSection>
      )}
    </div>
  )
}

/**
 * The script behind a `repl` group, as a button on the group's header that
 * opens the code (and what it returned) in a popover.
 *
 * It used to be the group's first row — a collapsed step titled "Script" whose
 * body was the whole program — which repeated the header's own name and made a
 * run of calls read as one unrelated step followed by its work. The code is
 * something a reader opens to check what the script did, not a step the group
 * took, so it sits beside the header's readings instead: the "N calls from
 * code" chip is the button, so the group's line gains no second meta slot and
 * the chip that says the work came from a script is the one that shows it.
 */
export function CodeRunScript({
  item,
  count = 0,
  className,
}: {
  item: ToolItem;
  /** The calls listed under the group — what the chip counts, matching the rows
      a reader can open. */
  count?: number;
  className?: string;
}) {
  const run = extractCodeRun(item)
  if (!run) return null
  const calls = count > 0 ? count : null
  const label = calls === null ? "View script" : `View script: ${calls} ${calls === 1 ? "call" : "calls"} from code`
  return (
    <Panel>
      <PanelTrigger
        render={
          <button
            type="button"
            aria-label={label}
            title={label}
            className={cn(
              "inline-flex h-5 shrink-0 items-center gap-1 rounded-md bg-primary/10 px-1 font-sans text-xs leading-4 font-medium tabular-nums text-primary outline-none transition-colors duration-150 hover:bg-primary/20 focus-visible:ring-[3px] focus-visible:ring-ring/50",
              className
            )}
          >
            <SquareCodeIcon aria-hidden className="size-3 shrink-0" />
            {calls !== null && (
              <>
                {calls}
                <span className="sr-only @panel-sm:not-sr-only">{calls === 1 ? "call" : "calls"} from code</span>
              </>
            )}
            {calls === null && <span className="sr-only @panel-sm:not-sr-only">Script</span>}
          </button>
        }
      />
      <PanelContent
        layout="card"
        align="start"
        className="w-[min(34rem,calc(var(--float-w)-2rem))] gap-2"
      >
        <p className="min-w-0 text-sm font-medium">Script</p>
        <div className="min-w-0 max-h-[min(20rem,var(--available-height))] overflow-auto overscroll-contain">
          <CodeRunBody run={run} />
        </div>
      </PanelContent>
    </Panel>
  )
}

/**
 * A file read: numbered lines, starting at the requested offset so the numbers
 * match the editor. Reading a file is the one case where "which line" is the
 * whole point, and a flat pre throws that away.
 */
export function ReadDetail({ item }: { item: ToolItem }) {
  const input =
    item.rawInput && typeof item.rawInput === "object" && !Array.isArray(item.rawInput)
      ? (item.rawInput as Record<string, unknown>)
      : null
  const first = typeof input?.offset === "number" ? input.offset : 1
  const [body, over, showAll] = useShowAll(toolOutputText(item, 200_000).text)
  if (!body.trim()) return null

  const lines = body.split("\n")
  // Agents often return content already prefixed with `NNN\t`; don't number twice.
  const preNumbered = lines.length > 1 && /^\s*\d+\t/.test(lines[0])

  const language = toolLanguage(item)

  return (
    <div className={PANE}>
      {/* The gutter is a sibling column, not a prefix on each line: that keeps
          the code a single fence the highlighter can colour, and `whitespace-pre`
          on both halves means one screen line per source line, so the numbers
          stay aligned. */}
      <div className="flex max-h-80 overflow-auto">
        {!preNumbered && (
          <pre
            aria-hidden
            className="shrink-0 py-2 pe-3 ps-3 text-end font-mono text-xs leading-5 tabular-nums whitespace-pre text-muted-foreground select-none"
          >
            {lines.map((_, index) => first + index).join("\n")}
          </pre>
        )}
        <div className="min-w-max flex-1 py-2 pe-3">
          <Highlighted
            code={body}
            language={language}
            className="[&_pre]:whitespace-pre [&_pre]:leading-5 [&_pre]:text-xs"
          />
        </div>
      </div>
      {over && <ShowAll onClick={showAll} />}
    </div>
  )
}

/** Highlight every occurrence of the search pattern inside one result line. */
function MarkedLine({ text, pattern }: { text: string; pattern: string | null }) {
  if (!pattern) return <>{text}</>
  // The pattern is a regex the agent wrote; compiling it is the point, but a
  // bad one must not take the transcript down with it.
  let re: RegExp
  try {
    re = new RegExp(`(${pattern})`, "gi")
  } catch {
    return <>{text}</>
  }
  return (
    <>
      {text.split(re).map((part, index) =>
        index % 2 === 1 ? (
          <mark key={index} className="bg-accent text-accent-foreground">
            {part}
          </mark>
        ) : (
          <React.Fragment key={index}>{part}</React.Fragment>
        )
      )}
    </>
  )
}

const MAX_MATCHES = 200

/**
 * Search hits as located matches, not a wall of text. `path:line:match` is
 * split so the paths form a scannable column and the matched text reads as
 * content — the shape ripgrep output actually has.
 */
export function SearchDetail({ item }: { item: ToolItem }) {
  const input =
    item.rawInput && typeof item.rawInput === "object" && !Array.isArray(item.rawInput)
      ? (item.rawInput as Record<string, unknown>)
      : null
  const pick = (key: string) => (typeof input?.[key] === "string" ? (input[key] as string) : null)
  const pattern = pick("pattern") ?? pick("query")
  const scope = pick("path") ?? pick("glob")
  const lines = toolOutputText(item, 60_000)
    .text.split("\n")
    .filter((line) => line.trim().length > 0)
  const shown = lines.slice(0, MAX_MATCHES)
  /* Claude Code's Grep carries its flags as separate input keys — `-i`, the
     context window, an output mode, a head limit. A header that showed only
     the pattern and the path claimed a case-insensitive search with two lines
     of context either side was a plain one. */
  const flags = searchFlags(item)

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        {pattern && <code className="font-mono text-foreground">{pattern}</code>}
        {scope && (
          <span className="font-mono text-muted-foreground">in {shortPath(scope, 44)}</span>
        )}
        <span className="text-muted-foreground">
          {lines.length} {lines.length === 1 ? "match" : "matches"}
        </span>
        {flags.map((flag) => (
          <Badge key={flag} variant="outline" className="font-mono">
            {flag}
          </Badge>
        ))}
      </div>
      {shown.length > 0 && (
        <div className={cn(PANE, "max-h-80 overflow-auto")}>
          <ul className="divide-y font-mono text-xs">
            {shown.map((line, index) => {
              const match = /^(.*?):(\d+):(.*)$/.exec(line)
              return (
                <li key={index} className="flex gap-2 px-3 py-1">
                  {match ? (
                    <>
                      <span className="shrink-0 text-muted-foreground">
                        {shortPath(match[1], 42)}
                        <span className="text-muted-foreground">:{match[2]}</span>
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        <MarkedLine text={match[3].trim()} pattern={pattern} />
                      </span>
                    </>
                  ) : (
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{line}</span>
                  )}
                </li>
              )
            })}
          </ul>
          {lines.length > shown.length && (
            <div className="px-3 py-1 text-xs text-muted-foreground">
              …and {lines.length - shown.length} more
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ─── Terminal ────────────────────────────────────────────────────────────────

/**
 * A command whose output arrived through the terminal channel.
 *
 * Codex announces every shell run as `content: [{type: "terminal"}]` and then
 * streams the bytes on later updates' `_meta`, regardless of what the client
 * claimed it could take. The content block is a *handle*, so drawing it as
 * content printed the literal string `[terminal]` and nothing else for the
 * whole run; the bytes are reassembled in `lib/tools` and land on the item.
 *
 * Same pane as an ordinary run — a shell run should not look like two
 * different things depending on which agent spawned it — plus the exit code,
 * which is the one thing this channel knows that the other does not.
 */
export function TerminalDetail({ item, active }: { item: ToolItem; active: boolean }) {
  const command = toolPrimaryText(item) ?? toolTarget(item)
  const exitCode = item.terminal?.exitCode
  const failed = item.status === "failed" || (typeof exitCode === "number" && exitCode !== 0)
  const whole = toolOutputText(item, 200_000).text
  const [out, over, showAll] = useShowAll(whole)
  const exited =
    typeof exitCode === "number" && exitCode !== 0
      ? `exited ${exitCode}${item.terminal?.signal ? ` (${item.terminal.signal})` : ""}`
      : null
  /* What someone actually pastes into an issue is the command AND what it
     said, so the copy carries both — and `whole`, not `out`, so a run cut off
     by the Show-all cap still copies every byte that arrived. */
  const transcript = [command && `$ ${command}`, whole.trim() || null, exited]
    .filter(Boolean)
    .join("\n")

  return (
    <div className={cn(PANE, failed && "bg-destructive/10")}>
      <div className={SHELL_COMMAND}>
        <span aria-hidden className="shrink-0 leading-relaxed select-none text-muted-foreground">
          $
        </span>
        <ShellScript command={command} className="min-w-0 flex-1" />
      </div>
      {out.trim() && (
        <ShellOutput
          output={out}
          whole={whole}
          failed={failed}
          scrollClassName={PANE_MAX_H}
          footer={over ? <ShowAll onClick={showAll} /> : null}
        />
      )}
      {!out.trim() && active && <ShellWaiting />}
      {/* A footer only a failure earns. "exited 0" is what every command that
          worked would say, which is nothing worth the row — but a run that
          died is a row worth having, because it is what carries the copy of
          the command and its output out of here. */}
      {failed && (
        <div className={cn(SHELL_FOOTER, "text-destructive")}>
          <span className="min-w-0 flex-1 truncate">{exited ?? "failed"}</span>
          <CopyButton
            text={transcript}
            size="icon-xs"
            className="shrink-0 text-destructive hover:bg-destructive/20 hover:text-destructive"
          />
        </div>
      )}
    </div>
  )
}

// ─── Edits ───────────────────────────────────────────────────────────────────

/**
 * A write, as its diff — every hunk of it.
 *
 * The single-hunk case was already drawn; this adds the two that were not. A
 * `MultiEdit` keeps its hunks one level down in an array, so the old
 * single-pair reader found nothing and the call fell through to a JSON dump of
 * the very thing a diff view exists to show. A `Write` has no "before" at all,
 * which read the same way — so a new file rendered as its own source quoted
 * inside JSON.
 */
export function EditDetail({ item, active }: { item: ToolItem; active: boolean }) {
  const view = useLayoutOptionsContext()
  const failed = item.status === "failed"
  /* The diff blocks win over the input's pair (they are the final change, and
     under AIR the input carries no text at all); extractEdits reads them
     when the input has none, so one list covers both. A runtime sends one
     block per hunk, so hunks are numbered per path. */
  const hasDiffs = item.content.some((block) => block.type === "diff")
  const edits = hasDiffs
    ? extractEdits({ ...item, rawInput: undefined })
    : extractEdits(item)
  const others = hasDiffs ? item.content.filter((block) => block.type !== "diff") : []
  const perPath = new Map<string | undefined, number>()
  for (const edit of edits) perPath.set(edit.path, (perPath.get(edit.path) ?? 0) + 1)
  const seen = new Map<string | undefined, number>()

  return (
    /* The step's detail is bare (`detailBare`, `tool-views/index.tsx`): a
       diff is a box of its own and runs the card's width edge to edge. Every
       other piece here is plain text or a heading, so each takes the wrapper's
       old `--step-pad` inset itself. */
    <div className="space-y-2">
      {others.length > 0 && (
        <div className="px-(--step-pad)">
          <ToolContentBlocks item={{ ...item, content: others }} />
        </div>
      )}
      {edits.map((edit, index) => {
        const total = perPath.get(edit.path) ?? 1
        const nth = (seen.get(edit.path) ?? 0) + 1
        seen.set(edit.path, nth)
        return (
        <div key={index} className="space-y-1">
          {/* Numbered only when a path has more than one: a lone "hunk 1 of 1"
              is a label for a fact the reader can already see. */}
          {total > 1 && (
            <div className={cn(LABEL, "px-(--step-pad)")}>
              hunk {nth} of {total}
            </div>
          )}
          <DiffView
            oldText={edit.oldText}
            newText={edit.newText}
            path={edit.path ? shortPath(edit.path, 80) : undefined}
            split={view.splitDiffs}
          />
        </div>
        )
      })}
      {failed && (
        <div className="px-(--step-pad)">
          <SmartBlock text={toolOutputText(item).text} tone="error" />
        </div>
      )}
      {edits.length === 0 && active && <ToolCallSkeleton className="px-(--step-pad) py-1" />}
    </div>
  )
}
