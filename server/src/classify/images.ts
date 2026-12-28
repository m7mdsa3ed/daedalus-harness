/* ── The pictures a first message is decided with ──
 *
 * What is attached is a phone photo or a full-screen shot, and what is asked is
 * "what kind of request is this". So each picture is made small before it
 * leaves the server: less to upload while a send waits, and written anew, which
 * leaves behind what a photo says about where it was taken.
 */
import { readAttachment, type AttachmentRow } from "../attachments.js";
import type { DecisionImage } from "../decide.js";

/** The first few say what the message is about; the rest only cost time. */
export const MAX_PICTURES = 3;
/** The longest side, in pixels: a window's text can still be read at this. */
export const MAX_PICTURE_SIDE = 1280;
/** One picture that takes longer than this is left out. */
const SHRINK_TIMEOUT_S = 2;

/** One picture as a small JPEG. Throws on what cannot be read as one. */
export async function shrinkPicture(bytes: Buffer): Promise<DecisionImage> {
  /* Loaded here because it is a native module: an install where it does not
     load loses pictures on a decision, not the server. */
  const { default: sharp } = await import("sharp");
  const small = await sharp(bytes)
    .autoOrient()
    .resize({ width: MAX_PICTURE_SIDE, height: MAX_PICTURE_SIDE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 80 })
    .timeout({ seconds: SHRINK_TIMEOUT_S })
    .toBuffer();
  return { mimeType: "image/jpeg", data: small.toString("base64") };
}

export const isPicture = (row: Pick<AttachmentRow, "mimeType">): boolean => row.mimeType.startsWith("image/");

/** The draft's pictures, in the order they were attached. One that cannot be
    read is left out and logged: the message is still decided on the rest. */
export async function draftPictures(rows: readonly AttachmentRow[]): Promise<DecisionImage[]> {
  const read = await Promise.all(
    rows.filter(isPicture).slice(0, MAX_PICTURES).map(async (row) => {
      try {
        const bytes = readAttachment(row);
        return bytes ? await shrinkPicture(bytes) : null;
      } catch (err) {
        console.warn(`[classify] could not read the picture ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
    }),
  );
  return read.filter((picture) => picture !== null);
}
