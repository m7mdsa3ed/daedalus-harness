/* ── The "+" ──
   The first half of the composer's rule: what *adds to* the message lives
   behind this menu, and what governs *how it sends* lives at the other end of
   the row. The two hidden pickers are here rather than in the card because
   this menu is the only thing that clicks them. */
import * as React from "react"
import { AtSign, Camera, Code, FolderOpen, Paperclip, Plus, Slash, SquareTerminal, Target, Trash2 } from "lucide-react"
import { FilePicker } from "@/components/files/file-picker"
import { useFileActions } from "@/lib/files"
import { reportError } from "@/lib/errors"

import { Button } from "@/components/ui/button"
import { Panel, PanelContent, PanelItem, PanelSeparator, PanelShortcut, PanelTrigger } from "@/components/ui/panel"
import { ComposerHistorySubmenu } from "@/components/composer/history-menu"
import { KEY_MARK } from "@/components/composer/indicator"
import { MENU_WIDTH } from "@/components/menu-row"
import { useShortcut } from "@/hooks/use-hotkey"
import { useChords } from "@/lib/keybindings"
import { cn } from "@/lib/utils"
import { formatChord } from "@/lib/shortcuts"

export function ComposerAddMenu({
  disabled,
  size,
  className,
  coarse,
  onFiles,
  onLibraryFile,
  canAttach = true,
  canMention,
  hasCommands,
  hasProjectCommands,
  hasHistory,
  hasContent,
  onMention,
  onCommand,
  onProjectCommand,
  onCodeBlock,
  onHistory,
  onClear,
  onSetGoal,
}: {
  disabled: boolean
  /** The row's one scale — 24px under a mouse, 32px under a finger. */
  size: React.ComponentProps<typeof Button>["size"]
  className?: string
  coarse: boolean
  onFiles: (files: Iterable<File>) => void
  onLibraryFile: (files: Iterable<File>) => void
  /** Files can travel with the message (a thread; not a helper conversation). */
  canAttach?: boolean
  /** A file can only be mentioned where there is a project to resolve it in. */
  canMention: boolean
  hasCommands: boolean
  /** The current project has saved shell lines — the `!` menu would list them. */
  hasProjectCommands: boolean
  hasHistory: boolean
  hasContent: boolean
  onMention: () => void
  onCommand: () => void
  onProjectCommand: () => void
  onCodeBlock: () => void
  /** A prompt picked from the history submenu. */
  onHistory: (text: string) => void
  onClear: () => void
  /** Offered only where the runtime takes `set` and the thread has no goal
      yet — an existing one is replaced from its own chip. */
  onSetGoal?: () => void
}) {
  // Rebindable in Settings › Keyboard, so it is read rather than named here.
  const historyChords = useChords("historyPrev")
  const filePicker = React.useRef<HTMLInputElement>(null)
  useShortcut("attachFile", () => filePicker.current?.click(), { scope: "composer", enabled: canAttach })
  const cameraPicker = React.useRef<HTMLInputElement>(null)
  const [library, setLibrary] = React.useState(false)
  const fileActions = useFileActions()

  return (
    <>
      {/* What goes in. One menu holds every way of adding to the message
          — the row used to give each its own button, and on a phone that
          row was the first thing to overflow. */}
      <Panel>
        <PanelTrigger
          render={
            <Button
              variant="ghost"
              size={size}
              className={cn(
                "text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground",
                className
              )}
              disabled={disabled}
              title="Add to the message"
            />
          }
        >
          <Plus className={KEY_MARK} />
        </PanelTrigger>
        <PanelContent align="start" side="top" className={MENU_WIDTH}>
          {canAttach && (
            <>
              <PanelItem onClick={() => filePicker.current?.click()}>
                <Paperclip />
                Attach files
              </PanelItem>
              {/* The library's files, picked rather than re-uploaded from disk:
                  the bytes come back as a `File` and take the same road as any
                  other attachment. */}
              <PanelItem onClick={() => setLibrary(true)}>
                <FolderOpen />
                From library
              </PanelItem>
              {/* The camera is a touch thing: a laptop's webcam is not what
                  "take a photo" means, and the picker on a desktop already
                  opens the file dialog. */}
              {coarse && (
                <PanelItem onClick={() => cameraPicker.current?.click()}>
                  <Camera />
                  Take a photo
                </PanelItem>
              )}
              <PanelSeparator />
            </>
          )}
          {canMention && (
            <PanelItem onClick={onMention}>
              <AtSign />
              Mention a file
              <PanelShortcut>@</PanelShortcut>
            </PanelItem>
          )}
          {hasCommands && (
            <PanelItem onClick={onCommand}>
              <Slash />
              Run a command
              <PanelShortcut>/</PanelShortcut>
            </PanelItem>
          )}
          {/* The project's own saved shell lines — "Restart server", "Run
              migrations" — which run as a terminal rather than reaching the
              agent. Offered only where the project has some. */}
          {hasProjectCommands && (
            <PanelItem onClick={onProjectCommand}>
              <SquareTerminal />
              Run a project command
              <PanelShortcut>!</PanelShortcut>
            </PanelItem>
          )}
          <PanelItem onClick={onCodeBlock}>
            <Code />
            Insert code block
          </PanelItem>
          {/* The browsable half of the prompt history — Up is the other,
              and both walk the same global list. Offered only once there
              is something in it, so a fresh install is not given a door
              onto an empty room. */}
          {hasHistory && (
            <ComposerHistorySubmenu shortcut={formatChord(historyChords[0] ?? "")} onPick={onHistory} />
          )}
          {onSetGoal && (
            <PanelItem onClick={onSetGoal}>
              <Target />
              Set a goal
            </PanelItem>
          )}
          {hasContent && (
            <>
              <PanelSeparator />
              <PanelItem variant="destructive" onClick={onClear}>
                <Trash2 />
                Clear message
              </PanelItem>
            </>
          )}
        </PanelContent>
      </Panel>
      {/* The pickers. Two, because `capture` is an attribute and not a
          mode: an input with it goes straight to the camera and skips the
          gallery, which is right for "take a photo" and wrong for
          "attach". Cleared after each pick, or choosing the same file twice
          fires no change event. */}
      <FilePicker
        open={library}
        onOpenChange={setLibrary}
        title="Attach from library"
        multiple
        pickLabel="Attach"
        onPick={(records) =>
          void Promise.all(records.map(fileActions.fetchFile))
            .then(onLibraryFile)
            .catch((err) => reportError(err, records.length > 1 ? "Couldn't attach those files" : "Couldn't attach that file"))
        }
      />
      <input
        ref={filePicker}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) onFiles(e.target.files)
          e.target.value = ""
        }}
      />
      <input
        ref={cameraPicker}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          if (e.target.files) onFiles(e.target.files)
          e.target.value = ""
        }}
      />
    </>
  )
}
