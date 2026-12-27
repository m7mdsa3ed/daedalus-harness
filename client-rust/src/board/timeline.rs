//! Every task with a date as a bar over the days it takes, each under what it is a part of.

use super::{Board, Page, card, fields::*, lists::Section, model::{self, Day, Task}};
use crate::{
    theme::px,
    ui::{self, col, row},
};
use chrono::{Datelike as _, Days};
use gpui_kit::{prelude::FluentBuilder as _, *};

const DAY: f32 = 28.;
const LINE: f32 = 36.;

#[derive(Clone, Debug, PartialEq)]
struct Bar {
    task: Task,
    from: Day,
    to: Day,
    /// Only one of its two dates is known, so it marks a day and spans nothing.
    point: bool,
    under: bool,
}

/// The bars in the order they are drawn: by start, and each one's own children right after it.
fn bars(tasks: &[Task]) -> Vec<Bar> {
    let all: Vec<Bar> = tasks
        .iter()
        .filter_map(|t| {
            let (a, b) = (t.start_at.or(t.due_at)?, t.due_at.or(t.start_at)?);
            let (a, b) = (model::day_of(a), model::day_of(b));
            Some(Bar { task: t.clone(), from: a.min(b), to: a.max(b), point: t.start_at.is_none() || t.due_at.is_none(), under: false })
        })
        .collect();
    let charted = |id: &Option<String>| id.as_ref().is_some_and(|id| all.iter().any(|b| b.task.id == *id));
    let sorted = |mut list: Vec<Bar>| {
        list.sort_by_key(|b| b.from);
        list
    };
    let mut out = Vec::new();
    // Something under a part is still under the whole: the tree is drawn one step deep, as it is read.
    let top = |b: &&Bar| !charted(&b.task.parent_id);
    for bar in sorted(all.iter().filter(top).cloned().collect()) {
        let mut under = vec![bar.task.id.clone()];
        let mut parts = Vec::new();
        while let Some(id) = under.pop() {
            for part in all.iter().filter(|b| b.task.parent_id.as_ref() == Some(&id)) {
                under.push(part.task.id.clone());
                parts.push(Bar { under: true, ..part.clone() });
            }
        }
        out.push(bar);
        out.extend(sorted(parts));
    }
    out
}

/// The days a chart covers: a little before the first and a week after the last, from a Monday.
fn span(bars: &[Bar], today: Day) -> (Day, i64) {
    let from = bars.iter().map(|b| b.from).chain([today]).min().unwrap_or(today) - Days::new(3);
    let to = bars.iter().map(|b| b.to).chain([today]).max().unwrap_or(today) + Days::new(7);
    let from = from - Days::new(from.weekday().num_days_from_monday() as u64);
    (from, (to - from).num_days() + 1)
}

impl Board {
    pub(super) fn timeline(&mut self, page: &Page, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        let bars = bars(&page.shown);
        let (from, count) = span(&bars, page.today);
        let at = |day: Day| (day - from).num_days() as f32 * DAY;
        let whole = count as f32 * DAY;
        let label = if page.wide < card::SMALL { 144. } else { 256. };
        let small = page.wide < card::SMALL;
        // It opens on today and not on its far left.
        let mark = (page.scope.board.id.clone(), from);
        if self.charted.as_ref() != Some(&mark) && !bars.is_empty() {
            let room = self.chart.bounds().size.width;
            if room > gpui_kit::px(0.) && self.chart.max_offset().x > gpui_kit::px(0.) {
                self.chart.set_offset(point(-(px(at(page.today)) - (room + px(label)) / 3.).clamp(gpui_kit::px(0.), self.chart.max_offset().x), gpui_kit::px(0.)));
                self.charted = Some(mark);
            }
            window.request_animation_frame();
        }
        let last = bars.len().saturating_sub(1);
        let names: Vec<AnyElement> = bars
            .iter()
            .enumerate()
            .map(|(n, b)| {
                let id = b.task.id.clone();
                let key = super::row_id("chart", &id);
                self.rows.borrow_mut().push(key.clone());
                self.walk.row(&key, row().id(SharedString::from(format!("chart-name-{id}"))), &c, window)
                    .w_full()
                    .h(px(LINE))
                    .pl(px(if b.under { 28. } else { 12. }))
                    .pr(px(12.))
                    .gap(px(6.))
                    .cursor_pointer()
                    .text_size(px(13.5))
                    .when(n < last, |d| d.border_b_1().border_color(c.border))
                    .when(self.picked.contains(&id), |d| d.bg(c.lift))
                    .hover(|s| s.underline())
                    .child(type_icon(&b.task.kind, &c))
                    .when(!small, |d| d.child(key_badge(&b.task, &page.scope.board.key, &c)))
                    .child(div().min_w_0().truncate().when(b.task.done(), |d| d.text_color(c.muted_fg).line_through()).child(b.task.title.clone()))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.walk.stand(&key);
                        this.open_task(&id, window, cx)
                    }))
                    .into_any_element()
            })
            .collect();
        let lines: Vec<AnyElement> = bars
            .iter()
            .enumerate()
            .map(|(n, b)| {
                let id = b.task.id.clone();
                let wide = if b.point { DAY } else { at(b.to) - at(b.from) + DAY };
                let (ground, words) = tint(page.scope.status(&b.task.status_id).and_then(|s| s.color.as_deref()), &c);
                let late = b.to < page.today && !b.task.done();
                row()
                    .relative()
                    .w_full()
                    .h(px(LINE))
                    .when(n < last, |d| d.border_b_1().border_color(c.border))
                    .hover(|s| s.bg(c.hover))
                    .child(
                        row()
                            .id(SharedString::from(format!("chart-{id}")))
                            .absolute()
                            .top(px(7.))
                            .left(px(at(b.from)))
                            .w(px(wide))
                            .h(px(20.))
                            .px(px(8.))
                            .gap(px(4.))
                            .rounded(px(if b.point { 10. } else { 7. }))
                            .cursor_pointer()
                            .bg(ground)
                            .text_color(words)
                            .text_size(px(12.))
                            .font_weight(FontWeight::MEDIUM)
                            .when(b.task.done(), |d| d.opacity(0.6))
                            .when(late, |d| d.border_2().border_color(c.destructive.opacity(0.6)))
                            .tooltip(ui::tip_of(format!("{} \u{b7} {} \u{2013} {}", b.task.title, model::plain_day(b.from), model::plain_day(b.to))))
                            .when(!b.point && wide > 80., |d| d.child(div().flex_1().min_w_0().truncate().child(b.task.title.clone())))
                            .when_some(b.task.assignee.as_deref().filter(|_| wide > 120.), |d, name| d.child(avatar(Some(name), 16., &c)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.walk.stand(&super::row_id("chart", &id));
                                this.open_task(&id, window, cx)
                            })),
                    )
                    .into_any_element()
            })
            .collect();
        let days: Vec<Day> = from.iter_days().take(count as usize).collect();
        let head = col()
            .w_full()
            .h(px(41.))
            .border_b_1()
            .border_color(c.border)
            .text_size(px(12.))
            .text_color(c.muted_fg)
            .child(div().flex().h(px(20.)).children(days.iter().step_by(7).map(|d| div().w(px(DAY * 7.)).flex_shrink_0().px(px(4.)).border_r_1().border_color(c.border).overflow_hidden().child(model::short_day(*d)))))
            .child(div().flex().h(px(20.)).children(days.iter().map(|d| {
                let weekend = d.weekday().num_days_from_monday() > 4;
                div().w(px(DAY)).flex_shrink_0().text_center().when(weekend, |x| x.bg(c.well)).when(*d == page.today, |x| x.text_color(c.primary).font_weight(FontWeight::MEDIUM)).child(d.day().to_string())
            })));
        let chart = div()
            .flex()
            .w_full()
            .rounded(px(16.))
            .bg(c.well)
            .overflow_hidden()
            .child(col().w(px(label)).flex_shrink_0().border_r_1().border_color(c.border).child(row().items_end().h(px(41.)).px(px(12.)).pb(px(4.)).border_b_1().border_color(c.border).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child("Task")).children(names))
            .child(div().id("chart").flex_1().min_w_0().overflow_x_scroll().restrict_scroll_to_axis().track_scroll(&self.chart).child(col().relative().w(px(whole)).child(head).children(lines).child(div().absolute().top_0().bottom_0().left(px(at(page.today) + DAY / 2.)).w(gpui_kit::px(1.)).bg(c.primary))));
        let loose: Vec<&Task> = page.shown.iter().filter(|t| t.start_at.is_none() && t.due_at.is_none()).collect();
        let mut out = vec![if bars.is_empty() { card::nothing("Nothing scheduled \u{2014} give a task a start or due date to see it here.", None, None, &c).into_any_element() } else { chart.into_any_element() }];
        if !loose.is_empty() {
            let lines: Vec<AnyElement> = loose.iter().map(|t| self.line(t, page, false, "unscheduled", None, window, cx)).collect();
            let section = Section { tasks: loose.iter().map(|t| t.id.clone()).collect(), id: "unscheduled".into(), title: "Unscheduled".into(), count: loose.len(), color: None, points: 0, meta: None, action: None, open: false };
            out.push(self.section(section, page, || card::rows(lines, &c).into_any_element(), window, cx));
        }
        self.scroller("timeline", page, out, window, cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn day(n: u32) -> Day {
        Day::from_ymd_opt(2026, 12, n).unwrap()
    }
    fn task(id: &str, start: Option<u32>, due: Option<u32>, parent: Option<&str>) -> Task {
        Task { id: id.into(), start_at: start.map(|n| model::noon(day(n))), due_at: due.map(|n| model::noon(day(n))), parent_id: parent.map(str::to_string), ..Default::default() }
    }

    #[test]
    fn parts_follow_what_they_are_a_part_of_and_none_is_lost() {
        let tasks = [task("late", Some(20), Some(22), None), task("epic", Some(5), Some(9), None), task("part", None, Some(8), Some("epic")), task("crumb", None, Some(7), Some("part")), task("loose", None, None, None), task("orphan", None, Some(12), Some("gone"))];
        let drawn = bars(&tasks);
        assert_eq!(drawn.iter().map(|b| (b.task.id.as_str(), b.under)).collect::<Vec<_>>(), [("epic", false), ("crumb", true), ("part", true), ("orphan", false), ("late", false)]);
        assert!(drawn[2].point && !drawn[0].point);
    }

    #[test]
    fn a_chart_starts_on_a_monday_and_always_has_today() {
        let (from, count) = span(&bars(&[task("a", Some(20), Some(22), None)]), day(10));
        assert_eq!((from, from + Days::new(count as u64 - 1)), (day(7), day(29)));
    }
}
