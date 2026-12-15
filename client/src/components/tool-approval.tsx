/* ── Permission, in the transcript ──
   The one thing the turn is waiting on is drawn where the turn is: at the tail
   of the transcript, beside `InlineElicitation`, on the shared card in
   `agent-request.tsx`. The two are the same event to a reader — the agent has
   stopped and you are what it is waiting for — and they should not be two
   objects in two places on screen.

   It lived on the composer shelf for a while, as a one-line row with its
   evidence folded away, and the shelf is the wrong home for it: the shelf is
   for *state* you consult while typing (the queue, the todos, what is running),
   and it is capped and scrolled as such. A question is not state. It is the end
   of the transcript — the last thing that happened — and the evidence for it (a
   diff, a plan, the arguments) is what you have to read before answering, so it
   wants the flow's full width and the room to be read in place, not a fraction
   of a shelf above the box you type into.

   The card keeps a fold for its evidence, because "what is being approved" runs
   from a two-line command to a forty-step plan; what changes with it is the
   default. A plan opens (see `PlanApproval` below) and everything else stays
   folded behind a row that already names the act in full. */
import * as React from "react"
import type * as acp from "@daedalus/acp"
import {
  CheckIcon,
  ChevronRightIcon,
  ClipboardListIcon,
  ListChecksIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Shortcut } from "@/components/shortcut"
import {
  AgentRequestActions,
  AgentRequestBody,
  AgentRequestCard,
  AgentRequestHeader,
  AgentRequestWell,
} from "./agent-request"
import {
  CHIP,
  DISCLOSURE,
  FileBadge,
  JSON_INPUT_PREVIEW,
  JsonView,
  LABEL,
  PlanFullscreen,
  ShellPane,
} from "./tool-parts"
import { Prose } from "@/components/prose"
import { KIND_ICONS, KIND_LABELS, ToolCallContent } from "@/components/tool-parts"
import type { PendingPermission, ToolItem } from "@/lib/store"
import { isTypingTarget } from "@/lib/shortcuts"
import { formatDuration } from "@/lib/tokens"
import {
  extractMcpCall,
  extractPlanProposalFromPermission,
  permissionToolCall,
  toolDescription,
  toolHeading,
  toolPrimaryText,
} from "@/lib/tools"
import { cn } from "@/lib/utils"

/**
 * The option the row gives the primary button to — and, because it is exported,
 * the one Enter answers with from the transcript (see ThreadView's hotkeys).
 * One definition, so the keyboard and the row can never disagree about which
 * "yes" is the default.
 *
 * Emphasise the narrow yes over the standing one: an agent that lists
 * allow_always first shouldn't get the primary button for it by accident.
 */
export function primaryPermissionOption(
  options: acp.RequestPermissionRequest["options"]
): string | undefined {
  return (
    options.find((o) => o.kind === "allow_once")?.optionId ??
    options.find((o) => o.kind.startsWith("allow"))?.optionId
  )
}

function prettyJson(value: unknown): string | null {
  if (value === undefined || value === null) return null
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function CodeBlock({ value }: { value: string }) {
  return (
    <pre className="max-h-56 overflow-auto font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
      {value}
    </pre>
  )
}

/** The shell command a call's arguments carry, when they carry one. */
function commandOf(rawInput: unknown): string | null {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return null
  const command = (rawInput as Record<string, unknown>).command
  return typeof command === "string" && command.trim() ? command : null
}

/* Keys the command card already says elsewhere: the command is the pane, and
   the description is the heading (Details repeats it when it is not). */
const SAID_ELSEWHERE = new Set(["command", "description"])
const MS_KEY = /(?:_ms|Ms)$/

/**
 * The rest of a command's arguments as short facts: `timeout_ms: 10000` reads
 * "timeout 10s", a `true` flag reads as its own name, a `false` one is not
 * said. Read off the shape of the key, never a list of one tool's fields, so
 * any runtime's shell call gets the same row.
 */
function argumentFacts(input: Record<string, unknown>): { label: string; value?: string }[] {
  return Object.entries(input).flatMap(([key, value]) => {
    if (SAID_ELSEWHERE.has(key) || value === null || value === undefined || value === false) return []
    const label = key
      .replace(MS_KEY, "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[_-]+/g, " ")
      .toLowerCase()
    if (value === true) return [{ label }]
    if (typeof value === "number" && MS_KEY.test(key)) {
      return [{ label, value: value <= 0 ? "0s" : formatDuration(value) }]
    }
    if (typeof value === "string" || typeof value === "number") return [{ label, value: String(value) }]
    return [{ label, value: JSON.stringify(value) }]
  })
}

/**
 * What a call with no content of its own is asking to do. A shell command is
 * drawn as the command it is — the `$` pane every shell run in the app uses,
 * with its other arguments as chips under it — rather than as an escaped
 * string inside a JSON tree. Anything else is JSON in every spelling, and the
 * tree reads it as the shape it is.
 */
function CallArguments({ input, text }: { input: unknown; text: string }) {
  const command = commandOf(input)
  if (!command) return <JsonView value={input} text={text} preview={JSON_INPUT_PREVIEW} />
  const facts = argumentFacts(input as Record<string, unknown>)
  return (
    <div className="space-y-2">
      <ShellPane command={command} output="" />
      {facts.length > 0 && (
        <ul className="flex flex-wrap gap-1" aria-label="Arguments">
          {facts.map((fact) => (
            <li
              key={fact.label}
              title={fact.value ? `${fact.label}: ${fact.value}` : fact.label}
              className={cn(CHIP, "max-w-full px-1.5 text-muted-foreground")}
            >
              <span className="shrink-0">{fact.label}</span>
              {fact.value && <span className="min-w-0 truncate text-foreground">{fact.value}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** The files and lines a call acts on, as chips under its evidence. */
function LocationChips({ locations }: { locations: acp.ToolCallLocation[] }) {
  return (
    <ul className="flex flex-wrap gap-1">
      {locations.map((location, index) => (
        <li
          key={`${location.path}-${index}`}
          title={location.path}
          className={cn(CHIP, "block max-w-full truncate text-muted-foreground")}
        >
          {location.path}
          {location.line != null && <span className="pl-1 text-muted-foreground">:{location.line}</span>}
        </li>
      ))}
    </ul>
  )
}

function MetaRow({
  label,
  value,
  mono = true,
}: {
  label: string
  value: string
  mono?: boolean
}) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn("min-w-0 break-words", mono ? "font-mono break-all" : "whitespace-pre-wrap")}>
        {value}
      </dd>
    </>
  )
}

/**
 * How many steps a markdown plan proposes: its top-level list items, ordered or
 * bulleted, with fenced code skipped (a shell snippet is full of `- ` lines that
 * are not steps). Indented items are a step's own detail, not steps of their
 * own, so the count is of `^ {0,3}`.
 *
 * It is a *reading* of prose and it can be wrong, which is why it is only ever
 * shown as a count beside a plan that is on screen in full — never as a
 * substitute for it, and never at all when it reads zero.
 */
function countPlanSteps(markdown: string): number {
  let steps = 0
  let fenced = false
  for (const line of markdown.split("\n")) {
    if (/^\s{0,3}(?:```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    if (/^ {0,3}(?:[-*+]|\d+[.)])\s+\S/.test(line)) steps++
  }
  return steps
}

/** The plan's own title, when it wrote one: the first ATX heading. The agent's
    tool title is "Implement this plan?" — a question, not a name — so the plan's
    own first line says more about *which* plan this is. */
function planTitle(markdown: string): string | null {
  const heading = markdown.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/m)
  return heading?.[1]?.trim() || null
}

/**
 * The answers, on the card's own action bar. Shared by both shapes below: the
 * buttons that unblock the agent must look and behave the same whether the
 * thing being approved is a plan or an `rm -rf`, and the digits `ThreadView`
 * binds are counted off this same order.
 *
 * Allows where the eye lands, rejects carried to the far edge by the first
 * reject's auto margin — the destructive choice is never adjacent to the
 * tempting one. The bar sits OUTSIDE the evidence fold, so the buttons are
 * always reachable while the evidence above them is what a reader is looking
 * at.
 */
function PermissionOptions({
  request,
  resolve,
  optionsRef,
  className,
}: {
  request: PendingPermission["request"]
  resolve: PendingPermission["resolve"]
  optionsRef?: React.RefObject<HTMLDivElement | null>
  className?: string
}) {
  const primaryId = primaryPermissionOption(request.options)
  const rejectStart = request.options.findIndex((o) => o.kind.startsWith("reject"))
  return (
    <AgentRequestActions ref={optionsRef} className={className}>
      {request.options.map((option, index) => {
        const primary = option.optionId === primaryId
        const rejecting = option.kind.startsWith("reject")
        const allowing = option.kind.startsWith("allow")
        const OptionIcon = rejecting ? XIcon : allowing ? CheckIcon : null
        return (
          <Button
            key={option.optionId}
            size="sm"
            data-primary-option={primary ? "" : undefined}
            variant={
              primary ? "default" : rejecting ? "destructive" : allowing ? "secondary" : "outline"
            }
            className={index === rejectStart ? "ms-auto" : undefined}
            onClick={() => resolve({ outcome: { outcome: "selected", optionId: option.optionId } })}
          >
            {OptionIcon && <OptionIcon aria-hidden />}
            {option.name}
            {/* The keys ThreadView binds while a permission is open: the
                option's own digit, and Enter for the primary. Shown on the
                button they answer — a shortcut nobody can see is a shortcut
                nobody uses — and hidden on touch, where there is no keyboard
                to hint at. */}
            {(index < 9 || primary) && (
              <Shortcut
                className="hidden sm:inline-flex"
                keys={[...(index < 9 ? [String(index + 1)] : []), ...(primary ? ["↵"] : [])]}
                keyClassName="bg-transparent"
              />
            )}
          </Button>
        )
      })}
    </AgentRequestActions>
  )
}

/** The fold every approval's evidence lives behind. A trigger row that reads
    like the transcript's own step rows, and a body that opens downward inside
    the card — never a second card. */
function EvidenceFold({
  open,
  onOpenChange,
  label,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  label: string
  children: React.ReactNode
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className={DISCLOSURE}
          />
        }
      >
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform duration-200", open && "rotate-90")}
        />
        {label}
      </CollapsibleTrigger>
      <CollapsibleContent className="harness-collapse">
        <div className="mt-2 space-y-3">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

/**
 * ── Plan approval ──
 * A plan is not a tool call with a payload attached; it is a document you are
 * being asked to agree to, and the two want opposite defaults. Every other
 * approval names a small, legible act ("Read package.json", "Bash: git status")
 * that the card's header states in full, so its evidence is folded away and the
 * answer is one keystroke. A plan states nothing in one line — the whole of it
 * *is* the question — so folding it put the user one chevron away from
 * approving a document they had not read.
 *
 * So this shape leads with the plan, in prose, the moment the question arrives,
 * and the fold is there to put it *away* once read. The header carries what a
 * plan has instead of a target — its own title and how many steps it proposes.
 * In the transcript the plan can simply be as long as it is; only past half the
 * panel does it scroll inside its own band, so the answers below it are never
 * pushed off the screen the card arrived on.
 */
function PlanApproval({
  permission,
  plan,
  open,
  setOpen,
  optionsRef,
}: {
  permission: PendingPermission
  plan: string
  open: boolean
  setOpen: (open: boolean) => void
  optionsRef: React.RefObject<HTMLDivElement | null>
}) {
  const { request, resolve } = permission
  const title = planTitle(plan) ?? request.toolCall.title ?? "Implement this plan?"
  const steps = countPlanSteps(plan)
  return (
    <AgentRequestCard aria-live="assertive" aria-label={`Plan ready for review: ${title}`}>
      <AgentRequestHeader
        icon={ClipboardListIcon}
        label="Plan ready for review"
        aside={
          steps > 0 && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {steps} {steps === 1 ? "step" : "steps"}
            </span>
          )
        }
      >
        {title}
      </AgentRequestHeader>
      <AgentRequestBody>
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleContent className="harness-collapse">
            <AgentRequestWell className="max-h-[calc(var(--panel-h,100svh)*0.5)] overflow-auto overscroll-contain">
              <Prose text={plan} />
            </AgentRequestWell>
          </CollapsibleContent>
          {/* Under the plan, not above it: while it is open this is the way out
              of a long read, and that belongs at the end of what it closes.
              Beside it, the way *in* to a longer one — the band above stops at
              half the panel, and a plan can be longer than that is worth
              scrolling through in a column. */}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <CollapsibleTrigger
              render={
                <button
                  type="button"
                  className={DISCLOSURE}
                />
              }
            >
              <ChevronRightIcon
                aria-hidden
                className={cn("size-3 shrink-0 transition-transform duration-200", open && "rotate-90")}
              />
              {open ? "Hide the plan" : "Show the plan"}
            </CollapsibleTrigger>
            <PlanFullscreen plan={plan} title={title} />
          </div>
        </Collapsible>
      </AgentRequestBody>
      <PermissionOptions request={request} resolve={resolve} optionsRef={optionsRef} />
    </AgentRequestCard>
  )
}

/**
 * What a request says about itself, read once for every card that draws one —
 * the full card and a row of the grouped one — so the two cannot name the same
 * call differently.
 */
function readRequest(call: acp.ToolCallUpdate) {
  const kind = call.kind ?? "other"
  const KindIcon = KIND_ICONS[kind] ?? WrenchIcon
  /* The header has one line to spend, so it prints whichever of these says the
     most — which means the other one is on screen nowhere. Keep both and let
     Details carry the one the heading did not. */
  const description = toolDescription({
    meta: call._meta,
    rawInput: call.rawInput,
    title: call.title,
  })
  /* The file badge rides on the heading row the same way it does on a step row:
     `toolHeading` names the file and strips it out of the prose, so the card
     says "Read" + a `package.json` chip rather than an elided path. */
  const h = toolHeading({
    title: call.title,
    rawInput: call.rawInput,
    meta: call._meta ?? undefined,
    toolKind: call.kind ?? undefined,
    locations: call.locations ?? [],
  })
  /* An MCP call's `name` is `mcp__Clickup__create_task` and its title is
     either the agent's prose or that name again, so the card says what the row
     says — which integration, which tool — captioned with what it acts on.
     Every other call keeps the description-or-name it always had. */
  const mcp = extractMcpCall({
    title: call.title ?? "",
    meta: call._meta ?? undefined,
    rawInput: call.rawInput,
  })
  const heading = mcp ? h.title : (description ?? call.name ?? call.toolCallId)
  const caption = mcp ? h.detail : undefined
  return { kind, KindIcon, description, h, heading, caption }
}

/**
 * The transcript's permission card: what stopped the turn, what is being asked
 * for, the evidence, the answers. Rendered at the tail of the flow while
 * `thread.permissions` is set, and gone the moment it is answered — by this
 * device or another.
 */
export function InlineApproval({
  permission,
  item,
  autofocus = true,
}: {
  permission: PendingPermission | null
  /** The transcript's own row for the call being asked about. An AIR agent
      sends the request with little more than an id and a title — the diff an
      Edit/Write is asking to apply is on the row — so the card reads the two
      together (`permissionToolCall`), the request winning where it speaks. */
  item?: ToolItem
  /** Whether this card may take focus. A stack of parked asks renders one card
      per request and the hotkeys answer the oldest, so only the head of the
      stack focuses — and when an earlier card is answered, the next one's
      `autofocus` flips true and the effect hands focus to it. */
  autofocus?: boolean
}) {
  /* Codex asks "Implement this plan?" as a `switch_mode` permission whose
     `rawInput.plan` is the whole markdown proposal, and Claude Code asks the
     same thing as `ExitPlanMode`. Read before the hooks below, because the
     fold's initial state differs for it. */
  const plan = permission
    ? extractPlanProposalFromPermission(permissionToolCall(permission.request.toolCall, item))
    : null
  const isPlan = plan !== null
  const [open, setOpen] = React.useState(false)
  /* When a new request arrives — keyed on its id, so a second ask refocuses —
     move focus to the primary option so Enter/Space answer it without a pointer
     trip, unless the user is mid-keystroke in an input, where stealing focus
     would eat what they were typing. `isTypingTarget` is the same guard the
     digit shortcuts use. The buttons render in the same commit as the request,
     so the post-render effect finds them.
     The same effect sets the fold, because this component outlives one request:
     a plan arrives open and everything else arrives folded, and neither may
     inherit what the user did to the request before it. */
  const optionsRef = React.useRef<HTMLDivElement>(null)
  const requestId = permission?.requestId
  React.useEffect(() => {
    if (!requestId) return
    setOpen(isPlan)
    if (!autofocus) return
    if (isTypingTarget(document.activeElement)) return
    const target =
      optionsRef.current?.querySelector<HTMLButtonElement>("[data-primary-option]") ??
      optionsRef.current?.querySelector<HTMLButtonElement>("button")
    target?.focus()
    // `isPlan` is a property of this request, so it cannot change under a
    // stable id — it is read, not depended on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestId, autofocus])
  if (!permission) return null
  if (plan !== null) {
    return (
      <PlanApproval
        permission={permission}
        plan={plan}
        open={open}
        setOpen={setOpen}
        optionsRef={optionsRef}
      />
    )
  }
  const { request, resolve } = permission
  const call = permissionToolCall(request.toolCall, item)
  const kind = call.kind ?? "other"
  const KindIcon = KIND_ICONS[kind] ?? WrenchIcon
  const input = prettyJson(call.rawInput)
  const output = prettyJson(call.rawOutput)
  const locations = call.locations ?? []
  const content = call.content ?? []
  /* The header has one line to spend, so it prints whichever of these says the
     most — which means the other one is on screen nowhere. Keep both and let
     Details carry the one the heading did not. */
  const description = toolDescription({
    meta: call._meta,
    rawInput: call.rawInput,
    title: call.title,
  })
  /* The file badge rides on the heading row the same way it does on a step row:
     `toolHeading` names the file and strips it out of the prose, so the card
     says "Read" + a `package.json` chip rather than an elided path. */
  const h = toolHeading({
    title: call.title,
    rawInput: call.rawInput,
    meta: call._meta ?? undefined,
    toolKind: call.kind ?? undefined,
    locations: call.locations ?? [],
  })
  /* An MCP call's `name` is `mcp__Clickup__create_task` and its title is
     either the agent's prose or that name again, so the card says what the row
     says — which integration, which tool — captioned with what it acts on.
     Every other call keeps the description-or-name it always had. */
  const mcp = extractMcpCall({
    title: call.title ?? "",
    meta: call._meta ?? undefined,
    rawInput: call.rawInput,
  })
  const heading = mcp ? h.title : (description ?? call.name ?? call.toolCallId)
  const caption = mcp ? h.detail : undefined

  return (
    /* A live region: the card appears mid-turn with no focus change of its own,
       so without the announcement a screen reader never hears that the agent
       stopped to ask. Assertive because the turn is blocked on the answer. */
    <AgentRequestCard aria-live="assertive" aria-label={`Permission needed: ${heading}`}>
      <AgentRequestHeader
        icon={KindIcon}
        label="Permission needed"
        aside={
          kind !== "other" && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {KIND_LABELS[kind]}
            </span>
          )
        }
      >
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 break-words">{heading}</span>
          {caption && (
            <span className="min-w-0 break-words text-muted-foreground">{caption}</span>
          )}
          {h.file && <FileBadge file={h.file} filePath={h.filePath} />}
        </span>
      </AgentRequestHeader>
      <AgentRequestBody>
        {/* What's actually being approved: the diff or output if the agent sent
            one, otherwise the arguments — never nothing. It is the point of the
            card, so unlike the fold below it is not behind anything; the band
            scrolls past half the panel so a long diff cannot carry the answers
            off the bottom of the screen. */}
        <div className="max-h-[calc(var(--panel-h,100svh)*0.5)] space-y-3 overflow-auto overscroll-contain">
          {content.length > 0 ? (
            <ToolCallContent content={content} />
          ) : (
            /* A card with no content of its own is showing a call's
               *arguments* (`CallArguments`: a command as a shell pane,
               anything else as a JSON tree). */
            call.rawInput !== null &&
            call.rawInput !== undefined && <CallArguments input={call.rawInput} text={input ?? ""} />
          )}
          {locations.length > 0 && <LocationChips locations={locations} />}
        </div>

        <EvidenceFold open={open} onOpenChange={setOpen} label="Details">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            {call.title && <MetaRow label="Title" value={call.title} mono={false} />}
            {description && <MetaRow label="Description" value={description} mono={false} />}
            <MetaRow label="Session" value={request.sessionId} />
            <MetaRow label="Call ID" value={call.toolCallId} />
            <MetaRow label="Name" value={call.name ?? "—"} />
            <MetaRow label="Status" value={call.status ?? "pending"} />
          </dl>
          {output && (
            <section className="space-y-1">
              <h3 className={LABEL}>Raw output</h3>
              <AgentRequestWell>
                <CodeBlock value={output} />
              </AgentRequestWell>
            </section>
          )}
          {/* The verbatim arguments, wherever the evidence above is not
              already the JSON tree of them. */}
          {(content.length > 0 || commandOf(call.rawInput) !== null) && input && (
            <section className="space-y-1">
              <h3 className={LABEL}>Raw input</h3>
              <AgentRequestWell>
                <CodeBlock value={input} />
              </AgentRequestWell>
            </section>
          )}
        </EvidenceFold>
      </AgentRequestBody>
      <PermissionOptions request={request} resolve={resolve} optionsRef={optionsRef} />
    </AgentRequestCard>
  )
}

/* ── Several permissions at once ──
   Two or more asks parked together (parallel tool calls, a child thread's
   asks beside the parent's) used to be one full card each: a stack of
   identical frames, every one with its own four-button bar, the thing being
   approved pushed a screen apart from its neighbours. They are one decision —
   "the agent wants to do these N things" — so they are one card: a row per
   call with the act and its evidence, an Allow and a Reject on the row, and
   the whole batch answered from the foot.

   A row arrives open, showing what the single card shows (the content, or
   the command's pane and its argument chips, and the locations), because
   grouping is about the frame and the answers, not about hiding what is
   being approved. Its chevron folds it down to a two-line preview once read.

   The hotkeys still answer the oldest request (`useThreadKeys`), so the row
   that is next carries the digits; the rest wait their turn. A plan is a
   document, not a row, and keeps its own card (`PermissionStack`). */

const firstOfKind = (
  options: acp.RequestPermissionRequest["options"],
  prefix: "allow" | "reject"
) =>
  prefix === "allow"
    ? primaryPermissionOption(options)
    : (options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind.startsWith("reject")))
        ?.optionId

const answer = (permission: PendingPermission, optionId: string) =>
  permission.resolve({ outcome: { outcome: "selected", optionId } })

function PermissionRow({
  permission,
  item,
  next,
  askedBy,
}: {
  permission: PendingPermission
  item?: ToolItem
  /** The request the hotkeys answer: it shows its digits and takes focus. */
  next: boolean
  askedBy?: React.ReactNode
}) {
  const { request, resolve } = permission
  const [open, setOpen] = React.useState(true)
  const call = permissionToolCall(request.toolCall, item)
  const { KindIcon, heading, caption, h } = readRequest(call)
  const preview = call.content?.length ? null : toolPrimaryText({ rawInput: call.rawInput })
  const content = call.content ?? []
  const locations = call.locations ?? []
  const allowId = firstOfKind(request.options, "allow")
  const rejectId = firstOfKind(request.options, "reject")
  const allow = request.options.find((o) => o.optionId === allowId)
  const reject = request.options.find((o) => o.optionId === rejectId)
  const rowRef = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (!next || isTypingTarget(document.activeElement)) return
    rowRef.current?.querySelector<HTMLButtonElement>("[data-primary-option]")?.focus()
  }, [next, permission.requestId])
  return (
    <li className="py-3 first:pt-0 last:pb-0" aria-label={`Permission needed: ${heading}`}>
      {askedBy}
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex items-start gap-2">
          <KindIcon aria-hidden className="mt-1 size-3.5 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-sm leading-snug font-medium">
            <span className="min-w-0 break-words">{heading}</span>
            {caption && <span className="min-w-0 break-words text-muted-foreground">{caption}</span>}
            {h.file && <FileBadge file={h.file} filePath={h.filePath} />}
          </div>
          <CollapsibleTrigger
            render={
              <button
                type="button"
                aria-label={open ? "Hide details" : "Show details"}
                className="mt-0.5 shrink-0 text-muted-foreground transition-colors hover:text-foreground"
              />
            }
          >
            <ChevronRightIcon
              aria-hidden
              className={cn("size-3.5 transition-transform duration-200", open && "rotate-90")}
            />
          </CollapsibleTrigger>
        </div>
        {preview && !open && (
          <AgentRequestWell className="mt-2 py-2">
            <pre className="line-clamp-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-muted-foreground">
              {preview}
            </pre>
          </AgentRequestWell>
        )}
        <CollapsibleContent className="harness-collapse">
          <div className="mt-2 max-h-[calc(var(--panel-h,100svh)*0.4)] space-y-3 overflow-auto overscroll-contain">
            {content.length > 0 ? (
              <ToolCallContent content={content} />
            ) : (
              call.rawInput !== null &&
              call.rawInput !== undefined && (
                <CallArguments input={call.rawInput} text={prettyJson(call.rawInput) ?? ""} />
              )
            )}
            {locations.length > 0 && <LocationChips locations={locations} />}
          </div>
        </CollapsibleContent>
      </Collapsible>
      <div ref={rowRef} className="mt-2 flex flex-wrap items-center gap-2">
        {allow && (
          <Button
            size="sm"
            data-primary-option=""
            onClick={() => answer(permission, allow.optionId)}
          >
            <CheckIcon aria-hidden />
            {allow.name}
            {next && (
              <Shortcut className="hidden sm:inline-flex" keys={["↵"]} keyClassName="bg-transparent" />
            )}
          </Button>
        )}
        {reject && (
          <Button size="sm" variant="destructive" onClick={() => answer(permission, reject.optionId)}>
            <XIcon aria-hidden />
            {reject.name}
          </Button>
        )}
        {/* Everything else the agent offered — "always" variants and the like —
            is one fold away, on the card's own bar and the same buttons. */}
        {open && request.options.length > [allow, reject].filter(Boolean).length && (
          <PermissionOptions
            request={{
              ...request,
              options: request.options.filter(
                (o) => o.optionId !== allowId && o.optionId !== rejectId
              ),
            }}
            resolve={resolve}
            className="mx-0 mt-0 w-full border-0 p-0"
          />
        )}
      </div>
    </li>
  )
}

/**
 * Two or more parked asks as one card. `permissions` is the thread's queue in
 * arrival order, and the first of them is the one the keys answer.
 */
export function InlinePermissionGroup({
  permissions,
  headId,
  items,
  askedBy,
}: {
  permissions: PendingPermission[]
  /** The request the keyboard answers — the oldest of the whole queue, which
      may be a plan drawn above this card. */
  headId: string | undefined
  items: (permission: PendingPermission) => ToolItem | undefined
  askedBy?: (permission: PendingPermission) => React.ReactNode
}) {
  const allowable = permissions.filter((p) => firstOfKind(p.request.options, "allow"))
  const rejectable = permissions.filter((p) => firstOfKind(p.request.options, "reject"))
  const resolveAll = (prefix: "allow" | "reject") => {
    for (const permission of prefix === "allow" ? allowable : rejectable) {
      const optionId = firstOfKind(permission.request.options, prefix)
      if (optionId) answer(permission, optionId)
    }
  }
  return (
    <AgentRequestCard
      aria-live="assertive"
      aria-label={`${permissions.length} permissions needed`}
    >
      <AgentRequestHeader
        icon={ListChecksIcon}
        label="Permission needed"
        aside={
          <span className="shrink-0 text-xs text-muted-foreground">{permissions.length} requests</span>
        }
      >
        {permissions.length} actions are waiting on you
      </AgentRequestHeader>
      <AgentRequestBody>
        <ul className="divide-y">
          {permissions.map((permission) => (
            <PermissionRow
              key={permission.requestId}
              permission={permission}
              item={items(permission)}
              next={permission.requestId === headId}
              askedBy={askedBy?.(permission)}
            />
          ))}
        </ul>
      </AgentRequestBody>
      <AgentRequestActions>
        {allowable.length > 0 && (
          <Button size="sm" variant="secondary" onClick={() => resolveAll("allow")}>
            <CheckIcon aria-hidden />
            Allow all ({allowable.length})
          </Button>
        )}
        {rejectable.length > 0 && (
          <Button size="sm" variant="destructive" className="ms-auto" onClick={() => resolveAll("reject")}>
            <XIcon aria-hidden />
            Reject all ({rejectable.length})
          </Button>
        )}
      </AgentRequestActions>
    </AgentRequestCard>
  )
}

/** A permission is a plan when the card for it is the plan's own. */
export function isPlanPermission(permission: PendingPermission, item?: ToolItem): boolean {
  return extractPlanProposalFromPermission(permissionToolCall(permission.request.toolCall, item)) !== null
}
