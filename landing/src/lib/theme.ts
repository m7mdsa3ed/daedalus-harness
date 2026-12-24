import { useState } from "react"

/** Light or dark, kept under the "theme" key that index.html reads before first paint. */
export function useTheme() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"))
  const toggle = () => {
    const next = !dark
    document.documentElement.classList.toggle("dark", next)
    document.documentElement.style.colorScheme = next ? "dark" : "light"
    localStorage.setItem("theme", next ? "dark" : "light")
    setDark(next)
  }
  return { dark, toggle }
}
