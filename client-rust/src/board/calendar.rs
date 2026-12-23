//! A month of due dates. The month is where the reader is looking, and is not kept.

use super::{Board, Page, card, fields::*, model::{self, Day, Task}};
use crate::{
    float, i,
    theme::{colors, px},
    ui::{self, Look, button, col, key, row},
};
use chrono::Datelike as _;
use gpui_kit::{component::input::{self, InputEvent, InputState}, prelude::FluentBuilder as _, *};
use serde_json::json;
use std::{collections::HashMap, rc::Rc};

const MOST: usize = 3;

/// The box a day's plus opens. It stays for the next one.
struct AddOn {
    board: WeakEntity<Board>,
    day: Day,
    input: Entity<InputState>,
}

impl AddOn {
    fn new(board: WeakEntity<Board>, day: Day, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("What needs doing?"));
        cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| if let InputEvent::PressEnter { .. } = event { this.add(window, cx) } else { cx.notify() }).detach();
        let own = input.clone();
        window.defer(cx, move |window, cx| own.update(cx, |i, cx| i.focus(window, cx)));
        Self { board, day, input }
    }
    fn add(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let title = self.input.read(cx).value().trim().to_string();
        if title.is_empty() {
            return;
        }
        self.input.update(cx, |i, cx| i.set_value("", window, cx));
        let _ = self.board.update(cx, |b, cx| b.add(json!({"title": title, "dueAt": model::noon(self.day)}), window, cx));
    }
}

impl Render for AddOn {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let empty = self.input.read(cx).value().trim().is_empty();
        row()
            .w_full()
            .p(px(8.))
            .gap(px(6.))
            .capture_action(|_: &input::Escape, window: &mut Window, cx: &mut App| {
                cx.stop_propagation();
                float::close(window, cx)
            })
            .child(div().flex_1().child(ui::Input::new(&self.input)))
            .child(button("add-on", "Add").look(Look::Primary).disabled(empty).on_click(cx.listener(|this, _, window, cx| this.add(window, cx))))
    }
}

/// Everything due on one day, when the day has no room for it.
struct Whole {
    board: Entity<Board>,
    day: Day,
}

impl Render for Whole {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let page = self.board.update(cx, |b, cx| b.page(cx));
        let lines: Vec<AnyElement> = page.iter().flat_map(|p| p.shown.iter().filter(|t| t.due_at.map(model::day_of) == Some(self.day)).map(move |t| (p, t))).map(|(p, t)| {
            let (board, id) = (self.board.clone(), t.id.clone());
            card::line(t, card::Line { scope: &p.scope, status: Some(p.scope.status(&t.status_id)), wide: 0., today: p.today, picked: false, lead: None, trail: None }, &c)
                .on_click(move |_, window, cx| {
                    float::close(window, cx);
                    let id = id.clone();
                    board.update(cx, |b, cx| b.open_task(&id, window, cx))
                })
                .into_any_element()
        }).collect();
        col().w_full().p(px(8.)).gap(px(8.)).child(div().px(px(4.)).text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(model::long_day(self.day))).child(div().id("whole-day").max_h(px(340.)).overflow_y_scroll().child(card::rows(lines, &c)))
    }
}

impl Board {
    fn add_on(&self, day: Day, page: &Page, cx: &Context<Self>) -> AnyElement {
        let board = cx.entity().downgrade();
        press(SharedString::from(format!("add-on-{day}")), Shape::Bare, format!("Add task due {}", model::long_day(day)), Rc::new(move |at, window, cx| {
            let board = board.clone();
            let view = cx.new(|cx| AddOn::new(board, day, window, cx));
            float::hang(at, crate::float::From::TopLeft, 300., view.into(), window, cx)
        }))
        .child(ui::icon(i!("plus"), 15., page.c.muted_fg))
        .into_any_element()
    }

    pub(super) fn calendar(&mut self, page: &Page, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        let (year, month) = self.month;
        let days = model::month_grid(year, month);
        let mut due: HashMap<Day, Vec<&Task>> = HashMap::new();
        page.shown.iter().filter_map(|t| Some((model::day_of(t.due_at?), t))).for_each(|(day, t)| due.entry(day).or_default().push(t));
        let loose = page.shown.iter().filter(|t| t.due_at.is_none()).count();
        let small = page.wide < card::SMALL;
        let go = |by: i32| {
            cx.listener(move |this: &mut Self, _: &ClickEvent, _: &mut Window, cx: &mut Context<Self>| {
                let today = model::today();
                this.month = if by == 0 { (today.year(), today.month()) } else { step_month(this.month.0, this.month.1, by) };
                cx.notify();
            })
        };
        let head = row()
            .w_full()
            .flex_shrink_0()
            .py(px(8.))
            .gap(px(8.))
            .child(div().min_w_0().truncate().text_size(px(16.)).font_weight(FontWeight::MEDIUM).child(month_name(year, month)))
            .when(loose > 0 && !small, |d| d.child(quiet(format!("{loose} without a due date"), &c).text_size(px(12.))))
            .child(div().flex_1())
            .child(row().rounded(px(10.)).bg(c.well).child(key("month-before", i!("chevron-left"), "Previous month").on_click(go(-1))).child(button("this-month", "Today").look(Look::Ghost).tint(c.foreground).on_click(go(0))).child(key("month-after", i!("chevron-right"), "Next month").on_click(go(1))));
        if small {
            // A narrow panel reads the same month as the days that have something, and today.
            let own: Vec<Day> = days.into_iter().filter(|d| d.month() == month).collect();
            let any = own.iter().any(|d| due.contains_key(d));
            let mut out = vec![head.into_any_element()];
            if !any {
                let name = Day::from_ymd_opt(year, month, 1).map_or(String::new(), |d| d.format("%B").to_string());
                out.push(card::nothing(format!("Nothing due in {name}."), None, None, &c).into_any_element());
            }
            for day in own.into_iter().filter(|d| due.contains_key(d) || *d == page.today) {
                let now = day == page.today;
                let lines: Vec<AnyElement> = due.get(&day).into_iter().flatten().map(|t| self.line(t, page, false, None, cx)).collect();
                out.push(col().w_full().gap(px(8.)).child(row().h(px(36.)).px(px(4.)).gap(px(8.)).child(div().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).when(now, |d| d.text_color(c.primary)).child(model::long_day(day))).when(now, |d| d.child(quiet("Today", &c).text_size(px(12.)))).child(div().flex_1()).child(self.add_on(day, page, cx))).when(!lines.is_empty(), |d| d.child(card::rows(lines, &c))).into_any_element());
            }
            return div().id("agenda").size_full().overflow_y_scroll().child(col().w_full().gap(px(12.)).px(card::inset(page.wide)).pb(self.foot()).children(out)).into_any_element();
        }
        let rule = c.border;
        let weeks: Vec<AnyElement> = days
            .chunks(7)
            .enumerate()
            .map(|(n, week)| {
                let cells: Vec<AnyElement> = week
                    .iter()
                    .enumerate()
                    .map(|(k, day)| {
                        let day = *day;
                        let own = due.get(&day).cloned().unwrap_or_default();
                        let (now, inside) = (day == page.today, day.month() == month);
                        let more = own.len().saturating_sub(MOST);
                        let board = cx.entity();
                        col()
                            .group("day")
                            .flex_1()
                            .min_w_0()
                            .p(px(6.))
                            .gap(px(2.))
                            .when(k > 0, |d| d.border_l_1().border_color(rule))
                            .bg(if inside { c.card } else { crate::theme::mix(c.card, 95., c.foreground) })
                            .child(
                                row()
                                    .w_full()
                                    .justify_between()
                                    .child(row().justify_center().size(px(24.)).rounded_full().text_size(px(12.)).when(!inside, |d| d.text_color(c.muted_fg)).when(now, |d| d.bg(c.primary).text_color(c.primary_fg).font_weight(FontWeight::MEDIUM)).child(day.day().to_string()))
                                    .child(div().opacity(ui::resting()).group_hover("day", |s| s.opacity(1.)).child(self.add_on(day, page, cx))),
                            )
                            .children(own.iter().take(MOST).map(|t| {
                                let id = t.id.clone();
                                row()
                                    .id(SharedString::from(format!("due-{id}")))
                                    .w_full()
                                    .min_w_0()
                                    .h(px(20.))
                                    .px(px(6.))
                                    .gap(px(6.))
                                    .rounded(px(6.))
                                    .cursor_pointer()
                                    .text_size(px(12.))
                                    .when(t.done(), |d| d.text_color(c.muted_fg).line_through())
                                    .when(self.picked.contains(&id), |d| d.border_1().border_color(c.primary))
                                    .hover(|s| s.bg(c.lift))
                                    .tooltip(ui::tip_of(t.title.clone()))
                                    .child(dot(page.scope.status(&t.status_id).and_then(|s| s.color.as_deref()), 6., &c))
                                    .child(div().min_w_0().truncate().child(t.title.clone()))
                                    .on_click(cx.listener(move |this, _, window, cx| this.open_task(&id, window, cx)))
                            }))
                            .when(more > 0, |d| {
                                d.child(press(SharedString::from(format!("more-on-{day}")), Shape::Bare, "Everything due that day", Rc::new(move |at, window, cx| {
                                    let board = board.clone();
                                    let view = cx.new(|_| Whole { board, day });
                                    float::hang(at, crate::float::From::TopLeft, 330., view.into(), window, cx)
                                })).child(quiet(format!("+{more} more"), &c).text_size(px(12.))))
                            })
                            .into_any_element()
                    })
                    .collect();
                div().flex().w_full().flex_1().min_h(px(112.)).when(n > 0, |d| d.border_t_1().border_color(rule)).children(cells).into_any_element()
            })
            .collect();
        div()
            .id("calendar")
            .size_full()
            .overflow_y_scroll()
            .child(
                col()
                    .w_full()
                    .min_h_full()
                    .px(card::inset(page.wide))
                    .pb(self.foot())
                    .child(head)
                    .child(row().w_full().children(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(|d| div().flex_1().py(px(4.)).text_center().text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(d))))
                    .child(col().w_full().flex_1().rounded(px(16.)).border_1().border_color(rule).overflow_hidden().children(weeks)),
            )
            .into_any_element()
    }
}
