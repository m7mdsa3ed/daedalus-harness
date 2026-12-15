import * as React from "react"
import { Navigate, useNavigate, useParams } from "react-router"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { type ServerSettings, type SkillDef } from "@/lib/settings"
import { useInvalidateCatalog, useLibrarySkillContent, useSkills } from "@/lib/queries/catalog"
import { FIELD_GRID, FormPageHeader, PageForm, Field, FormActions, FormSection, Segmented } from "./primitives"
import { sectionMeta } from "./sections"
import { useSettingsPage } from "./layout"
import { LibraryImportPage, LibrarySection, saveLibraryEntry } from "./library"
import { captureError, type InlineError } from "@/lib/errors"
import { settingsPath } from "@/lib/router"

export function SkillsPage() {
  const { settings } = useSettingsPage()
  const invalidate = useInvalidateCatalog()
  const meta = sectionMeta("skills")
  const skills = useSkills()
  return (
    <LibrarySection
      meta={meta}
      items={skills}
      endpoint="/api/skills"
      noun="skill"
      /* The mono line under the name: the directory for one the user keeps, and
         the one word that says this install owns this one. */
      rowHandle={(s) => (s.source === "managed" ? "authored here" : s.path ?? "")}
      subtitle={(s) => [s.description, s.path].filter(Boolean).join(" ")}
      rowDetail={(s) => s.description || s.path || ""}
      rowBadges={(s) => (
        <Badge variant={s.source === "managed" ? "secondary" : "outline"}>
          {s.source === "managed" ? "Authored" : "Directory"}
        </Badge>
      )}
      badgesLabel="Source"
      filterFields={[
        {
          id: "source",
          label: "Source",
          of: (s) => (s.source === "managed" ? "Authored here" : "Directory on the server"),
        },
      ]}
      settings={settings}
      refresh={() => invalidate("skills")}
      slice="skills"
    />
  )
}

export function SkillImportPage() {
  const invalidate = useInvalidateCatalog()
  return <LibraryImportPage meta={sectionMeta("skills")} kind="skills" endpoint="/api/skills" noun="skill" refresh={() => invalidate("skills")} />
}

export function SkillFormPage() {
  const { entryId } = useParams()
  const navigate = useNavigate()
  const { settings } = useSettingsPage()
  const invalidate = useInvalidateCatalog()
  const skills = useSkills()
  const skill = entryId === "new" ? null : skills.find((item) => item.id === entryId)
  /* The body is fetched only for the row being opened: the list never carries
     it, and an external skill's text is read off disk when the row is. */
  const full = useLibrarySkillContent(skill?.source === "managed" ? skill.id : undefined)
  if (entryId !== "new" && !skill) return <Navigate to={settingsPath("skills")} replace />
  /* A managed row opens once its body has arrived. Rendering the editor from an
     empty body and filling it a moment later would flash empty — and a reader
     who typed in that window would have their own text saved over. */
  if (skill?.source === "managed" && !full) {
    return <FormPageHeader title={`Edit ${skill.name}`} description="Loading the skill…" onBack={() => void navigate(settingsPath("skills"))} />
  }
  return (
    <SkillForm
      skill={skill ?? null}
      content={full?.content ?? ""}
      settings={settings}
      onDone={async (saved) => {
        if (saved) await invalidate("skills")
        void navigate(settingsPath("skills"))
      }}
    />
  )
}

type Source = "managed" | "external"

function SkillForm({
  skill,
  content,
  settings,
  onDone,
}: {
  skill: SkillDef | null
  content: string
  settings: ServerSettings
  onDone: (saved: boolean) => void
}) {
  const [form, setForm] = React.useState(() => ({
    source: (skill?.source ?? "managed") as Source,
    name: skill?.name ?? "",
    description: skill?.description ?? "",
    path: skill?.path ?? "",
    content: skill && skill.source === "managed" ? content : "",
  }))
  const [busy, setBusy] = React.useState(false)
  const [saveError, setSaveError] = React.useState<InlineError | null>(null)
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }))
  const managed = form.source === "managed"

  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setSaveError(null)
    try {
      /* The server's union is exact, so the payload is too: a managed row sends
         no path, an external one no body. Switching a skill's source is one
         save, and the save is what moves its directory. */
      await saveLibraryEntry(
        settings,
        "/api/skills",
        skill?.id,
        managed
          ? { source: "managed", name: form.name, description: form.description, content: form.content, files: [] }
          : { source: "external", name: form.name, description: form.description, path: form.path.trim() },
      )
      onDone(true)
    } catch (err) {
      setSaveError(captureError(err, "Couldn't save the skill"))
      setBusy(false)
    }
  }

  return (
    <>
      <FormPageHeader
        title={skill ? `Edit ${skill.name}` : "New skill"}
        description={
          managed
            ? "Write the SKILL.md here; the harness writes it into every project a linked thread runs in."
            : "Register a skill directory that already exists on the server."
        }
        onBack={() => onDone(false)}
      />
      <PageForm
        onSubmit={save}
        aiBuilder={
          managed
            ? {
                title: "skill",
                value: { name: form.name, description: form.description, content: form.content },
                onApply: (value) => setForm((current) => ({ ...current, ...value })),
                schema: {
                  type: "object",
                  properties: {
                    name: { type: "string", description: "Short skill name; it is also the directory name.", examples: ["release-notes"] },
                    description: {
                      type: "string",
                      description: "One line saying when the skill applies. It is everything the agent sees until it loads the skill.",
                      examples: ["Write release notes from a git range"],
                    },
                    content: {
                      type: "string",
                      description: "The SKILL.md body — markdown instructions the agent follows once it loads the skill.",
                    },
                  },
                  required: ["name", "description", "content"],
                  additionalProperties: false,
                },
              }
            : undefined
        }
      >
        <FormSection id="source" label="Where it lives">
          <Field
            label="Source"
            hint={
              managed
                ? "Authored here: this install owns the text, keeps a copy under data/skills, and writes it into the project at spawn."
                : "Directory: the harness symlinks the folder you name and never writes to it, so the files stay yours and deleting the row leaves them alone."
            }
          >
            <Segmented
              label="Source"
              value={form.source}
              onChange={(source) => set({ source: source as Source })}
              options={[
                { value: "managed", label: "Authored here" },
                { value: "external", label: "Directory on the server" },
              ]}
            />
          </Field>
        </FormSection>

        <FormSection id="identity" label="Identity">
          <div className={FIELD_GRID}>
            <Field label="Name" hint="Also the directory name the project sees.">
              <Input value={form.name} onChange={(e) => set({ name: e.target.value })} required />
            </Field>
            {!managed && (
              <Field label="Directory" hint="Path on the server holding SKILL.md — symlinked into the project.">
                <Input
                  value={form.path}
                  onChange={(e) => set({ path: e.target.value })}
                  placeholder="/home/me/.claude/skills/my-skill"
                  className="font-mono"
                  required
                />
              </Field>
            )}
          </div>
          <Field
            label="Description"
            hint="Drawn beside the name in the agent's Skills listing — it is what decides whether the agent loads the skill at all."
          >
            <Input value={form.description} onChange={(e) => set({ description: e.target.value })} required={managed} />
          </Field>
        </FormSection>

        {managed && (
          <FormSection id="body" label="SKILL.md">
            <Field
              label="Body"
              hint="Markdown the agent reads when it loads the skill. The frontmatter is written from the fields above, so both readers of a skill see the same name and description."
            >
              <Textarea
                value={form.content}
                onChange={(e) => set({ content: e.target.value })}
                rows={16}
                className="font-mono"
                required
              />
            </Field>
          </FormSection>
        )}

        <FormActions busy={busy} onCancel={() => onDone(false)} error={saveError} />
      </PageForm>
    </>
  )
}
