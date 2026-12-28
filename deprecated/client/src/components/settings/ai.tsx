/* ── AI helpers ──
 *
 * The model calls the harness makes *for you* rather than *as a thread*: the
 * composer's Enhance button, and source control's two drafts. They were one
 * group buried at the top of General, between the servers this device knows and
 * the browser's idea of the page's security — which is where the first one
 * landed when it was the only one, and no longer says what it is.
 *
 * They get a section because they are now a family with a rule: each of these
 * is a habit of the hand typing, not a property of a thread, so each keeps its
 * own device-local pick (`lib/ai-picks.ts`) and every one of them is one
 * side-effect-free completion on the server (`server/src/ai.ts`) rather than a
 * turn on a thread's agent. Nothing here is journaled, queued or billed to a
 * thread; the API key never leaves the server.
 *
 * Layout: ONE DataTable of helpers. Desktop: helper | Profile | Model | Status,
 * the two pickers inline in the row. A narrow panel: a row per helper (mark,
 * name, "Runs on X · Y", chevron) whose tap opens the helper's own page
 * (`AiHelperPage`) holding the same two pickers — a select in a 320px row has
 * no room to be a target.
 *
 * The one thing below the table is a line, not a card: first-message
 * classification is a property of the decision lane and is set on that row's
 * page, so a page of *pickers* keeps only a pointer to it.
 */
import * as React from "react"
import { Navigate, useNavigate, useParams } from "react-router"
import { AudioLines, ChevronRight, FileJson2, GitBranchIcon, Mic, Scale, Sparkles, SquareTerminal, type LucideIcon } from "lucide-react"

import { ModelIcon, ProfileIcon } from "@/components/entity-icon"
import { ChoicePanel, modelChoiceDetails } from "@/components/config-menu"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { DataTable, TitleCell } from "@/components/ui/data-table"
import { useTableFilter } from "@/lib/use-table-filter"
import { Empty } from "@/components/empty"
import { aiCapable, enhancePick, formBuilderPick, gitPick, modelPickLabel, type AiPick } from "@/lib/ai-picks"
import { useFeature } from "@/lib/queries/surfaces"
import {
  useDecisionPrompt,
  useDecisionRouting,
  useDecisionThresholds,
  useSetDecisionRouting,
  useSetDecisionThresholds,
  useSetSideModel,
  useSideModel,
  type DecisionQuestion,
  type SideLane,
} from "@/lib/queries/side-models"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { setAssistantPrefs, useAssistantPrefs, type AssistantGesture } from "@/lib/assistant-prefs"
import { motionSupported, requestMotionPermission, useMotionGesture } from "@/lib/motion-gesture"
import { hasWebSpeech } from "@/hooks/use-dictation"
import { setComposerPrefs, useComposerPrefs } from "@/lib/composer-prefs"
import { api, ApiError, chatModels, type ModelKind, type Profile } from "@/lib/settings"
import { useServer } from "@/lib/server-context"
import { ErrorNote } from "@/components/error-note"
import { inlineFromQuery } from "@/lib/errors"
import { toast } from "@/lib/toast"
import { useProfiles } from "@/lib/queries/catalog"
import type { ColumnDef } from "@/lib/table"
import { cn } from "@/lib/utils"
import { settingsFormPath, settingsPath } from "@/lib/router"
import { CARD, Field, FormActions, FormPageHeader, FormSection, INSET, PageForm, PageHeader, Row, Section, StatusBadge } from "./primitives"
import { sectionMeta } from "./sections"

/** One helper: where it shows up, what it does, and the pick that decides what
    it runs on. Every helper asks the same two questions — which profile, which
    of its models — so there is one table and not one block per helper; what
    differs is only the words. */
/** A helper's pick is one of two kinds, and the difference is not cosmetic: a
    device pick is a habit of the hand and lives in local storage, while a lane's
    pair is a row inside a profile — so it belongs to the install and lives on
    the server. The union is what stops one being drawn with the other's pickers. */
type HelperBase = {
  id: string
  label: string
  icon: LucideIcon
  name: string
  subtitle: string
  modelTitle: string
}
type DeviceHelper = HelperBase & { pick: AiPick }
type LaneHelper = HelperBase & { lane: SideLane }
type Helper = DeviceHelper | LaneHelper

const HELPERS: Helper[] = [
  {
    id: "enhance",
    label: "Composer",
    icon: Sparkles,
    pick: enhancePick,
    name: "Enhance prompts",
    subtitle: "The profile whose endpoint rewrites the composer's drafts. The box is replaced, unsent — sending is still yours.",
    modelTitle: "Enhance model",
  },
  {
    id: "forms",
    label: "Forms",
    icon: FileJson2,
    pick: formBuilderPick,
    name: "Build forms",
    subtitle: "The model that chats through schema-backed forms and drafts values for review. Applied values remain an unsaved draft until you save the form.",
    modelTitle: "Form builder model",
  },
  {
    id: "completion",
    label: "Composer",
    icon: SquareTerminal,
    lane: "completion",
    name: "Complete what you type",
    subtitle:
      "The fill-in-the-middle model that finishes the line in the composer — a prompt, or a `!` command — drawn as ghost text at the caret, accepted with Tab. One request per pause, never a turn and never journaled.",
    modelTitle: "Completion model",
  },
  {
    id: "decision",
    label: "New threads",
    icon: Scale,
    lane: "decision",
    name: "Pick a persona from the first message",
    subtitle:
      "The install's decision model (System One): it reads a new thread's first message and scores each persona, answering with probabilities instead of text. Global, never a thread's helper model. With none chosen nothing is classified, and a chat model is never used instead.",
    modelTitle: "Decision model",
  },
  {
    id: "transcription",
    label: "Voice note",
    icon: Mic,
    lane: "transcription",
    name: "Turn a voice note into text",
    subtitle:
      "The speech-to-text model the composer's voice note sends its recording to — any profile model of kind transcription (OpenAI, Groq, Cohere, or a local vLLM). With none in any profile the note stays the browser's own recogniser.",
    modelTitle: "Transcription model",
  },
  {
    id: "assistant",
    label: "Assistant",
    icon: AudioLines,
    lane: "assistant",
    name: "Control the harness by voice",
    subtitle:
      "The chat model behind the assistant (the header's voice key, or hold ⌘⇧Space): it hears a request through the voice note's speech-to-text and carries it out on the harness — projects, threads, the board, the library — through the same routes the app calls. Deletes wait for your approval on screen.",
    modelTitle: "Assistant model",
  },
  {
    id: "git",
    label: "Source control",
    icon: GitBranchIcon,
    pick: gitPick,
    name: "Draft commits and branch names",
    subtitle: "The profile that reads a repository's diff to write a commit message or name a branch — in the composer's branch popover and the source-control panel. The diff is read on the server; nothing is sent to the thread.",
    modelTitle: "Source control model",
  },
]

/** What a helper will actually run on. The picks live in module stores, so the
    hooks here are the re-render: without them a pick made in one cell would not
    move its siblings. The answer is the resolved one, not the stored pick — a
    remembered profile that no longer exists reads as what actually runs. */
function useResolved(pick: AiPick) {
  const profiles = useProfiles()
  pick.useProfileId()
  pick.useModelId()
  const picked = pick.resolveProfile(profiles)
  const modelId = pick.resolveModelId(picked)
  return { profiles, picked, modelId, capable: aiCapable(profiles) }
}

/** A device helper calls chat models only. The model it would run on that is
    not one — the pick, or the profile default it falls to — is said here and on
    the server (`assertModelKind`), never swapped for another model. */
function wrongKind(picked: Profile | null, modelId: string): ModelKind | null {
  if (!picked) return null
  const id = modelId || picked.defaultModel || picked.models[0]?.id
  const kind = picked.models.find((m) => m.id === id)?.kind ?? "chat"
  return kind === "chat" ? null : kind
}

function DeviceProfileSelect({ helper, className }: { helper: DeviceHelper; className?: string }) {
  const { picked, capable } = useResolved(helper.pick)
  return (
    <ChoicePanel
      label={`Profile for ${helper.name}`}
      placeholder="Pick a profile"
      value={picked?.id ?? ""}
      choices={capable.map((p) => ({
        value: p.id,
        name: p.name,
        icon: <ProfileIcon profile={p} className="size-4" />,
        note: chatModels(p.models).length === 0 && p.models.length > 0 ? "No chat model" : undefined,
      }))}
      onSelect={(id) => helper.pick.setProfileId(id)}
      className={className}
    />
  )
}

function DeviceModelSelect({ helper, className }: { helper: DeviceHelper; className?: string }) {
  const { picked, modelId } = useResolved(helper.pick)
  /* A profile that serves no models has nothing to pick: say what runs. */
  if (!picked || picked.models.length === 0) {
    return <span className="text-sm text-muted-foreground">Profile default</span>
  }
  return (
    <ChoicePanel
      label={helper.modelTitle}
      value={modelId || DEFAULT_MODEL}
      choices={[
        { value: DEFAULT_MODEL, name: "Profile default" },
        ...picked.models.map((m) => ({
          value: m.id,
          name: m.label,
          icon: <ModelIcon iconUrl={m.iconUrl} className="size-4" />,
          group: m.group || undefined,
          details: modelChoiceDetails(m),
          note: (m.kind ?? "chat") === "chat" ? undefined : "Not a chat model",
        })),
      ]}
      onSelect={(id) => helper.pick.setModelId(id === DEFAULT_MODEL ? "" : id)}
      className={className}
    />
  )
}

const DEFAULT_MODEL = "__default__"

function DeviceStatus({ helper }: { helper: DeviceHelper }) {
  const { picked, modelId } = useResolved(helper.pick)
  if (!picked) return <StatusBadge tone="warn">No profile</StatusBadge>
  const kind = wrongKind(picked, modelId)
  return kind ? (
    <span title={`A ${kind} model cannot answer this helper; pick a chat model.`}>
      <StatusBadge tone="warn">Not chat</StatusBadge>
    </span>
  ) : (
    <StatusBadge tone="ok">Ready</StatusBadge>
  )
}

/** "Runs on X · Y" — the narrow row's status line. */
function DeviceRunsOn({ helper }: { helper: DeviceHelper }) {
  const { picked, modelId } = useResolved(helper.pick)
  return picked ? (
    <span className="text-foreground/80">Runs on {picked.name} · {modelPickLabel(picked, modelId)}</span>
  ) : (
    <span>No profile picked</span>
  )
}

/* ── A lane's pickers ──
   The same two questions, answered on the server. The candidates are the pairs
   the catalogue already proves (a completion model with its wire, a decision
   model with its own), so the profile list is the distinct profiles among them
   and the model list is that profile's — no catalogue read, and nothing offered
   that the lane could not call. */

function LaneProfileSelect({ helper, className }: { helper: LaneHelper; className?: string }) {
  const lane = helper.lane
  const model = useSideModel(lane)
  const set = useSetSideModel(lane)
  const catalog = useProfiles()
  const profiles = React.useMemo(() => {
    const seen = new Map<string, string>()
    for (const candidate of model.candidates) {
      if (!seen.has(candidate.profileId)) seen.set(candidate.profileId, candidate.profileName)
    }
    return [...seen].map(([id, name]) => ({ id, name }))
  }, [model.candidates])

  if (profiles.length === 0) {
    return <span className="text-sm text-muted-foreground">No {lane} model in any profile</span>
  }
  return (
    <ChoicePanel
      label={`Profile for ${helper.name}`}
      placeholder="Pick a profile"
      value={model.default?.profileId ?? ""}
      choices={profiles.map((profile) => {
        const row = catalog.find((p) => p.id === profile.id)
        return { value: profile.id, name: profile.name, icon: row ? <ProfileIcon profile={row} className="size-4" /> : undefined }
      })}
      onSelect={(id) => {
        /* A profile's first callable model is the pair a profile pick means;
           the model row below narrows it when the profile serves more than one. */
        const first = model.candidates.find((candidate) => candidate.profileId === id)
        if (first) set.mutate({ profileId: first.profileId, model: first.model })
      }}
      className={className}
    />
  )
}

function LaneModelSelect({ helper, className }: { helper: LaneHelper; className?: string }) {
  const lane = helper.lane
  const model = useSideModel(lane)
  const set = useSetSideModel(lane)
  const catalog = useProfiles()
  const mine = model.candidates.filter((candidate) => candidate.profileId === model.default?.profileId)
  if (mine.length === 0) {
    return <span className="text-sm text-muted-foreground">{model.default?.label ?? "No model"}</span>
  }
  const entries = catalog.find((p) => p.id === model.default?.profileId)?.models ?? []
  return (
    <ChoicePanel
      label={helper.modelTitle}
      placeholder="Pick a model"
      value={model.default?.model ?? ""}
      choices={mine.map((candidate) => {
        const entry = entries.find((m) => m.id === candidate.model)
        return {
          value: candidate.model,
          name: candidate.label,
          icon: entry ? <ModelIcon iconUrl={entry.iconUrl} className="size-4" /> : undefined,
          group: entry?.group || undefined,
          details: entry ? modelChoiceDetails(entry) : undefined,
        }
      })}
      onSelect={(id) => {
        const hit = mine.find((candidate) => candidate.model === id)
        if (hit) set.mutate({ profileId: hit.profileId, model: hit.model })
      }}
      className={className}
    />
  )
}

function LaneStatus({ helper }: { helper: LaneHelper }) {
  const model = useSideModel(helper.lane)
  if (!model.default) return <StatusBadge tone="warn">No model</StatusBadge>
  /* It runs either way; the word says whether a person decided or the server
     fell back to the first candidate in the catalogue. */
  return model.source === "explicit" ? (
    <StatusBadge tone="ok">Ready</StatusBadge>
  ) : (
    <StatusBadge tone="neutral">Fallback</StatusBadge>
  )
}

function LaneRunsOn({ helper }: { helper: LaneHelper }) {
  const model = useSideModel(helper.lane)
  return model.default ? (
    <span className="text-foreground/80">Runs on {model.default.profileName} · {model.default.label}</span>
  ) : (
    <span>No model picked</span>
  )
}

/* One name per cell, two implementations: a lane helper never reaches the
   device pickers, and the union on `Helper` is what says so. */
function ProfileSelect({ helper, className }: { helper: Helper; className?: string }) {
  return "lane" in helper ? (
    <LaneProfileSelect helper={helper} className={className} />
  ) : (
    <DeviceProfileSelect helper={helper} className={className} />
  )
}

function ModelSelect({ helper, className }: { helper: Helper; className?: string }) {
  return "lane" in helper ? (
    <LaneModelSelect helper={helper} className={className} />
  ) : (
    <DeviceModelSelect helper={helper} className={className} />
  )
}

function HelperStatus({ helper }: { helper: Helper }) {
  return "lane" in helper ? <LaneStatus helper={helper} /> : <DeviceStatus helper={helper} />
}

function RunsOn({ helper }: { helper: Helper }) {
  return "lane" in helper ? <LaneRunsOn helper={helper} /> : <DeviceRunsOn helper={helper} />
}

const COLUMNS: ColumnDef<Helper, unknown>[] = [
  {
    id: "helper",
    header: "Helper",
    cell: ({ row }) => <TitleCell title={row.original.name} subtitle={row.original.label} />,
    meta: { title: true, className: "w-[26%]" },
  },
  {
    id: "what",
    header: "What it does",
    cell: ({ row }) => (
      <span className="line-clamp-2 text-sm/relaxed text-muted-foreground" title={row.original.subtitle}>
        {row.original.subtitle}
      </span>
    ),
    meta: { className: "hidden @panel-lg:table-cell" },
  },
  {
    id: "profile",
    header: "Profile",
    cell: ({ row }) => <ProfileSelect helper={row.original} className="h-9 pointer-coarse:h-11" />,
    meta: { className: "w-52" },
  },
  {
    id: "model",
    header: "Model",
    cell: ({ row }) => <ModelSelect helper={row.original} className="h-9 pointer-coarse:h-11" />,
    meta: { className: "w-52" },
  },
  {
    id: "status",
    header: "Status",
    cell: ({ row }) => <HelperStatus helper={row.original} />,
    meta: { align: "end", className: "w-24" },
  },
]

/* ── First-message classification: the decision lane's consumer ──
   The model is the lane's pair above — global, one for the install — unless a
   question names its own (`decisionRouting`); questions on the same model share
   one call unless combining is off (`server/src/classify/pipeline.ts`). Each
   question has its own two numbers, its reading of its answer: a distribution
   is not a decision until it clears a floor and leads the runner-up. Written
   when the field is left, not per keystroke, and a value outside 0..1 is
   refused here rather than stored and silently ignored.

   Drawn on the decision helper's **own** page and nowhere else: it is a
   property of that one lane, and four cards of thresholds beside a table of
   nine lane pickers read as a tenth helper. The helpers page keeps a one-line
   pointer to this page (`ClassificationPointer`). */
function ThresholdField({
  label,
  hint,
  value,
  onCommit,
}: {
  label: string
  hint: string
  value: number
  onCommit: (next: number) => void
}) {
  const [draft, setDraft] = React.useState(String(value))
  React.useEffect(() => setDraft(String(value)), [value])
  const parsed = Number(draft)
  const invalid = draft.trim() === "" || !Number.isFinite(parsed) || parsed < 0 || parsed > 1
  return (
    <Field label={label} hint={invalid ? "A number from 0 to 1." : hint}>
      <Input
        type="number"
        inputMode="decimal"
        min={0}
        max={1}
        step={0.05}
        value={draft}
        aria-invalid={invalid}
        aria-label={label}
        className="pointer-coarse:h-11"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (!invalid && parsed !== value) onCommit(parsed)
          else if (invalid) setDraft(String(value))
        }}
      />
    </Field>
  )
}

/** One question's pair of numbers. */
function QuestionThresholds({ question, noun }: { question: DecisionQuestion; noun: string }) {
  const thresholds = useDecisionThresholds(question)
  const set = useSetDecisionThresholds(question)
  const save = (patch: { minProbability?: number; margin?: number }) =>
    set.mutate(patch, { onError: (err) => toast.error(err.message) })
  return (
    <>
      <ThresholdField
        label={`${noun[0]!.toUpperCase()}${noun.slice(1)}: minimum confidence`}
        hint={`The ${noun} it picks must score at least this. Higher means it moves a ${noun} less often.`}
        value={thresholds.minProbability}
        onCommit={(minProbability) => save({ minProbability })}
      />
      <ThresholdField
        label={`${noun[0]!.toUpperCase()}${noun.slice(1)}: lead over the runner-up`}
        hint="And beat the next label by at least this much. A near tie is the pick that costs most to get wrong."
        value={thresholds.margin}
        onCommit={(margin) => save({ margin })}
      />
    </>
  )
}

/** Which decision model one question is asked of: Auto (the lane's pair) or
    any decision model a profile holds. Picked on the server, so every device
    routes the same way. */
function QuestionModel({ question, noun }: { question: DecisionQuestion; noun: string }) {
  const lane = useSideModel("decision")
  const routing = useDecisionRouting(true)
  const set = useSetDecisionRouting()
  const own = routing.questions[question]
  const index = own ? lane.candidates.findIndex((c) => c.profileId === own.profileId && c.model === own.model) : -1
  const auto = lane.default ? `Auto — ${lane.default.label}` : "Auto"
  return (
    <Field
      label={`${noun[0]!.toUpperCase()}${noun.slice(1)}: decision model`}
      hint={`Auto asks the decision model above. Pick another to ask the ${noun} question of it instead.`}
    >
      <Select
        value={index >= 0 ? String(index) : "auto"}
        onValueChange={(value: string | null) => {
          const hit = value && value !== "auto" ? lane.candidates[Number(value)] : undefined
          set.mutate(
            { questions: { [question]: hit ? { profileId: hit.profileId, model: hit.model } : null } },
            { onError: (err) => toast.error(err.message) },
          )
        }}
      >
        <SelectTrigger className="w-full pointer-coarse:h-11" aria-label={`Decision model for the ${noun} question`}>
          <SelectValue>{own ? `${own.label} · ${own.profileName}` : auto}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="auto">{auto}</SelectItem>
          {lane.candidates.map((c, i) => (
            <SelectItem key={`${c.profileId}\u0000${c.model}`} value={String(i)}>
              <span className="truncate">{c.label} · {c.profileName}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  )
}

/** One call for the questions that share a model, or one call each. */
function CombineQuestions() {
  const routing = useDecisionRouting(true)
  const set = useSetDecisionRouting()
  return (
    <Row
      title="Combine questions on the same model"
      subtitle={
        routing.combine
          ? "Questions asked of the same decision model go in one call. Questions on different models are asked side by side."
          : "Every question is its own call, even on the same model, so one question's labels never crowd another's."
      }
    >
      <Switch
        checked={routing.combine}
        onCheckedChange={(combine: boolean) => set.mutate({ combine }, { onError: (err) => toast.error(err.message) })}
        aria-label="Combine questions on the same model"
      />
    </Row>
  )
}

function ClassificationSettings() {
  const lane = useSideModel("decision")
  const perQuestion = useFeature("decisionRouting")
  const routing = useFeature("classifyAhead")
  const suggesting = useFeature("projectSuggest")
  const canShowPrompt = useFeature("personaPrompt")
  const [showPrompt, setShowPrompt] = React.useState(false)
  const prompt = useDecisionPrompt(canShowPrompt && showPrompt, routing)
  return (
    <Section
      label="First-message classification"
      hint={
        lane.default
          ? `A new thread's first message is read by ${lane.default.label} on ${lane.default.profileName}${
              perQuestion ? " (or the model a question names below)" : ""
            }${
              routing ? ", while it is still being typed," : ""
            } to pick the persona${
              routing ? " and, among a profile's routable models, the model" : ""
            } that answers it${
              suggesting ? ", and to suggest another project when the words read as belonging there (never moved without you)" : ""
            }. It only moves what nobody picked, and a project can turn either off in Settings › Projects.`
          : "No decision model is available, so nothing is classified. Add a model of kind decision to a profile and pick it in the row above."
      }
    >
      {perQuestion && <CombineQuestions />}
      {perQuestion && <QuestionModel question="persona" noun="persona" />}
      <QuestionThresholds question="persona" noun="persona" />
      {routing && perQuestion && <QuestionModel question="model" noun="model" />}
      {routing && <QuestionThresholds question="model" noun="model" />}
      {suggesting && perQuestion && <QuestionModel question="project" noun="project" />}
      {suggesting && <QuestionThresholds question="project" noun="project" />}
      {canShowPrompt && (
        <Row
          title="Show the prompt"
          subtitle={
            routing
              ? "What the decision model is sent, built from your personas and each profile's routable models."
              : "What the decision model is sent, built from your personas."
          }
        >
          <Switch checked={showPrompt} onCheckedChange={setShowPrompt} aria-label="Show the prompt" />
        </Row>
      )}
      {showPrompt && prompt.error && (
        <ErrorNote error={inlineFromQuery(prompt.error, "Couldn't read the prompt")} onRetry={prompt.refetch} />
      )}
      {showPrompt && prompt.data !== undefined && (
        <pre className={cn(INSET, "max-h-96 overflow-auto p-3 font-mono text-xs whitespace-pre-wrap")}>
          {JSON.stringify(prompt.data, null, 2)}
        </pre>
      )}
    </Section>
  )
}

/* ── The voice note's own settings ──
   Two things the lane's pickers cannot say. **Check** proves the chosen pair
   with a second of silence (`POST /api/transcribe/check`) — reachable,
   authenticated and serving that id — before anyone dictates into it; a
   backend that ran and refused is a reading drawn here, not an error toast.
   **Use the browser on this device** is a device pick (`ComposerPrefs`), so it
   is said apart from the install's choice above it. */
type CheckReading = { ok: boolean; ms: number; error: string | null }

/* How this device summons the assistant (`lib/assistant-prefs.ts`): the model
   above is the install's, everything here is this device's. */
function AssistantDeviceSettings() {
  const prefs = useAssistantPrefs()
  const [denied, setDenied] = React.useState(false)
  const [tested, setTested] = React.useState(false)
  useMotionGesture(prefs.gesture, prefs.sensitivity, prefs.gesture !== "off", () => {
    setTested(true)
    window.setTimeout(() => setTested(false), 1500)
  })
  const pickGesture = async (gesture: AssistantGesture) => {
    /* iOS asks once, and only inside a tap: this tap is the one. */
    if (gesture !== "off" && !(await requestMotionPermission())) {
      setDenied(true)
      return
    }
    setDenied(false)
    setAssistantPrefs({ gesture })
  }
  return (
    <Section label="On this device" hint="How this device opens the assistant. The model above is shared by every device.">
      <Row
        title="Open with a motion"
        subtitle={
          !motionSupported
            ? "This device reports no motion sensors."
            : denied
              ? "Motion access was refused. Allow it for this site in the browser's settings, then pick again."
              : prefs.gesture === "shake"
                ? "Shake the phone three times while the harness is on screen; it opens listening and sends when you pause."
                : prefs.gesture === "twist"
                  ? "Flick the phone around its long side and back while the harness is on screen."
                  : "Off. Only works while the harness is the page on screen — never in a pocket with the screen off."
        }
      >
        <SegmentedControl
          className="w-auto"
          value={prefs.gesture}
          onChange={(gesture) => void pickGesture(gesture)}
          segments={[
            { value: "off", label: "Off" },
            { value: "shake", label: "Shake" },
            { value: "twist", label: "Twist" },
          ]}
        />
      </Row>
      {prefs.gesture !== "off" && (
        <Row title="Sensitivity" subtitle={tested ? "Detected." : "Make the motion now to test it here; this row lights up when it is detected."}>
          {tested && <StatusBadge tone="ok">Detected</StatusBadge>}
          <SegmentedControl
            className="w-auto"
            value={prefs.sensitivity}
            onChange={(sensitivity) => setAssistantPrefs({ sensitivity })}
            segments={[
              { value: "gentle", label: "Gentle" },
              { value: "normal", label: "Normal" },
              { value: "firm", label: "Firm" },
            ]}
          />
        </Row>
      )}
      <Row title="Floating mic button" subtitle="On a phone, a mic button above the page, for when the header is out of reach.">
        <Switch
          checked={prefs.floatingButton}
          onCheckedChange={(on: boolean) => setAssistantPrefs({ floatingButton: on })}
          aria-label="Show a floating mic button on a phone"
        />
      </Row>
      <Row
        title="Send when I stop talking"
        subtitle="Ends listening after a pause and sends. Holding the shortcut always sends on release instead."
      >
        <Switch
          checked={prefs.sendOnSilence}
          onCheckedChange={(on: boolean) => setAssistantPrefs({ sendOnSilence: on })}
          aria-label="Send when I stop talking"
        />
      </Row>
    </Section>
  )
}

function TranscriptionSettings() {
  const settings = useServer()
  const lane = useSideModel("transcription")
  const prefs = useComposerPrefs()
  const [checking, setChecking] = React.useState(false)
  const [reading, setReading] = React.useState<CheckReading | null>(null)
  const [failure, setFailure] = React.useState<string | null>(null)
  const pair = lane.default
  /* A reading is about one pair; picking another makes it stale. */
  const pairKey = pair ? `${pair.profileId}/${pair.model}` : ""
  React.useEffect(() => {
    setReading(null)
    setFailure(null)
  }, [pairKey])

  const check = async () => {
    if (!pair) return
    setChecking(true)
    setReading(null)
    setFailure(null)
    try {
      const query = new URLSearchParams({ profileId: pair.profileId, model: pair.model })
      setReading(await api<CheckReading>(settings, `/api/transcribe/check?${query}`, { method: "POST" }))
    } catch (err) {
      /* The pair cannot be called at all (gone, the wrong kind): not a reading. */
      setFailure(err instanceof ApiError ? (err.serverMessage ?? err.message) : String(err))
    } finally {
      setChecking(false)
    }
  }

  const browserPick = prefs.dictationEngine === "browser"
  return (
    <Section
      label="Voice note"
      hint="The composer's voice note sends its recording to the model above. With none chosen it uses the browser's own recogniser."
    >
      <Row
        title="Check the model"
        subtitle={
          !pair
            ? "Pick a transcription model first."
            : reading?.ok
              ? `${pair.label} answered in ${(reading.ms / 1000).toFixed(1)}s.`
              : reading
                ? reading.error
                : failure
                  ? failure
                  : `Sends a second of silence to ${pair.label} on ${pair.profileName}.`
        }
      >
        {reading && <StatusBadge tone={reading.ok ? "ok" : "warn"}>{reading.ok ? "Works" : "Refused"}</StatusBadge>}
        {failure && <StatusBadge tone="warn">Can't call</StatusBadge>}
        <Button type="button" variant="outline" size="sm" disabled={!pair || checking} onClick={() => void check()}>
          {checking ? "Checking…" : "Check"}
        </Button>
      </Row>
      <Row
        title="Use the browser on this device"
        subtitle={
          !hasWebSpeech
            ? "This browser has no speech recognition, so its notes always use the model."
            : browserPick
              ? "Notes on this device stay in the browser, phrase by phrase, even with a model chosen."
              : "Off: notes use the model when one is chosen. On keeps the browser's recogniser here."
        }
      >
        <Switch
          checked={browserPick}
          disabled={!hasWebSpeech}
          onCheckedChange={(on: boolean) => setComposerPrefs({ dictationEngine: on ? "browser" : "auto" })}
          aria-label="Use the browser's speech recognition on this device"
        />
      </Row>
    </Section>
  )
}

/** The sentence the helpers page says where the classification card used to be.
    It is a *property* of the decision lane, not a helper, so it is set on that
    row's own page (`AiHelperPage`) and said here once rather than drawn here —
    the thresholds, the per-question model and the prompt are four cards of
    settings for one lane, which made them read as a tenth helper. */
function ClassificationPointer() {
  const navigate = useNavigate()
  const lane = useSideModel("decision")
  const decision = HELPERS.find((h) => h.id === "decision")!
  return (
    <Section>
      <LinkRow
        title="First-message classification"
        subtitle={
          lane.default
            ? `What ${lane.default.label} on ${lane.default.profileName} does with a first message: its thresholds, the model each question is asked of, and the exact prompt. Set on the decision row above.`
            : "No decision model is available, so nothing is classified. Add a model of kind decision to a profile and pick it in the row above; its thresholds are set on that row's page."
        }
        onClick={() => void navigate(settingsFormPath("ai", decision.id))}
      />
    </Section>
  )
}

/** A row that goes somewhere, drawn like a `Row` so a section of links and a
    section of settings read as the same object. The whole card is the target
    rather than a trailing button, because there is nothing to change in place. */
function LinkRow({ title, subtitle, onClick }: { title: string; subtitle: string; onClick: () => void }) {
  return (
    <div className={cn(CARD, "px-3 @panel-sm:px-4")}>
      <button
        type="button"
        onClick={onClick}
        className="flex min-h-12 w-full items-center justify-between gap-x-4 py-3 text-start"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{title}</span>
          <span className="mt-0.5 block text-sm break-words text-muted-foreground">{subtitle}</span>
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
      </button>
    </div>
  )
}

const mark = (helper: Helper) => <helper.icon />

export function AiPage() {
  const meta = sectionMeta("ai")
  const profiles = useProfiles()
  const capable = aiCapable(profiles)
  const navigate = useNavigate()
  const canClassify = useFeature("personaClassify")

  const mobile = React.useMemo(
    () => ({
      renderRow: (helper: Helper) => (
        <button
          type="button"
          onClick={() => void navigate(settingsFormPath("ai", helper.id))}
          className="flex min-h-16 w-full min-w-0 items-center gap-3 text-start"
          aria-label={`Change what ${helper.name.toLowerCase()} runs on`}
        >
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4">
            <helper.icon />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{helper.name}</span>
            <span className="block truncate text-sm text-muted-foreground">
              <RunsOn helper={helper} />
            </span>
          </span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
        </button>
      ),
    }),
    [navigate],
  )

  /* The voice-note lane exists only on a server that has it; an older one
     would answer its GET with a 404 drawn as "no model". */
  const hasTranscription = useFeature("transcription")
  const hasAssistant = useFeature("assistant")
  const helpers = React.useMemo(
    () => HELPERS.filter((h) => (h.id !== "transcription" || hasTranscription) && (h.id !== "assistant" || hasAssistant)),
    [hasTranscription, hasAssistant],
  )
  const f = useTableFilter(helpers, {
    text: (h) => `${h.name} ${h.label} ${h.subtitle}`,
    placeholder: "Search helpers…",
    fields: [{ id: "area", label: "Area", of: (h) => h.label }],
  })

  return (
    <>
      <PageHeader meta={meta} />
      {capable.length === 0 ? (
        /* Absence with a reason, not an empty page: these need a profile with a
           real endpoint behind them, and a virtual Default has none — which is
           also why the buttons themselves stay hidden until one exists. */
        <Empty size="lg" icon={meta.icon}>
          No profile can run these yet. They run against a stored profile's own OpenAI-compatible
          endpoint. Add one under Settings › Profiles and it will be offered here.
        </Empty>
      ) : (
        <Section hint="Device picks are remembered on this device; the composer and decision models are stored on the server, so every device uses the same pair. The API key never leaves the server.">
          <DataTable
            columns={COLUMNS}
            data={f.rows}
            getRowId={(helper) => helper.id}
            mark={mark}
            mobile={mobile}
            pageSize={25}
            emptyIcon={<meta.icon />}
            filtering={f.filtering}
          />
        </Section>
      )}
      {capable.length > 0 && canClassify && <ClassificationPointer />}
    </>
  )
}

/** One helper's pickers on a page of its own — the narrow row's destination. */
export function AiHelperPage() {
  const { entryId } = useParams()
  const navigate = useNavigate()
  const helper = HELPERS.find((h) => h.id === entryId)
  const canClassify = useFeature("personaClassify")
  if (!helper) return <Navigate to={settingsPath("ai")} replace />
  const back = () => void navigate(settingsPath("ai"))
  /* The picks are written as they are chosen (device-local stores), so there is
     nothing to submit: the form's only exit is back. */
  return (
    <>
      <FormPageHeader title={helper.name} description={helper.subtitle} onBack={back} />
      <PageForm onSubmit={(e) => { e.preventDefault(); back() }}>
        <FormSection
          id="runs-on"
          label="Runs on"
          hint={
            "lane" in helper
              ? "Stored on the server, so every device uses the same profile and model. The API key never leaves the server."
              : "Picks are remembered on this device. The API key never leaves the server."
          }
        >
          <Field label="Profile">
            <ProfileSelect helper={helper} />
          </Field>
          <Field
            label="Model"
            hint={
              "lane" in helper
                ? "The models of this kind the profile holds."
                : "Or the profile's own default when nothing is picked."
            }
          >
            <ModelSelect helper={helper} />
          </Field>
        </FormSection>
        {helper.id === "decision" && canClassify && <ClassificationSettings />}
        {helper.id === "transcription" && <TranscriptionSettings />}
        {helper.id === "assistant" && <AssistantDeviceSettings />}
        <FormActions busy={false} done={back} />
      </PageForm>
    </>
  )
}
