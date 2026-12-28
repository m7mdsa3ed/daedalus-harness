//! When a step writes again and when it may: the list of follow-ups, and the rules they keep to.
//! A field that points at a setting changes that setting, so the step and the settings stay one.

use super::{
    bits::{hint, spoken},
    dialogs::tick,
    form::{self, Choice, Style, choose},
    ink::Ink,
    model::{number, put as set, text},
    schema::adder,
    table::moved,
    values::{Ctx, Put},
};
use crate::{
    chips::press,
    i,
    theme::{MONO, mix, px},
    ui::{self, Dim, col, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

/// The setting an expression points at, when it is only that.
fn setting(v: Option<&Value>) -> Option<&str> {
    let key = v?.as_str()?.strip_prefix('=')?.trim().strip_prefix("settings.")?;
    (key.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')).then_some(key)
}

/// What a field holds: the setting it points at, its own value, or something only a run knows.
struct Bound {
    from: Option<String>,
    now: Option<Value>,
    put: Put,
}

fn bound(v: Option<&Value>, put: Put, ctx: &Ctx, cx: &App) -> Option<Bound> {
    if let Some(key) = setting(v) {
        let settings = ctx.builder.read(cx).settings().clone();
        let (builder, name) = (ctx.builder.clone(), key.to_string());
        return Some(Bound {
            from: Some(format!("settings.{key}")),
            now: settings.get(key).cloned(),
            put: Rc::new(move |v, _, cx| {
                builder.update(cx, |b, cx| {
                    let mut next = (**b.settings()).clone();
                    set(&mut next, &name, v);
                    b.set_settings(next, cx)
                })
            }),
        });
    }
    (!super::values::formula(v)).then(|| Bound { from: None, now: v.cloned(), put })
}

// ---- the follow-ups ----

const UNITS: &[(&str, f64)] = &[("minutes", 1.), ("hours", 60.), ("days", 1440.)];

/// How long one waits, in the largest unit that is whole. Nothing for a rule of another kind.
fn delay(item: &Value) -> Option<(f64, &'static str)> {
    let w = &item["when"];
    if w["kind"] != "offset" {
        return None;
    }
    let all: f64 = UNITS.iter().map(|(u, m)| w[*u].as_f64().unwrap_or(0.) * m).sum();
    UNITS.iter().rev().find(|(_, m)| all > 0. && all % m == 0.).or(UNITS.first()).map(|(u, m)| (all / m, *u))
}

fn with_delay(item: &Value, amount: f64, unit: &str) -> Value {
    let mut when = item["when"].as_object().cloned().unwrap_or_default();
    for k in ["kind", "minutes", "hours", "days"] {
        when.shift_remove(k);
    }
    when.insert("kind".into(), json!("offset"));
    when.insert(unit.into(), number(amount));
    super::model::with(item.clone(), "when", Some(when.into()))
}

fn said(item: &Value) -> String {
    match delay(item) {
        Some((n, unit)) => format!("{} {}", number(n), if n == 1. { unit.trim_end_matches('s') } else { unit }),
        None => "custom rule".into(),
    }
}

const FIRST: &str = "The customer has not replied. Write one short, friendly follow-up. Do not repeat earlier messages.";

pub fn cadence(key: &str, v: Option<&Value>, put: Put, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = ctx.ink;
    let c = ink.c;
    let Some(b) = bound(v, put, ctx, cx) else {
        return hint("Computed by an expression; switch to a setting (e.g. =settings.followUps) to edit the list here.", &ink).into_any_element();
    };
    let items: Vec<Value> = b.now.as_ref().and_then(Value::as_array).cloned().unwrap_or_default();
    let write: Rc<dyn Fn(Vec<Value>, &mut Window, &mut App)> = {
        let put = b.put.clone();
        Rc::new(move |v, window, cx| put(Some(v.into()), window, cx))
    };
    let put_at = |n: usize| {
        let (items, write) = (items.clone(), write.clone());
        move |item: Value, window: &mut Window, cx: &mut App| {
            let mut next = items.clone();
            next[n] = item;
            write(next, window, cx)
        }
    };
    let count = items.len();
    let mut rows = Vec::new();
    for (n, item) in items.iter().enumerate() {
        let id = |what: &str| SharedString::from(format!("{key}-f{n}-{what}"));
        let mut line = row()
            .flex_wrap()
            .gap(px(8.))
            .child(row().justify_center().flex_shrink_0().size(px(20.)).rounded_full().bg(c.card).font_family(MONO).text_size(px(10.5)).text_color(c.muted_fg).child((n + 1).to_string()))
            .child(hint(if n == 0 { "after the reply, wait" } else { "then, if still quiet, wait" }, &ink));
        match delay(item) {
            Some((amount, unit)) => {
                let (a, set_a, b_, set_b) = (item.clone(), put_at(n), item.clone(), put_at(n));
                let amount_box = form::line(id("amount"), &number(amount).to_string(), Style::default().small(), Rc::new(move |t, window, cx| {
                    if let Ok(n) = t.trim().parse::<f64>() {
                        set_a(with_delay(&a, n.floor().max(1.), unit), window, cx)
                    }
                }), &ink, window, cx);
                line = line
                    .child(div().w(px(64.)).child(amount_box))
                    .child(div().w(px(104.)).child(choose(id("unit"), unit, "", UNITS.iter().map(|u| Choice::new(u.0, u.0)).collect(), Style::default().small(), Rc::new(move |u, window, cx| set_b(with_delay(&b_, amount, &u), window, cx)), &ink)));
            }
            None => line = line.child(div().id(id("rule")).tooltip(ui::tip_of(item["when"].to_string())).font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child("custom rule (edit in Settings)")),
        }
        let step = |by: isize| {
            let (items, write) = (items.clone(), write.clone());
            move |_: &ClickEvent, window: &mut Window, cx: &mut App| write(moved(&items, n, by), window, cx)
        };
        let (all, away) = (items.clone(), write.clone());
        let small = |what: &str, glyph, tip: &'static str| ui::key(id(what), glyph, tip).dim(Dim::Xs).size(px(26.));
        line = line.child(
            row()
                .ml_auto()
                .child(small("up", i!("arrow-up"), "Move up").disabled(n == 0).on_click(step(-1)))
                .child(small("down", i!("arrow-down"), "Move down").disabled(n + 1 == count).on_click(step(1)))
                .child(small("away", i!("trash"), "Remove follow-up").on_click(move |_, window, cx| {
                    let mut next = all.clone();
                    next.remove(n);
                    away(next, window, cx)
                })),
        );
        let (one, set_one) = (item.clone(), put_at(n));
        let prompt = form::page(id("prompt"), text(item, "prompt"), Style::hint("What the agent should write, e.g. a short friendly check-in").small().rows(2, 8), Rc::new(move |t, window, cx| set_one(super::model::with(one.clone(), "prompt", Some(json!(t))), window, cx)), &ink, window, cx);
        rows.push(col().gap(px(8.)).p(px(8.)).rounded(px(8.)).bg(c.muted.opacity(0.5)).child(line).child(prompt));
    }
    let timeline = items.iter().map(said).collect::<Vec<_>>().join(" \u{203a} ");
    let add = items.clone();
    col()
        .w_full()
        .min_w_0()
        .gap(px(8.))
        .children(b.from.map(|from| div().text_size(px(11.)).text_color(c.muted_fg).child(spoken(&format!("Edits `{from}` (saved with the workflow's settings)."), &ink))))
        .when(count == 0, |d| d.child(hint("No follow-ups: nothing is planned unless the agent or a person schedules one.", &ink)))
        .children(rows)
        .child(adder(SharedString::from(format!("{key}-more")), "Add follow-up", &ink).on_click(move |_, window, cx| {
            let mut next = add.clone();
            next.push(with_delay(&json!({"prompt": FIRST}), 1., "days"));
            write(next, window, cx)
        }))
        .when(count > 1, |d| d.child(hint(format!("Timeline if the customer stays quiet: {timeline}. A customer message restarts it from 1."), &ink).text_size(px(11.))))
        .into_any_element()
}

// ---- the rules ----

const DAYS: &[&str] = &["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

fn checked(id: impl Into<ElementId>, words: &'static str, on: bool, ink: &Ink, click: impl Fn(bool, &mut Window, &mut App) + 'static) -> Stateful<Div> {
    press::stop(row().id(id), &ink.c).role(Role::CheckBox).aria_toggled(if on { Toggled::True } else { Toggled::False }).rounded(px(5.)).gap(px(8.)).text_size(px(13.)).cursor_pointer().child(tick(on, ink)).child(words).on_click(move |_, window, cx| click(!on, window, cx))
}

pub fn policy(key: &str, v: Option<&Value>, put: Put, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let ink = ctx.ink;
    let c = ink.c;
    let Some(b) = bound(v, put, ctx, cx) else {
        return hint("Computed by an expression; switch to a setting (e.g. =settings.schedulePolicy) to edit the rules here.", &ink).into_any_element();
    };
    let now = b.now.filter(|v| v.is_object()).unwrap_or_else(|| json!({}));
    let write: Rc<dyn Fn(Vec<(&'static str, Option<Value>)>, &mut Window, &mut App)> = {
        let (now, put) = (now.clone(), b.put.clone());
        Rc::new(move |changes, window, cx| {
            let mut next = now.clone();
            for (k, v) in changes {
                set(&mut next, k, v);
            }
            put(Some(next), window, cx)
        })
    };
    let hours = now.get("window").filter(|w| w.is_object()).cloned();
    let within = |k: &'static str| {
        let (hours, write) = (hours.clone().unwrap_or_default(), write.clone());
        move |v: Option<Value>, window: &mut Window, cx: &mut App| {
            let mut next = hours.clone();
            set(&mut next, k, v);
            write(vec![("window", Some(next))], window, cx)
        }
    };
    let id = |what: &str| SharedString::from(format!("{key}-{what}"));
    let turn = {
        let (write, tz) = (write.clone(), now.get("tz").cloned());
        move |on: bool, window: &mut Window, cx: &mut App| {
            if on {
                write(vec![("window", Some(json!({"start": "09:00", "end": "21:00"}))), ("tz", tz.clone().or_else(|| Some(json!("Africa/Cairo"))))], window, cx)
            } else {
                write(vec![("window", None)], window, cx)
            }
        }
    };
    let mut card = col().gap(px(8.)).p(px(8.)).rounded(px(8.)).bg(c.muted.opacity(0.5)).child(checked(id("hours"), "Only send between", hours.is_some(), &ink, turn).font_weight(FontWeight::MEDIUM));
    if let Some(w) = &hours {
        let time = |k: &'static str, window: &mut Window, cx: &mut App| {
            let put = within(k);
            let bad = !text(w, k).is_empty() && minutes(text(w, k)).is_none();
            div().w(px(76.)).child(form::line(id(k), text(w, k), Style::hint("09:00").small().bad(bad), Rc::new(move |t, window, cx| put(Some(json!(t)), window, cx)), &ink, window, cx))
        };
        let from = time("start", window, cx);
        let to = time("end", window, cx);
        let zone = write.clone();
        let tz = form::line(id("tz"), text(&now, "tz"), Style::hint("contact's timezone").small(), Rc::new(move |t, window, cx| zone(vec![("tz", super::model::filled(t.trim()))], window, cx)), &ink, window, cx);
        let days: Option<Vec<u64>> = w["days"].as_array().map(|a| a.iter().filter_map(Value::as_u64).collect());
        card = card
            .child(row().flex_wrap().gap(px(8.)).child(from).child(hint("and", &ink)).child(to).child(div().flex_1().min_w(px(130.)).child(tz)))
            .child(row().flex_wrap().gap(px(4.)).children(DAYS.iter().enumerate().map(|(n, name)| {
                let n = n as u64 + 1;
                let on = days.as_ref().is_none_or(|d| d.contains(&n));
                let (days, put) = (days.clone(), within("days"));
                press::stop(div().id(id(name)), &c)
                    .role(Role::CheckBox)
                    .aria_toggled(if on { Toggled::True } else { Toggled::False })
                    .px(px(8.))
                    .py(px(2.))
                    .rounded(px(6.))
                    .border_1()
                    .text_size(px(11.))
                    .cursor_pointer()
                    .map(|d| if on { d.border_color(c.tint).bg(mix(c.tint, 12., c.card)) } else { d.border_color(c.border).text_color(c.muted_fg) })
                    .child(*name)
                    .on_click(move |_, window, cx| {
                        let mut next = days.clone().unwrap_or_else(|| (1..=7).collect());
                        if on { next.retain(|d| *d != n) } else { next.push(n) }
                        next.sort_unstable();
                        put((next.len() < 7).then(|| json!(next)), window, cx)
                    })
            })))
            .child(hint("A follow-up due outside these hours moves to the next opening. Empty timezone: each contact's own (country, then phone).", &ink).text_size(px(11.)));
    } else {
        card = card.child(hint("Follow-ups go out at any hour.", &ink).text_size(px(11.)));
    }
    let mut figures = Vec::new();
    for (k, label, unit, about, per) in [
        ("maxPerDay", "Most per day", "per day", "Per contact, in their local day. More are skipped.", 1.),
        ("channelWindowHours", "Channel window", "hours", "WhatsApp Cloud API: only within this many hours of the customer's last message (24 by WhatsApp's rules).", 1.),
        ("maxDelayMinutes", "Furthest ahead", "days", "A follow-up due later than this is skipped.", 1440.),
    ] {
        let write = write.clone();
        let held = now[k].as_f64().map(|n| number((n / per).round()).to_string()).unwrap_or_default();
        let boxed = form::line(id(k), &held, Style::hint("off").small(), Rc::new(move |t, window, cx| {
            let v = t.trim().parse::<f64>().ok().map(|n| number(n.floor().max(0.) * per));
            if v.is_some() || t.trim().is_empty() {
                write(vec![(k, v)], window, cx)
            }
        }), &ink, window, cx);
        figures.push(
            col()
                .gap(px(2.))
                .child(row().gap(px(6.)).child(div().flex_1().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(label)).child(div().w(px(72.)).child(boxed)).child(hint(unit, &ink).w(px(48.))))
                .child(hint(about, &ink).text_size(px(11.)).line_height(px(15.))),
        );
    }
    let outs: Vec<Value> = now["optOutActions"].as_array().cloned().unwrap_or_default();
    let out = outs.iter().any(|a| a == "follow_up");
    let last = write.clone();
    col()
        .w_full()
        .min_w_0()
        .gap(px(12.))
        .children(b.from.map(|from| div().text_size(px(11.)).text_color(c.muted_fg).child(spoken(&format!("Edits `{from}`."), &ink))))
        .child(card)
        .children(figures)
        .child(checked(id("opt-out"), "Respect opt-out and blocked sessions", out, &ink, move |on, window, cx| {
            let mut rest: Vec<Value> = outs.iter().filter(|a| **a != "follow_up").cloned().collect();
            if on {
                rest.push(json!("follow_up"));
            }
            last(vec![("optOutActions", (!rest.is_empty()).then(|| rest.into()))], window, cx)
        }))
        .into_any_element()
}

/// A time of day in minutes, when it is one.
pub fn minutes(t: &str) -> Option<u32> {
    let (h, m) = t.trim().split_once(':')?;
    let (h, m) = (h.parse::<u32>().ok()?, m.parse::<u32>().ok().filter(|_| m.len() == 2)?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_wait_is_said_in_its_largest_whole_unit() {
        let of = |w: Value| said(&json!({"when": w}));
        assert_eq!(of(json!({"kind": "offset", "minutes": 90})), "90 minutes");
        assert_eq!(of(json!({"kind": "offset", "hours": 23, "minutes": 60})), "1 day");
        assert_eq!(of(json!({"kind": "offset", "minutes": 120})), "2 hours");
        assert_eq!(of(json!({"kind": "cron"})), "custom rule");
        assert_eq!(with_delay(&json!({"prompt": "p", "when": {"kind": "offset", "days": 2, "at": "09:00"}}), 3., "hours"), json!({"prompt": "p", "when": {"at": "09:00", "kind": "offset", "hours": 3}}));
    }

    #[test]
    fn only_a_plain_setting_is_followed() {
        assert_eq!(setting(Some(&json!("= settings.followUps "))), Some("followUps"));
        for not in ["=settings.a.b", "=settings.1", "settings.a", "=len(settings.a)"] {
            assert_eq!(setting(Some(&json!(not))), None, "{not}");
        }
        assert_eq!((minutes("09:30"), minutes("24:00"), minutes("9"), minutes("9:5")), (Some(570), None, None, None));
    }
}
