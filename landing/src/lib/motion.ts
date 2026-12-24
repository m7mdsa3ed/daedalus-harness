import { useEffect, type RefObject } from "react"

/** Marks every `[data-reveal]` on the page once it enters the viewport. */
export function useReveal() {
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          entry.target.setAttribute("data-in", "")
          observer.unobserve(entry.target)
        }
      },
      { rootMargin: "0px 0px -8% 0px" }
    )
    document.querySelectorAll("[data-reveal]").forEach((element) => observer.observe(element))
    return () => observer.disconnect()
  }, [])
}

/** Draws a `pathLength={1}` stroke as far as its element has been scrolled into view. */
export function useScrollDraw(ref: RefObject<SVGPathElement | null>) {
  useEffect(() => {
    const path = ref.current
    if (!path || matchMedia("(prefers-reduced-motion: reduce)").matches) return
    let frame = 0
    const draw = () => {
      frame = 0
      const box = path.ownerSVGElement!.getBoundingClientRect()
      const progress = (innerHeight - box.top) / (innerHeight * 0.35 + box.height)
      path.style.strokeDashoffset = String(1 - Math.min(1, Math.max(0, progress)))
    }
    const schedule = () => {
      frame ||= requestAnimationFrame(draw)
    }
    draw()
    addEventListener("scroll", schedule, { passive: true })
    addEventListener("resize", schedule)
    return () => {
      cancelAnimationFrame(frame)
      removeEventListener("scroll", schedule)
      removeEventListener("resize", schedule)
    }
  }, [ref])
}
