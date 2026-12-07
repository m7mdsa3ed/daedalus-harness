import { ClipboardPasteIcon, CopyIcon, NetworkIcon, PlusIcon, Trash2Icon, CopyPlusIcon } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "./ui-compat"

/** Where the menu opened: on empty canvas, or on a step. `screen` is the cursor, `at` the flow position. */
export type CanvasMenuTarget = { kind: "pane"; screen: { x: number; y: number }; at: { x: number; y: number } } | { kind: "node"; nodeId: string; screen: { x: number; y: number } }

/**
 * The canvas right-click menu, opened at the cursor. Empty canvas: add a
 * step there, paste the copied step there, tidy. A step: copy, duplicate,
 * delete. Items without a handler (nothing copied, read-only) are disabled.
 */
export function CanvasMenu({
  target,
  onClose,
  onAddStep,
  onPaste,
  canPaste,
  onTidy,
  onCopy,
  onDuplicate,
  onDelete,
}: {
  target: CanvasMenuTarget | null
  onClose: () => void
  onAddStep: (target: Extract<CanvasMenuTarget, { kind: "pane" }>) => void
  onPaste: (target: Extract<CanvasMenuTarget, { kind: "pane" }>) => void
  canPaste: boolean
  onTidy: () => void
  onCopy: (nodeId: string) => void
  onDuplicate: (nodeId: string) => void
  onDelete: (nodeId: string) => void
}) {
  return (
    <DropdownMenu open={target !== null} onOpenChange={(v) => !v && onClose()} modal={false}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden className="pointer-events-none fixed size-0" style={{ left: target?.screen.x ?? 0, top: target?.screen.y ?? 0 }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="bottom" sideOffset={2} collisionPadding={12} className="wf-scope w-52" onCloseAutoFocus={(e) => e.preventDefault()}>
        {target?.kind === "pane" ? (
          <>
            <DropdownMenuItem onSelect={() => onAddStep(target)}>
              <PlusIcon /> Add step
              <DropdownMenuShortcut>Dbl-click</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!canPaste} onSelect={() => onPaste(target)}>
              <ClipboardPasteIcon /> Paste
              <DropdownMenuShortcut>⌘V</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onTidy}>
              <NetworkIcon /> Tidy layout
              <DropdownMenuShortcut>L</DropdownMenuShortcut>
            </DropdownMenuItem>
          </>
        ) : target?.kind === "node" ? (
          <>
            <DropdownMenuItem onSelect={() => onCopy(target.nodeId)}>
              <CopyIcon /> Copy
              <DropdownMenuShortcut>⌘C</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onDuplicate(target.nodeId)}>
              <CopyPlusIcon /> Duplicate
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => onDelete(target.nodeId)}>
              <Trash2Icon /> Delete
              <DropdownMenuShortcut>Del</DropdownMenuShortcut>
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
