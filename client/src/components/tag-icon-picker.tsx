import { TAG_ICONS } from "@/lib/thread-tags"
import { cn } from "@/lib/utils"

/** The icon names the client can draw (`TAG_ICONS`), as pickable glyphs.
    Shared by Settings › Thread tags and the thread menu's "New tag…" dialog,
    so both offer the same set drawn the same way. */
export function TagIconPicker({ value, onPick }: { value: string; onPick: (icon: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Tag icon">
      {Object.entries(TAG_ICONS).map(([name, Icon]) => (
        <button
          key={name}
          type="button"
          role="radio"
          aria-checked={value === name}
          title={name}
          aria-label={name}
          onClick={() => onPick(name)}
          className={cn(
            "flex size-9 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:bg-muted",
            value === name && "border-primary bg-primary/10 text-foreground",
          )}
        >
          <Icon aria-hidden className="size-4" />
        </button>
      ))}
    </div>
  )
}
