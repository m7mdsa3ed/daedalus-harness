/* ── Where the voice assistant lives ──
   Mounted once by the shell, beside the palette: it owns the chord (hold to
   talk, tap to type), a phone's motion gesture and floating button, and mounts
   the surface — lazily, so an install that never opens it never loads it. */
import * as React from "react"
import { MicIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { AssistantDock } from "./assistant-surface"
import { useIsMobile } from "@/hooks/use-device"
import { useShortcut } from "@/hooks/use-hotkey"
import { getAssistantState, openAssistant, releaseAssistantHold, useAssistantState } from "@/lib/assistant"
import { useAssistantPrefs } from "@/lib/assistant-prefs"
import { useMicHolder } from "@/lib/mic"
import { useMotionGesture } from "@/lib/motion-gesture"
import { useLocation } from "react-router"
import { useFeature } from "@/lib/queries/surfaces"

const Surface = React.lazy(() => import("./assistant-surface"))

export function AssistantHost({ dock }: { dock: AssistantDock }) {
  const enabled = useFeature("assistant")
  const state = useAssistantState()
  const phone = useIsMobile()
  const prefs = useAssistantPrefs()
  const holder = useMicHolder()
  const [mounted, setMounted] = React.useState(false)
  React.useEffect(() => {
    if (state.open) setMounted(true)
  }, [state.open])

  /* The chord: down opens it listening; the first key to come up ends the hold,
     and the surface reads its length (a tap opens the text line instead). */
  useShortcut(
    "assistant",
    () => {
      if (getAssistantState().holding) return
      openAssistant("hold")
      const up = () => {
        window.removeEventListener("keyup", up, true)
        window.removeEventListener("blur", up)
        releaseAssistantHold()
      }
      window.addEventListener("keyup", up, true)
      window.addEventListener("blur", up)
    },
    { enabled },
  )

  /* A phone's gesture opens it listening, hands-free. Not while it is open or
     the mic is someone else's, and never on the settings row that tests it. */
  const testing = useLocation().pathname.startsWith("/settings/ai")
  useMotionGesture(prefs.gesture, prefs.sensitivity, enabled && !state.open && holder === null && !testing, () =>
    openAssistant("gesture"),
  )

  if (!enabled) return null
  return (
    <>
      {phone && prefs.floatingButton && !state.open && (
        <Button
          size="icon-lg"
          className="fixed right-4 bottom-[calc(env(safe-area-inset-bottom)+5.5rem)] z-40 size-14 rounded-full shadow-lg [&_svg]:size-6"
          disabled={holder !== null}
          onClick={() => openAssistant("button")}
          aria-label="Talk to the assistant"
        >
          <MicIcon />
        </Button>
      )}
      {mounted && (
        <React.Suspense fallback={null}>
          <Surface dock={dock} />
        </React.Suspense>
      )}
    </>
  )
}
