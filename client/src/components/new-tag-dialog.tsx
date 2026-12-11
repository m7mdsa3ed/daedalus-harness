/* eslint-disable react-refresh/only-export-components */
/* "New tag…" from a thread's menu: a title and an icon, asked in one small
   dialog. Shaped like prompt-dialog.tsx — one provider at the root, a hook
   that resolves with the answer or null — because the menu that opens it is
   built in a hook (`useThreadRowActions`) with nowhere to render a dialog of
   its own. The caller creates the tag; this only asks. The id is the
   server's to mint and the description is Settings › Thread tags' to add. */
import * as React from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { TagIconPicker } from "@/components/tag-icon-picker"

interface NewTagOptions {
  description?: string
}

export interface NewTagAnswer {
  title: string
  icon: string
}

/** Resolves with the trimmed title and the picked icon, or null if cancelled. */
type NewTagFn = (options?: NewTagOptions) => Promise<NewTagAnswer | null>

const NewTagCtx = React.createContext<NewTagFn>(() => Promise.resolve(null))

/** `const answer = await newTag({ description: "…" })` */
export function useNewTag(): NewTagFn {
  return React.useContext(NewTagCtx)
}

export function NewTagProvider({ children }: { children: React.ReactNode }) {
  const [pending, setPending] = React.useState<
    (NewTagOptions & { resolve: (value: NewTagAnswer | null) => void }) | null
  >(null)
  const [title, setTitle] = React.useState("")
  const [icon, setIcon] = React.useState("tag")

  const ask = React.useCallback<NewTagFn>(
    (options = {}) =>
      new Promise((resolve) => {
        setTitle("")
        setIcon("tag")
        setPending({ ...options, resolve })
      }),
    []
  )

  const settle = (value: NewTagAnswer | null) => {
    pending?.resolve(value)
    setPending(null)
  }

  const trimmed = title.trim()
  // An untitled tag is refused at the button, as the prompt refuses an empty name.
  const submit = () => trimmed && settle({ title: trimmed, icon })

  return (
    <NewTagCtx.Provider value={ask}>
      {children}
      <ResponsiveDialog open={pending !== null} onOpenChange={(open) => !open && settle(null)}>
        <ResponsiveDialogContent className="sm:max-w-md">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle>New tag</ResponsiveDialogTitle>
          </ResponsiveDialogHeader>
          {pending?.description && (
            <ResponsiveDialogDescription>{pending.description}</ResponsiveDialogDescription>
          )}
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              submit()
            }}
          >
            <Input
              autoFocus
              value={title}
              placeholder="Tag title — Urgent"
              aria-label="Title"
              onChange={(e) => setTitle(e.target.value)}
            />
            <TagIconPicker value={icon} onPick={setIcon} />
          </form>
          <ResponsiveDialogFooter>
            <Button variant="outline" onClick={() => settle(null)}>
              Cancel
            </Button>
            <Button disabled={!trimmed} onClick={submit}>
              Add tag
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </NewTagCtx.Provider>
  )
}
