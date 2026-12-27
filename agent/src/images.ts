import { createHash } from "node:crypto";
import type { LanguageModelV4FilePart, LanguageModelV4Prompt } from "@ai-sdk/provider";
import sharp from "sharp";

/** The longest side a provider takes. Anthropic refuses the whole request past
    8000, or past 3000 once it holds more than 20 images. The lower one is kept
    from the first image on: its models see no more than 2576, and a limit that
    changed at the 21st would send the older images anew and lose the cache. */
export const MAX_IMAGE_SIDE = 3000;

/* What each oversized image became, by its bytes: the history is sent again on
   every step, and the same picture is in it every time. */
const fitted = new Map<string, Promise<{ data: string; mediaType: string } | null>>();

/**
 * The prompt with every image inside the provider's limit.
 *
 * Done to the request and not to the history: an image already saved in a
 * session (a full-page screenshot a tool returned) is refused on every request
 * after it, so a check at the door it came in by would leave that thread stuck.
 */
export async function fitImages(prompt: LanguageModelV4Prompt): Promise<LanguageModelV4Prompt> {
  return Promise.all(
    prompt.map(async (message) =>
      message.role === "user"
        ? { ...message, content: await Promise.all(message.content.map((part) => (part.type === "file" ? fitPart(part) : part))) }
        : message,
    ),
  );
}

async function fitPart(part: LanguageModelV4FilePart): Promise<LanguageModelV4FilePart> {
  if (part.data.type !== "data" || !/^image(\/|$)/.test(part.mediaType)) return part;
  const { data } = part.data;
  const bytes = typeof data === "string" ? Buffer.from(data, "base64") : Buffer.from(data);
  const key = createHash("sha1").update(bytes).digest("base64");
  let work = fitted.get(key);
  if (!work) fitted.set(key, (work = shrink(bytes)));
  const small = await work;
  return small ? { ...part, mediaType: small.mediaType, data: { type: "data", data: small.data } } : part;
}

/** Null for an image that fits, and for one that cannot be read: the provider
    says what is wrong with that better than a guess here would. */
async function shrink(bytes: Buffer): Promise<{ data: string; mediaType: string } | null> {
  try {
    const { width = 0, height = 0, format } = await sharp(bytes).metadata();
    if (Math.max(width, height) <= MAX_IMAGE_SIDE) return null;
    const small = sharp(bytes).autoOrient().resize({ width: MAX_IMAGE_SIDE, height: MAX_IMAGE_SIDE, fit: "inside" });
    const jpeg = format === "jpeg";
    const out = await (jpeg ? small.jpeg({ quality: 85 }) : small.png()).toBuffer();
    process.stderr.write(`image of ${width}x${height} made smaller: a provider takes ${MAX_IMAGE_SIDE} a side\n`);
    return { data: out.toString("base64"), mediaType: jpeg ? "image/jpeg" : "image/png" };
  } catch (err) {
    process.stderr.write(`could not check an image's size: ${err instanceof Error ? err.message : String(err)}\n`);
    return null;
  }
}
