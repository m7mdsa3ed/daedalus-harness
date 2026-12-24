//! Every shortcut, once: what it is called, what it does, and the keys it answers to. The reader can
//! give any of them other keys.

use crate::prefs;
use gpui_kit::*;

macro_rules! table {
    ($($section:literal { $($id:literal $action:ident $chord:literal $label:literal),* $(,)? })*) => {
        actions!(daedalus, [$($($action),*),*]);
        pub static ACTIONS: &[Shortcut] = &[$($(Shortcut { id: $id, section: $section, label: $label, chord: $chord, make: || Box::new($action) }),*),*];
    };
}

pub struct Shortcut {
    pub id: &'static str,
    pub section: &'static str,
    pub label: &'static str,
    /// The keys it ships with. "secondary" is Cmd on a Mac and Ctrl everywhere else.
    pub chord: &'static str,
    pub make: fn() -> Box<dyn Action>,
}

table! {
    "General" {
        "palette" TogglePalette "secondary-k" "Search threads and commands",
        "settings" OpenSettings "secondary-," "Settings",
        "assistant" ToggleAssistant "secondary-shift-space" "Assistant",
        "help" ShowShortcuts "secondary-/" "Keyboard shortcuts",
        "sidebar" ToggleSidebar "secondary-b" "Show or hide the sidebar",
        "filter" FilterThreads "secondary-shift-f" "Filter threads",
        "inbox" OpenInbox "secondary-shift-i" "Inbox",
        "tasks" OpenTasks "secondary-shift-k" "Tasks",
        "theme" ToggleTheme "secondary-shift-l" "Switch between light and dark",
        "zen" ToggleZen "secondary-shift-z" "Hide everything but the page",
        "bigger" TextBigger "secondary-=" "Larger text",
        "smaller" TextSmaller "secondary--" "Smaller text",
        "quit" Quit "secondary-q" "Quit",
    }
    "Tabs" {
        "new-tab" NewTab "secondary-n" "New tab",
        "close-tab" CloseTab "secondary-w" "Close tab",
        "reopen-tab" ReopenTab "secondary-shift-t" "Reopen the last closed tab",
        "next-tab" NextTab "ctrl-tab" "Next tab",
        "previous-tab" PreviousTab "ctrl-shift-tab" "Previous tab",
        "tab-1" Tab1 "alt-1" "First tab",
        "tab-2" Tab2 "alt-2" "Second tab",
        "tab-3" Tab3 "alt-3" "Third tab",
        "tab-4" Tab4 "alt-4" "Fourth tab",
        "tab-last" TabLast "alt-9" "Last tab",
        "back" Back "alt-left" "Back in this tab",
        "forward" Forward "alt-right" "Forward in this tab",
        "split-right" SplitRight "secondary-\\" "Split to the right",
        "split-down" SplitDown "secondary-shift-\\" "Split downward",
        "next-pane" NextPane "alt-]" "Next pane of a split",
        "previous-pane" PreviousPane "alt-[" "Previous pane of a split",
        "terminal" OpenTerminal "ctrl-`" "Open a terminal",
        "browser" OpenBrowser "secondary-alt-b" "Open the browser",
        "fill" FillDock "secondary-shift-m" "Fill the dock with this pane, or restore the columns",
        "fullscreen" FullScreen "secondary-alt-f" "Full screen",
        "wider-left" PushLeft "alt-shift-left" "Move the divider left",
        "wider-right" PushRight "alt-shift-right" "Move the divider right",
        "wider-up" PushUp "alt-shift-up" "Move the divider up",
        "wider-down" PushDown "alt-shift-down" "Move the divider down",
        "tab-left" MoveTabLeft "secondary-shift-pageup" "Move tab left",
        "tab-right" MoveTabRight "secondary-shift-pagedown" "Move tab right",
        "send-left" SendLeft "secondary-alt-left" "Send tab to the pane on the left",
        "send-right" SendRight "secondary-alt-right" "Send tab to the pane on the right",
        "send-up" SendUp "secondary-alt-up" "Send tab to the pane above",
        "send-down" SendDown "secondary-alt-down" "Send tab to the pane below",
        "even" EvenPanes "secondary-alt-0" "Make the panes even",
        "bottom" ToggleBottom "secondary-alt-j" "Show or hide the bottom panel",
    }
    "Thread" {
        "composer" FocusComposer "secondary-j" "Write a message",
        "attach" AttachFile "secondary-u" "Attach files",
        "details" ToggleDetails "secondary-i" "Thread details",
        "to-end" JumpToEnd "secondary-end" "Jump to the latest",
        "copy-reply" CopyReply "secondary-shift-c" "Copy the last reply",
        "pin" PinThread "secondary-shift-p" "Pin or unpin the thread",
        "fork" ForkThread "secondary-shift-b" "Branch off a new thread from here",
        "find" FindInThread "secondary-f" "Search this thread",
    }
}

/// Keys that belong to the control they are pressed in, so they are only listed.
pub const FIXED: &[(&str, &str)] = &[("enter", "Send"), ("secondary-enter", "Send the other way while a turn runs"), ("up", "The prompt before, in an empty message"), ("escape", "Stop the turn when pressed twice, or close what is open"), ("1", "Pick the first answer to a question")];

/// The platform's own modifier, which a browser page only learns when it runs.
/// Leaked because GPUI keeps a chord for the life of the process, and there are only a few.
fn spelled(chord: &str, mac: bool) -> &'static str {
    chord.replace("secondary", if mac { "cmd" } else { "ctrl" }).leak()
}

pub fn chord_of(shortcut: &Shortcut, cx: &App) -> String {
    prefs::get(cx).keys.get(shortcut.id).cloned().unwrap_or_else(|| shipped(shortcut, crate::platform::IS_WEB).into())
}

/// A browser keeps the usual keys for its own tabs and never lets a page have them.
fn shipped(shortcut: &Shortcut, web: bool) -> &'static str {
    match shortcut.id {
        "close-tab" if web => "alt-w",
        "next-tab" if web => "alt-down",
        "previous-tab" if web => "alt-up",
        _ => shortcut.chord,
    }
}

/// A browser says which character was typed, so Shift is in the symbol rather than beside it.
fn shifted(chord: &str) -> Option<String> {
    let (head, key) = chord.rsplit_once("shift-")?;
    let at = "\\/=-[];',.`".chars().position(|c| key.chars().eq([c]))?;
    Some(format!("{head}{}", "|?+_{}:\"<>~".chars().nth(at)?))
}

fn bind(chord: &str, action: Box<dyn Action>, mac: bool, cx: &mut App) {
    if crate::platform::IS_WEB
        && let Some(typed) = shifted(chord)
        && let Ok(binding) = KeyBinding::load(spelled(&typed, mac), action.boxed_clone(), None, false, None, cx)
    {
        cx.bind_keys([binding]);
    }
    match KeyBinding::load(spelled(chord, mac), action, None, false, None, cx) {
        Ok(binding) => cx.bind_keys([binding]),
        Err(error) => log::warn!("{chord} is not a chord: {error}"),
    }
}

pub fn init(cx: &mut App) {
    let mac = cx.platform_info().is_mac();
    for shortcut in ACTIONS {
        let chord = chord_of(shortcut, cx);
        if !chord.is_empty() {
            bind(&chord, (shortcut.make)(), mac, cx);
        }
    }
    // A browser gives a page what was copied without being asked for leave, but only if the key is left to
    // it: taken here, a picture never arrives, and on a plain http address not even words do.
    if crate::platform::IS_WEB {
        for chord in ["ctrl-v", "shift-insert"] {
            let context = KeyBindingContextPredicate::parse("Input").ok().map(std::rc::Rc::new);
            if let Ok(binding) = KeyBinding::load(chord, Box::new(NoAction), context, false, None, cx) {
                cx.bind_keys([binding]);
            }
        }
    }
    // A page and a shell are typed into, so what they can use is theirs while they have the keys.
    for shortcut in ACTIONS {
        let chord = spelled(&chord_of(shortcut, cx), mac);
        let Ok(stroke) = Keystroke::parse(chord) else { continue };
        let shell = crate::terminal_text::bytes(&stroke, false).is_some();
        for context in [("Page", shortcut.section == "Thread"), ("Shell", shell)].into_iter().filter(|c| c.1).map(|c| c.0) {
            let context = KeyBindingContextPredicate::parse(context).ok().map(std::rc::Rc::new);
            if let Ok(binding) = KeyBinding::load(chord, Box::new(NoAction), context, false, None, cx) {
                cx.bind_keys([binding]);
            }
        }
    }
}

/// The keys a shortcut answers to now, by its id. Nothing for one that has none.
pub fn spoken(id: &str, cx: &App) -> String {
    ACTIONS.iter().find(|s| s.id == id).map_or(String::new(), |s| chord_of(s, cx))
}

/// Give a shortcut other keys, or its own back. The binding added last is the one that answers, so
/// the old keys are bound to nothing first.
pub fn rebind(id: &str, chord: Option<String>, cx: &mut App) {
    let Some(shortcut) = ACTIONS.iter().find(|s| s.id == id) else { return };
    let mac = cx.platform_info().is_mac();
    let old = chord_of(shortcut, cx);
    if !old.is_empty() {
        bind(&old, Box::new(NoAction), mac, cx);
    }
    prefs::update(cx, |p| match chord {
        Some(chord) => {
            p.keys.insert(id.into(), chord);
        }
        None => {
            p.keys.remove(id);
        }
    });
    // Whoever shares either set of keys is bound again, so nobody is left muted by the move.
    init(cx);
}

/// Who else already answers to these keys.
pub fn taken(chord: &str, id: &str, cx: &App) -> Option<&'static str> {
    let mac = cx.platform_info().is_mac();
    ACTIONS.iter().find(|s| s.id != id && spelled(&chord_of(s, cx), mac) == spelled(chord, mac)).map(|s| s.label)
}

/// A pressed key as a chord to keep, or nothing while only modifiers are down.
pub fn pressed(stroke: &Keystroke) -> Option<String> {
    let key = stroke.key.as_str();
    if key.is_empty() || matches!(key, "control" | "ctrl" | "shift" | "alt" | "platform" | "cmd" | "meta" | "super" | "function" | "capslock") {
        return None;
    }
    let m = &stroke.modifiers;
    let mut out = String::new();
    for (on, name) in [(m.control, "ctrl-"), (m.alt, "alt-"), (m.platform, "cmd-"), (m.shift, "shift-")] {
        if on {
            out += name;
        }
    }
    // A bare letter would be typed into every message.
    let special = key.len() > 1;
    (m.control || m.alt || m.platform || special).then(|| out + key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    /// A chord GPUI cannot read is a panic at launch.
    #[test]
    fn every_chord_parses_on_both_kinds_of_keyboard() {
        for web in [true, false] {
            for shortcut in ACTIONS {
                for mac in [true, false] {
                    let chord = spelled(shipped(shortcut, web), mac);
                    assert!(Keystroke::parse(chord).is_ok(), "{chord} ({})", shortcut.label);
                }
            }
            for (n, a) in ACTIONS.iter().enumerate() {
                assert!(ACTIONS[n + 1..].iter().all(|b| shipped(b, web) != shipped(a, web) && b.id != a.id), "{} is given twice", shipped(a, web));
            }
        }
    }

    #[test]
    fn a_shifted_symbol_is_the_character_it_types() {
        assert_eq!(shifted("secondary-shift-\\").as_deref(), Some("secondary-|"));
        assert_eq!(shifted("alt-shift-[").as_deref(), Some("alt-{"));
        assert_eq!(shifted("secondary-shift-m"), None);
        assert_eq!(shifted("secondary-\\"), None);
    }

    #[test]
    fn a_letter_alone_is_not_a_shortcut() {
        let press = |chord: &'static str| pressed(&Keystroke::parse(chord).unwrap());
        assert_eq!(press("ctrl-shift-x").as_deref(), Some("ctrl-shift-x"));
        assert_eq!(press("f5").as_deref(), Some("f5"));
        assert_eq!(press("a"), None);
    }
}
