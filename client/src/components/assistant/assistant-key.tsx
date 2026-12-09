/* The voice assistant's key in the header: a click opens it listening. Drawn
   only on a server that has the assistant (feature `assistant`). */
import { AudioLinesIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { openAssistant, useAssistantState } from "@/lib/assistant"
import { HEADER_CHIP } from "@/lib/header-chrome"
import { useMicHolder } from "@/lib/mic"
import { useFeature } from "@/lib/queries/surfaces"
import { useBinding } from "@/lib/keybindings"
import { formatChord } from "@/lib/shortcuts"
import { cn } from "@/lib/utils"

export function AssistantKey({ className }: { className?: string }) {
  const enabled = useFeature("assistant")
  const { open } = useAssistantState()
  const holder = useMicHolder()
  const { chords } = useBinding("assistant")
  if (!enabled) return null
  const chord = chords[0] ? ` (${formatChord(chords[0])})` : ""
  const busy = holder !== null && holder !== "assistant"
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className={cn(HEADER_CHIP, "pointer-events-auto shrink-0 [-webkit-app-region:no-drag]", open && "text-primary", className)}
      disabled={busy}
      onClick={() => openAssistant("button")}
      title={busy ? `The microphone is in use by the ${holder}` : `Talk to the assistant${chord}`}
      aria-label="Talk to the assistant"
    >
      <AudioLinesIcon className="size-3.5" />
    </Button>
  )
}
