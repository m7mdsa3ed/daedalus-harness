import { useEffect, useRef, useState, type ReactNode } from "react"
import { Pause, Play } from "lucide-react"

import { Laptop, LAPTOP } from "@/components/computer"
import { Phone, PHONE } from "@/components/phone"
import { useReducedMotion } from "@/lib/motion"
import { useTheme } from "@/lib/theme"
import { cn } from "@/lib/utils"

/* Real captures of the app: stills from capture/shots.mjs, and the videos that
   video/ cuts from the recordings of capture/record.mjs. Each comes as
   <name>-light and <name>-dark, and only the page's own mode is fetched. */
const SHOTS = import.meta.glob<string>("../assets/shots/*.webp", { eager: true, query: "?url", import: "default" })
const VIDEOS = import.meta.glob<string>("../assets/videos/*", { eager: true, query: "?url", import: "default" })
const shot = (name: string, dark: boolean) => SHOTS[`../assets/shots/${name}-${dark ? "dark" : "light"}.webp`]
export const video = (file: string) => VIDEOS[`../assets/videos/${file}`]

const SIZE = { laptop: { width: 1920, height: 1200 }, phone: { width: 1080, height: 2337 } }
type Kind = keyof typeof SIZE

/** The room a device stands in: it is as large as fits, both ways, so it is
    always seen whole. */
export function Room({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("[container-type:size] flex min-h-0 min-w-0 items-center justify-center", className)}>{children}</div>
}
const RATIO = { laptop: LAPTOP, phone: PHONE }

function Frame({ kind, dark, className, children }: { kind: Kind; dark: boolean; className?: string; children: ReactNode }) {
  return (
    <div data-ui className={cn("relative shrink-0", className)} style={{ width: `min(100cqw, calc(100cqh * ${RATIO[kind]}))` }}>
      {kind === "phone" ? <Phone dark={dark}>{children}</Phone> : <Laptop>{children}</Laptop>}
    </div>
  )
}

export function Shot({ name, alt, kind = "laptop", className }: { name: string; alt: string; kind?: Kind; className?: string }) {
  const { dark } = useTheme()
  return (
    <Frame kind={kind} dark={dark} className={className}>
      <img src={shot(name, dark)} alt={alt} {...SIZE[kind]} loading="lazy" decoding="async" className="block h-auto w-full" />
    </Frame>
  )
}

/** A looping recording. It plays only while it is on screen, and with reduced
    motion it is `still` until the reader presses play. */
export function Clip({ name, still, alt, kind = "laptop", className }: { name: string; still: string; alt: string; kind?: Kind; className?: string }) {
  const { dark } = useTheme()
  const calm = useReducedMotion()
  const [wanted, setWanted] = useState<boolean | null>(null)
  const element = useRef<HTMLVideoElement>(null)
  const plays = wanted ?? !calm
  const file = `${name}-${dark ? "dark" : "light"}`

  useEffect(() => {
    const player = element.current!
    if (!plays) {
      player.pause()
      return
    }
    // A chapter stays in place while the next one slides over it, so what tells
    // whether it is seen is the marker before it, which scrolls on.
    const marker = player.closest("[data-chapter]")?.previousElementSibling
    const observer = new IntersectionObserver(
      ([entry]) => {
        // Refused by a browser that saves power: the poster stays.
        if (entry.isIntersecting) player.play().catch(() => {})
        else player.pause()
      },
      marker ? { rootMargin: "75% 0px -25% 0px" } : { threshold: 0.25 }
    )
    observer.observe(marker ?? player)
    return () => observer.disconnect()
  }, [plays, file])

  return (
    <Frame kind={kind} dark={dark} className={cn("group", className)}>
      <video
        ref={element}
        key={file}
        src={video(`${file}.mp4`)}
        poster={calm && wanted === null ? shot(still, dark) : video(`${file}.webp`)}
        {...SIZE[kind]}
        muted
        loop
        playsInline
        preload="none"
        aria-label={alt}
        className="block h-auto w-full"
      />
      <button
        type="button"
        onClick={() => setWanted(!plays)}
        aria-label={plays ? "Pause this video" : "Play this video"}
        className={cn(
          "absolute grid size-10 cursor-pointer place-items-center rounded-full bg-foreground text-background transition-[opacity,scale] duration-200 outline-none focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring active:scale-90",
          kind === "phone" ? "right-[7%] bottom-[16%]" : "right-[2%] bottom-[3%]",
          plays ? "opacity-0 group-hover:opacity-100 pointer-coarse:opacity-60" : "opacity-100"
        )}
      >
        {plays ? <Pause aria-hidden className="size-4 fill-current" /> : <Play aria-hidden className="size-4 translate-x-px fill-current" />}
      </button>
    </Frame>
  )
}
