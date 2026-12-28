import * as React from "react"
import { DownloadIcon, ImageOffIcon, Maximize2Icon } from "lucide-react"

import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from "@/components/ui/attachment"
import { Button } from "@/components/ui/button"
import { fileExtension, fileGlyph, useAttachmentBlob } from "@/components/composer-attachments"
import { ImageLightbox } from "@/components/image-lightbox"
import { downloadAttachment, formatBytes } from "@/lib/attachments"
import { reportError } from "@/lib/errors"
import { useServer } from "@/lib/server-context"
import { ApiError } from "@/lib/settings"
import type { TextItem } from "@/lib/store"
import { cn } from "@/lib/utils"

type Ref = NonNullable<TextItem["attachments"]>[number]

/** Tiles drawn before the rest fold into a "+N" on the last one. */
const MAX_TILES = 6
/** Files listed before the rest fold behind "Show N more". */
const MAX_FILES = 4

/**
 * What a user message carried, drawn above its prose inside the same bubble.
 *
 * The refs are journaled on `turn_started`, so this is identical live and on
 * replay — the one code path rule, unchanged. Pictures and files are two
 * shapes because they are read two ways: a picture is looked at (one is drawn
 * at its own aspect, several as a mosaic, all of them one lightbox you can page
 * through), a file is named (a list, with its type, size and a download — no
 * attempt to render a PDF inline).
 *
 * A 404 is a real state and is drawn as one: attachment rows are deliberately
 * excluded from a backup bundle (the bytes would be the install's disk in a
 * JSON document), so a restored transcript's chips resolve to nothing. Saying
 * "missing" is honest; drawing no chip at all would make the transcript lie
 * about what the user sent.
 */
export function MessageAttachments({ attachments }: { attachments: Ref[] }) {
  /* An oversized image was never kept — it has no pixels to tile, so it is
     listed with the files and says why. */
  const images = attachments.filter((ref) => ref.mimeType.startsWith("image/") && !ref.oversized)
  const files = attachments.filter((ref) => !images.includes(ref))
  const [viewing, setViewing] = React.useState<number | null>(null)
  /* The tiles have already fetched their bytes; the lightbox reuses them. */
  const [urls, setUrls] = React.useState<Record<string, string>>({})
  const onUrl = React.useCallback(
    (id: string, url: string) => setUrls((prev) => (prev[id] === url ? prev : { ...prev, [id]: url })),
    []
  )
  if (attachments.length === 0) return null
  return (
    <div className="flex max-w-full flex-col items-end gap-2 pb-2">
      {images.length > 0 && <ImageMosaic images={images} onOpen={setViewing} onUrl={onUrl} />}
      {files.length > 0 && <FileList files={files} />}
      {images.length > 0 && (
        <ImageLightbox
          items={images.map((image) => ({
            id: image.id,
            name: image.name,
            size: image.size,
            src: image.inlineData ?? urls[image.id],
          }))}
          index={viewing}
          onIndex={setViewing}
        />
      )}
    </div>
  )
}

function ImageMosaic({
  images,
  onOpen,
  onUrl,
}: {
  images: Ref[]
  onOpen: (index: number) => void
  onUrl: (id: string, url: string) => void
}) {
  if (images.length === 1) {
    return <ImageTile image={images[0]} single onOpen={() => onOpen(0)} onUrl={onUrl} />
  }
  const shown = images.slice(0, MAX_TILES)
  const hidden = images.length - shown.length
  // Two and four make even rows of two; anything else reads best in threes.
  const cols = images.length === 2 || images.length === 4 ? "grid-cols-2" : "grid-cols-3"
  return (
    <div className={cn("grid max-w-full gap-1 overflow-hidden rounded-xl", cols)}>
      {shown.map((image, index) => (
        <ImageTile
          key={image.id}
          image={image}
          more={index === shown.length - 1 ? hidden : 0}
          onOpen={() => onOpen(index)}
          onUrl={onUrl}
        />
      ))}
    </div>
  )
}

function ImageTile({
  image,
  single = false,
  more = 0,
  onOpen,
  onUrl,
}: {
  image: Ref
  single?: boolean
  /** Images past the mosaic's cap, counted on this tile. */
  more?: number
  onOpen: () => void
  onUrl: (id: string, url: string) => void
}) {
  /* `inlineData` is the agent's own copy, handed back by a `session/load`
     replay with no harness row behind it — there is nothing to fetch. */
  const fetched = useAttachmentBlob(image.inlineData ? null : image.id)
  const src = image.inlineData ?? fetched.url
  React.useEffect(() => {
    if (src) onUrl(image.id, src)
  }, [src, image.id, onUrl])

  const box = single
    ? "max-h-72 max-w-full min-h-24 min-w-24 rounded-xl border"
    : "size-24 @panel-sm:size-28"

  if (!src) {
    return (
      <div
        title={fetched.failed ? `${image.name} — the harness no longer has this file` : image.name}
        className={cn(
          box,
          "flex items-center justify-center bg-muted text-muted-foreground",
          single && "size-24",
          !fetched.failed && "animate-pulse"
        )}
      >
        {fetched.failed && <ImageOffIcon className="size-5" />}
      </div>
    )
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      title={image.name}
      aria-label={more > 0 ? `Open ${image.name} and ${more} more` : `Open ${image.name}`}
      className={cn(
        box,
        "group/img relative shrink-0 cursor-zoom-in overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      )}
    >
      <img
        src={src}
        alt={image.name}
        draggable={false}
        className={cn(
          "transition-transform duration-300 ease-surface group-hover/img:scale-[1.03] motion-reduce:transition-none",
          single ? "max-h-72 w-auto max-w-full object-contain" : "size-full object-cover"
        )}
      />
      {more > 0 ? (
        <span className="absolute inset-0 flex items-center justify-center bg-black/55 text-lg font-medium text-white">
          +{more}
        </span>
      ) : (
        /* Says "this opens bigger" where a pointer can hover; a touch reader
           taps a picture to open it anyway. */
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 flex items-end justify-end bg-linear-to-t from-black/35 via-transparent to-transparent p-1.5 opacity-0 transition-opacity group-hover/img:opacity-100 group-focus-visible/img:opacity-100"
        >
          <span className="flex size-6 items-center justify-center rounded-full bg-black/60 text-white">
            <Maximize2Icon className="size-3" />
          </span>
        </span>
      )}
    </button>
  )
}

function FileList({ files }: { files: Ref[] }) {
  const [expanded, setExpanded] = React.useState(false)
  /* Folding three away to save one row is not worth the click: fold only
     when it hides at least two. */
  const folded = !expanded && files.length > MAX_FILES
  const shown = folded ? files.slice(0, MAX_FILES - 1) : files
  return (
    <div className="flex w-72 max-w-full flex-col gap-2">
      {shown.map((file) => (
        <FileRow key={file.id} file={file} />
      ))}
      {folded && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setExpanded(true)}
          className="self-end text-muted-foreground"
        >
          Show {files.length - shown.length} more files
        </Button>
      )}
    </div>
  )
}

function FileRow({ file }: { file: Ref }) {
  const settings = useServer()
  const [failed, setFailed] = React.useState(false)
  const Icon = failed ? ImageOffIcon : fileGlyph(file.mimeType, file.name)
  const ext = fileExtension(file.name)
  return (
    <Attachment size="sm" state={failed ? "error" : "done"} className="w-full min-w-0" title={file.name}>
      <AttachmentMedia>
        <Icon />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{file.name}</AttachmentTitle>
        <AttachmentDescription>
          {failed
            ? "the harness no longer has this file"
            : file.oversized
              ? "large image — not kept"
              : [ext, formatBytes(file.size)].filter(Boolean).join(" · ")}
        </AttachmentDescription>
      </AttachmentContent>
      {!failed && !file.oversized && (
        <AttachmentActions>
          <AttachmentAction
            aria-label={`Download ${file.name}`}
            onClick={() =>
              void downloadAttachment(settings, file).catch((err) => {
                // Only a 404 is "gone"; a dropped connection is worth a retry.
                if (err instanceof ApiError && err.status === 404) setFailed(true)
                reportError(err, `Couldn't download ${file.name}`)
              })
            }
          >
            <DownloadIcon />
          </AttachmentAction>
        </AttachmentActions>
      )}
    </Attachment>
  )
}
