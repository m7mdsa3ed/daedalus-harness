//! What waits on you across every thread, and what has happened. One report, drawn.

use crate::theme::px;
use crate::{
    coming, dock,
    float::{self, Contextual as _, Item},
    i,
    pages::{fetch, waiting},
    route::Route,
    signals::rows::{self, Row},
    store::store,
    theme::{Colors, colors},
    ui::{self, Dim, Glyph, Look, button, col, icon, row, time},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};

const STALE: &[&str] = &["/api/notifications"];

/// The requests that wait, for a view that lists them: which were answered from it and have not left the
/// list yet.
#[derive(Default)]
pub struct Asks {
    answered: std::collections::BTreeSet<String>,
}

/// What a request asks, in one line.
pub fn asked(ask: &Value) -> String {
    let title = (ask["kind"] == "permission").then(|| crate::tools::of_request(&ask["request"]["toolCall"]).title);
    crate::tools::first_line(title.as_deref().filter(|t| !t.is_empty()).or(ask["request"]["message"].as_str()).filter(|t| !t.trim().is_empty()).unwrap_or("Waits for your answer"))
}

impl Asks {
    /// Those nobody has answered.
    pub fn open(&self, cx: &App) -> Vec<Value> {
        let key = |a: &Value| format!("{}/{}", a["sessionId"].as_str().unwrap_or_default(), a["requestId"].as_str().unwrap_or_default());
        let pending = fetch("/api/pending", cx);
        pending.iter().flat_map(|v| v.as_array().into_iter().flatten()).filter(|a| !self.answered.contains(&key(a))).cloned().collect()
    }

    /// One of them, with its choices as keys. `own` is where the view it stands in keeps these.
    pub fn row<V: 'static>(ask: &Value, own: fn(&mut V) -> &mut Asks, c: &Colors, cx: &Context<V>) -> AnyElement {
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let (session, request) = (text(&ask["sessionId"]), text(&ask["requestId"]));
        let permission = ask["kind"] == "permission";
        let title = asked(ask);
        let detail = crate::tools::of_request(&ask["request"]["toolCall"]).raw_input["command"].as_str().map(str::to_string);
        let open = Route::Thread(session.clone());
        let options: Vec<AnyElement> = ask["request"]["options"]
            .as_array()
            .filter(|_| permission)
            .into_iter()
            .flatten()
            .enumerate()
            .map(|(n, option)| {
                let reject = option["kind"].as_str().unwrap_or_default().starts_with("reject");
                let (session, request, id) = (session.clone(), request.clone(), text(&option["optionId"]));
                button(SharedString::from(format!("{request}-{n}")), text(&option["name"]))
                    .look(if n == 0 { Look::Primary } else if reject { Look::Danger } else { Look::Secondary })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        own(this).answered.insert(format!("{session}/{request}"));
                        let path = format!("/api/sessions/{session}/pending/{request}");
                        store(cx).update(cx, |s, cx| s.write("POST", &path, Some(json!({"optionId": id})), &["/api/pending"], "Couldn't answer that", cx));
                        cx.notify();
                    }))
                    .into_any_element()
            })
            .collect();
        col()
            .px(px(16.))
            .py(px(12.))
            .gap(px(10.))
            .child(
                row()
                    .gap(px(12.))
                    .child(icon(if permission { i!("shield-question-mark") } else { i!("message-circle-question-mark") }, 18., c.warning))
                    .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(title)).child(div().truncate().text_size(px(12.5)).text_color(c.muted_fg).child(format!("{} \u{b7} {}", text(&ask["threadTitle"]), time::age(ask["askedAt"].as_i64().unwrap_or(0))))))
                    .child(button(SharedString::from(format!("open-{request}")), "Open").look(Look::Outline).on_click(move |e, window, cx| dock::go(open.clone(), e, window, cx))),
            )
            .when_some(detail, |d, command| d.child(crate::transcript::code_pane(SharedString::from(format!("cmd-{request}")), command, c)))
            .when(!options.is_empty(), |d| d.child(row().flex_wrap().gap(px(6.)).children(options)))
            .into_any_element()
    }
}

/// What a notice is about: its mark, its colour and the word for its kind.
pub fn look(item: &Value, c: &Colors) -> (Glyph, Hsla, &'static str) {
    match item["kind"].as_str().unwrap_or_default() {
        "permission" => (i!("shield-question-mark"), c.warning, "Permission needed"),
        "question" => (i!("message-circle-question-mark"), c.warning, "Question"),
        "turn_failed" => (i!("circle-alert"), c.destructive, "Turn failed"),
        "turn_finished" => (i!("circle-check"), c.success, "Turn finished"),
        "inbox_answer" => (i!("message-square"), c.foreground, "Answer"),
        "inbox_blocker" => (i!("circle-alert"), c.warning, "Blocked"),
        "report" => (i!("file-text"), c.foreground, "Report"),
        _ => (i!("radio-tower"), match item["level"].as_str() { Some("error") => c.destructive, Some("warn") => c.warning, _ => c.foreground }, "Signal"),
    }
}

/// Where a notice leads.
pub fn route_of(item: &Value) -> Option<Route> {
    match (item["sessionId"].as_str(), item["kind"].as_str().unwrap_or_default()) {
        (_, "report") => item["ref"]["reportKey"].as_str().map(|k| Route::Report(k.into())),
        (Some(id), _) => Some(Route::Thread(id.into())),
        (_, "signal") => Some(crate::signals::notice_route(item)),
        _ => None,
    }
}

fn mark_read(id: &str, cx: &mut App) {
    store(cx).update(cx, |s, cx| s.write("POST", "/api/notifications/read", Some(json!({"ids": [id]})), STALE, "Couldn't mark that read", cx));
}

pub struct Inbox {
    asks: Asks,
}

impl Inbox {
    pub fn new(cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { asks: Asks::default() }
    }

    fn asks(&mut self) -> &mut Asks {
        &mut self.asks
    }

    fn notice(&self, item: &Value, c: &Colors) -> Row {
        let text = |key: &str| item[key].as_str().unwrap_or_default().to_string();
        let (glyph, tone, what) = look(item, c);
        let title = Some(text("title")).filter(|t| !t.is_empty()).or(Some(text("threadTitle")).filter(|t| !t.is_empty())).unwrap_or(what.into());
        let route = route_of(item);
        let (id, unread) = (text("id"), item["read"] != true);
        let (key, own, new, to) = (id.clone(), id.clone(), id.clone(), route.clone());
        let el = row()
            .id(SharedString::from(format!("notice-{id}")))
            .role(Role::Button)
            .aria_label(title.clone())
            .items_start()
            .px(px(16.))
            .py(px(11.))
            .gap(px(12.))
            .cursor_pointer()
            .hover(|s| s.bg(c.hover))
            .child(div().pt(px(1.)).child(icon(glyph, 18., tone)))
            .child(
                col()
                    .flex_1()
                    .min_w_0()
                    .child(row().gap(px(8.)).child(div().truncate().text_size(px(14.)).when(unread, |d| d.font_weight(FontWeight::MEDIUM)).child(title)).child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(what.to_string())))
                    .when(!text("body").is_empty(), |d| d.child(div().text_size(px(13.)).line_height(px(19.)).text_color(c.muted_fg).line_clamp(2).child(text("body")))),
            )
            .child(row().flex_shrink_0().gap(px(8.)).text_size(px(12.)).text_color(c.muted_fg).child(time::age(item["createdAt"].as_i64().unwrap_or(0))).when(unread, |d| d.child(div().size(px(7.)).rounded_full().bg(c.warning))))
            .on_click(move |event, window, cx| {
                mark_read(&id, cx);
                if let Some(route) = route.clone() {
                    dock::go(route, event, window, cx);
                }
            })
            .when(unread || to.is_some(), |d| {
                let to = to.clone();
                d.context(move |menu, _, _| {
                    let id = own.clone();
                    let menu = if unread { menu.item(Item::new("Mark read").glyph(i!("check")).on_click(move |_, _, cx| mark_read(&id, cx))) } else { menu };
                    match to.clone() {
                        Some(to) => float::opens(menu, to),
                        None => menu,
                    }
                })
            });
        rows::row(key, el).fresh(move |window, cx| {
            mark_read(&new, cx);
            if let Some(to) = to.clone() {
                dock::pick(to, true, window, cx);
            }
        })
    }
}

/// What has happened, before any of it is known.
fn shape(c: &Colors) -> Div {
    let title = row().h(px(24.)).px(px(4.)).text_size(px(13.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child("Activity");
    col().gap(px(8.)).child(title).child(ui::rows(c, coming::rows("notice-coming", 6, px(61.), c)))
}

impl Render for Inbox {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let notes = fetch("/api/notifications", cx);
        let asks: Vec<AnyElement> = self.asks.open(cx).iter().map(|a| Asks::row(a, Self::asks, &c, cx)).collect();
        let body = match &notes {
            None => waiting("/api/notifications", shape(&c), &c, cx),
            Some(notes) => {
                let items: Vec<Row> = notes["items"].as_array().into_iter().flatten().map(|n| self.notice(n, &c)).collect();
                let unread = notes["unread"].as_u64().unwrap_or(0);
                if items.is_empty() && asks.is_empty() {
                    ui::empty(i!("bell"), "Nothing new", "Threads that finish, fail or need you say so here.", &c).into_any_element()
                } else {
                    col()
                        .gap(px(24.))
                        .when(!asks.is_empty(), |d| d.child(ui::section("Needs you", &c).child(ui::rows(&c, asks))))
                        .when(!items.is_empty(), |d| {
                            d.child(
                                col()
                                    .gap(px(8.))
                                    .child(
                                        row()
                                            .px(px(4.))
                                            .child(div().flex_1().text_size(px(13.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(if unread > 0 { format!("Activity \u{b7} {unread} unread") } else { "Activity".into() }))
                                            .when(unread > 0, |d| d.child(button("read-all", "Mark all read").look(Look::Ghost).dim(Dim::Xs).on_click(|_, _, cx| store(cx).update(cx, |s, cx| s.write("POST", "/api/notifications/read", Some(json!({})), STALE, "Couldn't mark those read", cx)))))
                                            .child(button("clear", "Clear").look(Look::Ghost).dim(Dim::Xs).on_click(|_, window, cx| {
                                                crate::sidebar::confirm("Clear the inbox?", "Every notice is removed, on every device.", "Clear", window, cx, |_, cx| store(cx).update(cx, |s, cx| s.write("DELETE", "/api/notifications", None, STALE, "Couldn't clear the inbox", cx)))
                                            })),
                                    )
                                    .child(rows::list("notices", items, move |items| ui::rows(&c, items))),
                            )
                        })
                        .into_any_element()
                }
            }
        };
        ui::page("inbox", i!("bell"), "Inbox", "Everything that waits on you, and what finished while you were away", &c, body).into_any_element()
    }
}

pub struct Report {
    key: String,
}

impl Report {
    pub fn new(key: String, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { key }
    }
}

impl Render for Report {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let notes = fetch("/api/notifications?source=report", cx);
        let found = notes.as_ref().and_then(|n| {
            n["items"].as_array()?.iter().find(|n| n["ref"]["reportKey"] == *self.key).cloned()
        });
        let Some(report) = found else {
            let body = if notes.is_none() { waiting("/api/notifications?source=report", coming::prose("report-coming", &c), &c, cx) } else { ui::empty(i!("file-text"), "No such report", "It may have been cleared from the inbox.", &c).into_any_element() };
            return ui::page("report", i!("activity"), "Report", "", &c, body).into_any_element();
        };
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let view = text(&report["data"]["view"]);
        let rows = report["data"]["rows"].as_array().map_or(json!([]), |r| json!(r));
        let body = if view.is_empty() {
            crate::transcript::code_pane("report-data", crate::tools::pretty(&json!({"schema": report["data"]["schema"], "rows": rows})), &c).into_any_element()
        } else {
            // The rows are data a run wrote from outside, so they go in as JSON and never as program text.
            crate::openui::program("report-view", &format!("rows = {rows}\n{view}"), false, None, window, cx)
        };
        let lead = [text(&report["body"]), format!("First written {}", time::age(report["createdAt"].as_i64().unwrap_or(0)))].into_iter().filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
        ui::page("report", i!("activity"), text(&report["title"]), lead, &c, body).into_any_element()
    }
}
