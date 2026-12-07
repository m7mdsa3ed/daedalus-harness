/* A new signal: start from a template or a blank canvas, on an owner — the
   project its threads work in and the (profile, agent) pair its Agent turn
   steps spawn on. Lands in the builder as a draft; nothing runs until it is
   published and switched on. */
import * as React from "react"
import { useNavigate } from "react-router"
import {
  ActivityIcon,
  BellRingIcon,
  BookOpenIcon,
  BotIcon,
  BugIcon,
  ClockIcon,
  FileIcon,
  FlaskConicalIcon,
  GitPullRequestIcon,
  HandIcon,
  InboxIcon,
  KanbanIcon,
  PackageIcon,
  RadioIcon,
  ScrollTextIcon,
  SearchIcon,
  WebhookIcon,
  type LucideIcon,
} from "lucide-react"

import { Button } from "@/components/ui/busy-button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { INSET } from "@/components/settings/primitives"
import { reportError } from "@/lib/errors"
import { useProjects } from "@/lib/queries/catalog"
import { useSignalTemplates, useSignalWrites, type SignalTemplateCategory } from "@/lib/queries/signals"
import { toast } from "@/lib/toast"
import { cn } from "@/lib/utils"
import { signalPath } from "./status"

const ICONS: Record<string, LucideIcon> = {
  "pr-review": GitPullRequestIcon,
  "bug-triage": BugIcon,
  "inbox-reply": InboxIcon,
  "daily-standup": ClockIcon,
  "test-on-push": FlaskConicalIcon,
  "release-notes": ScrollTextIcon,
  "dependency-audit": PackageIcon,
  "failed-turn-followup": BellRingIcon,
  "permission-watchdog": HandIcon,
  "board-card-agent": BotIcon,
  "board-card-triage": KanbanIcon,
  "uptime-check": ActivityIcon,
  "webhook-agent": WebhookIcon,
  "docs-drift": BookOpenIcon,
  "research-brief": SearchIcon,
}

const CATEGORIES: Array<{ id: SignalTemplateCategory | "all"; label: string }> = [
  { id: "all", label: "All" },
  { id: "code", label: "Code" },
  { id: "agents", label: "Agents" },
  { id: "board", label: "Board" },
  { id: "ops", label: "Ops" },
  { id: "inbox", label: "Inbox" },
]

const TRIGGER_LABEL: Record<string, string> = { manual: "Started by hand", webhook: "Webhook", event: "On an event", schedule: "On a schedule", poll: "Polls a source" }

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 62)

export function NewSignalDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const data = useSignalTemplates().data
  // A server built before templates listed their steps sends none: read that as no steps, not a crash.
  const templates = React.useMemo(() => (data?.templates ?? []).map((t) => ({ ...t, steps: t.steps ?? [] })), [data])
  const projects = useProjects()
  const writes = useSignalWrites()
  const navigate = useNavigate()

  const [template, setTemplate] = React.useState<string>("")
  const [category, setCategory] = React.useState<SignalTemplateCategory | "all">("all")
  const [query, setQuery] = React.useState("")
  const shown = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    return templates.filter(
      (t) =>
        (category === "all" || !t.category || t.category === category) &&
        (!q || [t.name, t.description, ...(t.steps ?? []).map((st) => `${st.name} ${st.notes}`)].join(" ").toLowerCase().includes(q))
    )
  }, [templates, category, query])
  const [name, setName] = React.useState("")
  const [projectId, setProjectId] = React.useState("")

  React.useEffect(() => {
    if (!open) return
    setProjectId((v) => v || projects[0]?.id || "")
  }, [open, projects])

  const chosen = templates.find((t) => t.slug === template)
  const slug = slugify(name || chosen?.slug || "")
  const ready = !!projectId && (chosen ? true : slug.length >= 2)

  const create = async () => {
    try {
      const owner = { projectId }
      const res = chosen
        ? await writes.install.mutateAsync({ slug: chosen.slug, ...owner })
        : await writes.create.mutateAsync({ slug, name: name.trim(), ...owner })
      onOpenChange(false)
      void navigate(signalPath(res.signal.id))
    } catch (err) {
      toast.error(reportError(err, "new signal").title)
    }
  }

  const pick = <T extends { id: string; name: string }>(label: string, value: string, set: (v: string) => void, list: T[]) => (
    <label className="grid gap-1 text-xs text-muted-foreground">
      {label}
      <Select value={value} onValueChange={(v) => v && set(v)}>
        <SelectTrigger className="w-full">
          <SelectValue>{list.find((x) => x.id === value)?.name ?? "Pick one"}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {list.map((x) => (
            <SelectItem key={x.id} value={x.id}>
              {x.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>New signal</DialogTitle>
          <DialogDescription>A template is a starting point; every step stays editable in the builder.</DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 gap-3 @container">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap gap-1" role="tablist" aria-label="Template category">
              {CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  role="tab"
                  aria-selected={category === c.id}
                  onClick={() => setCategory(c.id)}
                  className={cn(
                    "h-7 rounded-md px-2.5 text-xs font-medium transition-colors",
                    category === c.id ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  )}
                >
                  {c.label}
                </button>
              ))}
            </div>
            <div className="relative ml-auto w-full @md:w-48">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search templates" className="h-8 pl-8 text-sm" />
            </div>
          </div>
          {/* Padded by the ring's width (and pulled back by it) so a selected card's ring is not clipped by the scroller. */}
          <div className="-m-1 grid max-h-[46vh] gap-2 overflow-y-auto p-1 @md:grid-cols-2">
            <button
              type="button"
              onClick={() => setTemplate("")}
              className={cn("flex items-start gap-3 p-3 text-left transition-colors hover:bg-muted/50", INSET, template === "" && "ring-2 ring-primary")}
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                <FileIcon className="size-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium">Blank</span>
                <span className="block text-xs text-muted-foreground">A manual trigger and an empty canvas.</span>
              </span>
            </button>
            {shown.map((t) => {
              const Icon = ICONS[t.slug] ?? RadioIcon
              return (
                <button
                  key={t.slug}
                  type="button"
                  disabled={!!t.existing}
                  onClick={() => setTemplate(t.slug)}
                  className={cn("flex items-start gap-3 p-3 text-left transition-colors hover:bg-muted/50 disabled:opacity-50", INSET, template === t.slug && "ring-2 ring-primary")}
                >
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                    <Icon className="size-4" />
                  </span>
                  <span className="min-w-0">
                    <span className="flex items-center gap-2 text-sm font-medium">
                      <span className="truncate">{t.name}</span>
                      {t.existing && <span className="shrink-0 text-[11px] font-normal text-muted-foreground">installed</span>}
                    </span>
                    <span className="line-clamp-2 text-xs text-muted-foreground">{t.description}</span>
                    {/* An older server sends neither field: say nothing rather than "0 steps". */}
                    {t.trigger || t.steps?.length ? (
                      <span className="mt-1 block text-[11px] text-muted-foreground/80">
                        {[t.trigger ? (TRIGGER_LABEL[t.trigger] ?? t.trigger) : null, t.steps?.length ? `${t.steps.length} steps` : null].filter(Boolean).join(" · ")}
                      </span>
                    ) : null}
                  </span>
                </button>
              )
            })}
            {shown.length === 0 && <p className="p-3 text-xs text-muted-foreground @md:col-span-2">No template matches.</p>}
          </div>
          {chosen && chosen.steps?.length > 0 && (
            <div className={cn("grid gap-2 p-3", INSET)}>
              <div className="text-xs font-medium text-foreground">What it does, step by step</div>
              <ol className="grid gap-1.5">
                {chosen.steps.map((st, i) => (
                  <li key={i} className="grid grid-cols-[1.25rem_1fr] gap-x-2 text-xs">
                    <span className="grid size-5 place-items-center rounded-full bg-muted font-mono text-[10px] text-muted-foreground">{i + 1}</span>
                    <span className="min-w-0">
                      <span className="font-medium text-foreground">{st.name}</span>
                      <span className="text-muted-foreground"> {st.notes}</span>
                    </span>
                  </li>
                ))}
              </ol>
              {chosen.setup.length > 0 && <p className="text-[11px] text-muted-foreground">Needs: {chosen.setup.join("; ")}</p>}
            </div>
          )}
        </div>
        <div className="grid gap-3 @panel-sm:grid-cols-2">
          {!chosen && (
            <label className="grid gap-1 text-xs text-muted-foreground @panel-sm:col-span-2">
              Name
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Release notes on tag" />
              {slug && <span className="font-mono">{slug}</span>}
            </label>
          )}
          {pick("Project", projectId, setProjectId, projects)}
          <p className="self-end text-[11px] text-muted-foreground">Each Agent turn step picks its own agent and profile; empty uses the project's default.</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!ready} onClick={create}>
            Create draft
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
