//! Which part of a field a composition writes over.

use std::ops::Range;

/// What of `old` was replaced by `composed` to make `new`, in UTF-16 units.
///
/// A keyboard that goes back to a word composes all of it again, and no event
/// says where that word was. The text around it is unchanged, which leaves few
/// places it can have been; the caret, which stands after what was composed
/// unless the keyboard put it elsewhere, decides between those.
pub(crate) fn composed_over(
    old: &[u16],
    new: &[u16],
    composed: &[u16],
    caret: usize,
) -> Option<Range<usize>> {
    let removed = (old.len() + composed.len()).checked_sub(new.len())?;
    let last = new.len().checked_sub(composed.len())?;
    (0..=last)
        .filter(|&start| {
            old.get(..start) == Some(&new[..start])
                && new[start..].starts_with(composed)
                && old.get(start + removed..) == Some(&new[start + composed.len()..])
        })
        .min_by_key(|&start| (start + composed.len()).abs_diff(caret))
        .map(|start| start..start + removed)
}

#[cfg(test)]
mod tests {
    use super::composed_over;

    fn over(old: &str, new: &str, composed: &str, caret: usize) -> Option<std::ops::Range<usize>> {
        let units = |text: &str| text.encode_utf16().collect::<Vec<_>>();
        composed_over(&units(old), &units(new), &units(composed), caret)
    }

    #[test]
    fn a_new_word_replaces_nothing() {
        assert_eq!(over("say ", "say h", "h", 5), Some(4..4));
        assert_eq!(over("", "h", "h", 1), Some(0..0));
    }

    #[test]
    fn a_word_gone_back_to_is_replaced_whole() {
        assert_eq!(over("say hello", "say hellos", "hellos", 10), Some(4..9));
        assert_eq!(over("say hello", "say hell", "hell", 8), Some(4..9));
        assert_eq!(over("say hello", "say hello", "hello", 9), Some(4..9));
        assert_eq!(over("one two one", "ones two one", "ones", 4), Some(0..3));
    }

    #[test]
    fn the_caret_decides_between_equal_words() {
        assert_eq!(over("no no", "no no", "no", 2), Some(0..2));
        assert_eq!(over("no no", "no no", "no", 5), Some(3..5));
    }

    #[test]
    fn text_that_does_not_fit_is_nowhere() {
        assert_eq!(over("say hello", "something", "else", 4), None);
    }
}
