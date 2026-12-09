/* The Android shell (Capacitor, client/capacitor.config.ts). Like
   `window.desktop?.isElectron`, this is the test for "the files are already
   local and the shell is the installed app": no service worker, no install
   offer. */
import { Capacitor } from "@capacitor/core"

export const isNativeApp = (): boolean => Capacitor.isNativePlatform()
