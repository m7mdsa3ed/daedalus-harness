/* ── This tab, or a new one ──
   The question the dock asks when a thread nobody has a tab for is clicked
   (`lib/workspace/open-where.ts`), as a dropdown hanging from the row that was
   clicked: two rows, each saying what it does to the tab you are on, and a
   "Remember my choice" that writes the answer into the reader's setting
   (`tabNavigation`, Settings › Appearance › Interface › Tabs, or the sidebar's
   view menu), after which the question is not asked again.

   It is the app's one floating surface (`Panel`), so it keys like every other
   menu: arrows walk the rows, Enter picks, Escape or a click away leaves the
   tab as it was. 1 and 2 pick without moving. The caret starts on the last
   answer given. On a phone the same choice is a bottom sheet (see below). */
import * as React from "react"
import { ArrowRightLeftIcon, SquarePlusIcon } from "lucide-react"

import { MENU_ROW, MenuRow } from "@/components/menu-row"
import {
  Panel,
  PanelCheckboxItem,
  PanelContent,
  PanelItem,
  PanelLabel,
  PanelSeparator,
} from "@/components/ui/panel"
import { Kbd } from "@/components/ui/kbd"
import { Checkbox } from "@/components/ui/checkbox"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { useCoarsePointer, useIsMobile } from "@/hooks/use-device"
import { cn } from "@/lib/utils"
import { setLayoutOption } from "@/lib/layout-options"
import { navigateTo, settingsPath } from "@/lib/router"
import { toast } from "@/lib/toast"
import { answerOpenWhere, lastOpenWhere, useOpenWhereAsk, type OpenWhere } from "@/lib/workspace/open-where"

export function OpenWhereMenu() {
  const ask = useOpenWhereAsk()
  const coarse = useCoarsePointer()
  const isMobile = useIsMobile()
  const [remember, setRemember] = React.useState(false)
  const [open, setOpen] = React.useState(false)
  /* The question shown, held through the close animation: the store clears
     the moment it is answered, and a menu whose rows vanish as it fades is a
     flicker. */
  const [shown, setShown] = React.useState(ask)
  const askId = ask?.id
  React.useEffect(() => {
    if (!ask) {
      setOpen(false)
      return
    }
    setShown(ask)
    setRemember(false)
    setOpen(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the question, not its object
  }, [askId])

  const anchor = React.useMemo(() => {
    const at = shown?.anchor
    if (at?.element?.isConnected) return at.element
    const point = at?.point
    return point
      ? { getBoundingClientRect: () => DOMRect.fromRect({ x: point.x, y: point.y, width: 0, height: 0 }) }
      : undefined
  }, [shown])

  const pick = (answer: OpenWhere) => {
    if (remember) {
      /* "This tab" remembered is `switch`, not `replace`: a thread that is
         already open still comes forward rather than being opened twice. */
      setLayoutOption("tabNavigation", answer === "here" ? "switch" : "newTab")
      toast.success(answer === "here" ? "Threads will open in the tab you are on" : "Threads will open in a new tab", {
        id: "open-where-remembered",
        description: "Change it from the thread list's view menu, or Settings › Appearance › Interface.",
        action: { label: "Settings", onClick: () => navigateTo(`${settingsPath("appearance")}#interface`) },
      })
    }
    answerOpenWhere(answer)
  }

  const current = shown?.current ?? ""
  const hereHint =
    shown?.risk === "busy"
      ? `Replaces “${current}” — still running`
      : shown?.risk === "draft"
        ? `Replaces “${current}” — draft kept`
        : `Replaces “${current}”`
  const first = lastOpenWhere()

  const remembered = (
    <span className="flex min-w-0 flex-col">
      <span>Remember my choice</span>
      <span className="text-xs text-muted-foreground">Change it later in the thread list&rsquo;s view menu</span>
    </span>
  )

  /* ── A phone: a sheet, not a dropdown ──
     The row that was tapped is gone by the time the question is asked — the
     sidebar is a drawer that closes on the tap, and ⌘K closes as its row runs —
     so there is nothing on screen to hang a menu from, and a menu hung from a
     point would sit under the thumb that made it. The same two rows rise from
     the bottom edge instead, where the thumb already is, at a touch target's
     height, with the safe area under them. Swipe down or tap away to leave the
     tab as it was. Keyed on the device's width, like every sheet in the app. */
  if (isMobile) {
    return (
      <ResponsiveDialog
        open={open && !!shown}
        onOpenChange={(next) => {
          if (next) return
          setOpen(false)
          answerOpenWhere(null)
        }}
      >
        <ResponsiveDialogContent showCloseButton={false} bodyClassName="gap-1 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <ResponsiveDialogHeader className="gap-0.5 border-b-0 pb-1">
            <ResponsiveDialogTitle className="text-sm font-medium text-muted-foreground">Open in</ResponsiveDialogTitle>
            <ResponsiveDialogDescription className="line-clamp-2 text-base font-medium text-foreground">
              {shown?.title ?? ""}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <div role="group" aria-label="Where to open it" className="flex flex-col gap-1" data-open-where-menu="">
            <SheetChoice
              icon={<ArrowRightLeftIcon />}
              label="This tab"
              hint={hereHint}
              warn={!!shown?.risk}
              onPick={() => pick("here")}
            />
            <SheetChoice icon={<SquarePlusIcon />} label="New tab" hint={`Keeps “${current}” as it is`} onPick={() => pick("newTab")} />
            <label className="mt-1 flex min-h-12 cursor-pointer items-center gap-3 rounded-3xl px-3 text-sm select-none active:bg-muted [-webkit-tap-highlight-color:transparent]">
              <Checkbox checked={remember} onCheckedChange={(checked) => setRemember(checked === true)} />
              {remembered}
            </label>
          </div>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    )
  }

  return (
    <Panel
      open={open && !!shown}
      onOpenChange={(next) => {
        if (next) return
        setOpen(false)
        /* Escape, a click away, a picked row: a pick has already answered, so
           this is a no-op for it and a dismissal for the rest. */
        answerOpenWhere(null)
      }}
      onOpenChangeComplete={(next) => !next && setShown(null)}
    >
      <PanelContent
        anchor={anchor}
        side="bottom"
        align="start"
        sideOffset={4}
        data-open-where-menu=""
        className="w-auto max-w-[min(22rem,calc(var(--float-w)-1.5rem))] min-w-64"
        initialFocus={() => document.querySelector<HTMLElement>(`[data-open-where="${first}"]`) ?? true}
        /* Back to the row that was clicked, so the keyboard carries on from
           there; a row that has gone (⌘K closed) leaves it to the default. */
        finalFocus={() => (shown?.anchor.element?.isConnected ? shown.anchor.element : true)}
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey) return
          if (event.key === "1" || event.key === "2") {
            event.preventDefault()
            pick(event.key === "1" ? "here" : "newTab")
          }
        }}
      >
        <PanelLabel className="truncate" title={shown?.title}>
          Open “{shown?.title ?? ""}” in
        </PanelLabel>
        <PanelItem data-open-where="here" className={MENU_ROW} onClick={() => pick("here")}>
          <MenuRow
            icon={<ArrowRightLeftIcon />}
            label="This tab"
            hint={hereHint}
            trailing={!coarse ? <Kbd className="mt-0.5 ms-2 self-start">1</Kbd> : undefined}
          />
        </PanelItem>
        <PanelItem data-open-where="newTab" className={MENU_ROW} onClick={() => pick("newTab")}>
          <MenuRow
            icon={<SquarePlusIcon />}
            label="New tab"
            hint={`Keeps “${current}” as it is`}
            trailing={!coarse ? <Kbd className="mt-0.5 ms-2 self-start">2</Kbd> : undefined}
          />
        </PanelItem>
        <PanelSeparator />
        <PanelCheckboxItem checked={remember} onCheckedChange={setRemember}>
          Remember my choice
        </PanelCheckboxItem>
      </PanelContent>
    </Panel>
  )
}

/** One answer on the phone's sheet: a 56px row with its glyph in a tile, the
    consequence under the label in two lines rather than one cut short — on a
    narrow screen "Replaces “…”" is most of what the row says. */
function SheetChoice({
  icon,
  label,
  hint,
  warn = false,
  onPick,
}: {
  icon: React.ReactNode
  label: string
  hint: string
  warn?: boolean
  onPick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onPick}
      className="flex min-h-14 w-full min-w-0 items-center gap-3 rounded-3xl px-3 py-2 text-left outline-none transition-colors select-none active:bg-muted focus-visible:bg-muted [-webkit-tap-highlight-color:transparent]"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-foreground [&_svg]:size-4">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-base leading-6 font-medium">{label}</span>
        <span className={cn("line-clamp-2 text-sm leading-5", warn ? "text-warning" : "text-muted-foreground")}>{hint}</span>
      </span>
    </button>
  )
}
