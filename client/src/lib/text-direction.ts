const RTL_CHAR = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/
const STRONG_CHAR = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/

/** Direction of the first strongly directional character, like `dir="auto"`. */
export function textDir(text: string | undefined | null): "rtl" | "ltr" {
  const first = text?.match(STRONG_CHAR)?.[0]
  return first && RTL_CHAR.test(first) ? "rtl" : "ltr"
}

/** One letter at `lastIndex` (sticky), tested in place so nothing is sliced. */
const LETTER_AT = /\p{L}/uy

/** `RTL_CHAR`'s ranges as numbers — all in the BMP. */
function isRtlCode(code: number): boolean {
  return (code >= 0x0590 && code <= 0x08ff) || (code >= 0xfb1d && code <= 0xfdff) || (code >= 0xfe70 && code <= 0xfeff)
}

/** Direction of the dominant writing system; neutral marks and numbers do not count.

    A scan, not a `match`: `Prose` asks this of a whole streamed answer on every
    render, and collecting every letter into an array first was ~2ms and a
    garbage array per call on a 40k-character reply. ASCII decides itself; only
    other code points go through the Unicode letter test. */
export function dominantTextDir(text: string | undefined | null): "rtl" | "ltr" {
  let rtl = 0
  let ltr = 0
  const length = text?.length ?? 0
  for (let i = 0; i < length; i++) {
    const code = text!.charCodeAt(i)
    if (code < 0x80) {
      if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) ltr += 1
      continue
    }
    LETTER_AT.lastIndex = i
    const letter = LETTER_AT.test(text!)
    // A surrogate pair is one code point: skip its second half.
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text!.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) i += 1
    }
    if (!letter) continue
    if (isRtlCode(code)) rtl += 1
    else ltr += 1
  }
  return rtl === ltr ? textDir(text) : rtl > ltr ? "rtl" : "ltr"
}
