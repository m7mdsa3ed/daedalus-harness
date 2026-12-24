/* Every address the page links to. `null` means "not set yet": the
   download button is drawn but disabled, and the repository link is left out. */

export const REPOSITORY_URL: string | null = null

export type Download = {
  id: string
  name: string
  detail: string
  action: string
  href: string | null
  /** Not built yet: the row says "Coming soon" in place of its button. */
  soon?: boolean
}

export const DOWNLOADS: Download[] = [
  { id: "windows", name: "Windows", detail: "Installer, updates itself", action: "Download .exe", href: null },
  { id: "android", name: "Android", detail: "Package for phones and tablets", action: "Download .apk", href: null },
  { id: "ios", name: "iPhone and iPad", detail: "Use the web app until then", action: "Download", href: null, soon: true },
  { id: "macos", name: "macOS", detail: "Disk image", action: "Download .dmg", href: null },
  { id: "linux", name: "Linux", detail: "AppImage, no install needed", action: "Download .AppImage", href: null },
  { id: "windows-native", name: "Windows, native client", detail: "The second client, written in Rust", action: "Download .exe", href: null },
  { id: "web", name: "Web app", detail: "Any browser. Installs on your home screen", action: "Open web app", href: null },
]
