import type { CSSProperties } from "react"

/* The page's one shape: the outer wall of the mark, a square ring with a way
   in. Inline styles only, because the film in ../../video draws it too. */
export function Ring({ className, style, weight = 6 }: { className?: string; style?: CSSProperties; weight?: number }) {
  return (
    <svg viewBox="0 0 64 64" fill="none" stroke="currentColor" strokeWidth={weight} aria-hidden className={className} style={style}>
      <path d="M40 6H46A12 12 0 0 1 58 18V46A12 12 0 0 1 46 58H18A12 12 0 0 1 6 46V18A12 12 0 0 1 18 6H24" />
    </svg>
  )
}
