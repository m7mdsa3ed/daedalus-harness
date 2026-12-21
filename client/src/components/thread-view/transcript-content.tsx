/* ── The transcript's own box ──
   One component for the column every transcript is drawn in: the thread, the
   helper panel beside it and the assistant's surface each spelled this class
   string themselves, and the copies drifted — two of them paid `py-4` and one
   `pt-1 pb-3`, so the same transcript had a different first line depending on
   which door it was opened by.

   The class `thread-transcript` stays the contract: index.css keys the reading
   size, the step line's own size and the quote-selection scope off it, and
   quote-selection.tsx finds the column by `closest()`. What lives here is the
   geometry, and it is read off tokens rather than spelled: `--composer-reserve`
   is the docked composer's height until the measured one lands — the same
   number the scroll-padding and the scroll-to-end lift use. */
import * as React from "react"
import { MessageScrollerContent } from "@/components/ui/message-scroller"
import { useLayoutOptionsContext } from "@/lib/layout-options"
import { cn } from "@/lib/utils"

export function TranscriptContent({
  ref,
  reserve = true,
  width = "transcript",
  className,
  children,
  ...props
}: React.ComponentProps<typeof MessageScrollerContent> & {
  /** A docked composer sits over this transcript, so it reserves the shelf's
      height at its foot. Off for an empty thread with a centred composer. */
  reserve?: boolean
  /** "transcript" is the centred reading column (`--harness-chat-width`, or the
      wide one when the reader picked it); "full" is a surface its host already
      sized, like the assistant's, which takes the whole box it is given. */
  width?: "transcript" | "full"
}) {
  const options = useLayoutOptionsContext()
  return (
    <MessageScrollerContent
      ref={ref}
      data-density={options.compactDensity ? "compact" : undefined}
      data-wrap={options.codeWrap ? "on" : undefined}
      data-motion={options.calmMotion ? "calm" : undefined}
      className={cn(
        "thread-transcript gap-0.5 px-4 py-4",
        options.compactDensity && "gap-0 py-2",
        width === "transcript"
          ? cn(
              "mx-auto w-full",
              options.wideTranscript ? "max-w-[82rem]" : "max-w-[var(--harness-chat-width)]"
            )
          : "w-full",
        width === "transcript" && reserve && "pb-[var(--composer-dock-h,var(--composer-reserve))]",
        className
      )}
      {...props}
    >
      {children}
    </MessageScrollerContent>
  )
}
