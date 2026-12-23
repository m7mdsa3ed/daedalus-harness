#!/usr/bin/env python3
"""Cut the terminal's fonts down to what a terminal prints, into assets/fonts.

    python3 scripts/fonts.py <JetBrainsMono ttf folder> <DejaVuSansMono.ttf>

A browser page has no fonts but the ones in the binary, so a line drawn with a character none of them
has is a row of empty boxes. JetBrains Mono (OFL, v2.304) keeps its letters, lines, blocks, arrows and
prompt marks. What it lacks comes from a second face that every font falls back to: symbols out of
DejaVu Sans Mono, renamed as its licence asks, and Braille, which is dots and is drawn here.
Needs fonttools.
"""
import sys
from pathlib import Path
from fontTools import subset
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

ttf, dejavu = Path(sys.argv[1]), Path(sys.argv[2])
out = Path(__file__).resolve().parent.parent / "assets/fonts"
SYMBOLS = [*range(0x2190, 0x2400), *range(0x2500, 0x2800), *range(0x2B00, 0x2B60)]
LETTERS = [*range(0x20, 0x250), *range(0x370, 0x530), *range(0x1E00, 0x1F00), *range(0x2000, 0x2190)]
PROMPTS = [*range(0xE0A0, 0xE0D5), 0xFFFD]


def cut(font, wanted):
    options = subset.Options()
    options.layout_features = ["*"]
    options.name_IDs = ["*"]
    options.notdef_outline = True
    options.hinting = False
    cutter = subset.Subsetter(options)
    cutter.populate(unicodes=wanted)
    cutter.subset(font)
    return font


for weight in ("Regular", "Medium", "Bold"):
    font = cut(TTFont(ttf / f"JetBrainsMono-{weight}.ttf"), LETTERS + SYMBOLS + PROMPTS)
    font.save(out / f"JetBrainsMono-{weight}.ttf")
    held = set(font.getBestCmap())

cut(TTFont(ttf / "JetBrainsMono-Italic.ttf"), LETTERS).save(out / "JetBrainsMono-Italic.ttf")

font = cut(TTFont(dejavu), [c for c in SYMBOLS if c not in held] + [0x20])
em, wide = font["head"].unitsPerEm, font["hmtx"]["space"][0]
glyphs, cmaps = font["glyf"], [t for t in font["cmap"].tables if t.isUnicode()]
order = font.getGlyphOrder()
# The bit for each dot, down the left column, down the right one, and then the row under both.
DOTS = [(0, 0), (0, 1), (0, 2), (1, 0), (1, 1), (1, 2), (0, 3), (1, 3)]
r = em * 0.062
# Marks that command line tools print and neither face has, as outlines in a cell's own measure.
MARKS = {
    0x23BF: [[(0.42, 0.95), (0.58, 0.95), (0.58, 0.38), (1.0, 0.38), (1.0, 0.30), (0.42, 0.30)]],
    0x2423: [[(0.10, 0.16), (0.24, 0.16), (0.24, 0.02), (0.76, 0.02), (0.76, 0.16), (0.90, 0.16), (0.90, -0.06), (0.10, -0.06)]],
    0x23F5: [[(0.14, 0.62), (0.90, 0.33), (0.14, 0.04)]],
    0x23F8: [[(0.18, 0.62), (0.40, 0.62), (0.40, 0.04), (0.18, 0.04)], [(0.60, 0.62), (0.82, 0.62), (0.82, 0.04), (0.60, 0.04)]],
    0x23F9: [[(0.10, 0.57), (0.90, 0.57), (0.90, 0.09), (0.10, 0.09)]],
}
for code, shapes in MARKS.items():
    pen = TTGlyphPen(None)
    for shape in shapes:
        points = [(round(x * wide), round(y * em)) for x, y in shape]
        pen.moveTo(points[0])
        for point in points[1:]:
            pen.lineTo(point)
        pen.closePath()
    name = f"mark{code:x}"
    order.append(name)
    glyphs[name] = pen.glyph()
    font["hmtx"][name] = (wide, 0)
    for table in cmaps:
        table.cmap[code] = name
for bits in range(256):
    pen = TTGlyphPen(None)
    for n, (x, y) in enumerate(DOTS):
        if bits >> n & 1:
            cx, cy = wide * (0.3 + 0.4 * x), em * (0.66 - 0.21 * y)
            k = r * 0.4142
            points = [(cx + r, cy + k), (cx + k, cy + r), (cx - k, cy + r), (cx - r, cy + k), (cx - r, cy - k), (cx - k, cy - r), (cx + k, cy - r), (cx + r, cy - k)]
            pen.moveTo(tuple(map(round, points[-1])))
            for point in reversed(points[:-1]):
                pen.lineTo(tuple(map(round, point)))
            pen.closePath()
    name = f"dots{bits:02x}"
    order.append(name)
    glyphs[name] = pen.glyph()
    font["hmtx"][name] = (wide, 0)
    for table in cmaps:
        table.cmap[0x2800 + bits] = name
font.setGlyphOrder(order)
for record in font["name"].names:
    if record.nameID in (1, 3, 4, 6, 16):
        record.string = "DaedalusSymbols" if record.nameID == 6 else "Daedalus Symbols"
font.save(out / "DaedalusSymbols.ttf")
