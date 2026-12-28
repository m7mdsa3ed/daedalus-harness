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
        "hints" ToggleHints "secondary-;" "Press anything by its letters",
        "next-region" NextRegion "f6" "Next part of the window",
        "previous-region" PreviousRegion "shift-f6" "Previous part of the window",
        "sidebar" ToggleSidebar "secondary-b" "Show or hide the sidebar",
        "filter" FilterThreads "secondary-shift-f" "Filter threads",
        "refresh" RefreshAll "alt-r" "Refresh threads and messages",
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
        "previous-turn" PreviousTurn "alt-pageup" "The turn before",
        "next-turn" NextTurn "alt-pagedown" "The turn after",
        "page-up" PageUpThread "shift-pageup" "Scroll the conversation up",
        "page-down" PageDownThread "shift-pagedown" "Scroll the conversation down",
        "steps" StepsFocus "alt-s" "Go to the steps of the conversation",
    }
    "Editor" {
        "go-to-file" GoToFile "secondary-p" "Go to a file",
        "explorer" ShowExplorer "secondary-shift-e" "Files",
        "source-control" ShowSourceControl "secondary-shift-g" "Source control",
    }
}

/// Keys that belong to the control they are pressed in, so they are only listed.
pub const FIXED: &[(&str, &str)] = &[("enter", "Send"), ("secondary-enter", "Send the other way while a turn runs"), ("up", "The prompt before, in an empty message"), ("escape", "Stop the turn when pressed twice, or close what is open"), ("shift-tab", "Go to the question that is waiting"), ("1", "Pick the first answer to a question")];

/// The same for the tabs of a strip, once the Tab key has come to them.
pub const ON_TABS: &[(&str, &str)] = &[("right", "The next tab or group"), ("left", "The one before it"), ("home", "The first of them"), ("end", "The last of them"), ("enter", "Bring the tab to the front, or fold the group"), ("delete", "Close the tab"), ("shift-f10", "Open its menu"), ("escape", "Go to the page")];

/// The same for a list, wherever there is one (`cursor::step`).
pub const ON_LISTS: &[(&str, &str)] = &[
    ("down", "The next line"),
    ("up", "The line before"),
    ("pagedown", "Ten lines on"),
    ("pageup", "Ten lines back"),
    ("home", "The first line"),
    ("end", "The last line"),
    ("enter", "Open it"),
    ("secondary-enter", "Open it in a new tab"),
    ("right", "Unfold it, or go into it"),
    ("left", "Fold it, or go out of it"),
    ("shift-f10", "Open its menu"),
    ("escape", "Leave the list"),
];

/// The keys of the panels beside a conversation, once the Tab key has come to their signs (`thread_dock`).
pub const ON_PANELS: &[(&str, &str)] = &[("right", "The next panel"), ("left", "The one before it"), ("enter", "Go into the panel"), ("delete", "Close it"), ("shift-f10", "Open its menu, which moves it"), ("escape", "Go to the message")];

/// Of a question that waits (`asks`).
pub const ON_QUESTIONS: &[(&str, &str)] = &[("down", "The next choice"), ("up", "The one before it"), ("space", "Mark it"), ("enter", "Send the answer")];

/// Of the messages that wait over the box (`composer/queue`).
pub const ON_QUEUE: &[(&str, &str)] = &[
    ("enter", "Show all of the message, or one line"),
    ("secondary-enter", "Send it now"),
    ("shift-up", "Move it up"),
    ("shift-down", "Move it down"),
    ("space", "Select it to be sent with others"),
    ("f2", "Edit it"),
    ("delete", "Remove it"),
];

/// Of the task board (`board`), besides those of a list.
pub const ON_BOARD: &[(&str, &str)] = &[
    ("secondary-shift-up", "Move the task up"),
    ("secondary-shift-down", "Move the task down"),
    ("secondary-shift-left", "Move the task to the column before"),
    ("secondary-shift-right", "Move the task to the next column"),
    ("space", "Pick the task"),
    ("shift-space", "Pick everything from the last one picked"),
    ("secondary-a", "Pick all"),
    ("delete", "Remove a step, a link or a comment"),
];

/// Of source control (`ide/scm`), besides those of a list.
pub const IN_CHANGES: &[(&str, &str)] = &[
    ("space", "Stage or unstage the file, or the hunk from its heading"),
    ("shift-space", "Select the file"),
    ("secondary-enter", "Open the whole file, or check the branch out"),
    ("delete", "Discard the change, or delete the branch, once you have confirmed it"),
    ("right", "The next hunk of a change"),
    ("left", "The hunk before it"),
    ("shift-right", "Scroll the change sideways"),
];

/// Of the canvas of a signal (`builder/canvas`).
pub const ON_CANVAS: &[(&str, &str)] = &[
    ("right", "The nearest card that way, and the same for the other arrows"),
    ("enter", "Open the card"),
    ("space", "Add the card to the selection"),
    ("shift-right", "Move the card, and the same for the other arrows"),
    ("secondary-right", "Move the canvas, and the same for the other arrows"),
    ("+", "Zoom in. The minus key zooms out"),
    ("delete", "Delete the card"),
    ("shift-f10", "Open the menu of the card"),
];

/// Of a picture of a conversation, while it is looked at (`zoom`).
pub const ON_PICTURE: &[(&str, &str)] = &[("+", "Zoom in. The minus key zooms out"), ("0", "Fit it to the window"), ("1", "Actual size"), ("right", "Move over it, and the same for the other arrows"), ("escape", "Close it")];

/// Of a shell and a browser page, which have every other key themselves.
pub const IN_SHELL: &[(&str, &str)] = &[("shift-escape", "Out of the terminal or the page, to the keys over it"), ("shift-pageup", "Back through what a terminal has said"), ("shift-pagedown", "Forward again")];

/// The sections of the shortcuts, in the order they are listed, and what each is about.
pub const SECTIONS: &[(&str, &str)] = &[
    ("General", "Press a shortcut to give it other keys."),
    ("Tabs", "Moving between what is open. In a floating window the keys for the divider size it and the keys that send a tab move it."),
    ("Thread", "While a conversation is in front."),
    ("Editor", "In a conversation, whose files they open beside it."),
];

/// The keys that stay as they are, by where they are pressed.
pub const LISTED: &[(&str, &str, &[(&str, &str)])] = &[
    ("In a list", "Once the Tab key has come to it. These stay as they are.", ON_LISTS),
    ("On the tabs", "Once the Tab key has come to them. The keys that move or send a tab take the one you are on, or its whole group.", ON_TABS),
    ("While writing", "These are the composer's own, and stay as they are.", FIXED),
    ("On queued messages", "Shift Tab leads to them from the message box, unless a question waits.", ON_QUEUE),
    ("On a question", "While it has the keyboard. A number picks an answer too.", ON_QUESTIONS),
    ("On the panels of a thread", "Once the Tab key has come to their signs.", ON_PANELS),
    ("On the task board", "With those of a list.", ON_BOARD),
    ("In source control", "With those of a list.", IN_CHANGES),
    ("On the canvas of a signal", "Once the Tab key has come to it.", ON_CANVAS),
    ("On a picture", "Once it is opened from a conversation.", ON_PICTURE),
    ("In a terminal or a browser page", "They have every other key themselves.", IN_SHELL),
];

/// The platform's own modifier, which a browser page only learns when it runs.
/// Leaked because GPUI keeps a chord for the life of the process, and there are only a few.
fn spelled(chord: &str, mac: bool) -> &'static str {
    plain(chord, mac).leak()
}

fn plain(chord: &str, mac: bool) -> String {
    chord.replace("secondary", if mac { "cmd" } else { "ctrl" })
}

pub fn chord_of(shortcut: &Shortcut, cx: &App) -> String {
    prefs::get(cx).keys.get(shortcut.id).cloned().unwrap_or_else(|| shipped(shortcut, BROWSER_CHORDS).into())
}

/// The phone app was the web build in a WebView, so the keys it had are the browser's, and they stay.
const BROWSER_CHORDS: bool = crate::platform::IS_WEB || cfg!(target_os = "android");

/// A browser keeps the usual keys for its own tabs and windows and never lets a page have them.
fn shipped(shortcut: &Shortcut, web: bool) -> &'static str {
    match shortcut.id {
        "new-tab" if web => "alt-n",
        "reopen-tab" if web => "alt-shift-t",
        // Firefox opens a private window with the usual one.
        "pin" if web => "alt-shift-p",
        // With Cmd these go along the browser's own tabs on a Mac. Everywhere else they are the same keys.
        "send-left" if web => "ctrl-alt-left",
        "send-right" if web => "ctrl-alt-right",
        // A page cannot quit the browser it is in.
        "quit" if web => "",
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

/// Every shortcut that has keys, those the reader gave out last. The binding added last is the one that answers, so
/// keys that ship with something new stay with what somebody had already put on them.
fn held(own: &std::collections::BTreeMap<String, String>, web: bool) -> Vec<(&'static Shortcut, String)> {
    let keys = |s: &Shortcut| own.get(s.id).cloned().unwrap_or_else(|| shipped(s, web).into());
    let mut all: Vec<(&'static Shortcut, String)> = ACTIONS.iter().map(|s| (s, keys(s))).filter(|(_, chord)| !chord.is_empty()).collect();
    all.sort_by_key(|(s, _)| own.contains_key(s.id));
    all
}

/// Whether a page that is typed into has these keys itself. A shell has every one that means something to it.
fn yields(shortcut: &Shortcut, stroke: &Keystroke, context: &str) -> bool {
    // The way out of either has to be the app's, or there would be none.
    let out = matches!(shortcut.id, "next-region" | "previous-region");
    match context {
        "Page" => page_keeps(shortcut),
        _ => !out && crate::terminal_text::bytes(stroke, false).is_some(),
    }
}

/// These do nothing while a page of a browser is what is used, so it can have the keys.
fn page_keeps(shortcut: &Shortcut) -> bool {
    matches!(shortcut.section, "Thread" | "Editor")
}

pub fn init(cx: &mut App) {
    let mac = cx.platform_info().is_mac();
    let all = held(&prefs::get(cx).keys, BROWSER_CHORDS);
    for (shortcut, chord) in &all {
        bind(chord, (shortcut.make)(), mac, cx);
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
    for (n, (shortcut, chord)) in all.iter().enumerate() {
        // Whoever comes after it with the same keys is the one they are for.
        if all[n + 1..].iter().any(|(_, other)| plain(other, mac) == plain(chord, mac)) {
            continue;
        }
        let chord = spelled(chord, mac);
        let Ok(stroke) = Keystroke::parse(chord) else { continue };
        for context in ["Page", "Shell"].into_iter().filter(|c| yields(shortcut, &stroke, c)) {
            let context = KeyBindingContextPredicate::parse(context).ok().map(std::rc::Rc::new);
            if let Ok(binding) = KeyBinding::load(chord, Box::new(NoAction), context, false, None, cx) {
                cx.bind_keys([binding]);
            }
        }
    }
}

/// What a page of this computer's own browser leaves to the app while it has the keyboard: the same as one
/// that is streamed, and the way out of it.
pub fn over_page(cx: &App) -> Vec<Keystroke> {
    let os = cx.platform_info().os;
    let chords = ACTIONS.iter().filter(|s| !page_keeps(s)).map(|s| chord_of(s, cx)).chain(["shift-escape".into()]);
    chords.filter_map(|chord| Keystroke::parse_with_os(&chord, os).ok()).collect()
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

/// Who else already answers to these keys. The board's own are among them, being the only ones of a page that look like
/// a shortcut and would be lost to one.
pub fn taken(chord: &str, id: &str, cx: &App) -> Option<&'static str> {
    let mac = cx.platform_info().is_mac();
    let same = |other: &str| plain(other, mac) == plain(chord, mac);
    let shortcut = ACTIONS.iter().find(|s| s.id != id && same(&chord_of(s, cx))).map(|s| s.label);
    shortcut.or_else(|| ON_BOARD.iter().find(|(own, _)| own.starts_with("secondary") && same(own)).map(|(_, does)| *does))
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
    // A bare letter would be typed into every message, and without these nothing could be reached or pressed.
    let special = key.len() > 1 && !matches!(key, "tab" | "enter" | "space" | "escape" | "backspace" | "delete" | "up" | "down" | "left" | "right" | "home" | "end");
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
                    // Only a page has something it ships no keys for.
                    assert!(if chord.is_empty() { web } else { Keystroke::parse(chord).is_ok() }, "{chord} ({})", shortcut.label);
                }
            }
            for mac in [true, false] {
                let chord = |s: &Shortcut| plain(shipped(s, web), mac);
                for (n, a) in ACTIONS.iter().enumerate() {
                    assert!(ACTIONS[n + 1..].iter().all(|b| (chord(b).is_empty() || chord(b) != chord(a)) && b.id != a.id), "{} is given twice", chord(a));
                }
            }
        }
    }

    /// What Chrome, and on some of them Firefox, act on before the page hears of it.
    #[test]
    fn a_page_ships_no_keys_that_a_browser_keeps() {
        let kept = |mac: bool| -> &'static [&'static str] {
            if mac { &["cmd-n", "cmd-t", "cmd-w", "cmd-q", "cmd-shift-n", "cmd-shift-t", "cmd-shift-w", "cmd-shift-p", "cmd-alt-left", "cmd-alt-right"] } else { &["ctrl-n", "ctrl-t", "ctrl-w", "ctrl-q", "ctrl-shift-n", "ctrl-shift-t", "ctrl-shift-w", "ctrl-shift-p", "ctrl-tab", "ctrl-shift-tab", "ctrl-pageup", "ctrl-pagedown"] }
        };
        for mac in [true, false] {
            for shortcut in ACTIONS {
                let chord = plain(shipped(shortcut, true), mac);
                assert!(!kept(mac).contains(&chord.as_str()), "{chord} ({})", shortcut.label);
            }
        }
    }

    #[test]
    fn every_section_is_listed_and_every_listed_key_can_be_read() {
        assert!(ACTIONS.iter().all(|s| SECTIONS.iter().any(|(name, _)| *name == s.section)));
        assert!(SECTIONS.iter().all(|(name, _)| ACTIONS.iter().any(|s| s.section == *name)));
        for (_, _, list) in LISTED {
            assert!(list.iter().all(|(chord, _)| Keystroke::parse(spelled(chord, false)).is_ok()));
        }
    }

    /// Somebody had Alt S on something of their own before it shipped with the steps.
    #[test]
    fn keys_that_were_given_out_stay_with_what_they_were_given_to() {
        let own = [("theme".to_string(), "alt-s".to_string())].into();
        let all = held(&own, false);
        assert_eq!(all.iter().rfind(|(_, chord)| chord == "alt-s").map(|(s, _)| s.id), Some("theme"));
        assert_eq!(all.len(), ACTIONS.len());
    }

    #[test]
    fn a_shell_and_a_page_keep_their_keys_but_not_the_way_out() {
        let yields = |id: &str, context: &str| {
            let shortcut = ACTIONS.iter().find(|s| s.id == id).unwrap();
            super::yields(shortcut, &Keystroke::parse(spelled(shortcut.chord, false)).unwrap(), context)
        };
        for id in ["next-region", "previous-region"] {
            assert!(!yields(id, "Shell") && !yields(id, "Page"), "{id}");
        }
        assert!(yields("page-up", "Shell") && yields("steps", "Shell") && yields("go-to-file", "Shell"));
        assert!(yields("steps", "Page") && yields("go-to-file", "Page") && !yields("palette", "Page"));
    }

    struct Typed {
        focus: FocusHandle,
        context: &'static str,
        gone: std::rc::Rc<std::cell::Cell<(usize, usize)>>,
    }

    impl Render for Typed {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let (out, steps) = (self.gone.clone(), self.gone.clone());
            div()
                .key_context("Daedalus")
                .on_action(move |_: &NextRegion, _, _| out.set((out.get().0 + 1, out.get().1)))
                .on_action(move |_: &StepsFocus, _, _| steps.set((steps.get().0, steps.get().1 + 1)))
                .child(div().key_context(self.context).track_focus(&self.focus).size_full())
        }
    }

    #[gpui_kit::test]
    fn f6_is_heard_out_of_a_shell_and_a_page(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::init(cx);
            init(cx);
        });
        for (context, heard) in [("Shell", (1, 0)), ("Page", (1, 0)), ("Elsewhere", (1, 1))] {
            let gone = std::rc::Rc::new(std::cell::Cell::new((0, 0)));
            let (view, cx) = cx.add_window_view(|_, cx| Typed { focus: cx.focus_handle(), context, gone: gone.clone() });
            cx.update(|window, cx| {
                let focus = view.read(cx).focus.clone();
                focus.focus(window, cx);
            });
            cx.run_until_parked();
            cx.simulate_keystrokes("f6 alt-s");
            assert_eq!(gone.get(), heard, "{context}");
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
        // Nor is a key that every control is worked with.
        assert!(["tab", "shift-tab", "enter", "space", "down"].into_iter().all(|key| press(key).is_none()));
        assert_eq!(press("ctrl-down").as_deref(), Some("ctrl-down"));
    }
}
