//! This computer's own browser, for the Browser panel: the engine that comes with the system, so a page is
//! drawn and typed into here and nothing of it is streamed. Only Windows has one that can stand in a window
//! of GPUI's (WebView2, in `edge`). Everywhere else the panel looks through the server's browser.
//!
//! A page is no window laid over ours. The system puts it under what GPUI draws, and GPUI leaves a hole
//! there, so a menu, a dialog and the round corners of a card lie over a page as over anything else. For the
//! same reason the pointer comes to us and is handed on. The keyboard is the page's own while it has it.
//!
//! `Pages` takes the panel's commands and says how its tabs are in the words of the server's browser, so the
//! panel has one language for both.

use gpui_kit::*;

pub mod cdp;
#[cfg(windows)]
mod edge;
#[cfg(windows)]
pub use edge::{Event, Pages, here};
#[cfg(not(windows))]
pub use none::{Event, Pages, here};

/// What the pointer does over a page.
#[derive(Clone, Copy, Debug)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum Pointer {
    /// And whether a button is down. The page may have missed that one came up.
    Move(bool),
    /// And how many times in a row that makes.
    Press(MouseButton, usize),
    Lift(MouseButton),
    Wheel(ScrollDelta),
    /// It has gone somewhere else.
    Leave,
}

/// What the panel has to do about something that happened in a page.
#[cfg_attr(not(windows), allow(dead_code))]
pub enum News {
    /// There are other tabs, or one of them says something else.
    Tabs,
    /// There is no browser, or none any more.
    Ended(String),
    /// One thing did not work. The rest goes on.
    Trouble(String),
    /// A page took the keyboard by itself.
    Focused,
    /// One of the app's own shortcuts, pressed in a page.
    Pressed(Keystroke),
    /// The pointer looks different now.
    Looks,
    /// What a page said to an agent, by the number it was asked with.
    Answer(u64, std::result::Result<String, String>),
    /// A page an agent asked for, by the number it was asked with.
    Opened(u64, std::result::Result<String, String>),
    /// Something that happened in a page, for the agents in it.
    Heard { tab: String, method: &'static str, params: String },
    Nothing,
}

/// The engine scrolls by this much for a line of the reader's own setting.
#[cfg(any(windows, test))]
const LINE: f32 = 100. / 3.;

/// How far the wheel was turned to the right and away from the reader, in the 120ths of a notch Windows
/// counts in. GPUI has made lines of the notches, by the reader's setting, or pixels of a touchpad's way.
#[cfg(any(windows, test))]
fn notches(by: ScrollDelta, lines: f32, chars: f32) -> (f32, f32) {
    let (x, y) = match by {
        ScrollDelta::Lines(by) => (by.x / chars, by.y / lines),
        ScrollDelta::Pixels(by) => (f32::from(by.x) / (chars * LINE), f32::from(by.y) / (lines * LINE)),
    };
    (x * -120., y * 120.)
}

/// A key as shortcuts spell it, from Windows' number for it and what it types by itself.
#[cfg(any(windows, test))]
fn key_name(number: u32, typed: Option<char>) -> Option<String> {
    let name = match number {
        0x08 => "backspace",
        0x09 => "tab",
        0x0D => "enter",
        0x1B => "escape",
        0x20 => "space",
        0x21 => "pageup",
        0x22 => "pagedown",
        0x23 => "end",
        0x24 => "home",
        0x25 => "left",
        0x26 => "up",
        0x27 => "right",
        0x28 => "down",
        0x2D => "insert",
        0x2E => "delete",
        0x70..=0x87 => return Some(format!("f{}", number - 0x6F)),
        _ => return typed.map(|c| c.to_lowercase().collect()),
    };
    Some(name.into())
}

/// How the pointer looks, from Windows' number for it. A picture of the page's own has none.
#[cfg(any(windows, test))]
fn looks(number: u32) -> CursorStyle {
    match number {
        32513 => CursorStyle::IBeam,
        32515 => CursorStyle::Crosshair,
        32642 => CursorStyle::ResizeUpLeftDownRight,
        32643 => CursorStyle::ResizeUpRightDownLeft,
        32644 => CursorStyle::ResizeLeftRight,
        32645 => CursorStyle::ResizeUpDown,
        32648 => CursorStyle::OperationNotAllowed,
        32649 => CursorStyle::PointingHand,
        _ => CursorStyle::Arrow,
    }
}

/// The name a project's cookies and logins are kept under. The engine takes 64 letters, digits and some signs.
#[cfg(any(windows, test))]
fn profile(project: &str) -> String {
    let plain = |c: char| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' };
    format!("p-{}", project.chars().map(plain).take(60).collect::<String>())
}

/// Where there is no engine. Nothing ever opens, so the rest is asked of nobody.
#[cfg(not(windows))]
mod none {
    use super::{
        News, Pointer,
        cdp::{About, Target},
    };
    use futures::channel::mpsc::UnboundedReceiver;
    use gpui_kit::{App, Bounds, CursorStyle, Hsla, Keystroke, Modifiers, Pixels, Point, Window};
    use serde_json::Value;

    /// There is nothing it could say.
    #[allow(dead_code)]
    pub struct Event;

    pub struct Pages;

    pub fn here() -> bool {
        false
    }

    impl Pages {
        pub fn new(_: &str, _: &Window) -> std::result::Result<(Self, UnboundedReceiver<Event>), String> {
            Err("There is no browser for this app on this system.".into())
        }
        pub fn serial(&self) -> usize {
            0
        }
        pub fn hear(&mut self, _: &Value) {}
        pub fn take(&mut self, _: Event) -> News {
            News::Nothing
        }
        pub fn said(&self) -> [Value; 2] {
            Default::default()
        }
        pub fn place(&mut self, _: Bounds<Pixels>, _: f32, _: Hsla) -> (Option<usize>, bool) {
            (None, false)
        }
        pub fn hide(&mut self) {}
        pub fn watched(&self, _: u64) {}
        pub fn watching(&self, _: u64) -> bool {
            false
        }
        pub fn drive(&mut self, _: bool) {}
        pub fn list(&self) -> Vec<Target> {
            Vec::new()
        }
        pub fn about(&self) -> About {
            About::default()
        }
        pub fn call(&self, _: &str, _: &str, _: &str, _: u64) {}
        pub fn create(&mut self, _: String, _: u64) {}
        pub fn drop_tab(&mut self, _: &str) {}
        pub fn pick(&mut self, _: &str) {}
        pub fn ahead(&self) -> Option<(String, bool)> {
            None
        }
        pub fn moved(&self) {}
        pub fn point(&mut self, _: Pointer, _: Point<Pixels>, _: &Modifiers) {}
        pub fn held(&self) -> bool {
            false
        }
        pub fn looks(&self) -> CursorStyle {
            CursorStyle::Arrow
        }
        pub fn focus(&self, _: Vec<Keystroke>, _: &App) {}
        pub fn unfocus(&self, _: &App) {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_notch_of_the_wheel_is_one_notch_there() {
        let lines = |x, y| ScrollDelta::Lines(point(x, y));
        assert_eq!(notches(lines(0., 3.), 3., 3.), (0., 120.));
        // How many lines a notch is, the engine knows by itself.
        assert_eq!(notches(lines(0., -10.), 5., 3.), (0., -240.));
        // GPUI counts to the left, and the wheel to the right.
        assert_eq!(notches(lines(3., 0.), 3., 3.), (-120., 0.));
        let (x, y) = notches(ScrollDelta::Pixels(point(px(0.), px(-50.))), 3., 3.);
        assert!(x == 0. && (y + 60.).abs() < 0.01, "{x} {y}");
    }

    /// A shortcut whose key a page cannot name would be typed into the page instead.
    #[test]
    fn every_shortcut_has_a_key_a_page_can_name() {
        let named: Vec<String> = (0..256).filter_map(|n| key_name(n, None)).collect();
        for shortcut in crate::keys::ACTIONS {
            let stroke = Keystroke::parse_with_os(shortcut.chord, OperatingSystem::Windows).unwrap();
            assert!(stroke.key.chars().count() == 1 || named.contains(&stroke.key), "{}", shortcut.chord);
        }
        assert_eq!(key_name(0x4B, Some('K')).as_deref(), Some("k"));
        assert_eq!(key_name(0x74, None).as_deref(), Some("f5"));
        assert_eq!(key_name(0x10, None), None);
    }

    #[test]
    fn a_project_has_a_name_the_engine_takes() {
        assert_eq!(profile("3f2a-9c"), "p-3f2a-9c");
        assert_eq!(profile("../a b."), "p-___a_b_");
        assert!(profile(&"x".repeat(200)).len() <= 64);
    }

    #[test]
    fn the_pointer_looks_as_the_page_wants_it() {
        assert_eq!(looks(32649), CursorStyle::PointingHand);
        assert_eq!(looks(0), CursorStyle::Arrow);
    }
}
