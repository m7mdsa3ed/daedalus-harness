//! A new task filled in by talking about it. The helper is the server's; what it answers is checked
//! here against the form before any of it is taken.

use super::fields::quiet;
use crate::{
    i, net, sheet,
    store::store,
    theme::{MONO, colors, px},
    ui::{self, Dim, Look, button, col, icon, key, row},
};
use futures::StreamExt as _;
use gpui_kit::{
    component::input::{InputEvent, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::rc::Rc;

/// The profile and the model the harness's own small jobs are asked of, when one can be.
pub fn helper(cx: &App) -> Option<(String, String)> {
    let shared = store(cx);
    let s = shared.read(cx);
    s.profiles.iter().find(|p| !p.is_virtual && !p.hidden && !p.disabled && !p.base_url.trim().is_empty()).map(|p| (p.id.clone(), String::new()))
}

/// What is wrong with an answer, in the form's own terms.
fn faults(schema: &Value, value: &Value) -> Option<String> {
    let Some(given) = value.as_object() else { return Some("The model has not supplied a form object yet.".into()) };
    let none = |v: Option<&Value>| v.is_none_or(|v| v.is_null() || *v == "");
    if let Some(key) = schema["required"].as_array().into_iter().flatten().filter_map(Value::as_str).find(|k| none(given.get(*k))) {
        return Some(format!("Required field: {key}"));
    }
    for (key, v) in given {
        let field = &schema["properties"][key];
        if field.is_null() {
            return Some(format!("Unexpected field: {key}"));
        }
        if none(Some(v)) {
            continue;
        }
        let kind = field["type"].as_str().or(field["type"][0].as_str()).unwrap_or_default();
        let (right, says) = match kind {
            "string" => (v.is_string(), "must be text."),
            "integer" => (v.as_f64().is_some_and(|n| n.fract() == 0.), "must be a whole number."),
            "array" => (v.is_array(), "must be a list."),
            _ => (true, ""),
        };
        if !right {
            return Some(format!("{key} {says}"));
        }
        if field["enum"].as_array().is_some_and(|e| !e.contains(v)) {
            return Some(format!("{key} must be one of the allowed options."));
        }
    }
    None
}

enum Said {
    User(String),
    Text(String),
}

pub struct Fill {
    schema: Value,
    value: Value,
    preview: Value,
    made: Option<Value>,
    /// The helper has finished with what it made.
    ready: bool,
    said: Vec<Said>,
    input: Entity<TextareaState>,
    session: Option<String>,
    running: Option<Task<()>>,
    error: Option<String>,
    scroll: ScrollHandle,
    done: Rc<dyn Fn(Value, &mut Window, &mut App)>,
    sheet: u64,
}

pub fn open(schema: Value, value: Value, done: impl Fn(Value, &mut Window, &mut App) + 'static, window: &mut Window, cx: &mut App) {
    let view = cx.new(|cx| {
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(2, 5).submit_on_enter(true).placeholder("Describe the values or ask for a change\u{2026}"));
        cx.subscribe_in(&input, window, |this: &mut Fill, _, event: &InputEvent, window, cx| if let InputEvent::PressEnter { shift: false, .. } = event { this.send(window, cx) } else { cx.notify() }).detach();
        Fill { schema, preview: value.clone(), value, made: None, ready: false, said: Vec::new(), input, session: None, running: None, error: None, scroll: ScrollHandle::new(), done: Rc::new(done), sheet: 0 }
    });
    let own = view.clone();
    let id = sheet::open(1000., view.clone().into(), move |window, cx| {
        own.update(cx, |f, cx| f.stop(cx));
        sheet::close(own.read(cx).sheet, window, cx)
    }, window, cx);
    view.update(cx, |f, cx| {
        f.sheet = id;
        let input = f.input.clone();
        window.defer(cx, move |window, cx| input.update(cx, |i, cx| i.focus(window, cx)));
    });
}

impl Fill {
    fn stop(&mut self, cx: &mut Context<Self>) {
        if let (Some(_), Some(id)) = (self.running.take(), &self.session) {
            let path = format!("/api/helper-sessions/{id}/cancel");
            store(cx).update(cx, |s, cx| s.write("POST", &path, Some(json!({})), &[], "Couldn't stop it", cx));
        }
        cx.notify();
    }

    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.input.read(cx).value().trim().to_string();
        let (Some((profile, model)), Some(server)) = (helper(cx), store(cx).read(cx).server().cloned()) else { return };
        if text.is_empty() || self.running.is_some() {
            return;
        }
        self.input.update(cx, |i, cx| i.set_value("", window, cx));
        self.said.push(Said::User(text.clone()));
        self.error = None;
        self.scroll.scroll_to_bottom();
        let (session, data) = (self.session.clone(), json!({"schema": self.schema, "value": self.value}));
        self.running = Some(cx.spawn(async move |this, cx| {
            let end = |this: &WeakEntity<Self>, cx: &mut AsyncApp, error: Option<String>| {
                let _ = this.update(cx, |this, cx| {
                    if let Some(task) = this.running.take() {
                        task.detach();
                    }
                    this.error = error;
                    cx.notify();
                });
            };
            let id = match session {
                Some(id) => id,
                None => match net::api(&server, "POST", "/api/helpers/form-builder/sessions", Some(json!({"profileId": profile, "model": model, "title": "Fill task"}))).await {
                    Ok(made) => made["session"]["id"].as_str().unwrap_or_default().to_string(),
                    Err(error) => return end(&this, cx, Some(error.to_string())),
                },
            };
            let _ = this.update(cx, |this, _| this.session = Some(id.clone()));
            let body = json!({"message": {"id": crate::platform::new_id(), "role": "user", "parts": [{"type": "text", "text": text}]}, "data": data});
            let mut parts = net::stream(server, format!("/api/helper-sessions/{id}/messages"), body);
            let mut trouble = None;
            while let Some(part) = parts.next().await {
                match part {
                    Ok(part) => match this.update(cx, |this, cx| this.take(&part, cx)) {
                        Ok(Some(error)) => trouble = Some(error),
                        Ok(None) => {}
                        Err(_) => return,
                    },
                    Err(error) => trouble = Some(error.to_string()),
                }
            }
            end(&this, cx, trouble)
        }));
        cx.notify();
    }

    fn take(&mut self, part: &Value, cx: &mut Context<Self>) -> Option<String> {
        match part["type"].as_str().unwrap_or_default() {
            "text-start" => self.said.push(Said::Text(String::new())),
            "text-delta" => {
                if let Some(Said::Text(t)) = self.said.last_mut() {
                    t.push_str(part["delta"].as_str().unwrap_or_default());
                }
            }
            "tool-input-available" if part["toolName"] == "submit_form" => (self.made, self.ready) = (Some(part["input"].clone()), false),
            "tool-output-available" if part["output"].is_object() && self.made.is_some() => (self.made, self.ready) = (Some(part["output"].clone()), true),
            "error" => return Some(part["errorText"].as_str().unwrap_or("The assistant couldn't answer").into()),
            _ => return None,
        }
        if let Some(made) = &self.made {
            self.preview = made.clone();
        }
        self.scroll.scroll_to_bottom();
        cx.notify();
        None
    }
}

impl Render for Fill {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let busy = self.running.is_some();
        let fault = faults(&self.schema, self.made.as_ref().unwrap_or(&Value::Null));
        let heading = |words: &'static str| row().h(px(34.)).flex_shrink_0().px(px(12.)).border_b_1().border_color(c.border).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(words);
        let tall = (sheet::cap(true, window) - px(150.)).min(px(620.));
        let said: Vec<AnyElement> = self
            .said
            .iter()
            .map(|s| match s {
                Said::User(t) => row().w_full().justify_end().child(div().max_w(relative(0.88)).px(px(12.)).py(px(8.)).rounded(px(13.)).bg(c.primary).text_color(c.primary_fg).child(t.clone())).into_any_element(),
                Said::Text(t) => row().items_start().w_full().gap(px(8.)).child(div().pt(px(6.)).child(icon(i!("bot"), 16., c.muted_fg))).child(div().max_w(relative(0.88)).px(px(12.)).py(px(8.)).rounded(px(13.)).bg(c.lift).child(t.clone())).into_any_element(),
            })
            .collect();
        let hello = self.said.is_empty();
        let empty = self.input.read(cx).value().trim().is_empty();
        let talk = col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .child(heading("Conversation"))
            .child(
                col()
                    .id("fill-said")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll)
                    .p(px(12.))
                    .gap(px(12.))
                    .text_size(px(13.5))
                    .line_height(px(20.))
                    .when(hello, |d| d.child(super::card::nothing("Tell the assistant what you are trying to configure \u{2014} the intended behaviour and any constraints. It reads this form's schema and current values.", None, None, &c)))
                    .children(said)
                    .when(busy, |d| d.child(ui::shimmer("filling", "Updating the form\u{2026}", c.muted_fg)))
                    .when_some(self.error.clone(), |d, e| d.child(ui::notice(i!("circle-alert"), c.destructive, "The assistant couldn't answer", e, &c))),
            )
            .child(row().items_end().flex_shrink_0().p(px(12.)).gap(px(8.)).border_t_1().border_color(c.border).child(div().flex_1().min_w_0().child(Textarea::new(&self.input))).child(if busy { button("fill-stop", "Stop").look(Look::Outline).dim(Dim::Md).on_click(cx.listener(|this, _, _, cx| this.stop(cx))) } else { key("fill-send", i!("send-horizontal"), "Send message").look(Look::Primary).dim(Dim::Md).disabled(empty).on_click(cx.listener(|this, _, window, cx| this.send(window, cx))) }));
        let preview = col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .map(|d| if ui::narrow() { d.border_t_1() } else { d.border_l_1() })
            .border_color(c.border)
            .child(heading("Live JSON preview"))
            .child(div().id("fill-json").flex_1().min_h_0().overflow_y_scroll().p(px(12.)).child(div().w_full().p(px(12.)).rounded(px(12.)).bg(c.well).font_family(MONO).text_size(px(12.)).line_height(px(19.)).child(serde_json::to_string_pretty(&self.preview).unwrap_or_default())));
        let body = div().flex().w_full().h(tall).when(ui::narrow(), |d| d.flex_col()).child(talk).child(preview);
        let able = self.ready && fault.is_none();
        let foot = row()
            .w_full()
            .gap(px(12.))
            .child(div().flex_1().min_w_0().text_size(px(13.)).child(match fault { Some(f) => div().text_color(c.destructive).child(f), None => quiet("Apply replaces the draft only; saving is still yours.", &c) }))
            .child(button("fill-apply", "Apply values").look(Look::Primary).dim(Dim::Md).disabled(!able).on_click(cx.listener(|this, _, window, cx| {
                let (Some(made), done, id) = (this.made.clone(), this.done.clone(), this.sheet) else { return };
                window.defer(cx, move |window, cx| {
                    sheet::close(id, window, cx);
                    done(made, window, cx)
                });
            })));
        sheet::frame("fill-body", true, sheet::title("Build task", "Describe what you want, review the JSON, then apply it to the form.", &c), body, Some(foot.into_any_element()), &c, window)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn an_answer_is_held_to_the_form() {
        let schema = json!({"required": ["title"], "properties": {"title": {"type": "string"}, "estimate": {"type": ["integer", "null"]}, "type": {"type": "string", "enum": ["task", "bug"]}}});
        let fault = |v: Value| faults(&schema, &v);
        assert_eq!(fault(json!({"title": "x", "estimate": null, "type": "bug"})), None);
        assert_eq!(fault(Value::Null).unwrap(), "The model has not supplied a form object yet.");
        assert_eq!(fault(json!({"title": ""})).unwrap(), "Required field: title");
        assert_eq!(fault(json!({"title": "x", "estimate": 1.5})).unwrap(), "estimate must be a whole number.");
        assert_eq!(fault(json!({"title": "x", "type": "plan"})).unwrap(), "type must be one of the allowed options.");
        assert_eq!(fault(json!({"title": "x", "colour": 1})).unwrap(), "Unexpected field: colour");
    }
}
