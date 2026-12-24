import { useRef } from "react"

import { useScrollDraw } from "@/lib/motion"

/* The mark grown into the labyrinth it stands for: square rings around a
   centre, their gaps on alternating sides, and one thread that finds the way in. */
const WALLS = [230, 170, 110, 50]
const GAP = 26

/** A ring of half-size `half`, open at the top or the bottom. */
function wall(half: number, side: 1 | -1) {
  const r = half * 0.28
  const y = half * side
  const sweep = side === -1 ? 1 : 0
  const arc = (x: number, to: number) => `A${r} ${r} 0 0 ${sweep} ${x} ${to}`
  return [
    `M${GAP} ${y}H${half - r}`,
    arc(half, y - side * r),
    `V${-y + side * r}`,
    arc(half - r, -y),
    `H${-half + r}`,
    arc(-half, -y + side * r),
    `V${y - side * r}`,
    arc(-half + r, y),
    `H${-GAP}`,
  ].join("")
}

/** From the top opening, half way round each corridor, through each gap, to the centre. */
function thread() {
  let path = "M0 -262"
  let side: 1 | -1 = -1
  WALLS.slice(0, -1).forEach((outer, index) => {
    const half = (outer + WALLS[index + 1]) / 2
    const r = half * 0.28
    const y = half * side
    const x = index % 2 === 0 ? 1 : -1
    const sweep = side * x === -1 ? 1 : 0
    path += `V${y - side * 12}Q0 ${y} ${12 * x} ${y}H${(half - r) * x}`
    path += `A${r} ${r} 0 0 ${sweep} ${half * x} ${y - side * r}V${-y + side * r}`
    path += `A${r} ${r} 0 0 ${sweep} ${(half - r) * x} ${-y}H${12 * x}Q0 ${-y} 0 ${-y + side * 12}`
    side = side === 1 ? -1 : 1
  })
  return `${path}V0`
}

export function Maze({ className }: { className?: string }) {
  const line = useRef<SVGPathElement>(null)
  useScrollDraw(line)
  return (
    <svg
      viewBox="-262 -262 524 524"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      role="img"
      aria-label="A labyrinth with one thread leading to its centre"
      className={className}
    >
      {WALLS.map((half, index) => (
        <path
          key={half}
          d={wall(half, index % 2 === 0 ? -1 : 1)}
          stroke="currentColor"
          strokeWidth={16}
          opacity={0.16}
        />
      ))}
      <path ref={line} d={thread()} pathLength={1} strokeDasharray={1} stroke="currentColor" strokeWidth={8} />
    </svg>
  )
}
