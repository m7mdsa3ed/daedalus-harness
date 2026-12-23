//! The keys a soft keyboard has not got: what each one sends, the reader's own, and how this device
//! draws a terminal. All of it belongs to the device, never to a project or a thread.

use crate::platform::{load_json, save_json};
use gpui_kit::{App, Global};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Held {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// Waits for the key after it.
    Modifier,
    /// One character, which a held modifier changes.
    Text,
    /// A sequence with room in it for the modifiers.
    Csi,
    /// Sent as it is: it is already the whole press.
    Seq,
}

/// A key's id, the face of its cap, its whole name, and what it sends.
pub type Cap = (&'static str, &'static str, &'static str, Kind, &'static str);

/// In the order a thumb wants them. The reader's own go after the first five.
pub const CAPS: [Cap; 16] = [
    ("ctrl", "Ctrl", "Ctrl", Kind::Modifier, ""),
    ("alt", "Alt", "Alt", Kind::Modifier, ""),
    ("shift", "\u{21e7}", "Shift", Kind::Modifier, ""),
    ("tab", "Tab", "Tab", Kind::Seq, "\t"),
    ("esc", "Esc", "Esc", Kind::Seq, "\u{1b}"),
    ("up", "\u{2191}", "Up", Kind::Csi, "\u{1b}[A"),
    ("down", "\u{2193}", "Down", Kind::Csi, "\u{1b}[B"),
    ("left", "\u{2190}", "Left", Kind::Csi, "\u{1b}[D"),
    ("right", "\u{2192}", "Right", Kind::Csi, "\u{1b}[C"),
    ("home", "Home", "Home", Kind::Csi, "\u{1b}[H"),
    ("end", "End", "End", Kind::Csi, "\u{1b}[F"),
    ("enter", "\u{23ce}", "Enter", Kind::Seq, "\r"),
    ("space", "\u{2423}", "Space", Kind::Text, " "),
    ("ctrl-c", "^C", "Ctrl+C", Kind::Seq, "\u{3}"),
    ("ctrl-d", "^D", "Ctrl+D", Kind::Seq, "\u{4}"),
    ("ctrl-z", "^Z", "Ctrl+Z", Kind::Seq, "\u{1a}"),
];
pub const LEADING: usize = 5;

/// Xterm's number for the modifiers that are down.
fn number(m: Held) -> u8 {
    1 + m.shift as u8 + 2 * m.alt as u8 + 4 * m.ctrl as u8
}

/// A sequence with the modifiers written into it: `ESC [ A` with Ctrl is `ESC [ 1 ; 5 A`.
pub fn with_modifiers(base: &str, m: Held) -> String {
    let body = base.strip_prefix("\u{1b}[").filter(|_| m != Held::default());
    match body.and_then(|b| Some((b.get(..b.len().checked_sub(1)?)?, b.chars().last()?))) {
        Some((digits, last)) if digits.bytes().all(|b| b.is_ascii_digit()) => format!("\u{1b}[{};{}{last}", if digits.is_empty() { "1" } else { digits }, number(m)),
        _ => base.into(),
    }
}

/// What a cap sends with these held.
pub fn resolve(kind: Kind, value: &str, m: Held) -> String {
    match kind {
        Kind::Modifier => String::new(),
        Kind::Seq => value.into(),
        Kind::Csi => with_modifiers(value, m),
        Kind::Text => {
            let sent: String = if m.ctrl { value.chars().map(|c| (c as u8 & 0x1f) as char).collect() } else if m.shift { value.to_uppercase() } else { value.into() };
            if m.alt { format!("\u{1b}{sent}") } else { sent }
        }
    }
}

/// The next character typed while a cap's modifier is held, whatever keyboard it came from.
pub fn typed(text: &str, m: Held) -> String {
    let single = text.chars().count() == 1 && text.is_ascii();
    if single && m != Held::default() { resolve(Kind::Text, text, m) } else { text.into() }
}

fn named(name: &str) -> Option<&'static str> {
    Some(match name {
        "esc" | "escape" => "\u{1b}",
        "tab" => "\t",
        "enter" | "return" => "\r",
        "space" => " ",
        "up" => "\u{1b}[A",
        "down" => "\u{1b}[B",
        "right" => "\u{1b}[C",
        "left" => "\u{1b}[D",
        "home" => "\u{1b}[H",
        "end" => "\u{1b}[F",
        "backspace" => "\u{7f}",
        "delete" | "del" => "\u{1b}[3~",
        "pageup" => "\u{1b}[5~",
        "pagedown" => "\u{1b}[6~",
        "insert" => "\u{1b}[2~",
        "f1" => "\u{1b}OP",
        "f2" => "\u{1b}OQ",
        "f3" => "\u{1b}OR",
        "f4" => "\u{1b}OS",
        "f5" => "\u{1b}[15~",
        "f6" => "\u{1b}[17~",
        "f7" => "\u{1b}[18~",
        "f8" => "\u{1b}[19~",
        "f9" => "\u{1b}[20~",
        "f10" => "\u{1b}[21~",
        "f11" => "\u{1b}[23~",
        "f12" => "\u{1b}[24~",
        _ => return None,
    })
}

/// `\x1b` written out becomes the character it names; everything else is itself.
fn unescaped(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("\\x") {
        out.push_str(&rest[..at]);
        match rest.get(at + 2..at + 4).and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
            Some(byte) => {
                out.push(byte as char);
                rest = &rest[at + 4..];
            }
            None => {
                out.push_str("\\x");
                rest = &rest[at + 2..];
            }
        }
    }
    out + rest
}

/// What somebody wrote for a key of their own as what it sends: `ctrl+c`, `^c`, `alt+x`, a key's
/// name, several names, or raw `\x1b` characters.
pub fn parse(raw: &str) -> Option<String> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    let lower = text.to_lowercase();
    let parts: Vec<&str> = lower.split(|c: char| "+-:,".contains(c) || c.is_whitespace()).filter(|p| !p.is_empty()).collect();
    let letter = |p: &str| p.bytes().next().filter(|b| p.len() == 1 && b.is_ascii_lowercase());
    let control = |b: u8| Some(((b & 0x1f) as char).to_string());
    if let ["ctrl", key] = parts[..] && let Some(b) = letter(key) {
        return control(b);
    }
    if let Some(b) = lower.strip_prefix('^').and_then(letter) {
        return control(b);
    }
    if let ["alt", key] = parts[..] && letter(key).is_some() {
        return Some(format!("\u{1b}{key}"));
    }
    if let Some(sent) = named(&lower) {
        return Some(sent.into());
    }
    if parts.len() > 1 && let Some(all) = parts.iter().map(|p| named(p)).collect::<Option<Vec<_>>>() {
        return Some(all.concat());
    }
    Some(unescaped(text))
}

/// The way back: what would have to be written to get these.
pub fn printable(sent: &str) -> String {
    sent.chars().map(|c| if (c as u32) < 0x20 || c == '\u{7f}' { format!("\\x{:02x}", c as u32) } else { c.to_string() }).collect()
}

// ---- this device ----

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Own {
    pub id: String,
    pub label: String,
    pub send: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Row {
    /// A finger gets the keys, a mouse does not.
    #[default]
    Auto,
    On,
    Off,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Look {
    pub font_size: f32,
    pub key_row: Row,
    pub expanded: bool,
    pub keys: Vec<Own>,
}

pub const SMALLEST: f32 = 9.;
pub const LARGEST: f32 = 20.;

impl Default for Look {
    fn default() -> Self {
        Self { font_size: 12., key_row: Row::Auto, expanded: false, keys: Vec::new() }
    }
}

impl Look {
    pub fn shows_keys(&self) -> bool {
        match self.key_row {
            Row::Auto => crate::platform::coarse(),
            Row::On => true,
            Row::Off => false,
        }
    }

    /// Change one, or add it when it is not here yet.
    pub fn keep(&mut self, key: Own) {
        match self.keys.iter_mut().find(|k| k.id == key.id) {
            Some(held) => *held = key,
            None => self.keys.push(key),
        }
    }

    /// One place along the row. Off either end is nowhere.
    pub fn shift(&mut self, id: &str, by: isize) {
        let Some(from) = self.keys.iter().position(|k| k.id == id) else { return };
        if let Some(to) = from.checked_add_signed(by).filter(|to| *to < self.keys.len()) {
            self.keys.swap(from, to);
        }
    }
}

const KEY: &str = "daedalus.terminal";

struct Kept(Look);
impl Global for Kept {}

pub fn get(cx: &mut App) -> Look {
    if !cx.has_global::<Kept>() {
        let mut look: Look = load_json(KEY).unwrap_or_default();
        look.font_size = look.font_size.clamp(SMALLEST, LARGEST);
        cx.set_global(Kept(look));
    }
    cx.global::<Kept>().0.clone()
}

pub fn update(cx: &mut App, edit: impl FnOnce(&mut Look)) {
    let mut next = get(cx);
    edit(&mut next);
    next.font_size = next.font_size.round().clamp(SMALLEST, LARGEST);
    save_json(KEY, &next);
    cx.set_global(Kept(next));
    cx.refresh_windows();
}

#[cfg(test)]
mod tests {
    use super::*;

    const CTRL: Held = Held { ctrl: true, alt: false, shift: false };

    #[test]
    fn a_held_modifier_changes_the_key_after_it() {
        assert_eq!(resolve(Kind::Csi, "\u{1b}[A", CTRL), "\u{1b}[1;5A");
        assert_eq!(resolve(Kind::Csi, "\u{1b}[5~", Held { ctrl: true, alt: false, shift: true }), "\u{1b}[5;6~");
        assert_eq!(resolve(Kind::Csi, "\u{1b}[A", Held::default()), "\u{1b}[A");
        assert_eq!(resolve(Kind::Seq, "\t", CTRL), "\t");
        assert_eq!(typed("c", CTRL), "\u{3}");
        assert_eq!(typed("x", Held { alt: true, ..Default::default() }), "\u{1b}x");
        assert_eq!(typed("a", Held { shift: true, ..Default::default() }), "A");
        assert_eq!(typed("hello", CTRL), "hello");
    }

    #[test]
    fn a_key_can_be_written_by_name_or_by_what_it_sends() {
        let is = |raw: &str| parse(raw).unwrap();
        assert_eq!([is("ctrl+c"), is("^c"), is("Ctrl C")], ["\u{3}", "\u{3}", "\u{3}"]);
        assert_eq!(is("alt+x"), "\u{1b}x");
        assert_eq!([is("Tab"), is("f5"), is("del")], ["\t", "\u{1b}[15~", "\u{1b}[3~"]);
        assert_eq!(is("esc up"), "\u{1b}\u{1b}[A");
        assert_eq!(is("\\x1b[3~"), "\u{1b}[3~");
        assert_eq!(is(":wq"), ":wq");
        assert_eq!(is("c"), "c");
        assert_eq!(is("\\xzz"), "\\xzz");
        assert_eq!(parse("   "), None);
    }

    #[test]
    fn what_a_key_sends_can_be_read_and_written_again() {
        for sent in ["\u{1b}[3~", "\u{3}", "\u{7f}", "ls -la\r"] {
            assert_eq!(parse(&printable(sent)).as_deref(), Some(sent));
        }
    }

    #[test]
    fn keys_of_ones_own_keep_their_place_and_their_id() {
        let own = |id: &str, label: &str| Own { id: id.into(), label: label.into(), send: "x".into() };
        let mut look = Look::default();
        ["a", "b", "c"].iter().for_each(|id| look.keep(own(id, id)));
        look.shift("c", -1);
        look.shift("a", -1);
        look.shift("b", 1);
        look.keep(own("a", "first"));
        assert_eq!(look.keys.iter().map(|k| k.label.as_str()).collect::<Vec<_>>(), ["first", "c", "b"]);
    }
}
