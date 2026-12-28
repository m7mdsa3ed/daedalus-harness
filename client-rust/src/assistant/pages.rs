//! A long answer in pieces short enough to be read at a glance while they are said.

const MOST: usize = 150;

/// Each ends where a sentence does, or at least a word. There is always one.
pub fn of(words: &str) -> Vec<&str> {
    let (mut rest, mut out) = (words.trim(), Vec::new());
    while let Some((end, _)) = rest.char_indices().nth(MOST) {
        let head = &rest[..end];
        let ends = |c: char| matches!(c, '.' | '!' | '?' | '\u{61f}' | '\u{3002}');
        let sentence = head.char_indices().filter(|(_, c)| ends(*c)).map(|(n, c)| n + c.len_utf8()).filter(|n| rest[*n..].starts_with(char::is_whitespace)).last();
        let at = sentence.filter(|n| *n > end / 3).or_else(|| head.rfind(char::is_whitespace)).filter(|n| *n > 0).unwrap_or(end);
        out.push(rest[..at].trim_end());
        rest = rest[at..].trim_start();
    }
    if !rest.is_empty() || out.is_empty() {
        out.push(rest);
    }
    out
}

/// The most letters that can have been said in a second. Sound comes faster than it is played, but the first of it is
/// all there is for a moment, and the whole of the words would be taken for said.
const FAST: f32 = 22.;

/// How much of them was said, once `part` of the sound that came was played, and `ms` of it: the page, and how many
/// bytes of that. It ends with a word.
pub fn until(pages: &[&str], part: f32, ms: f32) -> (usize, usize) {
    let long = |page: &&str| page.chars().count() as f32;
    let mut left = (part.clamp(0., 1.) * pages.iter().map(long).sum::<f32>()).min(ms.max(0.) / 1_000. * FAST);
    let last = pages.len().saturating_sub(1);
    for (n, page) in pages.iter().enumerate() {
        if left <= long(page) || n == last {
            let from = page.char_indices().nth(left as usize).map_or(page.len(), |c| c.0);
            return (n, page[from..].find(char::is_whitespace).map_or(page.len(), |more| from + more));
        }
        left -= long(page);
    }
    (0, 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_long_answer_is_turned_page_by_page() {
        assert_eq!(of("  "), [""]);
        assert_eq!(of("Three tasks are left."), ["Three tasks are left."]);
        let (one, two) = ("The first thing I did was to look at the board, where three tasks are left for you to do today.", "Then I opened the login one, because it has been waiting for a review since Monday.");
        let all = format!("{one} {two}");
        assert_eq!(of(&all), [one, two]);
        let pages = of(&all);
        assert_eq!([0., 0.3, 0.7, 1.].map(|part| until(&pages, part, 60_000.).0), [0, 0, 1, 1]);
        assert_eq!(until(&pages, 1., 60_000.), (1, two.len()));
        // It ends with a word, and is not ahead of what can have been said by then.
        assert_eq!(&one[..until(&pages, 0.05, 60_000.).1], "The first");
        assert_eq!(&one[..until(&pages, 1., 200.).1], "The first");
        // One word without an end is still cut, and never inside a letter.
        let long = "\u{645}".repeat(400);
        assert_eq!(of(&long).iter().map(|p| p.chars().count()).collect::<Vec<_>>(), [150, 150, 100]);
    }
}
