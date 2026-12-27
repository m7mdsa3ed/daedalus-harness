//! What the keys do in a list. The Tab key comes to a list once, and from there the arrows go along it. A list keeps
//! its own focus handle, and where the cursor is by what the row is and never by its number: rows move.

use gpui_kit::*;

/// How many rows a page is.
const PAGE: usize = 10;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    /// The cursor goes to this row.
    To(usize),
    Open,
    OpenNew,
    /// The menu of the row, under it (`float::menu_by_key`).
    Menu,
    /// Out of a group, or fold it.
    Out,
    /// Into a group, or unfold it.
    In,
    /// Out of the list altogether.
    Leave,
}

/// What a key means in a list of `len` rows with the cursor `at` one of them. Nothing for a key that is not the
/// list's, which is then to be left to whoever is next.
pub fn step(key: &Keystroke, at: Option<usize>, len: usize, cx: &App) -> Option<Step> {
    let m = &key.modifiers;
    let name = key.key.as_str();
    let bare = !(m.control || m.alt || m.platform || m.shift);
    if name == "escape" && bare {
        return Some(Step::Leave);
    }
    let last = len.checked_sub(1)?;
    // The list may have become shorter under the cursor.
    let at = at.map(|at| at.min(last));
    let on = |step: Step| at.map(|_| step);
    if name == "f10" && m.shift && !(m.control || m.alt || m.platform) {
        return on(Step::Menu);
    }
    if name == "enter" && m.secondary(cx) && m.number_of_modifiers() == 1 {
        return on(Step::OpenNew);
    }
    if !bare {
        return None;
    }
    match name {
        "down" => Some(Step::To(at.map_or(0, |at| (at + 1).min(last)))),
        "up" => Some(Step::To(at.map_or(last, |at| at.saturating_sub(1)))),
        "pagedown" => Some(Step::To(at.map_or(0, |at| (at + PAGE).min(last)))),
        "pageup" => Some(Step::To(at.map_or(last, |at| at.saturating_sub(PAGE)))),
        "home" => Some(Step::To(0)),
        "end" => Some(Step::To(last)),
        "enter" | "space" => on(Step::Open),
        "menu" | "contextmenu" => on(Step::Menu),
        "left" => on(Step::Out),
        "right" => on(Step::In),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[gpui_kit::test]
    fn the_arrows_stop_at_the_ends(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            let press = |chord: &'static str, at, len| step(&Keystroke::parse(chord).unwrap(), at, len, cx);
            assert_eq!(press("down", Some(1), 3), Some(Step::To(2)));
            assert_eq!(press("down", Some(2), 3), Some(Step::To(2)));
            assert_eq!(press("up", Some(0), 3), Some(Step::To(0)));
            // With the cursor nowhere it comes in at the end the key goes away from.
            assert_eq!((press("down", None, 3), press("up", None, 3)), (Some(Step::To(0)), Some(Step::To(2))));
            assert_eq!((press("pagedown", Some(1), 30), press("pageup", Some(4), 30)), (Some(Step::To(11)), Some(Step::To(0))));
            assert_eq!((press("home", Some(9), 30), press("end", None, 30)), (Some(Step::To(0)), Some(Step::To(29))));
            // Rows went away under it.
            assert_eq!(press("up", Some(9), 3), Some(Step::To(1)));
        });
    }

    #[gpui_kit::test]
    fn a_row_is_opened_and_asked_for_its_menu_only_where_there_is_one(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            let press = |chord: &'static str, at, len| step(&Keystroke::parse(chord).unwrap(), at, len, cx);
            for (chord, does) in [("enter", Step::Open), ("space", Step::Open), ("shift-f10", Step::Menu), ("menu", Step::Menu), ("contextmenu", Step::Menu), ("left", Step::Out), ("right", Step::In)] {
                assert_eq!(press(chord, Some(0), 2), Some(does), "{chord}");
                assert_eq!(press(chord, None, 2), None, "{chord} with the cursor nowhere");
                assert_eq!(press(chord, Some(0), 0), None, "{chord} in an empty list");
            }
            let fresh = Keystroke { key: "enter".into(), modifiers: Modifiers::secondary_key(cx), key_char: None };
            assert_eq!(step(&fresh, Some(0), 2, cx), Some(Step::OpenNew));
            assert_eq!(press("escape", None, 0), Some(Step::Leave));
        });
    }

    #[gpui_kit::test]
    fn what_is_not_the_lists_is_left_alone(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            for chord in ["a", "tab", "shift-down", "alt-up", "ctrl-shift-enter", "shift-escape", "f10", "shift-pageup"] {
                assert_eq!(step(&Keystroke::parse(chord).unwrap(), Some(0), 5, cx), None, "{chord}");
            }
        });
    }
}
