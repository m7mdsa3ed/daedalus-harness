import type { CSSProperties } from "react"

import { cn } from "@/lib/utils"

/* Real captures of the app, taken by capture/shoot.sh as <name>-light and <name>-dark. */
const FILES = import.meta.glob<string>("../assets/shots/*.webp", { eager: true, query: "?url", import: "default" })
const SIZE = { win: [2866, 1793], phone: [1080, 2209] }

/** One capture in the page's own mode. The hidden one is lazy, so it is never fetched. */
function Shot({ name, alt, className, style, eager }: { name: string; alt: string; className?: string; style?: CSSProperties; eager?: boolean }) {
  const [width, height] = name.startsWith("phone") ? SIZE.phone : SIZE.win
  return (["light", "dark"] as const).map((mode) => (
    <img
      key={mode}
      src={FILES[`../assets/shots/${name}-${mode}.webp`]}
      alt={alt}
      width={width}
      height={height}
      loading={eager && document.documentElement.classList.contains("dark") === (mode === "dark") ? "eager" : "lazy"}
      decoding="async"
      style={style}
      className={cn("h-auto max-w-none", mode === "light" ? "dark:hidden" : "hidden dark:block", className)}
    />
  ))
}

/** The Windows app. `zoom` with `x` and `y` (shares of the picture) moves in on one part of it. */
export function WindowShot({ name, alt, zoom = 1, x = 0, y = 0, className, eager }: { name: string; alt: string; zoom?: number; x?: number; y?: number; className?: string; eager?: boolean }) {
  return (
    <div data-ui className={cn("overflow-hidden rounded-lg bg-card ring-1 ring-foreground/10", className)}>
      <Shot name={name} alt={alt} eager={eager} style={{ width: `${zoom * 100}%`, transform: `translate(${-x * 100}%, ${-y * 100}%)` }} />
    </div>
  )
}

/** The Android app, in a plain phone body. */
export function PhoneShot({ name, alt, className }: { name: string; alt: string; className?: string }) {
  return (
    <div data-ui className={cn("overflow-hidden rounded-[2.25rem] bg-neutral-950 p-2 ring-1 ring-white/15", className)}>
      <div className="overflow-hidden rounded-[1.75rem]">
        <Shot name={name} alt={alt} className="w-full" />
      </div>
    </div>
  )
}
