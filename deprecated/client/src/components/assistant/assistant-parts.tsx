/* ── The voice assistant's shared pieces ──
   Drawn by both bodies (the desktop bar and the phone sheet), so the two say
   the same states with the same words (docs/plans/voice-assistant.md "Design"). */
import * as React from "react"
import { AnimatePresence, m, useReducedMotion } from "motion/react"
import { CheckIcon, CircleSlashIcon, Loader2Icon, ShieldAlertIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { AssistantStep } from "@/lib/assistant-steps"
import { isTypingTarget } from "@/lib/shortcuts"
import { cn } from "@/lib/utils"

/** A short pulse, where the device has one. A pattern is milliseconds on/off. */
export function haptic(pattern: number | number[]): void {
  if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") navigator.vibrate(pattern)
}

/** A 60 ms tone, so a person summoning by gesture without looking knows it is listening. */
export function blip(up = true): void {
  try {
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = up ? 880 : 520
    gain.gain.setValueAtTime(0.0001, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.06)
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.07)
    osc.onended = () => void ctx.close()
  } catch {
    /* No audio output to speak of; the haptic and the screen still say it. */
  }
}

/**
 * The microphone's level, read off a recording stream: one RMS value per frame
 * (0..1). With no stream (Web Speech owns its own capture) it answers null and
 * the meter idles instead of lying about a level it cannot read.
 */
export function useMicLevel(stream: MediaStream | null): React.RefObject<number | null> {
  const level = React.useRef<number | null>(null)
  React.useEffect(() => {
    if (!stream) {
      level.current = null
      return
    }
    const ctx = new AudioContext()
    const source = ctx.createMediaStreamSource(stream)
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 1024
    source.connect(analyser)
    const buffer = new Float32Array(analyser.fftSize)
    let frame = 0
    const tick = () => {
      analyser.getFloatTimeDomainData(buffer)
      let sum = 0
      for (const v of buffer) sum += v * v
      level.current = Math.min(1, Math.sqrt(sum / buffer.length) * 4)
      frame = requestAnimationFrame(tick)
    }
    tick()
    return () => {
      cancelAnimationFrame(frame)
      source.disconnect()
      void ctx.close()
      level.current = null
    }
  }, [stream])
  return level
}

/**
 * Ends listening after a pause: once something above the floor has been heard,
 * `quietMs` below it calls `onSilence`. Reads the same level the meter draws.
 */
export function useSilenceEnd(level: React.RefObject<number | null>, active: boolean, onSilence: () => void, quietMs = 1200): void {
  const onSilenceRef = React.useRef(onSilence)
  onSilenceRef.current = onSilence
  React.useEffect(() => {
    if (!active) return
    let heard = false
    let quietSince = 0
    const timer = window.setInterval(() => {
      const value = level.current
      if (value === null) return
      const now = performance.now()
      if (value > 0.06) {
        heard = true
        quietSince = 0
      } else if (heard) {
        if (!quietSince) quietSince = now
        else if (now - quietSince >= quietMs) {
          window.clearInterval(timer)
          onSilenceRef.current()
        }
      }
    }, 80)
    return () => window.clearInterval(timer)
  }, [active, level, quietMs])
}

const BARS = 24

/** Bars that follow the voice. Idle bars breathe while a level is unreadable. */
export function LevelMeter({ level, active, className }: { level: React.RefObject<number | null>; active: boolean; className?: string }) {
  const ref = React.useRef<HTMLDivElement>(null)
  const reduce = useReducedMotion()
  React.useEffect(() => {
    if (!active) return
    const history = new Array<number>(BARS).fill(0)
    let frame = 0
    let t = 0
    const draw = () => {
      t += 1
      const value = level.current
      const next = value === null ? (reduce ? 0.25 : 0.2 + 0.15 * Math.sin(t / 9)) : value
      history.shift()
      history.push(next)
      const bars = ref.current?.children
      if (bars) {
        for (let i = 0; i < bars.length; i++) {
          const v = value === null ? 0.2 + 0.15 * Math.sin(t / 9 + i / 2) : history[i]!
          ;(bars[i] as HTMLElement).style.transform = `scaleY(${Math.max(0.08, reduce ? 0.3 : v)})`
        }
      }
      frame = requestAnimationFrame(draw)
    }
    draw()
    return () => cancelAnimationFrame(frame)
  }, [active, level, reduce])
  return (
    <div ref={ref} aria-hidden className={cn("flex h-8 items-center gap-[3px]", className)}>
      {Array.from({ length: BARS }, (_, i) => (
        <span
          key={i}
          className={cn(
            "h-full w-[3px] origin-center rounded-full transition-colors",
            active ? "bg-primary" : "bg-muted-foreground/30",
          )}
          style={{ transform: "scaleY(0.08)" }}
        />
      ))}
    </div>
  )
}

const STEP_ICON = {
  running: <Loader2Icon className="size-3.5 animate-spin text-muted-foreground" />,
  done: <CheckIcon className="size-3.5 text-success" />,
  failed: <XIcon className="size-3.5 text-destructive" />,
  declined: <CircleSlashIcon className="size-3.5 text-warning" />,
} as const

/** One row per operation, revealed as each starts. */
export function StepTimeline({ steps, onOpen }: { steps: AssistantStep[]; onOpen: (path: string) => void }) {
  const reduce = useReducedMotion()
  if (steps.length === 0) return null
  return (
    <ol className="flex flex-col gap-1" aria-label="Steps">
      <AnimatePresence initial={false}>
        {steps.map((step, index) => (
          <m.li
            key={step.id}
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, delay: reduce ? 0 : Math.min(index, 4) * 0.04 }}
            className="flex min-w-0 items-center gap-2 text-sm"
          >
            <span className="flex size-4 shrink-0 items-center justify-center">{STEP_ICON[step.state]}</span>
            <span className={cn("min-w-0 truncate", step.state === "running" ? "text-foreground" : "text-muted-foreground")}>
              {step.label}
            </span>
            {step.ref && (
              <button
                type="button"
                onClick={() => onOpen(step.ref!.path)}
                className="ml-auto shrink-0 rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-xs font-medium hover:bg-muted"
              >
                {step.ref.label}
              </button>
            )}
          </m.li>
        ))}
      </AnimatePresence>
    </ol>
  )
}

/** A button that fires only after being held, so a pocket tap cannot approve a delete. */
function HoldButton({ onHeld, children, ms = 600 }: { onHeld: () => void; children: React.ReactNode; ms?: number }) {
  const [holding, setHolding] = React.useState(false)
  const timer = React.useRef<number | null>(null)
  const cancel = () => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
    setHolding(false)
  }
  React.useEffect(() => cancel, [])
  return (
    <Button
      size="lg"
      className="relative flex-1 overflow-hidden"
      onPointerDown={() => {
        setHolding(true)
        timer.current = window.setTimeout(() => {
          timer.current = null
          setHolding(false)
          onHeld()
        }, ms)
      }}
      onPointerUp={cancel}
      onPointerLeave={cancel}
      onPointerCancel={cancel}
      onKeyDown={(event) => {
        // A keyboard has no pocket: Enter or Space approves at once.
        if (event.key === "Enter" || event.key === " ") onHeld()
      }}
    >
      <span
        aria-hidden
        className="absolute inset-y-0 left-0 bg-primary-foreground/25"
        style={{ width: holding ? "100%" : "0%", transition: holding ? `width ${ms}ms linear` : "none" }}
      />
      <span className="relative">{children}</span>
    </Button>
  )
}

export interface PendingApproval {
  toolCallId: string
  title: string
  /** Asked in the app (a destructive page tool), answered here rather than on the server. */
  resolve?: (approved: boolean) => void
}

/** What will happen, by name, with Deny first. On a phone Approve is a hold. */
export function ConfirmCard({
  approval,
  onAnswer,
  phone,
}: {
  approval: PendingApproval
  onAnswer: (approve: boolean) => void
  phone: boolean
}) {
  const denyRef = React.useRef<HTMLButtonElement>(null)
  /* Deny takes the caret from the assistant's own box, but not from one that is
     being written in elsewhere: the approval arrives when it arrives, and the
     rest of a message to an agent would go to this button. */
  React.useEffect(() => {
    const deny = denyRef.current
    const active = document.activeElement
    if (isTypingTarget(active) && !deny?.closest(".assistant-island")?.contains(active)) return
    deny?.focus()
  }, [approval.toolCallId])
  return (
    <div role="alertdialog" aria-label="Approve this operation" className="rounded-lg border border-warning/40 bg-warning/10 p-3">
      <div className="flex items-start gap-2">
        <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0">
          <p className="text-sm font-medium">This can't be undone</p>
          <p className="mt-0.5 break-words text-sm text-muted-foreground">{approval.title}</p>
        </div>
      </div>
      <div className={cn("mt-3 flex gap-2", !phone && "justify-end")}>
        <Button ref={denyRef} variant="outline" size={phone ? "lg" : "sm"} className={cn(phone && "flex-1")} onClick={() => onAnswer(false)}>
          Deny
        </Button>
        {phone ? (
          <HoldButton onHeld={() => onAnswer(true)}>Hold to approve</HoldButton>
        ) : (
          <Button size="sm" onClick={() => onAnswer(true)}>
            Approve
          </Button>
        )}
      </div>
    </div>
  )
}
