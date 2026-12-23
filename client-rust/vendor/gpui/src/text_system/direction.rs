//! Right-to-left text, laid out in reading order. Ours, not upstream's.
//!
//! Upstream shapes a whole paragraph as one line and then cuts that line up from its left edge. The
//! left edge of an Arabic paragraph is its end, so the paragraph came out with its last words on the
//! first row. Here the rows are cut in reading order and each is shaped alone, and what comes back is
//! the same `LineLayout` as ever: the rows side by side, with a boundary where each one starts.

use super::line_layout::{FontRun, LineLayout, ShapedGlyph, ShapedGlyphs, ShapedRun, WrapBoundary};
use crate::{Pixels, PlatformTextSystem, point, px};
use smallvec::SmallVec;
use std::ops::Range;

/// A letter that is read from the right: Hebrew, Arabic and what is written with them.
fn from_the_right(c: char) -> bool {
    matches!(c as u32, 0x0590..=0x08ff | 0xfb1d..=0xfdff | 0xfe70..=0xfeff | 0x10800..=0x10fff | 0x1e800..=0x1efff)
}

/// Whether any of it is read from the right.
pub fn has_rtl(text: &str) -> bool {
    // No byte below 0xd6 opens such a letter, so plain and accented Latin are done here.
    text.bytes().any(|b| b >= 0xd6) && text.chars().any(from_the_right)
}

/// Whether most of its letters are read from the right. Marks and figures do not count, and a draw
/// goes to the letter that comes first.
pub fn reads_rtl(text: &str) -> bool {
    if !has_rtl(text) {
        return false;
    }
    let (mut right, mut left, mut first) = (0usize, 0usize, None);
    for c in text.chars().filter(|c| c.is_alphabetic()) {
        let rtl = from_the_right(c);
        first.get_or_insert(rtl);
        if rtl { right += 1 } else { left += 1 }
    }
    if right == left { first.unwrap_or(false) } else { right > left }
}

/// The part of `runs` that covers `range`, with room for `lead` bytes in front.
fn clip(runs: &[FontRun], range: Range<usize>, lead: usize) -> SmallVec<[FontRun; 4]> {
    let mut out = SmallVec::<[FontRun; 4]>::new();
    let mut at = 0;
    for run in runs {
        let (start, end) = (at.max(range.start), (at + run.len).min(range.end));
        if start < end {
            out.push(FontRun { len: end - start, font_id: run.font_id });
        }
        at += run.len;
    }
    if let Some(first) = out.first_mut() {
        first.len += lead;
    }
    out
}

/// Everything that reads a layout takes the next glyph for the end of this one, and the shaper may
/// hand a right-to-left run over in the order it is read.
fn in_paint_order(layout: &mut LineLayout) {
    let x = |g: &ShapedGlyph| f32::from(g.position.x);
    if layout.runs.iter().flat_map(|r| r.glyphs.iter()).is_sorted_by(|a, b| x(a) <= x(b)) {
        return;
    }
    let mut all: Vec<_> = std::mem::take(&mut layout.runs).into_iter().flat_map(|r| r.glyphs.into_iter().map(move |g| (r.font_id, g))).collect();
    all.sort_by(|a, b| x(&a.1).total_cmp(&x(&b.1)));
    for (font_id, glyph) in all {
        match layout.runs.last_mut().filter(|r| r.font_id == font_id) {
            Some(run) => run.glyphs.push(glyph),
            None => layout.runs.push(ShapedRun { font_id, glyphs: [glyph].into_iter().collect() }),
        }
    }
}

/// Shapes `text[range]` as the paragraph it is in would have it, whatever it happens to start with:
/// the first letter decides, so where that one would decide wrong another goes before it, and is
/// taken out again. The marks made for this are in hardly any font.
fn shape(system: &dyn PlatformTextSystem, text: &str, range: Range<usize>, size: Pixels, runs: &[FontRun], rtl: bool) -> LineLayout {
    let part = &text[range.clone()];
    // Figures that open a line read from the right get lost in the shaper, so they do not open it.
    let sure = if rtl { part.chars().next().is_none_or(from_the_right) } else { part.chars().find(|c| c.is_alphabetic()).is_none_or(|c| !from_the_right(c)) };
    if sure {
        let mut layout = system.layout_line(part, size, &clip(runs, range, 0));
        in_paint_order(&mut layout);
        return layout;
    }
    // Neither joins what comes after it.
    let lead = if rtl { "\u{627} " } else { "a " };
    let mut layout = system.layout_line(&format!("{lead}{part}"), size, &clip(runs, range, lead.len()));
    in_paint_order(&mut layout);
    let ends: Vec<Pixels> = layout.runs.iter().flat_map(|r| r.glyphs.iter().map(|g| g.position.x)).skip(1).chain([layout.width]).collect();
    let (mut gone, mut n) = (px(0.), 0);
    for run in &mut layout.runs {
        let mut kept = Vec::with_capacity(run.glyphs.len());
        for mut glyph in std::mem::take(&mut run.glyphs) {
            let end = ends[n];
            n += 1;
            if glyph.index < lead.len() {
                gone += end - glyph.position.x;
                continue;
            }
            glyph.index -= lead.len();
            glyph.position.x -= gone;
            kept.push(glyph);
        }
        run.glyphs = ShapedGlyphs::from_vec(kept);
    }
    layout.runs.retain(|run| !run.glyphs.is_empty());
    layout.width -= gone;
    layout.len = part.len();
    layout
}

/// The whole of it on one row.
pub(super) fn line(system: &dyn PlatformTextSystem, text: &str, size: Pixels, runs: &[FontRun]) -> LineLayout {
    shape(system, text, 0..text.len(), size, runs, reads_rtl(text))
}

/// Cut into rows no wider than `width`, each in the order it is read.
pub(super) fn wrap(system: &dyn PlatformTextSystem, whole: &LineLayout, text: &str, size: Pixels, runs: &[FontRun], width: Pixels, most: Option<usize>, breaks: impl Iterator<Item = usize>) -> (LineLayout, SmallVec<[WrapBoundary; 1]>) {
    let rtl = reads_rtl(text);
    let mut joined = LineLayout { font_size: whole.font_size, ascent: whole.ascent, descent: whole.descent, len: text.len(), ..Default::default() };
    let mut boundaries = SmallVec::new();
    // Who asks where a row starts reads its first glyph, and from the right that one is the row's last
    // letter. So a space goes before it that knows: it draws nothing.
    let space = whole.runs.iter().flat_map(|r| r.glyphs.iter().map(|g| (r.font_id, g))).find(|(_, g)| text.as_bytes()[g.index] == b' ').filter(|_| rtl);
    for row in rows(whole, text, width, most, breaks) {
        let start = row.start;
        let part = shape(system, text, row, size, runs, rtl);
        let first = joined.runs.len();
        if start > 0 {
            if let Some((font_id, glyph)) = space {
                let glyph = ShapedGlyph { index: start, position: point(joined.width, px(0.)), ..glyph.clone() };
                joined.runs.push(ShapedRun { font_id, glyphs: [glyph].into_iter().collect() });
            }
            boundaries.push(WrapBoundary { run_ix: first, glyph_ix: 0 });
        }
        joined.runs.extend(part.runs.into_iter().map(|run| {
            let mut glyphs = run.glyphs;
            glyphs.translate(start, joined.width);
            ShapedRun { font_id: run.font_id, glyphs }
        }));
        joined.width += part.width;
    }
    (joined, boundaries)
}

/// Where the rows fall, in bytes of the text.
fn rows(whole: &LineLayout, text: &str, width: Pixels, most: Option<usize>, breaks: impl Iterator<Item = usize>) -> Vec<Range<usize>> {
    // What each letter takes up, in the order they are read rather than the order they are drawn.
    let mut glyphs: Vec<(usize, Pixels)> = whole.runs.iter().flat_map(|r| r.glyphs.iter().map(|g| (g.index, g.position.x))).collect();
    for n in 0..glyphs.len() {
        glyphs[n].1 = glyphs.get(n + 1).map_or(whole.width, |next| next.1) - glyphs[n].1;
    }
    glyphs.sort_by_key(|g| g.0);
    let breaks: Vec<usize> = breaks.collect();
    let (mut out, mut start, mut used, mut candidate) = (Vec::new(), 0, px(0.), None::<(usize, Pixels)>);
    for (n, &(at, wide)) in glyphs.iter().enumerate() {
        let opens = n > 0 && glyphs[n - 1].0 != at;
        if opens && at > start && breaks.binary_search(&at).is_ok() {
            candidate = Some((at, used));
        }
        used += wide;
        // A space hangs over the edge rather than starting a row.
        if used <= width || text.as_bytes()[at] == b' ' || !opens {
            continue;
        }
        if most.is_some_and(|most| out.len() + 1 >= most) {
            break;
        }
        let (cut, before) = candidate.take().unwrap_or((at, used - wide));
        if cut <= start {
            continue;
        }
        out.push(start..cut);
        (start, used) = (cut, used - before);
    }
    out.push(start..text.len());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_language_with_more_letters_leads() {
        assert!(!has_rtl("Caf\u{e9} \u{2014} 12"));
        assert!(!reads_rtl("The word \u{633}\u{644}\u{627}\u{645} means peace"));
        assert!(reads_rtl("API \u{647}\u{648} \u{648}\u{627}\u{62c}\u{647}\u{629} 2026"));
        assert!(!reads_rtl("2026, 12%"));
    }

    #[test]
    fn rows_are_cut_in_reading_order() {
        // Three words of two letters, drawn right to left: the last one stands at the left edge.
        let text = "\u{627}\u{628} \u{62a}\u{62b} \u{62c}\u{62d}";
        let mut at: Vec<usize> = text.char_indices().map(|(at, _)| at).collect();
        at.reverse();
        let glyphs = at.iter().enumerate().map(|(n, &index)| ShapedGlyph { id: crate::GlyphId(1), position: crate::point(px(n as f32 * 10.), px(0.)), index, is_emoji: false }).collect();
        let whole = LineLayout { width: px(80.), len: text.len(), runs: vec![ShapedRun { font_id: crate::FontId(0), glyphs }], ..Default::default() };
        assert_eq!(rows(&whole, text, px(50.), None, [5, 10].into_iter()), vec![0..10, 10..14]);
        assert_eq!(rows(&whole, text, px(25.), None, [5, 10].into_iter()), vec![0..5, 5..10, 10..14]);
        assert_eq!(rows(&whole, text, px(25.), Some(2), [5, 10].into_iter()), vec![0..5, 5..14]);
        // A word wider than its row is cut where it must be.
        assert_eq!(rows(&whole, text, px(15.), None, [5, 10].into_iter())[0], 0..2);
    }
}
