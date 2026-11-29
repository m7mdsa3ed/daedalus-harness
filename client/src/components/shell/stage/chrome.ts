/** macOS's traffic lights stand over the window's top-left corner. Classic
    clears them only while its sidebar is collapsed (`index.css`, keyed on a
    collapsed `[data-slot="sidebar"]`), and Stage has no sidebar for that rule
    to find, so its two top-left rows clear them themselves: the same 96px. */
export const DARWIN_LIGHTS = "[html[data-desktop=true][data-desktop-platform=darwin]_&]:pl-[96px]"
