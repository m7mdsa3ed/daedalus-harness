import * as React from "react"
import { format } from "date-fns"
import { CircleAlertIcon, CrosshairIcon, FastForwardIcon, FlaskConicalIcon, Loader2Icon, PlayIcon, RotateCcwIcon, SaveIcon, SkipForwardIcon, SparklesIcon, SquareIcon, Undo2Icon, XIcon, ZapIcon } from "lucide-react"
import { toast } from "@/lib/toast"
import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  ToggleGroup,
  ToggleGroupItem,
} from "./ui-compat"
import { CodeBlock, CodeEditor } from "./CodeEditor"
import { IssueList, PanelSection } from "./panels"
import { RunSetup } from "./ScenarioEditor"
import { ScenarioPicker } from "./ScenarioPicker"
import { CheckList, PathRow, SavedScenarioReport } from "./SimulationPath"
import { useSavedSimulations, useSaveWalk } from "./hooks"
import { nodePorts } from "./node-meta"
import { useMcpServerName } from "./option-hooks"
import { readSetup, replacePorts, tidySetup, type ScenarioSetup } from "./scenario"
import { fmtStepTime, type SimulationReview } from "./simulation"
import { fieldClass, quietButtonClass, textButtonClass } from "./styles"
import { answerLine, canFail, effectHint, isLiveKind, isTimeout, isWait, KIND_LABEL, liveHint, liveWarning, presets, savedSuggestions, type Suggestion } from "./walk-suggestions"
import { WfSelect } from "./wf-select"
import {
  WorkflowApiError,
  workflowsApi,
  type DriveAnswer,
  type DriveQuestion,
  type DriveResult,
  type LiveJob,
  type NodeTypeInfo,
  type ScenarioSaved,
  type ScenarioStart,
  type SimulationSuggestion,
  type StepPreview,
  type StepVisitScript,
  type ValidationIssue,
  type WorkflowDefinition,
} from "./workflows-api"
import { cn } from "@/lib/utils"

/*
 * Walk: run the draft with the tester, one question at a time. The server
 * (simulate.ts in drive mode, with `steps`) stops at every step it enters, with
 * what the step would be handed, and the tester runs it as it is, changes what
 * it reads, gives an output back or fails it. Every outside effect (a tool, an
 * HTTP request, an AI output, a classification, an agent reply) and every wait
 * (an event, a person, a job) is a question of its own: answer it from a saved
 * scenario, a preset, an AI draft, by hand, or by running it for real
 * (simLive.ts) and editing what came back. Each answer replays the run from the
 * start with all answers so far (fake clock, deterministic), so undo is
 * dropping answers and a real effect runs once. A walk saves as a scenario,
 * which the server runs again to tell whether it takes the same path.
 *
 * The walk always starts as a scenario does (`scenario` in the body), even when
 * its start is set by hand, so a replay and the saved scenario start alike.
 */

const DEFAULT_INPUT = '{\n  "id": 1\n}'
const CUSTOM = "__custom"
const FAIL = "__fail"
const LIVE = "__live"
const labelClass = "grid gap-1 text-xs leading-normal font-normal text-[var(--wf-ink-3)]"
const toggleItemClass =
  "h-auto flex-1 px-2 py-1 text-xs text-[var(--wf-ink-3)] hover:bg-transparent hover:text-[var(--wf-ink)] data-[pressed]:bg-[var(--wf-panel)] data-[pressed]:text-[var(--wf-ink)] data-[pressed]:shadow-sm"

type Parsed = { ok: true; value: unknown } | { ok: false; message: string }

function parseJson(text: string): Parsed {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

const pretty = (v: unknown) => JSON.stringify(v ?? null, null, 2)
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** Why a replay was refused: the server's message and, for a draft that fails validation, its issues. */
type Refusal = { message: string; issues: ValidationIssue[] }

function isIssueList(v: unknown): v is ValidationIssue[] {
  return Array.isArray(v) && v.every((i) => isObj(i) && typeof i.message === "string" && (i.level === "error" || i.level === "warning"))
}

type Props = {
  workflowId: string
  definition: WorkflowDefinition
  settings: Record<string, unknown>
  nodeInfo: Map<string, NodeTypeInfo>
  review: SimulationReview
  onSelectNode: (id: string) => void
  /** Shows a saved scenario in the Scenarios mode. */
  onOpenScenario: (id: string) => void
}

export function SimulationWalk({ workflowId, definition, settings, nodeInfo, review, onSelectNode, onOpenScenario }: Props) {
  const [input, setInput] = React.useState(DEFAULT_INPUT)
  const [setup, setSetup] = React.useState<ScenarioSetup>({})
  // Bumped when the AI fills the event payload: RunSetup's JSON boxes take new values on remount.
  const [resetKey, setResetKey] = React.useState(0)
  const [brief, setBrief] = React.useState("")
  const [likeId, setLikeId] = React.useState<string | null>(null)
  // The start, frozen when the walk begins: every replay starts exactly so.
  const [start, setStart] = React.useState<ScenarioStart | null>(null)
  const [result, setResult] = React.useState<DriveResult | null>(null)
  const [answers, setAnswers] = React.useState<DriveAnswer[]>([])
  const [running, setRunning] = React.useState(false)
  const [aiBusy, setAiBusy] = React.useState(false)
  const [refusal, setRefusal] = React.useState<Refusal | null>(null)
  const { data: scenarios = [] } = useSavedSimulations(workflowId)
  const like = scenarios.find((s) => s.id === likeId) ?? null
  const started = start !== null
  const question = result?.question ?? null
  const startSetup = like ? readSetup(like.setup) : setup

  /** How the walk starts, as a scenario; throws on an input that is not JSON. */
  const startOf = (): ScenarioStart => {
    if (like) return { input: like.input, setup: like.setup ?? null, overrides: like.overrides }
    let value: unknown = {}
    if (input.trim()) {
      try {
        value = JSON.parse(input)
      } catch {
        throw new Error("Input is not valid JSON")
      }
    }
    return { input: value, setup: tidySetup(setup) as Record<string, unknown> | null, overrides: {} }
  }

  const replay = async (from: ScenarioStart, next: DriveAnswer[], skipSteps = false): Promise<boolean> => {
    setRunning(true)
    setRefusal(null)
    try {
      const res = await workflowsApi.drive(workflowId, { definition, settings, scenario: from, drive: { answers: next, steps: true, ...(skipSteps ? { skipSteps: true } : {}) } })
      if (res.question?.diverged) toast.warning(`The draft changed: answers from #${res.question.index + 1} on no longer fit and were dropped.`)
      if (res.notStarted) toast.error(res.notStarted)
      setAnswers(res.answers ?? [])
      setResult(res)
      // The canvas lights the path so far; the confirm cards belong to a scenario's run.
      review.setStepwise(false)
      review.load(res)
      return true
    } catch (err) {
      if (err instanceof WorkflowApiError) setRefusal({ message: err.message, issues: isIssueList(err.details) ? err.details : [] })
      else toast.error(errorText(err))
      return false
    } finally {
      setRunning(false)
    }
  }

  const begin = async () => {
    let from: ScenarioStart
    try {
      from = startOf()
    } catch (err) {
      toast.error(errorText(err))
      return
    }
    // With no start time each replay would start at the server's "now": freeze it, so every replay and the saved walk run on one clock.
    if (typeof from.setup?.startAt !== "string") from = { ...from, setup: { ...(from.setup ?? {}), startAt: new Date().toISOString() } }
    if (await replay(from, [])) setStart(from)
  }

  const answer = (a: DriveAnswer, skipSteps: boolean) => {
    if (start) void replay(start, [...answers, a], skipSteps)
  }

  const restart = () => {
    setStart(null)
    setResult(null)
    setAnswers([])
    setRefusal(null)
    review.clear()
  }

  const suggest = (target: "input" | "event" | "answer", extra: { question?: DriveQuestion; steps?: unknown[] } = {}) =>
    workflowsApi.suggestSimulation(workflowId, {
      definition,
      settings,
      ...(brief.trim() ? { brief: brief.trim() } : {}),
      target,
      ...(startSetup.entry ? { entry: startSetup.entry } : {}),
      ...(startSetup.startEvent?.name ? { event: startSetup.startEvent.name } : {}),
      ...extra,
    })

  const suggestAnswer = (q: DriveQuestion) =>
    suggest("answer", {
      question: q,
      steps: (result?.steps ?? []).slice(-500).map((s) => ({ nodeId: s.nodeId, nodeType: s.nodeType, signal: s.workflow, kind: s.kind, port: s.port, output: s.output, error: s.error })),
    })

  const byEvent = setup.startEvent !== undefined
  const fillStart = async () => {
    setAiBusy(true)
    try {
      const s = await suggest(byEvent ? "event" : "input")
      if (s.error !== undefined) throw new Error(s.error)
      if (byEvent && setup.startEvent) {
        setSetup({ ...setup, startEvent: { ...setup.startEvent, payload: s.value ?? {} } })
        setResetKey((k) => k + 1)
      } else setInput(pretty(s.value ?? {}))
      if (s.reason) toast.success(s.reason)
    } catch (err) {
      toast.error(errorText(err))
    } finally {
      setAiBusy(false)
    }
  }

  const busy = running || aiBusy
  const ended = !!result && !question && (result.instance?.status === "completed" || result.instance?.status === "failed")

  return (
    <div>
      <PanelSection
        title="Walk"
        hint="Runs the draft on a fake clock and stops at every step: run it as it is, change what it reads, or give its output back. Tools, HTTP requests, AI steps, agent replies and waits ask what comes back: answer them yourself, or run them for real."
        action={
          started ? (
            <Button type="button" variant="ghost" size="xs" className={cn(textButtonClass, "gap-1")} onClick={restart} disabled={running}>
              <RotateCcwIcon className="size-3" /> New walk
            </Button>
          ) : null
        }
      >
        {scenarios.length ? (
          <div className={labelClass}>
            Start like a saved scenario
            <ScenarioPicker
              aria-label="Start like a saved scenario"
              title="Start like a saved scenario"
              scenarios={scenarios}
              value={likeId}
              onChange={(s) => setLikeId(s?.id ?? null)}
              none="No: set the start below"
              disabled={started}
            />
          </div>
        ) : null}
        {like ? (
          <p className="text-xs text-[var(--wf-ink-3)]">
            Starts as <span className="font-medium text-[var(--wf-ink-2)]">{like.name}</span> does: its input, its start and the visits it sets. Its answers come first among the suggestions at each question.
          </p>
        ) : started ? (
          <p className="text-xs text-[var(--wf-ink-3)]">Started with the input and start set before the walk. New walk to change them.</p>
        ) : null}
        <Label className={labelClass}>
          Describe the case for AI (optional)
          <Textarea className={cn(fieldClass, "min-h-14 text-xs text-[var(--wf-ink)] md:text-xs")} placeholder="e.g. The customer replies on the second follow-up and asks for a demo" value={brief} onChange={(e) => setBrief(e.target.value)} />
        </Label>
      </PanelSection>

      {!started && !like ? (
        <RunSetup setup={setup} onChange={setSetup} definition={definition} resetKey={resetKey}>
          <CodeEditor value={input} onChange={setInput} minLines={3} maxHeight={220} aria-label="Input" />
        </RunSetup>
      ) : null}

      {!started ? (
        <div className="flex flex-wrap gap-2 px-4 pb-4">
          {!like ? (
            <Button type="button" size="sm" variant="outline" onClick={() => void fillStart()} disabled={busy}>
              {aiBusy ? <Loader2Icon className="size-3.5 animate-spin" /> : <SparklesIcon className="size-3.5" />} Draft {byEvent ? "payload" : "input"} with AI
            </Button>
          ) : null}
          <Button type="button" size="sm" onClick={() => void begin()} disabled={busy}>
            {running ? <Loader2Icon className="size-3.5 animate-spin" /> : <PlayIcon className="size-3.5" />} Start walk
          </Button>
        </div>
      ) : null}

      {refusal ? (
        <PanelSection
          title="Could not run"
          hint={refusal.issues.length ? "The draft has problems the simulator refuses. Click one to open its step." : undefined}
          action={
            <Button type="button" variant="ghost" size="xs" aria-label="Dismiss" className={quietButtonClass} onClick={() => setRefusal(null)}>
              <XIcon className="size-3.5" />
            </Button>
          }
        >
          <p className="text-xs text-[var(--wf-bad)]">{refusal.message}</p>
          {refusal.issues.length ? <IssueList issues={refusal.issues} onSelectNode={onSelectNode} /> : null}
        </PanelSection>
      ) : null}

      {started && question ? (
        <QuestionCard
          key={`${question.index}:${question.kind}:${question.signal}:${question.nodeId}:${question.visit}`}
          workflowId={workflowId}
          question={question}
          definition={definition}
          nodeInfo={nodeInfo}
          suggestions={savedSuggestions(question, scenarios, answers, like?.id ?? null)}
          running={running}
          onSuggest={() => suggestAnswer(question)}
          onAnswer={answer}
          onSelectNode={onSelectNode}
        />
      ) : null}

      {started && result && !question ? <WalkOutcome result={result} /> : null}

      {started && answers.length ? <WalkHistory answers={answers} definition={definition} running={running} onUndo={(i) => start && void replay(start, answers.slice(0, i))} /> : null}

      {started && start && result ? <SaveWalk workflowId={workflowId} definition={definition} settings={settings} start={start} answers={answers} ended={ended} onOpen={onOpenScenario} /> : null}

      {started && result && result.steps.length ? (
        <PanelSection title={`Path · ${result.steps.length} steps`} hint="The steps that finished so far, with the time whenever the clock moved. A dot marks a step an answer or the scenario set. Click one to find it on the canvas.">
          <ol className="grid max-h-80 gap-0.5 overflow-y-auto">
            {result.steps.map((s) => (
              <li key={s.index}>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={s.workflow !== "simulated"}
                  onClick={() => onSelectNode(s.nodeId)}
                  className={cn("h-auto w-full min-w-0 justify-start gap-2 rounded px-1.5 py-1 text-left font-normal disabled:opacity-100", quietButtonClass.replace("text-[var(--wf-ink-3)] ", ""))}
                >
                  <span className="wf-mono w-6 shrink-0 self-end text-right text-[var(--wf-ink-3)] tabular-nums">{s.index + 1}</span>
                  <PathRow step={s} steps={result.steps} />
                </Button>
              </li>
            ))}
          </ol>
        </PanelSection>
      ) : null}
    </div>
  )
}

/** Where a walk ended: the run's status, its result and the starting scenario's checks. */
function WalkOutcome({ result }: { result: DriveResult }) {
  if (!result.instance) return null
  const status = result.instance.status
  return (
    <PanelSection title="Walk ended" hint={status === "waiting" ? "The run is parked with nothing left to ask: it waits on something no answer moves." : undefined}>
      <div className="flex items-center gap-2">
        <Badge variant="outline" className="wf-pill" data-status={status}>
          {status}
        </Badge>
        <span className="text-xs text-[var(--wf-ink-3)]">at {fmtStepTime(result.endedAt)}</span>
      </div>
      {result.instance.error ? <p className="text-xs text-[var(--wf-bad)]">{result.instance.error}</p> : null}
      <CodeBlock value={result.instance.context.result ?? null} />
      {result.checks?.length ? <CheckList checks={result.checks} /> : null}
    </PanelSection>
  )
}

// ─── Questions ───────────────────────────────────────────────────────────────

type QuestionProps = {
  workflowId: string
  question: DriveQuestion
  definition: WorkflowDefinition
  nodeInfo: Map<string, NodeTypeInfo>
  suggestions: Suggestion[]
  running: boolean
  onSuggest: () => Promise<SimulationSuggestion>
  /** `skipSteps`: then run the steps as they are up to the next effect. */
  onAnswer: (a: DriveAnswer, skipSteps: boolean) => void
  onSelectNode: (id: string) => void
}

function QuestionCard(props: QuestionProps) {
  const q = props.question
  const own = q.signal === "simulated"
  return (
    <PanelSection title={`Question ${q.index + 1}`} action={<span className="text-[11px] text-[var(--wf-ink-3)] tabular-nums">{fmtStepTime(q.at)}</span>}>
      <div className="grid gap-2.5 rounded-lg border border-[var(--wf-accent)] bg-[var(--wf-accent-soft)] p-3">
        <div className="flex min-w-0 items-start gap-2">
          <div className="grid min-w-0 flex-1">
            <span className="truncate text-sm font-semibold">{q.nodeName ?? q.nodeId}</span>
            <span className="truncate text-xs text-[var(--wf-ink-3)]">
              {q.kind === "step" ? (q.nodeType ?? "step") : KIND_LABEL[q.kind]}
              {own ? "" : ` · in ${q.signal}`}
              {q.visit > 1 ? ` · visit ${q.visit}` : ""}
              <span className="wf-mono"> · {q.nodeId}</span>
            </span>
          </div>
          {own ? (
            <Button type="button" variant="ghost" size="xs" aria-label="Show on the canvas" title="Show on the canvas" className={quietButtonClass} onClick={() => props.onSelectNode(q.nodeId)}>
              <CrosshairIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
        {q.kind === "step" ? <StepQuestion {...props} /> : <EffectQuestion {...props} />}
      </div>
    </PanelSection>
  )
}

const answerBase = (q: DriveQuestion): DriveAnswer => ({ kind: q.kind, nodeId: q.nodeId, ...(q.signal !== "simulated" ? { signal: q.signal } : {}) })

/** A pick from the saved scenarios' answers, filling the editor; nothing when there are none. */
function SuggestionPicker({ suggestions, onPick, disabled }: { suggestions: Suggestion[]; onPick: (s: Suggestion) => void; disabled?: boolean }) {
  if (!suggestions.length) return null
  return (
    <Label className={labelClass}>
      From saved scenarios
      <WfSelect
        aria-label="From saved scenarios"
        className="text-xs text-[var(--wf-ink)]"
        value=""
        placeholder={`${suggestions.length} suggestion${suggestions.length > 1 ? "s" : ""}`}
        onChange={(id) => {
          const s = suggestions.find((x) => x.id === id)
          if (s) onPick(s)
        }}
        options={suggestions.map((s) => ({ value: s.id, label: s.label }))}
        disabled={disabled}
      />
    </Label>
  )
}

/** "Draft with AI": the helper model's answer for the question, with its reason. */
function useAiDraft(onSuggest: () => Promise<SimulationSuggestion>, apply: (s: SimulationSuggestion) => void) {
  const [busy, setBusy] = React.useState(false)
  const [reason, setReason] = React.useState<string | null>(null)
  const draft = async () => {
    setBusy(true)
    try {
      const s = await onSuggest()
      apply(s)
      setReason(s.reason || null)
    } catch (err) {
      toast.error(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return { busy, reason, draft }
}

function AiDraftButton({ ai, disabled }: { ai: ReturnType<typeof useAiDraft>; disabled?: boolean }) {
  return (
    <div className="grid gap-1">
      <Button type="button" size="xs" variant="outline" className="justify-self-start" onClick={() => void ai.draft()} disabled={disabled || ai.busy}>
        {ai.busy ? <Loader2Icon className="size-3 animate-spin" /> : <SparklesIcon className="size-3" />} Draft with AI
      </Button>
      {ai.reason ? <p className="text-xs text-[var(--wf-ink-2)]">AI: {ai.reason}</p> : null}
    </div>
  )
}

function Problem({ message }: { message: string | null }) {
  if (!message) return null
  return (
    <p className="flex items-center gap-1 text-xs text-[var(--wf-bad)]">
      <CircleAlertIcon className="size-3 shrink-0" /> {message}
    </p>
  )
}

function AnswerButtons({ disabled, running, onSubmit }: { disabled: boolean; running: boolean; onSubmit: (skipSteps: boolean) => void }) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" onClick={() => onSubmit(false)} disabled={disabled}>
        {running ? <Loader2Icon className="size-3.5 animate-spin" /> : <PlayIcon className="size-3.5" />} Next
      </Button>
      <Button type="button" size="sm" variant="outline" onClick={() => onSubmit(true)} disabled={disabled} title="Answer this, then run the steps as they are until the next tool, request, AI step, reply or wait">
        <SkipForwardIcon className="size-3.5" /> To the next effect
      </Button>
    </div>
  )
}

type StepMode = "run" | "input" | "pin"
const INPUT_KEYS = new Set(["state", "last", "event"])

/** The "Change input" box read as a visit's input: an object of state, last and event only. */
function readStepInput(text: string): Parsed {
  const p = parseJson(text)
  if (!p.ok) return p
  if (!isObj(p.value)) return { ok: false, message: "Must be an object: { state?, last?, event? }" }
  const extra = Object.keys(p.value).find((k) => !INPUT_KEYS.has(k))
  if (extra) return { ok: false, message: `Unknown key "${extra}": only state, last and event` }
  if ("state" in p.value && !isObj(p.value.state)) return { ok: false, message: "state must be an object" }
  return p
}

/** A step about to run: what it would be handed, and whether it runs, runs with another input, gives an output back or fails. */
function StepQuestion({ question: q, definition, nodeInfo, suggestions, running, onSuggest, onAnswer }: QuestionProps) {
  const preview = (q.request ?? {}) as StepPreview
  const node = q.signal === "simulated" ? definition.nodes.find((n) => n.id === q.nodeId) : undefined
  const ports = node ? replacePorts(nodePorts(node, nodeInfo.get(node.type))) : []
  const [mode, setMode] = React.useState<StepMode>("run")
  const [inputText, setInputText] = React.useState('{\n  "state": {}\n}')
  const [port, setPort] = React.useState(ports[0]?.id ?? "")
  const [outputText, setOutputText] = React.useState("null")
  const [minutes, setMinutes] = React.useState<number | undefined>(undefined)
  const [failWith, setFailWith] = React.useState<string | null>(null)

  const fill = (v: StepVisitScript) => {
    if ("port" in v || "output" in v) {
      setMode("pin")
      setFailWith(null)
      if (v.port) setPort(v.port)
      setOutputText(pretty(v.output ?? null))
      setMinutes(v.afterMinutes)
    } else if (v.input) {
      setMode("input")
      setInputText(pretty(v.input))
    } else setMode("run")
  }
  const failStep = (error: string) => {
    setMode("pin")
    setFailWith(error)
  }
  const ai = useAiDraft(onSuggest, (s) => (s.error !== undefined ? failStep(s.error) : fill(isObj(s.value) ? (s.value as StepVisitScript) : {})))

  const parsedInput = mode === "input" ? readStepInput(inputText) : null
  const parsedOutput = mode === "pin" && failWith === null ? parseJson(outputText) : null
  const problem = (parsedInput && !parsedInput.ok ? parsedInput.message : null) ?? (parsedOutput && !parsedOutput.ok ? parsedOutput.message : null)

  const submit = (skipSteps: boolean) => {
    if (problem) return
    if (mode === "pin" && failWith !== null) return onAnswer({ ...answerBase(q), error: failWith.trim() || "Simulated failure" }, skipSteps)
    let value: StepVisitScript = {}
    if (mode === "input" && parsedInput?.ok) value = { input: parsedInput.value as StepVisitScript["input"] }
    if (mode === "pin") value = { ...(port ? { port } : {}), output: parsedOutput?.ok ? parsedOutput.value : null, ...(minutes && minutes > 0 ? { afterMinutes: minutes } : {}) }
    onAnswer({ ...answerBase(q), value }, skipSteps)
  }

  return (
    <>
      <div className="grid gap-1">
        <span className="text-xs text-[var(--wf-ink-3)]">What it reads: its settings resolved, the previous output, the event and the state</span>
        <CodeEditor value={pretty({ config: preview.config, last: preview.last, event: preview.event, state: preview.state })} readOnly wrap minLines={1} maxHeight={220} />
        <Problem message={preview.error ? `Its settings do not resolve: ${preview.error}` : null} />
        {preview.scripted ? (
          <div className="grid gap-1">
            <span className="text-xs text-[var(--wf-ink-2)]">The starting scenario sets this visit; an answer is laid over it key by key:</span>
            <CodeBlock value={preview.scripted} />
          </div>
        ) : null}
      </div>
      <SuggestionPicker suggestions={suggestions} onPick={(s) => (s.error !== undefined ? failStep(s.error) : fill(isObj(s.value) ? (s.value as StepVisitScript) : {}))} disabled={running} />
      <ToggleGroup type="single" aria-label="What the step does" value={mode} onValueChange={(v) => v && setMode(v as StepMode)} spacing={1} className="w-full rounded-lg bg-[var(--wf-panel-2)] p-1">
        <ToggleGroupItem value="run" className={toggleItemClass}>
          Run it
        </ToggleGroupItem>
        <ToggleGroupItem value="input" className={toggleItemClass}>
          Change input
        </ToggleGroupItem>
        <ToggleGroupItem value="pin" className={toggleItemClass}>
          Give back
        </ToggleGroupItem>
      </ToggleGroup>
      {mode === "input" ? (
        <div className="grid gap-1">
          <span className="text-xs text-[var(--wf-ink-3)]">{"{ state, last, event }: state is merged key by key, last and event are replaced. The step still runs."}</span>
          <CodeEditor aria-label="Step input" value={inputText} onChange={setInputText} invalid={!!parsedInput && !parsedInput.ok} wrap minLines={3} maxHeight={260} />
        </div>
      ) : null}
      {mode === "pin" ? (
        <div className="grid gap-2">
          <Label className={labelClass}>
            Leaves by
            {ports.length ? (
              <WfSelect
                aria-label="Port"
                className="text-xs text-[var(--wf-ink)]"
                value={failWith !== null ? FAIL : port}
                onChange={(v) => (v === FAIL ? setFailWith(`Simulated failure of ${q.nodeName ?? q.nodeId}`) : (setFailWith(null), setPort(v)))}
                options={[...ports.map((p) => ({ value: p.id, label: p.label ?? p.id })), { value: FAIL, label: "Fails with an error" }]}
              />
            ) : (
              <Input className={cn(fieldClass, "h-8 px-2 text-xs text-[var(--wf-ink)] md:text-xs")} placeholder="port (empty: its first)" value={port} onChange={(e) => setPort(e.target.value)} />
            )}
          </Label>
          {failWith !== null ? (
            <Label className={labelClass}>
              Error message (on every attempt of this visit: its retries and On error apply)
              <Textarea className={cn(fieldClass, "min-h-14 text-xs text-[var(--wf-ink)] md:text-xs")} value={failWith} onChange={(e) => setFailWith(e.target.value)} />
            </Label>
          ) : (
            <>
              <div className="grid gap-1">
                <span className="text-xs text-[var(--wf-ink-3)]">Its output (the step does not run)</span>
                <CodeEditor aria-label="Step output" value={outputText} onChange={setOutputText} invalid={!!parsedOutput && !parsedOutput.ok} wrap minLines={3} maxHeight={260} />
              </div>
              <label className="flex items-center gap-1.5 text-[11px] text-[var(--wf-ink-3)]">
                Takes
                <Input
                  type="number"
                  min={0}
                  value={minutes ?? ""}
                  placeholder="0"
                  onChange={(e) => setMinutes(e.target.value === "" ? undefined : Math.max(0, Number(e.target.value)))}
                  className={cn(fieldClass, "h-7 w-16 px-2 text-xs tabular-nums md:text-xs")}
                />
                simulated min
              </label>
            </>
          )}
        </div>
      ) : null}
      <Problem message={problem} />
      <AiDraftButton ai={ai} disabled={running} />
      <AnswerButtons disabled={running || !!problem} running={running} onSubmit={submit} />
    </>
  )
}

/** What the editor holds for an effect: a value as JSON, or an error to fail it with. */
type Draft = { source: string; text: string; error: string | null }

/** An outside effect or a wait: its exact request, and what comes back. */
function EffectQuestion({ workflowId, question: q, definition, nodeInfo, suggestions, running, onSuggest, onAnswer }: QuestionProps) {
  const options = React.useMemo<Suggestion[]>(() => [...suggestions, ...presets(q, definition, nodeInfo)], [suggestions, q, definition, nodeInfo])
  const draftOf = (s: Suggestion | undefined): Draft => (!s ? { source: CUSTOM, text: "{}", error: null } : s.error !== undefined ? { source: s.id, text: "", error: s.error } : { source: s.id, text: pretty(s.value), error: null })
  const [draft, setDraft] = React.useState<Draft>(() => draftOf(options[0]))
  const parsed = draft.error === null ? parseJson(draft.text) : null
  const failable = canFail(q.kind)
  const live = useLiveJob(workflowId, (job) => {
    if (job.status === "done") setDraft({ source: LIVE, text: pretty(job.value), error: null })
  })
  const ai = useAiDraft(onSuggest, (s) => setDraft(s.error !== undefined && failable ? { source: FAIL, text: "", error: s.error } : { source: CUSTOM, text: pretty(s.value ?? null), error: null }))
  const wait = isWait(q.kind) ? ((q.request ?? {}) as { event?: string; key?: string | null; timeoutAt?: string | null }) : null

  const choose = (id: string) => {
    if (id === CUSTOM) return setDraft((d) => ({ source: CUSTOM, text: d.error !== null ? "{}" : d.text, error: null }))
    if (id === FAIL) return setDraft({ source: FAIL, text: "", error: `Simulated failure of ${q.nodeName ?? q.nodeId}` })
    if (id === LIVE) return
    setDraft(draftOf(options.find((o) => o.id === id)))
  }
  const submit = (skipSteps: boolean) => {
    if (parsed && !parsed.ok) return
    onAnswer(draft.error !== null ? { ...answerBase(q), error: draft.error.trim() || "Simulated failure" } : { ...answerBase(q), value: parsed?.ok ? parsed.value : null }, skipSteps)
  }
  const selectOptions = [
    ...options.map((o) => ({ value: o.id, label: o.label })),
    ...(draft.source === LIVE ? [{ value: LIVE, label: "From the real run" }] : []),
    { value: CUSTOM, label: "By hand" },
    ...(failable ? [{ value: FAIL, label: "Fails with an error" }] : []),
  ]
  const liveRunning = live.job?.status === "running"

  return (
    <>
      {wait ? (
        <p className="text-xs text-[var(--wf-ink-2)]">
          Waits for <span className="wf-mono">{wait.event ?? "an event"}</span>
          {wait.key ? (
            <>
              {" "}
              keyed <span className="wf-mono">{wait.key}</span>
            </>
          ) : null}
          {wait.timeoutAt ? `, at most until ${fmtStepTime(wait.timeoutAt)}` : ", with no timeout"}. An answer arrives one simulated minute later.
        </p>
      ) : (
        <div className="grid gap-1">
          <span className="text-xs text-[var(--wf-ink-3)]">The request the step made</span>
          <CodeEditor value={pretty(q.request)} readOnly wrap minLines={1} maxHeight={260} />
        </div>
      )}
      {isLiveKind(q.kind) ? <LivePanel question={q} live={live} disabled={running} onUseError={failable ? (error) => setDraft({ source: FAIL, text: "", error }) : undefined} /> : null}
      <Label className={labelClass}>
        {wait ? "What happens" : "What comes back"}
        <WfSelect aria-label="Answer" className="text-xs text-[var(--wf-ink)]" value={draft.source} onChange={choose} options={selectOptions} />
      </Label>
      {draft.source === LIVE ? <p className="text-xs text-[var(--wf-ink-2)]">From the real run: edit it before going on if you need to.</p> : null}
      {draft.error !== null ? (
        <Label className={labelClass}>
          Error message
          <Textarea className={cn(fieldClass, "min-h-14 text-xs text-[var(--wf-ink)] md:text-xs")} value={draft.error} onChange={(e) => setDraft((d) => ({ ...d, error: e.target.value }))} />
        </Label>
      ) : (
        <div className="grid gap-1">
          <span className="text-xs text-[var(--wf-ink-3)]">{effectHint(q.kind)}</span>
          <CodeEditor aria-label="Answer" value={draft.text} onChange={(text) => setDraft((d) => ({ source: d.source === LIVE ? LIVE : CUSTOM, text, error: null }))} invalid={!!parsed && !parsed.ok} wrap minLines={4} maxHeight={320} />
          {wait && parsed?.ok && isTimeout(parsed.value) ? <span className="text-[11px] text-[var(--wf-ink-3)]">Delivers nothing: the wait's own timeout decides.</span> : null}
        </div>
      )}
      <Problem message={parsed && !parsed.ok ? parsed.message : null} />
      <AiDraftButton ai={ai} disabled={running || liveRunning} />
      <AnswerButtons disabled={running || (!!parsed && !parsed.ok) || liveRunning} running={running} onSubmit={submit} />
    </>
  )
}

// ─── Live runs ───────────────────────────────────────────────────────────────

const POLL_MS = 1500

/** One effect run for real: start it, follow it until it ends, stop following it. Leaving the question stops the polling, not the job. */
function useLiveJob(workflowId: string, onSettled: (job: LiveJob) => void) {
  const [job, setJob] = React.useState<LiveJob | null>(null)
  const settled = React.useRef(onSettled)
  React.useEffect(() => {
    settled.current = onSettled
  }, [onSettled])
  const id = job?.status === "running" ? job.id : null

  React.useEffect(() => {
    if (!id) return
    let stop = false
    const timer = setInterval(() => {
      workflowsApi.liveJob(workflowId, id).then(
        ({ job: next }) => {
          if (stop) return
          setJob(next)
          if (next.status !== "running") settled.current(next)
        },
        (err: unknown) => {
          if (stop) return
          setJob((j) => (j ? { ...j, status: "failed", error: errorText(err) } : j))
        },
      )
    }, POLL_MS)
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [workflowId, id])

  const start = async (q: DriveQuestion, allowWrites: boolean) => {
    if (!isLiveKind(q.kind)) return
    try {
      setJob((await workflowsApi.startLive(workflowId, { kind: q.kind, request: q.request, ...(allowWrites ? { allowWrites: true } : {}) })).job)
    } catch (err) {
      toast.error(errorText(err))
    }
  }
  const cancel = async () => {
    if (!job) return
    try {
      setJob((await workflowsApi.cancelLive(workflowId, job.id)).job)
    } catch (err) {
      toast.error(errorText(err))
    }
  }
  return { job, start, cancel }
}

function LivePanel({ question, live, disabled, onUseError }: { question: DriveQuestion; live: ReturnType<typeof useLiveJob>; disabled?: boolean; onUseError?: (error: string) => void }) {
  const [confirming, setConfirming] = React.useState(false)
  const serverName = useMcpServerName()
  const warning = liveWarning(question, serverName)
  const job = live.job
  const go = () => (warning ? setConfirming(true) : void live.start(question, false))
  return (
    <div className="grid gap-1.5 rounded-md bg-[var(--wf-panel)] p-2">
      <div className="flex flex-wrap items-center gap-2">
        {job?.status === "running" ? (
          <>
            <Loader2Icon className="size-3.5 animate-spin text-[var(--wf-accent)]" />
            <span className="min-w-0 flex-1 truncate text-xs text-[var(--wf-ink-2)]">{job.detail ?? "Running for real..."}</span>
            <Button type="button" size="xs" variant="outline" onClick={() => void live.cancel()}>
              <SquareIcon className="size-3" /> Stop waiting
            </Button>
          </>
        ) : (
          <>
            <span className="min-w-0 flex-1 text-xs text-[var(--wf-ink-3)]">{liveHint(question)}</span>
            <Button type="button" size="xs" variant="outline" className="gap-1" onClick={go} disabled={disabled}>
              <ZapIcon className="size-3" /> {job ? "Run for real again" : "Run for real"}
            </Button>
          </>
        )}
      </div>
      {job && job.status !== "running" && job.detail ? <p className="text-[11px] text-[var(--wf-ink-3)] [overflow-wrap:anywhere]">{job.detail}</p> : null}
      {job?.status === "failed" ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--wf-bad)]">
          <CircleAlertIcon className="size-3 shrink-0" />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{job.error}</span>
          {onUseError ? (
            <Button type="button" size="xs" variant="ghost" className={textButtonClass} onClick={() => onUseError(job.error ?? "Failed")}>
              Use as the failure
            </Button>
          ) : null}
        </div>
      ) : null}
      {job?.status === "cancelled" ? <p className="text-xs text-[var(--wf-ink-3)]">Stopped waiting. What it started goes on, and nothing is undone.</p> : null}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Run {KIND_LABEL[question.kind].toLowerCase()} for real?</AlertDialogTitle>
            <AlertDialogDescription>{warning?.message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false)
                void live.start(question, warning?.allowWrites ?? false)
              }}
            >
              Run for real
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

// ─── History and saving ──────────────────────────────────────────────────────

function WalkHistory({ answers, definition, running, onUndo }: { answers: DriveAnswer[]; definition: WorkflowDefinition; running: boolean; onUndo: (index: number) => void }) {
  return (
    <PanelSection title={`Answers · ${answers.length}`} hint="Undo goes back to that question: the walk replays from the start with the answers before it.">
      <ol className="grid max-h-72 gap-1 overflow-y-auto">
        {answers.map((a, i) => {
          const sub = a.signal && a.signal !== "simulated" ? a.signal : null
          const name = (sub ? null : definition.nodes.find((n) => n.id === a.nodeId)?.name) ?? a.nodeId
          const quiet = a.kind === "step" && !a.error && answerLine(a) === "runs"
          return (
            <li key={i} className={cn("group flex items-center gap-2 text-xs", quiet && "opacity-60")}>
              <span className="wf-mono w-6 shrink-0 text-right text-[var(--wf-ink-3)] tabular-nums">{i + 1}</span>
              {a.kind === "step" ? <FastForwardIcon className="size-3.5 shrink-0 text-[var(--wf-ink-3)]" /> : <FlaskConicalIcon className="size-3.5 shrink-0 text-[var(--wf-accent)]" />}
              <span className="min-w-0 flex-1 truncate" title={a.at ? fmtStepTime(a.at) : undefined}>
                <span className="font-medium">{name}</span>
                {sub ? <span className="text-[var(--wf-ink-3)]"> · {sub}</span> : null}
                {a.kind !== "step" ? <span className="text-[var(--wf-ink-3)]"> · {KIND_LABEL[a.kind]}</span> : null}
                <span className={cn("ml-1", a.error ? "text-[var(--wf-bad)]" : "text-[var(--wf-ink-3)]")}>{answerLine(a)}</span>
              </span>
              <Button type="button" variant="ghost" size="xs" aria-label={`Undo to answer ${i + 1}`} title="Undo to here" disabled={running} onClick={() => onUndo(i)} className={cn(quietButtonClass, "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")}>
                <Undo2Icon className="size-3" />
              </Button>
            </li>
          )
        })}
      </ol>
    </PanelSection>
  )
}

/** The setup a saved walk starts with: the start's own, without the checks of a scenario it started like (the server writes this walk's). */
function walkSetup(setup: ScenarioStart["setup"]): Record<string, unknown> | null {
  if (!setup) return null
  const { expect: _expect, ...rest } = setup
  return Object.keys(rest).length ? rest : null
}

function SaveWalk({
  workflowId,
  definition,
  settings,
  start,
  answers,
  ended,
  onOpen,
}: {
  workflowId: string
  definition: WorkflowDefinition
  settings: Record<string, unknown>
  start: ScenarioStart
  answers: DriveAnswer[]
  ended: boolean
  onOpen: (id: string) => void
}) {
  const [name, setName] = React.useState(() => `Walk ${format(new Date(), "yyyy-MM-dd HH:mm")}`)
  const [description, setDescription] = React.useState("")
  const [expect, setExpect] = React.useState(true)
  const [saved, setSaved] = React.useState<ScenarioSaved | null>(null)
  const [failure, setFailure] = React.useState<string | null>(null)
  const save = useSaveWalk(workflowId)

  const submit = () => {
    setFailure(null)
    save.mutate(
      {
        definition,
        settings,
        walk: { name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}), input: start.input, setup: walkSetup(start.setup), overrides: start.overrides ?? {} },
        answers,
        expect: expect && ended,
      },
      {
        onSuccess: (res) => {
          setSaved(res)
          if (res.reproduces) toast.success(`Saved "${res.simulation.name}": it replays this walk`)
          else toast.warning(`Saved "${res.simulation.name}", but it does not replay the same path`)
        },
        // A 409 (the draft changed under the walk) and a 422 say what to do in words: drawn here, beside the button.
        onError: (err) => setFailure(errorText(err)),
      },
    )
  }

  return (
    <PanelSection title="Save as scenario" hint="Keeps every answer of this walk (what each step read or gave back, what each effect answered, how each wait ended) so the walk replays as a scenario.">
      <Label className={labelClass}>
        Name
        <Input className={cn(fieldClass, "h-8 px-2 text-xs text-[var(--wf-ink)] md:text-xs")} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
      </Label>
      <Label className={labelClass}>
        Description (optional)
        <Textarea className={cn(fieldClass, "min-h-12 text-xs text-[var(--wf-ink)] md:text-xs")} maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} />
      </Label>
      <label className={cn("flex items-start gap-2 text-xs text-[var(--wf-ink-2)]", !ended && "opacity-60")}>
        <Checkbox checked={expect && ended} disabled={!ended} onCheckedChange={(v) => setExpect(v === true)} className="mt-0.5" />
        <span>
          Check how it ends: status, outcome and the steps it ran
          {!ended ? <span className="block text-[var(--wf-ink-3)]">The walk has not ended: the rest of the saved run takes the default answers, with no checks.</span> : null}
        </span>
      </label>
      <Button type="button" size="sm" className="justify-self-start" onClick={submit} disabled={save.isPending || !name.trim() || answers.length === 0}>
        {save.isPending ? <Loader2Icon className="size-3.5 animate-spin" /> : <SaveIcon className="size-3.5" />} Save scenario
      </Button>
      <Problem message={failure} />
      {saved ? <SavedScenarioReport saved={saved} same="Running it takes the same path as this walk." other="Running it takes another path than this walk: open it to see where." onOpen={onOpen} /> : null}
    </PanelSection>
  )
}
