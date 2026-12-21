/* ── The voice button ──
   One key for the two ways of capturing a message: a note you dictate into the
   box, and a screen recording you show and send.

   **The key is the menu's trigger.** A press opens the menu and the row picked
   is the capture started — there is no hidden "last pick" a plain click runs,
   so what will happen is always what was chosen from the list in front of you.
   The key still names the mode last used (a note reads `Mic`, a screen
   recording `ScreenShare`) so its face says what you are most likely to want.

   **A live capture always wins.** While a note or a recording runs, the same
   key stops it rather than opening the menu, which is what makes it one control.

   A screen recording rides the same key as a second mode: it is the same
   "show, then send" gesture, and it ends as a `.webm` the reader watches back
   (`composer/screen-record.tsx`) before it joins the message's
   attachments (`hooks/use-screen-record.ts`), sent as a file like any other.

   Voice is offered only where it can actually run, and a mode that cannot says
   why on its own row: no speech API in this browser, a browser that cannot
   record the screen. A menu that lists a mode that will not start is worse
   than one that explains the mode it has. */
import * as React from "react"
import { ChevronDown, Loader2, Mic, ScreenShare, SlidersHorizontal } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Panel,
  PanelCheckboxItem,
  PanelContent,
  PanelGroup,
  PanelItem,
  PanelLabel,
  PanelPortal,
  PanelRadioGroup,
  PanelRadioItem,
  PanelSeparator,
  PanelShortcut,
  PanelSub,
  PanelSubContent,
  PanelSubTrigger,
  PanelTrigger,
} from "@/components/ui/panel"
import { KEY_MARK } from "@/components/composer/indicator"
import { MENU_ROW, MENU_WIDTH, MenuRow } from "@/components/menu-row"
import { setComposerPrefs, useComposerPrefs } from "@/lib/composer-prefs"
import {
  SCREEN_FPS,
  SCREEN_QUALITIES,
  fitsFor,
  type ScreenFps,
  type ScreenQuality,
} from "@/lib/screen-record-options"
import { cn } from "@/lib/utils"

export type VoiceMode = "note" | "screen"

/**
 * The one voice key.
 *
 * `dictation` and `screen` are what each mode can say — `supported` and, when
 * it is false, the `reason` its row prints. `active` is which mode is running
 * right now (at most one). The recorder is the composer's, since it has state
 * outliving this button; it only says which one to start or stop.
 */
export function VoiceButton({
  size,
  disabled,
  dictation,
  screen,
  active,
  busy = null,
  onStart,
  onStop,
}: {
  /** The row's one scale — 24px under a mouse, 32px under a finger. */
  size: React.ComponentProps<typeof Button>["size"]
  disabled: boolean
  /** What each mode can say, or why it cannot. */
  dictation: { supported: boolean; reason?: string; shortcut?: string }
  screen: { supported: boolean; reason?: string }
  /** Which mode is live, if any is. */
  active: VoiceMode | null
  /** A mode that has stopped and is still finishing — a note being
      transcribed. The key shows it working and cannot start another. */
  busy?: VoiceMode | null
  onStart: (mode: VoiceMode) => void
  onStop: (mode: VoiceMode) => void
}) {
  const [open, setOpen] = React.useState(false)
  const running = active !== null
  /* The pick is the store's, read here for the key's face only: a chord (⌥D)
     changes it without this component being the one that asked, and a button
     that only re-read when its parent re-rendered would keep showing a mic
     after the chord had picked the screen recorder. */
  const mode = useVoiceMode()
  const prefs = useComposerPrefs()
  /* What the key is named after: a live capture first, then the mode it is
     working on, then the last mode picked — the one the reader is likeliest to
     reach for again. */
  const face: VoiceMode = active ?? busy ?? mode
  const working = !running && busy !== null
  const Icon = working ? Loader2 : { note: Mic, screen: ScreenShare }[face]
  const offered = dictation.supported || screen.supported
  const title = working
    ? "Transcribing the note…"
    : running
      ? { note: "Stop the note", screen: "Stop recording and attach it" }[active]
      : "Record a voice note or the screen"

  /* The key is the trigger, so a press opens the menu — except while a capture
     runs, where it stops what it started. Preventing Base UI's handler keeps
     the click from toggling the menu on the way to the stop. */
  const onTriggerClick = (event: React.MouseEvent & { preventBaseUIHandler?: () => void }) => {
    if (!running) return
    event.preventDefault()
    event.preventBaseUIHandler?.()
    setOpen(false)
    onStop(active)
  }

  const pick = (next: VoiceMode) => {
    setComposerPrefs({ voiceMode: next })
    setOpen(false)
    onStart(next)
  }

  return (
    <Panel open={open} onOpenChange={setOpen}>
      <PanelTrigger
        render={
          <Button
            variant="ghost"
            size={size}
            className={cn(
              "gap-0.5 text-muted-foreground",
              /* A live mode is a live state, so it stays coloured — as text,
                 not as a filled chip that would reintroduce the chrome the row
                 does not wear. */
              running && "animate-pulse text-destructive hover:text-destructive"
            )}
            onClick={onTriggerClick}
            disabled={disabled || !offered || working}
            aria-busy={working || undefined}
            title={title}
            aria-label={title}
          >
            <Icon className={cn(KEY_MARK, working && "animate-spin")} />
            {/* The fold is part of the key now — the key itself is the trigger. */}
            <ChevronDown className="size-2.5 opacity-60" aria-hidden />
          </Button>
        }
      />
      <PanelContent align="end" side="top" className={MENU_WIDTH}>
        {/* PanelLabel is Base UI's Menu.GroupLabel: outside a group it
            throws (Base UI error #31). */}
        <PanelGroup>
          <PanelLabel>Record</PanelLabel>
          <PanelItem
            className={MENU_ROW}
            disabled={!dictation.supported}
            onClick={() => pick("note")}
          >
            <MenuRow
              icon={<Mic />}
              label="Voice note"
              hint={dictation.supported ? "Dictate into the message" : (dictation.reason ?? "Not available here")}
              trailing={
                dictation.shortcut ? (
                  <PanelShortcut className="mt-0.5 self-start">{dictation.shortcut}</PanelShortcut>
                ) : undefined
              }
            />
          </PanelItem>
          <PanelItem
            className={MENU_ROW}
            disabled={!screen.supported}
            onClick={() => pick("screen")}
          >
            <MenuRow
              icon={<ScreenShare />}
              label="Screen recording"
              hint={screen.supported ? "Record the screen, attach it as a video" : (screen.reason ?? "Not available here")}
            />
          </PanelItem>
        </PanelGroup>
        {/* The recording's own settings, behind one row: they change nothing for
            a note, and apply to the next recording, never to one already
            running. */}
        {screen.supported && (
          <>
            <PanelSeparator />
            <PanelSub>
              <PanelSubTrigger className={MENU_ROW}>
                <MenuRow
                  icon={<SlidersHorizontal />}
                  label="Recording settings"
                  hint={`${SCREEN_QUALITIES.find((q) => q.id === prefs.screenQuality)?.label ?? "Compact"} · ${prefs.screenFps} fps${prefs.screenAudio ? " · audio" : ""}`}
                />
              </PanelSubTrigger>
              <PanelPortal>
                <PanelSubContent title="Recording settings">
                  <PanelGroup>
                    <PanelLabel>Recording quality</PanelLabel>
                    <PanelRadioGroup
                      value={prefs.screenQuality}
                      onValueChange={(value) => setComposerPrefs({ screenQuality: value as ScreenQuality })}
                    >
                      {SCREEN_QUALITIES.map((q) => (
                        <PanelRadioItem key={q.id} value={q.id}>
                          <MenuRow label={q.label} hint={`Fits ${fitsFor(q.id)}`} />
                        </PanelRadioItem>
                      ))}
                    </PanelRadioGroup>
                  </PanelGroup>
                  <PanelSeparator />
                  <PanelGroup>
                    <PanelLabel>Frame rate</PanelLabel>
                    <PanelRadioGroup
                      value={String(prefs.screenFps)}
                      onValueChange={(value) => setComposerPrefs({ screenFps: Number(value) as ScreenFps })}
                    >
                      {SCREEN_FPS.map((fps) => (
                        <PanelRadioItem key={fps} value={String(fps)}>
                          <MenuRow label={`${fps} fps`} />
                        </PanelRadioItem>
                      ))}
                    </PanelRadioGroup>
                  </PanelGroup>
                  <PanelSeparator />
                  <PanelCheckboxItem
                    checked={prefs.screenAudio}
                    onCheckedChange={(checked) => setComposerPrefs({ screenAudio: checked })}
                  >
                    <MenuRow label="Record audio" hint="Tab or system sound, where the browser offers it" />
                  </PanelCheckboxItem>
                </PanelSubContent>
              </PanelPortal>
            </PanelSub>
          </>
        )}
      </PanelContent>
    </Panel>
  )
}

/** The pick, read the way every other composer preference is. */
export function useVoiceMode(): VoiceMode {
  const prefs = useComposerPrefs()
  return prefs.voiceMode ?? "note"
}
