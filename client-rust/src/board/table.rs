//! Every task a line and every field a column, changed where it stands.

use super::{Board, Page, card, fields::*, model::{self, Day, Task}};
use crate::{
    i,
    theme::{MONO, px},
    ui::{col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

/// What a heading sorts by.
fn sorts(column: &str) -> Option<&'static str> {
    ["key", "title", "priority", "due", "created", "updated", "estimate"].into_iter().find(|s| *s == column)
}

fn width(column: &str) -> f32 {
    match column { "due" => 168., "start" | "created" | "updated" => 124., _ => 148. }
}

/// "Dec 22, 26".
fn date(at: Option<i64>) -> Option<String> {
    at.map(|at| model::day_of(at).format("%b %-d, %y").to_string())
}

/// A column in words, for a panel too narrow to have columns.
fn words(task: &Task, column: &str, page: &Page, today: Day) -> Option<String> {
    let capital = |w: &str| Some(crate::tools::capital(w));
    match column {
        "type" => capital(&task.kind),
        "priority" => capital(&task.priority),
        "status" => page.scope.status(&task.status_id).map(|s| s.name.clone()),
        "assignee" => task.assignee.clone(),
        "labels" => (!task.labels.is_empty()).then(|| task.labels.join(", ")),
        "sprint" => page.scope.sprint(task.sprint_id.as_deref()).map(|s| s.name.clone()),
        "parent" => page.scope.parent(task).map(|p| p.key(&page.scope.board.key)),
        "estimate" => task.estimate.map(|n| format!("{n} pts")),
        "start" => date(task.start_at).map(|d| format!("Starts {d}")),
        "due" => model::due_label(task.due_at, today),
        "progress" => Some(task.progress()).filter(|p| p.1 > 0).map(|(done, total, _)| format!("{done}/{total} checked")),
        "created" => date(Some(task.created_at)).map(|d| format!("Created {d}")),
        _ => date(Some(task.updated_at)).map(|d| format!("Updated {d}")),
    }
}

impl Board {
    fn cell(&self, task: &Task, column: &str, page: &Page, cx: &mut Context<Self>) -> AnyElement {
        let (c, scope) = (&page.c, &page.scope);
        let id = task.id.clone();
        let name = SharedString::from(format!("cell-{column}-{id}"));
        let none = || quiet("\u{2014}", c);
        // The row's menu has all of them, so the Tab key does not come to each.
        let open = |label: &'static str, open: Open| press(name.clone(), Shape::Bare, label, open).skip();
        let calm = |words: String| div().px(px(6.)).text_size(px(12.)).text_color(c.muted_fg).child(words).into_any_element();
        match column {
            "type" => open("Type", type_menu(task.kind.clone(), keeps(&id, "type"))).child(type_icon(&task.kind, c)).child(crate::tools::capital(&task.kind)).into_any_element(),
            "status" => open("Status", status_menu(scope, Some(task.status_id.clone()), keeps(&id, "statusId"))).child(status_pill(scope.status(&task.status_id), false, c)).into_any_element(),
            "priority" => open("Priority", priority_menu(Some(task.priority.clone()), keeps(&id, "priority"))).child(priority_icon(&task.priority, c)).child(crate::tools::capital(&task.priority)).into_any_element(),
            "assignee" => open("Assignee", assignee_menu(scope, task.assignee.clone(), keeps(&id, "assignee"))).child(avatar(task.assignee.as_deref(), 18., c)).child(div().min_w_0().truncate().child(task.assignee.clone().unwrap_or("Unassigned".into()))).into_any_element(),
            "labels" => {
                let more = task.labels.len().saturating_sub(3);
                open("Labels", labels_menu(scope, task.labels.clone(), keeps(&id, "labels")))
                    .children(task.labels.is_empty().then(none))
                    .child(row().min_w_0().gap(px(4.)).overflow_hidden().children(task.labels.iter().take(3).map(|l| chip(l.clone(), c).min_w_0())))
                    .children((more > 0).then(|| quiet(format!("+{more}"), c).text_size(px(12.))))
                    .into_any_element()
            }
            "sprint" => open("Sprint", sprint_menu(scope, Some(task.sprint_id.clone()), keeps(&id, "sprintId"))).child(match scope.sprint(task.sprint_id.as_deref()) { Some(s) => div().min_w_0().truncate().child(s.name.clone()), None => quiet("Backlog", c) }).into_any_element(),
            "parent" => match scope.parent(task) {
                Some(parent) => {
                    let own = parent.id.clone();
                    row().id(name).w_full().min_w_0().h(px(28.)).px(px(6.)).gap(px(6.)).rounded(px(8.)).cursor_pointer().text_color(c.muted_fg).hover(|s| s.bg(c.lift).text_color(c.foreground)).child(type_icon(&parent.kind, c)).child(key_badge(parent, &scope.board.key, c)).child(div().min_w_0().truncate().child(parent.title.clone())).on_click(cx.listener(move |this, _, window, cx| this.open_task(&own, window, cx))).into_any_element()
                }
                None => calm("\u{2014}".into()),
            },
            "estimate" => open("Points", points_menu(task.estimate, keeps(&id, "estimate"))).child(match task.estimate { Some(n) => count(n.to_string(), c), None => none() }).into_any_element(),
            "start" => open("Start", date_menu(task.start_at, keeps(&id, "startAt"))).child(icon(i!("calendar"), 12., c.muted_fg)).child(match date(task.start_at) { Some(d) => div().child(d), None => none() }).into_any_element(),
            "due" => {
                let late = task.overdue(page.today);
                open("Due", date_menu(task.due_at, keeps(&id, "dueAt"))).child(icon(i!("calendar"), 12., c.muted_fg)).child(match model::due_label(task.due_at, page.today) { Some(d) => div().truncate().when(late, |x| x.text_color(c.destructive)).child(d), None => none() }).into_any_element()
            }
            "progress" => match task.progress() {
                (_, 0, _) => calm("\u{2014}".into()),
                (done, total, _) => progress(done, total, c).px(px(6.)).into_any_element(),
            },
            "created" => calm(date(Some(task.created_at)).unwrap_or_default()),
            _ => calm(date(Some(task.updated_at)).unwrap_or_default()),
        }
    }

    fn heading(&self, column: &'static str, label: &'static str, page: &Page, cx: &mut Context<Self>) -> AnyElement {
        let c = &page.c;
        let Some(by) = sorts(column) else { return div().child(label).into_any_element() };
        let on = self.view.sort_by == by;
        let glyph = if self.view.sort_dir == "asc" { i!("arrow-up") } else { i!("arrow-down") };
        stop(row().id(SharedString::from(format!("sort-{column}"))), c).role(Role::Button).aria_label(format!("Sort by {label}")).rounded(px(6.)).gap(px(4.)).cursor_pointer().when(on, |d| d.text_color(c.foreground)).hover(|s| s.text_color(c.foreground)).child(label).when(on, |d| d.child(icon(glyph, 12., c.foreground))).on_click(cx.listener(move |this, _, _, cx| {
            this.view.sort_on(by);
            this.keep(cx);
        })).into_any_element()
    }

    pub(super) fn table(&mut self, page: &Page, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        let columns = self.view.columns.clone();
        *self.rows.borrow_mut() = page.shown.iter().map(|t| super::row_id("table", &t.id)).collect();
        if page.wide < card::SMALL {
            // The line already says its key, status and due date.
            let lines = page.shown.iter().map(|t| {
                let more = columns.iter().filter(|k| *k != "status" && *k != "due").filter_map(|k| words(t, k, page, page.today)).collect::<Vec<_>>().join(" \u{b7} ");
                let id = t.id.clone();
                col().w_full().child(self.line(t, page, false, "table", None, window, cx)).when(!more.is_empty(), |d| d.child(div().id(SharedString::from(format!("more-{id}"))).w_full().truncate().cursor_pointer().pl(px(72.)).pr(px(12.)).pb(px(8.)).text_size(px(12.)).text_color(c.muted_fg).child(more).on_click(cx.listener(move |this, _, window, cx| this.open_task(&id, window, cx))))).into_any_element()
            });
            let lines = lines.collect();
            return self.scroller("table-narrow", page, vec![card::rows(lines, &c).into_any_element()], window, cx);
        }
        let named: Vec<(&'static str, &'static str)> = columns.iter().filter_map(|k| model::COLUMNS.iter().find(|(id, _)| id == k).copied()).collect();
        let whole: f32 = named.iter().map(|(k, _)| width(k)).sum();
        // The key and the title stand still while the fields go by under one scroll they all share.
        let still = 40. + 88.;
        let title = ((page.wide - still) * 0.42).clamp(220., 448.);
        let all = !page.shown.is_empty() && page.shown.iter().all(|t| self.picked.contains(&t.id));
        let shared = self.across.clone();
        let moving = |id: SharedString, cells: Vec<AnyElement>| div().id(id).flex_1().min_w_0().h_full().overflow_x_scroll().restrict_scroll_to_axis().track_scroll(&shared).child(row().h_full().w(px(whole)).min_w_full().children(cells));
        let head = row()
            .w_full()
            .h(px(36.))
            .flex_shrink_0()
            .border_b_1()
            .border_color(c.border)
            .text_size(px(12.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(c.muted_fg)
            .child(row().w(px(40.)).flex_shrink_0().px(px(8.)).child(stop(div().id("pick-all"), &c).role(Role::CheckBox).aria_label("Select all").rounded(px(5.)).cursor_pointer().child(tick(all, &c)).on_click(cx.listener(move |this, _, _, cx| this.pick_all(!all, cx)))))
            .child(div().w(px(88.)).flex_shrink_0().px(px(8.)).child(self.heading("key", "Key", page, cx)))
            .child(div().w(px(title)).flex_shrink_0().px(px(8.)).child(self.heading("title", "Title", page, cx)))
            .child(moving("table-head".into(), named.iter().map(|(k, label)| div().w(px(width(k))).flex_shrink_0().px(px(8.)).child(self.heading(k, label, page, cx)).into_any_element()).collect()));
        let lines: Vec<AnyElement> = page
            .shown
            .iter()
            .map(|t| {
                let (id, own) = (t.id.clone(), t.id.clone());
                let on = self.picked.contains(&id);
                let key = super::row_id("table", &id);
                let cells = named.iter().map(|(k, _)| row().w(px(width(k))).flex_shrink_0().h_full().px(px(4.)).overflow_hidden().child(self.cell(t, k, page, cx)).into_any_element()).collect();
                self.walk.row(&key, row(), &c, window)
                    .w_full()
                    .h(px(33.))
                    .flex_shrink_0()
                    .border_b_1()
                    .border_color(c.border)
                    .text_size(px(13.5))
                    .when(on, |d| d.bg(c.lift).child(div().absolute().left_0().top_0().bottom_0().w(px(2.)).bg(c.primary)))
                    .when(t.archived, |d| d.opacity(0.6))
                    .hover(|s| s.bg(c.hover))
                    .child(row().w(px(40.)).flex_shrink_0().px(px(8.)).child(div().id(SharedString::from(format!("pick-row-{id}"))).cursor_pointer().child(tick(on, &c)).on_click(cx.listener(move |this, event: &ClickEvent, _, cx| this.pick(&own, event.modifiers().shift, cx)))))
                    .child(div().w(px(88.)).flex_shrink_0().px(px(8.)).truncate().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(t.key(&page.scope.board.key)))
                    .child(div().w(px(title)).flex_shrink_0().px(px(8.)).child(div().id(SharedString::from(format!("title-{id}"))).max_w_full().truncate().cursor_pointer().font_weight(FontWeight::MEDIUM).when(t.done(), |d| d.text_color(c.muted_fg).line_through()).hover(|s| s.underline()).child(t.title.clone()).on_click(cx.listener(move |this, _, window, cx| {
                        this.walk.stand(&key);
                        this.open_task(&id, window, cx)
                    }))))
                    .child(moving(SharedString::from(format!("fields-{}", t.id)), cells))
                    .into_any_element()
            })
            .collect();
        self.listed(col(), Some(&self.down), window, cx).size_full().px(card::inset(page.wide)).child(head).child(div().id("table").w_full().flex_1().min_h_0().overflow_y_scroll().track_scroll(&self.down).child(col().w_full().pb(self.foot()).children(lines))).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_heading_sorts_only_by_what_can_be_sorted() {
        assert!(sorts("due").is_some() && sorts("labels").is_none());
        for (column, _) in model::COLUMNS {
            assert!(sorts(column).is_none_or(|s| model::SORTS.iter().any(|(id, _)| *id == s)), "{column}");
        }
    }
}
