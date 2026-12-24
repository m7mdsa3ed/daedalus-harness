import type { ComponentProps, CSSProperties } from "react"

import { cn } from "@/lib/utils"

const TONES = {
  plain: "bg-tile",
  strong: "bg-tile-strong",
  inverse: "bg-primary text-primary-foreground",
}

/** One filled cell of the board. Tiles are told apart by tone, never by a line or a shadow. */
export function Tile({
  tone = "plain",
  delay = 0,
  className,
  style,
  ...props
}: ComponentProps<"div"> & { tone?: keyof typeof TONES; delay?: number }) {
  return (
    <div
      data-reveal
      className={cn("min-w-0 overflow-hidden rounded-xl", TONES[tone], className)}
      style={{ "--reveal-delay": `${delay}ms`, ...style } as CSSProperties}
      {...props}
    />
  )
}
