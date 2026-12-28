import { useEffect, useSyncExternalStore } from "react"

const reduced = matchMedia("(prefers-reduced-motion: reduce)")

export function useReducedMotion() {
  return useSyncExternalStore(
    (listener) => {
      reduced.addEventListener("change", listener)
      return () => reduced.removeEventListener("change", listener)
    },
    () => reduced.matches
  )
}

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
