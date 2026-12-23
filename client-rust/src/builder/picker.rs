//! The list a new step or trigger is chosen from, opened where it will go.

use super::{
    bits::tile,
    ink::Ink,
    meta::{CATEGORIES, Pt, TRIGGER_KINDS, glyph},
    model::{list, text},
    state::Builder,
};
use crate::{
    float::{self, From, Item, Menu},
    platform::{load_json, save_json},
    theme::colors,
};
use gpui_kit::*;
use serde_json::Value;
use std::rc::Rc;

const RECENT: &str = "wf_recent_steps";
const KEPT: usize = 5;

/// Where the new card goes, and the way out it is joined to.
#[derive(Clone, Default)]
pub struct For {
    pub at: Option<Pt>,
    pub from: Option<(String, String)>,
}

fn remembered(kind: &str, last: Vec<String>) -> Vec<String> {
    std::iter::once(kind.to_string()).chain(last.into_iter().filter(|k| k != kind)).take(KEPT).collect()
}

pub fn open(builder: &Entity<Builder>, what: For, from: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
    // Read once, so the list does not move under the pointer.
    let recent: Vec<String> = load_json(RECENT).unwrap_or_default();
    let builder = builder.clone();
    let draw = move |menu: Menu, _: &mut Window, cx: &mut App| {
        let (types, bare) = {
            let b = builder.read(cx);
            (b.types.clone(), list(b.def(), "triggers").is_empty())
        };
        // A signal starts with a trigger, so until there is one there is nothing else to add.
        let only = bare && what.from.is_none();
        let ink = Ink::new(&colors(cx));
        let title = if what.from.is_some() { "Connect to a new step" } else if bare { "Add a trigger" } else { "Add a step or trigger" };
        let mut menu = menu.width(360.).search(if only { "An event, a schedule, a poll\u{2026}" } else { "Call a lead, wait, branch, write to the CRM\u{2026}" }).label(title);
        if what.from.is_none() {
            menu = menu.section(if only { "What starts this workflow?" } else { "Triggers" });
            for k in TRIGGER_KINDS {
                let (b, at, mark, tone) = (builder.clone(), what.at, k.glyph, ink.cat("trigger"));
                menu = menu.item(Item::new(k.label).known_as(format!("trigger:{}", k.kind)).detail(k.description).lines(2).find("trigger").lead(move |_, _| tile(mark, 24., tone).rounded_full().into_any_element()).on_click(move |_, _, cx| b.update(cx, |b, cx| b.add_trigger(k.kind, at, cx))));
            }
        }
        if only {
            return menu.note(None, "Add the trigger first; its first step links from it.");
        }
        let step = |t: &Value, again: bool| {
            let kind = text(t, "type").to_string();
            let (b, what, mark, tone, last) = (builder.clone(), what.clone(), glyph(Some(t)), ink.cat(text(t, "category")), recent.clone());
            let item = Item::new(text(t, "label").to_string()).known_as(format!("{}{kind}", if again { "recent:" } else { "" })).detail(text(t, "description").to_string()).lines(2).find(kind.clone()).lead(move |_, _| tile(mark, 24., tone).into_any_element()).on_click(move |_, _, cx| {
                save_json(RECENT, &remembered(&kind, last.clone()));
                b.update(cx, |b, cx| b.add_step(&kind, what.at, what.from.clone(), cx))
            });
            if again { item.fleeting() } else { item }
        };
        let before: Vec<&Value> = recent.iter().filter_map(|k| types.get(k)).collect();
        if !before.is_empty() {
            menu = before.into_iter().fold(menu.section("Recent"), |m, t| m.item(step(t, true)));
        }
        for (category, name) in CATEGORIES {
            let own: Vec<&Value> = types.iter().filter(|t| t["category"] == *category).collect();
            if !own.is_empty() {
                menu = own.into_iter().fold(menu.section(*name), |m, t| m.item(step(t, false)));
            }
        }
        menu.note(None, "Tip: double-click the canvas to add a step there.")
    };
    float::menu(from, From::TopLeft, 9., Rc::new(draw), window, cx);
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn the_last_used_are_kept_newest_first_and_once() {
        let last = ["a", "b", "c", "d", "e"].map(String::from).to_vec();
        assert_eq!(remembered("c", last.clone()), ["c", "a", "b", "d", "e"]);
        assert_eq!(remembered("z", last), ["z", "a", "b", "c", "d"]);
    }
}
