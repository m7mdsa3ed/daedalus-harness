//! A day and a time of it, picked from a month.

use super::{
    bits::{drawn, hint},
    cadence::minutes,
    form::{self, Style},
    ink::Ink,
};
use crate::{
    float::{self, From},
    i,
    theme::{colors, px},
    ui::{self, Button, Dim, Look, col, icon, row},
};
use chrono::{DateTime, Datelike, Days, Local, Months, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Timelike, Utc};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{cell::Cell, rc::Rc};

pub fn local(ms: i64) -> DateTime<Local> {
    Local.timestamp_millis_opt(ms).single().unwrap_or_else(Local::now)
}

/// A moment as the server writes one.
pub fn iso(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms).single().unwrap_or_else(Utc::now).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn of_iso(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s).ok().map(|t| t.timestamp_millis())
}

/// A moment by the reader's own clock. One the clock skips over is an hour later.
fn at(day: NaiveDate, minute: u32) -> i64 {
    let time = NaiveTime::from_hms_opt(minute / 60, minute % 60, 0).unwrap_or_default();
    let naive = NaiveDateTime::new(day, time);
    Local.from_local_datetime(&naive).earliest().or_else(|| Local.from_local_datetime(&(naive + chrono::Duration::hours(1))).earliest()).map_or(0, |t| t.timestamp_millis())
}

/// The six weeks a month is drawn in, from the Sunday before it begins.
fn weeks(month: NaiveDate) -> Vec<NaiveDate> {
    let first = month.with_day(1).unwrap_or(month);
    let start = first - Days::new(first.weekday().num_days_from_sunday() as u64);
    (0..42).map(|n| start + Days::new(n)).collect()
}

/// A key that says the moment and opens the month.
pub fn moment(key: &str, now: i64, ink: &Ink, put: impl Fn(i64, &mut Window, &mut App) + 'static) -> AnyElement {
    let c = ink.c;
    let place: Rc<Cell<Bounds<Pixels>>> = Default::default();
    let from = place.clone();
    let put = Rc::new(put);
    let face = row().w_full().gap(px(6.)).child(icon(i!("calendar"), 14., c.muted_fg)).child(div().flex_1().min_w_0().truncate().text_left().font_weight(FontWeight::NORMAL).text_size(px(12.5)).child(local(now).format("%b %-d, %Y %H:%M").to_string()));
    div()
        .relative()
        .w_full()
        .child(canvas(move |b, _, _| place.set(b), |_, _, _, _| {}).absolute().inset_0())
        .child(Button::new(SharedString::from(key.to_string())).look(Look::Outline).content(face).w_full().h(px(32.)).px(px(8.)).rounded(px(8.)).bg(ink.field).border_color(ink.field_line).on_click(move |_, window, cx| open(from.get(), now, put.clone(), window, cx)))
        .into_any_element()
}

/// The day a key leads to.
fn stepped(day: NaiveDate, key: &Keystroke) -> Option<NaiveDate> {
    if key.modifiers.modified() {
        return None;
    }
    match key.key.as_str() {
        "left" => day.checked_sub_days(Days::new(1)),
        "right" => day.checked_add_days(Days::new(1)),
        "up" => day.checked_sub_days(Days::new(7)),
        "down" => day.checked_add_days(Days::new(7)),
        "pageup" => day.checked_sub_months(Months::new(1)),
        "pagedown" => day.checked_add_months(Months::new(1)),
        _ => None,
    }
}

fn open(from: Bounds<Pixels>, start: i64, put: Rc<dyn Fn(i64, &mut Window, &mut App)>, window: &mut Window, cx: &mut App) {
    let first = local(start);
    // The month that is looked at, and what is picked so far.
    let state = cx.new(|_| (first.date_naive(), first.date_naive(), first.hour() * 60 + first.minute(), first.format("%H:%M").to_string()));
    let view = drawn(
        move |window, cx| {
            let ink = Ink::new(&colors(cx));
            let c = ink.c;
            let (month, day, minute, typed) = state.read(cx).clone();
            let turn = |back: bool| {
                let state = state.clone();
                move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
                    state.update(cx, |s, _| s.0 = if back { s.0 - Months::new(1) } else { s.0 + Months::new(1) });
                    window.refresh();
                }
            };
            let today = Local::now().date_naive();
            // One stop of the Tab key: across a day, down a week.
            let days = {
                let (state, put, ring) = (state.clone(), put.clone(), ui::ring_in(&c));
                div().id("days").role(Role::Group).aria_label(day.format("%A %-d %B %Y").to_string()).focusable().tab_stop(true).rounded(px(7.)).focus_visible(move |s| s.shadow(ring)).on_any_mouse_down(|_, window, _| window.prevent_default()).on_key_down(move |e, window, cx| {
                    let Some(to) = stepped(day, &e.keystroke) else { return };
                    cx.stop_propagation();
                    state.update(cx, |s, _| (s.0, s.1) = (to, to));
                    put(at(to, minute), window, cx);
                    window.refresh();
                })
            };
            let time = {
                let (state, put) = (state.clone(), put.clone());
                form::line("moment-time", &typed, Style::hint("09:00").small().bad(minutes(&typed).is_none()), Rc::new(move |t, window, cx| {
                    let m = minutes(&t);
                    let day = state.update(cx, |s, _| {
                        s.3 = t;
                        s.2 = m.unwrap_or(s.2);
                        s.1
                    });
                    if let Some(m) = m {
                        put(at(day, m), window, cx)
                    }
                    window.refresh();
                }), &ink, window, cx)
            };
            col()
                .child(
                    col()
                        .gap(px(6.))
                        .p(px(12.))
                        .child(row().child(ui::key("month-before", i!("chevron-left"), "Month before").dim(Dim::Xs).on_click(turn(true))).child(div().flex_1().text_center().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(month.format("%B %Y").to_string())).child(ui::key("month-after", i!("chevron-right"), "Month after").dim(Dim::Xs).on_click(turn(false))))
                        .child(days.grid().grid_cols(7).gap(px(2.)).children(["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map(|d| hint(d, &ink).text_center().text_size(px(11.)))).children(weeks(month).into_iter().enumerate().map(|(n, d)| {
                            let (on, out) = (d == day, d.month() != month.month());
                            let (state, put) = (state.clone(), put.clone());
                            row()
                                .id(("day", n))
                                .justify_center()
                                .h(px(30.))
                                .rounded(px(7.))
                                .text_size(px(12.5))
                                .cursor_pointer()
                                .map(|x| if on { x.bg(c.primary).text_color(c.primary_fg) } else { x.text_color(if out { c.muted_fg.opacity(0.6) } else { c.foreground }).hover(move |s| s.bg(c.hover)).when(d == today, |x| x.bg(c.muted)) })
                                .child(d.day().to_string())
                                .on_click(move |_, window, cx| {
                                    state.update(cx, |s, _| (s.0, s.1) = (d, d));
                                    put(at(d, minute), window, cx);
                                    window.refresh();
                                })
                        }))),
                )
                .child(row().gap(px(8.)).p(px(12.)).border_t_1().border_color(c.border).child(hint("Time", &ink)).child(div().w(px(90.)).child(time)))
                .into_any_element()
        },
        cx,
    );
    float::hang(from, From::TopLeft, 268., view, window, cx);
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn the_arrows_go_a_day_across_and_a_week_down() {
        let day = NaiveDate::from_ymd_opt(2026, 1, 31).unwrap();
        let to = |key: &'static str| stepped(day, &Keystroke::parse(key).unwrap()).map(|d| d.to_string());
        assert_eq!([to("left"), to("right"), to("up"), to("down")], ["2026-01-30", "2026-02-01", "2026-01-24", "2026-02-07"].map(|d| Some(d.to_string())));
        assert_eq!((to("pagedown").as_deref(), to("enter"), to("shift-left")), (Some("2026-02-28"), None, None));
    }

    #[test]
    fn a_month_is_six_weeks_from_a_sunday() {
        let d = |y, m, d| NaiveDate::from_ymd_opt(y, m, d).unwrap();
        let w = weeks(d(2026, 12, 22));
        assert_eq!((w[0], w[2], w.len()), (d(2026, 11, 29), d(2026, 12, 1), 42));
        assert_eq!(weeks(d(2026, 2, 9))[0], d(2026, 2, 1), "one that begins on a Sunday");
        let ms = at(d(2026, 12, 1), 9 * 60 + 30);
        assert_eq!(local(ms).format("%Y-%m-%d %H:%M").to_string(), "2026-12-01 09:30");
        assert_eq!(of_iso(&iso(ms)), Some(ms));
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
    }
}
