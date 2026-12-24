//! The visual editor of a signal's flow: a canvas of cards and lines, and beside it the panels that
//! change a step, walk a simulation through it, and talk to the assistant about it.

mod bits;
mod cadence;
pub(crate) mod canvas;
mod changes;
pub(crate) mod chat;
mod checks;
mod chooser;
mod code;
mod completion;
mod copilot;
mod designer;
mod dialogs;
mod edits;
mod fields;
mod form;
mod grid;
pub(crate) mod ink;
mod inspector;
mod keep;
mod layout;
pub(crate) mod meta;
mod model;
mod moment;
mod outline;
mod page;
mod pair;
mod panels;
mod path;
mod picker;
mod question;
mod readable;
mod reading;
mod runs;
pub(crate) mod said;
mod scenario;
pub(crate) mod scene;
mod schema;
mod sides;
mod simplex;
mod simulate;
mod simulation;
mod sources;
mod start;
mod state;
mod structure;
mod suggest;
mod table;
mod values;
mod walk;
pub(crate) mod wires;
#[cfg(test)]
mod tests;

use gpui_kit::*;
use state::{Builder, Panel};

/// The builder of one signal. After a `?` in the id come what the page was opened with: `run`, a run
/// to trace, and `ask`, the first thing to say to the assistant.
pub fn builder(signal_id: String, window: &mut Window, cx: &mut App) -> AnyView {
    let (id, rest) = signal_id.split_once('?').unwrap_or((&signal_id, ""));
    let query: Vec<(String, String)> = rest.split('&').filter_map(|p| p.split_once('=')).map(|(k, v)| (k.into(), decoded(v))).collect();
    let id = id.to_string();
    cx.new(|cx| page::Page::new(id, &query, window, cx)).into()
}

fn decoded(s: &str) -> String {
    let mut out = Vec::new();
    let bytes = s.as_bytes();
    let mut n = 0;
    while n < bytes.len() {
        let two = s.get(n + 1..n + 3).and_then(|h| u8::from_str_radix(h, 16).ok());
        match (bytes[n], two) {
            (b'%', Some(b)) => {
                out.push(b);
                n += 2;
            }
            (b'+', _) => out.push(b' '),
            (b, _) => out.push(b),
        }
        n += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// What stands in one of the panels.
fn panel(which: Panel, builder: &Entity<Builder>, window: &mut Window, cx: &mut App) -> AnyView {
    match which {
        Panel::Node => cx.new(|cx| inspector::Inspector::new(builder, cx)).into(),
        Panel::Outline => cx.new(|cx| reading::Outline::new(builder, cx)).into(),
        Panel::Events => cx.new(|cx| panels::Events::new(builder, cx)).into(),
        Panel::Settings => cx.new(|cx| panels::Settings::new(builder, cx)).into(),
        Panel::State => cx.new(|cx| reading::States::new(builder, cx)).into(),
        Panel::Versions => cx.new(|cx| reading::Versions::new(builder, cx)).into(),
        Panel::Runs => cx.new(|cx| runs::Runs::new(builder, cx)).into(),
        Panel::Simulate => cx.new(|cx| simulate::Simulate::new(builder, cx)).into(),
        Panel::Assistant => cx.new(|cx| copilot::Copilot::new(builder, window, cx)).into(),
    }
}
