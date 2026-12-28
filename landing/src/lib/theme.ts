import { useSyncExternalStore } from "react"

const root = document.documentElement
const listeners = new Set<() => void>()
const isDark = () => root.classList.contains("dark")
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Light or dark, kept under the "theme" key that index.html reads before first paint. */
export function useTheme() {
  const dark = useSyncExternalStore(subscribe, isDark)
  const toggle = () => {
    root.classList.toggle("dark", !dark)
    root.style.colorScheme = dark ? "light" : "dark"
    try {
      localStorage.setItem("theme", dark ? "light" : "dark")
    } catch {
      // Storage is blocked: the choice lasts as long as the page.
    }
    listeners.forEach((listener) => listener())
  }
  return { dark, toggle }
}
