//! Between what a reader does to the picture of a page and what the page is told. Every number the
//! server sees is in the page's own CSS pixels. No window and no socket here, so all of it is tested.

use gpui_kit::{Keystroke, Modifiers};
use serde_json::{Value, json};

pub const PROTOCOL: u8 = 1;
const FIXED_HEADER: usize = 42;

/// What a picture says about the page it is of.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Frame {
    pub tab: String,
    pub offset_top: f32,
    pub page_scale: f32,
    pub width: f32,
    pub height: f32,
}

/// A frame's header and where its JPEG starts. Nothing for one this build cannot read.
pub fn decode(bytes: &[u8]) -> Option<(Frame, usize)> {
    if bytes.len() < FIXED_HEADER || bytes[0] != PROTOCOL || bytes[1] != 1 {
        return None;
    }
    let short = |at: usize| u16::from_le_bytes([bytes[at], bytes[at + 1]]) as usize;
    let float = |at: usize| f32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]);
    let (header, id) = (short(2), short(40));
    if FIXED_HEADER + id > header || header > bytes.len() {
        return None;
    }
    let tab = String::from_utf8_lossy(&bytes[FIXED_HEADER..FIXED_HEADER + id]).into_owned();
    Some((Frame { tab, offset_top: float(16), page_scale: float(20), width: float(24), height: float(28) }, header))
}

// ---- where the page is drawn ----

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// The picture inside the panel, whole and centred, and how many of the panel's pixels one of its is.
pub fn letterbox(width: f32, height: f32, frame_width: f32, frame_height: f32) -> Option<(Rect, f32)> {
    if !(width > 0. && height > 0. && frame_width > 0. && frame_height > 0.) {
        return None;
    }
    let scale = (width / frame_width).min(height / frame_height);
    let (w, h) = (frame_width * scale, frame_height * scale);
    Some((Rect { x: (width - w) / 2., y: (height - h) / 2., width: w, height: h }, scale))
}

/// How a panel treats its page's size.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Fit {
    /// A browser window's shape, with bars where the panel is another one.
    #[default]
    Ratio,
    /// The panel's own box.
    Fill,
    /// Nothing is asked of it: the page keeps the size it has.
    Free,
}

/// The largest 16:9 page inside a panel.
pub fn widescreen(width: f32, height: f32) -> (f32, f32) {
    let ratio = 16. / 9.;
    let fitted = width.min(height * ratio);
    (fitted.round(), (fitted / ratio).round())
}

pub fn page_size(fit: Fit, width: f32, height: f32) -> Option<(f32, f32)> {
    if !(width > 0. && height > 0.) {
        return None;
    }
    match fit {
        Fit::Free => None,
        Fit::Fill => Some((width.round(), height.round())),
        Fit::Ratio => Some(widescreen(width, height)),
    }
}

fn zoom(frame: &Frame) -> f32 {
    if frame.page_scale > 0. { frame.page_scale } else { 1. }
}

/// A place in the panel as a place in the page. In the bars there is none, unless it is `held` to the
/// nearest edge, as a drag that leaves the picture is.
pub fn to_page(x: f32, y: f32, width: f32, height: f32, frame: &Frame, held: bool) -> Option<(f32, f32)> {
    let (at, scale) = letterbox(width, height, frame.width, frame.height)?;
    let (mut dx, mut dy) = (x - at.x, y - at.y);
    if held {
        (dx, dy) = (dx.clamp(0., at.width), dy.clamp(0., at.height));
    } else if dx < 0. || dy < 0. || dx > at.width || dy > at.height {
        return None;
    }
    let round = |n: f32| (n * 100.).round() / 100.;
    let zoom = zoom(frame);
    Some((round(dx / scale / zoom), round((dy / scale - frame.offset_top) / zoom)))
}

/// The way back, for the ring on what an agent is acting on.
pub fn to_panel(rect: Rect, width: f32, height: f32, frame: &Frame) -> Option<Rect> {
    let (at, scale) = letterbox(width, height, frame.width, frame.height)?;
    let zoom = zoom(frame);
    Some(Rect {
        x: at.x + rect.x * zoom * scale,
        y: at.y + (rect.y * zoom + frame.offset_top) * scale,
        width: rect.width * zoom * scale,
        height: rect.height * zoom * scale,
    })
}

// ---- pointer ----

pub fn modifiers(m: &Modifiers) -> u8 {
    m.alt as u8 | (m.control as u8) << 1 | (m.platform as u8) << 2 | (m.shift as u8) << 3
}

/// How many times this has been pressed in one place. The third is the last that means anything.
#[derive(Clone, Copy)]
pub struct Clicks {
    at: i64,
    x: f32,
    y: f32,
    button: &'static str,
    pub count: u8,
}

pub fn next_click(last: Option<Clicks>, at: i64, x: f32, y: f32, button: &'static str) -> Clicks {
    let again = last.filter(|l| l.button == button && at - l.at <= 500 && (x - l.x).abs() <= 4. && (y - l.y).abs() <= 4.);
    Clicks { at, x, y, button, count: again.map_or(1, |l| (l.count + 1).min(3)) }
}

pub fn mouse(tab: &str, event: &str, (x, y): (f32, f32), button: &str, buttons: u8, clicks: u8, modifiers: u8) -> Value {
    json!({"type": "mouse", "tabId": tab, "event": event, "x": x, "y": y, "button": button, "buttons": buttons, "clickCount": clicks, "modifiers": modifiers})
}

pub fn wheel(tab: &str, (x, y): (f32, f32), (dx, dy): (f32, f32), modifiers: u8) -> Value {
    json!({"type": "wheel", "tabId": tab, "x": x, "y": y, "deltaX": dx, "deltaY": dy, "modifiers": modifiers})
}

/// Whether a command is only movement, which can wait for the next frame and be merged there.
pub fn is_motion(command: &Value) -> bool {
    command["type"] == "wheel" || (command["type"] == "mouse" && command["event"] == "mouseMoved")
}

/// One command that does for two in a row, or nothing when both have to be said.
pub fn merge(last: &Value, next: &Value) -> Option<Value> {
    let same = |keys: &[&str]| keys.iter().all(|k| last[*k] == next[*k]);
    if !is_motion(last) || !is_motion(next) || !same(&["type", "tabId", "modifiers"]) {
        return None;
    }
    if next["type"] == "mouse" {
        return same(&["buttons"]).then(|| next.clone());
    }
    let mut out = next.clone();
    for key in ["deltaX", "deltaY"] {
        out[key] = json!(last[key].as_f64().unwrap_or(0.) + next[key].as_f64().unwrap_or(0.));
    }
    Some(out)
}

// ---- keys ----

/// The key as a page knows it: its name, where it is on a keyboard, and its old number.
fn named(key: &str) -> Option<(&'static str, &'static str, u32)> {
    Some(match key {
        "enter" => ("Enter", "Enter", 13),
        "backspace" => ("Backspace", "Backspace", 8),
        "tab" => ("Tab", "Tab", 9),
        "escape" => ("Escape", "Escape", 27),
        "delete" => ("Delete", "Delete", 46),
        "space" => (" ", "Space", 32),
        "left" => ("ArrowLeft", "ArrowLeft", 37),
        "up" => ("ArrowUp", "ArrowUp", 38),
        "right" => ("ArrowRight", "ArrowRight", 39),
        "down" => ("ArrowDown", "ArrowDown", 40),
        "home" => ("Home", "Home", 36),
        "end" => ("End", "End", 35),
        "pageup" => ("PageUp", "PageUp", 33),
        "pagedown" => ("PageDown", "PageDown", 34),
        "insert" => ("Insert", "Insert", 45),
        "f1" => ("F1", "F1", 112),
        "f2" => ("F2", "F2", 113),
        "f3" => ("F3", "F3", 114),
        "f4" => ("F4", "F4", 115),
        "f5" => ("F5", "F5", 116),
        "f6" => ("F6", "F6", 117),
        "f7" => ("F7", "F7", 118),
        "f8" => ("F8", "F8", 119),
        "f9" => ("F9", "F9", 120),
        "f10" => ("F10", "F10", 121),
        "f11" => ("F11", "F11", 122),
        "f12" => ("F12", "F12", 123),
        "shift" => ("Shift", "ShiftLeft", 16),
        "control" => ("Control", "ControlLeft", 17),
        "alt" => ("Alt", "AltLeft", 18),
        "platform" => ("Meta", "MetaLeft", 91),
        _ => return None,
    })
}

/// Where a letter or a sign is on a US keyboard. GPUI says what was typed and not which key did it.
fn placed(sign: char) -> (String, u32) {
    let low = sign.to_ascii_lowercase();
    if low.is_ascii_lowercase() {
        return (format!("Key{}", low.to_ascii_uppercase()), low.to_ascii_uppercase() as u32);
    }
    if let Some(n) = ")!@#$%^&*(".find(sign).or_else(|| sign.to_digit(10).map(|d| d as usize)) {
        return (format!("Digit{n}"), 48 + n as u32);
    }
    let (code, number) = match sign {
        '-' | '_' => ("Minus", 189),
        '=' | '+' => ("Equal", 187),
        '[' | '{' => ("BracketLeft", 219),
        ']' | '}' => ("BracketRight", 221),
        '\\' | '|' => ("Backslash", 220),
        ';' | ':' => ("Semicolon", 186),
        '\'' | '"' => ("Quote", 222),
        ',' | '<' => ("Comma", 188),
        '.' | '>' => ("Period", 190),
        '/' | '?' => ("Slash", 191),
        '`' | '~' => ("Backquote", 192),
        _ => ("", 0),
    };
    (code.into(), number)
}

/// A pressed or let go key as the page is told of it. Nothing for one an input method is still using.
pub fn key(tab: &str, stroke: &Keystroke, down: bool, held: bool) -> Option<Value> {
    let m = &stroke.modifiers;
    let (name, code, number) = match named(&stroke.key) {
        Some((name, code, number)) => (name.to_string(), code.to_string(), number),
        None => {
            let single = |s: &str| s.chars().next().filter(|_| s.chars().count() == 1);
            let base = single(&stroke.key);
            let typed = stroke.key_char.as_deref().and_then(single).or(base.map(|c| if m.shift { c.to_ascii_uppercase() } else { c }))?;
            let (code, number) = placed(base.unwrap_or(typed));
            (typed.to_string(), code, number)
        }
    };
    let mut out = json!({"type": "key", "tabId": tab, "event": if down { "keyDown" } else { "keyUp" }, "key": name, "code": code, "modifiers": modifiers(m)});
    // Ctrl or Cmd types nothing, except with Alt, which is how some keyboards write their third signs.
    let types = !m.platform && (!m.control || m.alt);
    if down && name == "Enter" {
        out["text"] = json!("\r");
    } else if down && types && name.chars().count() == 1 {
        out["text"] = json!(name);
    }
    if number > 0 {
        out["keyCode"] = json!(number);
    }
    if matches!(stroke.key.as_str(), "shift" | "control" | "alt" | "platform") {
        out["location"] = json!(1);
    }
    if held {
        out["repeat"] = json!(true);
    }
    Some(out)
}

/// The page's own paste would read the server's clipboard, so this one is taken here.
pub fn is_paste(stroke: &Keystroke) -> bool {
    let m = &stroke.modifiers;
    ((m.platform || m.control) && !m.alt && stroke.key == "v") || (m.shift && stroke.key == "insert")
}

// ---- the address bar ----

const SEARCH: &str = "https://duckduckgo.com/?q=";

fn is_ip(host: &str) -> bool {
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4 && parts.iter().all(|p| (1..=3).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
}

/// What is loaded for what was typed: an address as it is, a host with https in front, or a search.
/// This machine and a bare number get http, because that is a dev server.
pub fn address(typed: &str) -> Option<String> {
    let text = typed.trim();
    if text.is_empty() {
        return None;
    }
    let scheme = text.split_once(':').map(|(s, _)| s.to_ascii_lowercase());
    if scheme.is_some_and(|s| ["http", "https", "file", "about", "data", "chrome", "view-source", "blob"].contains(&s.as_str())) {
        return Some(text.into());
    }
    let search = || Some(format!("{SEARCH}{}", crate::net::encode(text)));
    if text.contains(char::is_whitespace) {
        return search();
    }
    let place = text.split(['/', '?', '#']).next().unwrap_or(text);
    let host = match place.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => host,
        _ => place,
    };
    if host.eq_ignore_ascii_case("localhost") || host == "[::1]" || is_ip(host) {
        return Some(format!("http://{text}"));
    }
    let named = host.trim_end_matches('.').rsplit_once('.').is_some_and(|(name, end)| {
        !name.is_empty() && end.len() >= 2 && end.starts_with(|c: char| c.is_ascii_alphabetic()) && end.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    });
    if named && !host.contains([':', '@']) { Some(format!("https://{text}")) } else { search() }
}

/// The part of an address that says whose it is.
pub fn host(url: &str) -> String {
    if url.is_empty() || url == "about:blank" { String::new() } else { crate::net::host_of(url) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn frame(width: f32, height: f32) -> Frame {
        Frame { tab: "t".into(), offset_top: 0., page_scale: 1., width, height }
    }

    fn packed(id: &str, extra: usize) -> Vec<u8> {
        let mut out = vec![0u8; FIXED_HEADER];
        (out[0], out[1]) = (1, 1);
        out[2..4].copy_from_slice(&((FIXED_HEADER + id.len() + extra) as u16).to_le_bytes());
        out[20..24].copy_from_slice(&1f32.to_le_bytes());
        out[24..28].copy_from_slice(&1280f32.to_le_bytes());
        out[28..32].copy_from_slice(&720f32.to_le_bytes());
        out[40..42].copy_from_slice(&(id.len() as u16).to_le_bytes());
        out.extend_from_slice(id.as_bytes());
        out.extend(std::iter::repeat_n(0, extra));
        out.extend_from_slice(b"JPEG");
        out
    }

    #[test]
    fn a_frame_is_read_by_its_own_header_length() {
        for extra in [0, 6] {
            let bytes = packed("ABC", extra);
            let (head, at) = decode(&bytes).unwrap();
            assert_eq!((head.tab.as_str(), head.width, head.height), ("ABC", 1280., 720.));
            assert_eq!(&bytes[at..], b"JPEG");
        }
        let mut other = packed("ABC", 0);
        other[0] = 2;
        assert!(decode(&other).is_none());
        assert!(decode(&packed("ABC", 0)[..43]).is_none());
        assert!(decode(&[1, 1]).is_none());
    }

    #[test]
    fn the_picture_is_whole_and_centred() {
        let (at, scale) = letterbox(1000., 1000., 500., 250.).unwrap();
        assert_eq!((at, scale), (Rect { x: 0., y: 250., width: 1000., height: 500. }, 2.));
        assert!(letterbox(0., 10., 10., 10.).is_none());
    }

    #[test]
    fn a_place_goes_to_the_page_and_back() {
        let f = Frame { offset_top: 10., page_scale: 2., ..frame(500., 250.) };
        assert_eq!(to_page(500., 500., 1000., 1000., &f, false), Some((125., 57.5)));
        let back = to_panel(Rect { x: 125., y: 57.5, width: 10., height: 5. }, 1000., 1000., &f).unwrap();
        assert_eq!(back, Rect { x: 500., y: 500., width: 40., height: 20. });
        // The bars are not the page, but a drag is held to its edge.
        assert_eq!(to_page(500., 100., 1000., 1000., &frame(500., 250.), false), None);
        assert_eq!(to_page(500., 100., 1000., 1000., &frame(500., 250.), true), Some((250., 0.)));
    }

    #[test]
    fn a_panel_asks_for_a_page_of_the_shape_the_reader_picked() {
        assert_eq!(page_size(Fit::Ratio, 1600., 1600.), Some((1600., 900.)));
        assert_eq!(page_size(Fit::Ratio, 1600., 450.), Some((800., 450.)));
        assert_eq!(page_size(Fit::Fill, 401.4, 300.), Some((401., 300.)));
        assert_eq!(page_size(Fit::Free, 400., 300.), None);
        assert_eq!(page_size(Fit::Fill, 0., 300.), None);
    }

    #[test]
    fn presses_close_together_count_up_to_three() {
        let mut last = None;
        let counts: Vec<u8> = (0..4).map(|n| { let c = next_click(last, n * 100, 5., 5., "left"); last = Some(c); c.count }).collect();
        assert_eq!(counts, [1, 2, 3, 3]);
        assert_eq!(next_click(last, 5_000, 5., 5., "left").count, 1);
        assert_eq!(next_click(last, 310, 50., 5., "left").count, 1);
        assert_eq!(next_click(last, 310, 5., 5., "right").count, 1);
    }

    #[test]
    fn movement_is_merged_and_anything_else_is_not() {
        let a = wheel("t", (1., 1.), (0., 10.), 0);
        let b = wheel("t", (2., 2.), (1., 5.), 0);
        let both = merge(&a, &b).unwrap();
        assert_eq!((both["x"].as_f64(), both["deltaX"].as_f64(), both["deltaY"].as_f64()), (Some(2.), Some(1.), Some(15.)));
        assert!(merge(&a, &wheel("t", (2., 2.), (1., 5.), 8)).is_none());
        let moved = |x, buttons| mouse("t", "mouseMoved", (x, 0.), "none", buttons, 0, 0);
        assert_eq!(merge(&moved(1., 0), &moved(9., 0)), Some(moved(9., 0)));
        assert!(merge(&moved(1., 0), &moved(9., 1)).is_none());
        assert!(merge(&moved(1., 0), &b).is_none());
        assert!(merge(&moved(1., 0), &mouse("t", "mousePressed", (9., 0.), "left", 1, 1, 0)).is_none());
    }

    #[test]
    fn a_key_is_said_as_a_keyboard_event_would_say_it() {
        let press = |chord: &'static str| key("t", &Keystroke::parse(chord).unwrap(), true, false).unwrap();
        let a = press("a");
        assert_eq!((&a["key"], &a["code"], &a["text"], &a["keyCode"]), (&json!("a"), &json!("KeyA"), &json!("a"), &json!(65)));
        let big = press("shift-a");
        assert_eq!((&big["key"], &big["code"], &big["text"], &big["modifiers"]), (&json!("A"), &json!("KeyA"), &json!("A"), &json!(8)));
        assert_eq!(press("enter")["text"], json!("\r"));
        assert_eq!(press("ctrl-a")["text"], Value::Null);
        assert_eq!(press("ctrl-a")["modifiers"], json!(2));
        assert_eq!(press("space")["text"], json!(" "));
        assert_eq!((&press("left")["key"], &press("left")["text"]), (&json!("ArrowLeft"), &Value::Null));
        let up = key("t", &Keystroke::parse("a").unwrap(), false, false).unwrap();
        assert_eq!((&up["event"], &up["text"]), (&json!("keyUp"), &Value::Null));
        // A browser page says which sign came out, not which key it is on.
        let sign = Keystroke { key: "!".into(), key_char: Some("!".into()), modifiers: Modifiers { shift: true, ..Default::default() } };
        let sign = key("t", &sign, true, false).unwrap();
        assert_eq!((&sign["key"], &sign["code"], &sign["keyCode"]), (&json!("!"), &json!("Digit1"), &json!(49)));
        let composing = Keystroke { key: "process".into(), ..Default::default() };
        assert!(key("t", &composing, true, false).is_none());
    }

    #[test]
    fn paste_is_taken_here() {
        let is = |chord: &'static str| is_paste(&Keystroke::parse(chord).unwrap());
        assert!(is("ctrl-v") && is("cmd-v") && is("shift-insert") && is("ctrl-shift-v"));
        assert!(!is("v") && !is("ctrl-alt-v") && !is("ctrl-c"));
    }

    #[test]
    fn what_is_typed_becomes_an_address_or_a_search() {
        let goes = |typed: &str| address(typed).unwrap();
        assert_eq!(address("  "), None);
        assert_eq!(goes("https://a.b/c"), "https://a.b/c");
        assert_eq!(goes("about:blank"), "about:blank");
        assert_eq!(goes("localhost:5173/x"), "http://localhost:5173/x");
        assert_eq!(goes("127.0.0.1:80"), "http://127.0.0.1:80");
        assert_eq!(goes("192.168.1.4"), "http://192.168.1.4");
        assert_eq!(goes("[::1]:3000/"), "http://[::1]:3000/");
        assert_eq!(goes("example.com"), "https://example.com");
        assert_eq!(goes("docs.rs:443/gpui?q=1"), "https://docs.rs:443/gpui?q=1");
        assert_eq!(goes("rust gpui"), "https://duckduckgo.com/?q=rust%20gpui");
        assert_eq!(goes("lexer"), "https://duckduckgo.com/?q=lexer");
        assert_eq!(goes("3.14"), "https://duckduckgo.com/?q=3.14");
        assert_eq!(goes("me@example.com"), "https://duckduckgo.com/?q=me%40example.com");
    }

    #[test]
    fn a_host_is_the_name_a_tab_falls_back_on() {
        assert_eq!(host("http://127.0.0.1:4413/page.html"), "127.0.0.1:4413");
        assert_eq!(host("about:blank"), "");
    }
}
