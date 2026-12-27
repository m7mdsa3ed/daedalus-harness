//! A question a run waits on, with its form and a button for each way on.

use super::{act, kit, rows, run_of, words::text};
use crate::{
    dock::go,
    platform::now_ms,
    theme::{Colors, px},
    ui::{Dim, Input, Look, button, col, row, time},
};
use gpui_kit::{component::input::InputState, prelude::FluentBuilder as _, *};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// What has been typed into the forms on show, kept while the list under them is read again.
#[derive(Default)]
pub struct Asks(HashMap<String, Entity<InputState>>);

pub fn age(at: &Value) -> String {
    time::age(at.as_i64().unwrap_or_else(now_ms))
}

impl Asks {
    pub fn card(&mut self, ask: &Value, narrow: bool, window: &mut Window, c: &Colors, cx: &mut App) -> AnyElement {
        let id = text(&ask["id"]);
        let form = ask["kind"] == "form";
        let fields: Vec<(String, String, Entity<InputState>)> = ask["fields"]
            .as_array()
            .filter(|_| form)
            .into_iter()
            .flatten()
            .filter_map(|f| {
                let key = f["key"].as_str()?.to_string();
                let label = format!("{}{}", f["label"].as_str().unwrap_or(&key), if f["required"] == true { " *" } else { "" });
                let input = self.0.entry(format!("{id}/{key}")).or_insert_with(|| cx.new(|cx| InputState::new(window, cx))).clone();
                Some((key, label, input))
            })
            .collect();
        let route = run_of(&text(&ask["signalId"]), &text(&ask["instanceId"]));
        let from = ask["signalName"].as_str().or(ask["slug"].as_str()).or(ask["signalId"].as_str()).unwrap_or_default().to_string();
        let body = text(&ask["body"]);
        let inputs: Vec<(String, Entity<InputState>)> = fields.iter().map(|(k, _, i)| (k.clone(), i.clone())).collect();
        let outcomes: Vec<AnyElement> = ask["outcomes"].as_array().into_iter().flatten().enumerate().map(|(n, o)| {
            let (id, outcome, inputs) = (id.clone(), text(o), inputs.clone());
            button(SharedString::from(format!("{id}-{n}")), outcome.clone()).dim(Dim::Md).look(if n == 0 { Look::Primary } else { Look::Outline }).on_click(move |_, _, cx| {
                let mut said = json!({"outcome": outcome});
                if form {
                    // Only what was touched, as the web client sends it.
                    let values: Map<String, Value> = inputs.iter().map(|(k, i)| (k.clone(), i.read(cx).value().to_string())).filter(|(_, v)| !v.is_empty()).map(|(k, v)| (k, json!(v))).collect();
                    said["values"] = Value::Object(values);
                }
                act("POST", format!("/api/signals/asks/{}/answer", crate::net::encode(&id)), Some(said), format!("Answered: {outcome}"), "Couldn't answer it", cx)
            }).into_any_element()
        }).collect();
        let fg = c.foreground;
        kit::inset(c)
            .p(px(16.))
            .child(
                row()
                    .items_start()
                    .justify_between()
                    .gap(px(12.))
                    .child(
                        col().min_w_0().gap(px(4.)).child(div().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(text(&ask["title"]))).child(
                            rows::stop(kit::small(format!("{from} \u{b7} {} ago", age(&ask["createdAt"])), c).id(SharedString::from(format!("run-of-{id}"))), c).role(Role::Link).aria_label(format!("The run of {from}")).cursor_pointer().hover(move |s| s.text_color(fg)).on_click(move |e, window, cx| go(route.clone(), e, window, cx)),
                        ),
                    )
                    .when_some(ask["assignee"].as_str().filter(|a| !a.is_empty()), |d, who| d.child(kit::status(who.to_string(), kit::Tone::Neutral, false, c))),
            )
            .when(!body.is_empty(), |d| d.child(div().mt(px(8.)).text_size(px(14.)).line_height(px(20.)).text_color(c.muted_fg).child(body)))
            .when(!fields.is_empty(), |d| {
                let boxes = fields.iter().map(|(_, label, input)| col().gap(px(4.)).text_size(px(12.)).line_height(px(16.)).child(label.clone()).child(Input::new(input)).into_any_element()).collect();
                d.child(kit::tiles(if narrow { 1 } else { 2 }, 8., boxes).mt(px(12.)))
            })
            .child(row().mt(px(12.)).flex_wrap().gap(px(8.)).children(outcomes))
            .into_any_element()
    }
}
