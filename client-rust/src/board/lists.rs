//! The board read down instead of across: gathered by anything a task has, or by sprint.

use super::{Board, Page, card, data, dialogs, fields::*, model::{self, Sprint, Task}};
use crate::{
    float::{From, Item},
    i, motion,
    theme::px,
    ui::{self, Look, button, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::rc::Rc;

/// The heading over one card of lines.
pub(super) struct Section {
    pub id: String,
    pub title: String,
    pub count: usize,
    pub color: Option<Hsla>,
    pub points: i64,
    pub meta: Option<AnyElement>,
    pub action: Option<AnyElement>,
    /// Whether it is open before anybody has touched it.
    pub open: bool,
    /// The tasks under it, which the arrows come to while it is open.
    pub tasks: Vec<String>,
}

impl Board {
    pub(super) fn section(&self, s: Section, page: &Page, body: impl FnOnce() -> AnyElement, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = &page.c;
        let open = self.folds.get(&s.id).copied().unwrap_or(s.open);
        let id = s.id.clone();
        let own = format!("{}{id}", super::FOLD);
        self.opens.borrow_mut().insert(id.clone(), open);
        self.rows.borrow_mut().push(own.clone());
        if open {
            self.rows.borrow_mut().extend(s.tasks.iter().map(|t| super::row_id(&id, t)));
        }
        let mark = motion::turning(SharedString::from(format!("fold-mark-{id}")), if open { i!("chevron-down") } else { i!("chevron-right") }, 15., c.muted_fg, window, cx);
        col()
            .w_full()
            .gap(px(8.))
            .child(
                self.walk.row(&own, row(), c, window)
                    .w_full()
                    .rounded(px(10.))
                    .min_h(px(36.))
                    .px(px(4.))
                    .gap(px(8.))
                    .child(
                        row()
                            .id(SharedString::from(format!("fold-{id}")))
                            .role(Role::Button)
                            .aria_label(if open { "Collapse group" } else { "Expand group" })
                            .justify_center()
                            .flex_shrink_0()
                            .size(px(28.))
                            .rounded(px(9.))
                            .cursor_pointer()
                            .hover(|s| s.bg(c.lift))
                            .child(mark)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.folds.insert(id.clone(), !open);
                                cx.notify();
                            })),
                    )
                    .when_some(s.color, |d, tone| d.child(div().flex_shrink_0().size(px(8.)).rounded_full().bg(tone)))
                    .child(div().min_w_0().truncate().text_size(px(13.5)).font_weight(FontWeight::MEDIUM).child(s.title))
                    .child(count(s.count.to_string(), c))
                    .when(s.points > 0 && page.wide >= card::SMALL, |d| d.child(quiet(format!("{} pts", s.points), c).flex_shrink_0().text_size(px(12.))))
                    .children(s.meta)
                    .child(div().flex_1())
                    .children(s.action),
            )
            .when(open, |d| d.child(body()))
            .into_any_element()
    }

    /// One task as a line of a list. `by_status` is a list that already says the column, `place` the part of the page it is in.
    pub(super) fn line(&self, task: &Task, page: &Page, by_status: bool, place: &str, trail: Option<AnyElement>, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let id = task.id.clone();
        let key = super::row_id(place, &id);
        let line = card::line(
            task,
            card::Line { scope: &page.scope, status: (!by_status).then(|| page.scope.status(&task.status_id)), wide: page.inner(), today: page.today, picked: self.picked.contains(&id), lead: Some(self.tick(task, "line", &page.c, cx)), trail },
            &page.c,
        );
        self.walk
            .row(&key, line, &page.c, window)
            .on_click(cx.listener(move |this, _, window, cx| {
                this.walk.stand(&key);
                this.open_task(&id, window, cx)
            }))
            .into_any_element()
    }

    pub(super) fn scroller(&self, id: &'static str, page: &Page, children: Vec<AnyElement>, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        self.listed(div().id(id), Some(&self.down), window, cx).size_full().overflow_y_scroll().track_scroll(&self.down).child(col().w_full().gap(px(24.)).px(card::inset(page.wide)).pt(px(8.)).pb(self.foot()).children(children)).into_any_element()
    }

    pub(super) fn list(&mut self, page: &Page, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        let by = if self.view.group_by == "none" { "status" } else { &self.view.group_by }.to_string();
        let groups = model::group(&page.shown, &by, &page.scope.statuses, &page.scope.sprints, &page.scope.tasks);
        let sections = groups
            .into_iter()
            .map(|g| {
                let place = format!("group-{by}-{}", g.id);
                let taken = model::inherits(&by, &g.id);
                let add = move |this: &mut Self, title: String, window: &mut Window, cx: &mut Context<Self>| this.add(with_title(&taken, title), window, cx);
                let (head, at) = (add.clone(), place.clone());
                let action = key(SharedString::from(format!("plus-{place}")), i!("plus"), format!("Add task to {}", g.label)).on_click(cx.listener(move |this, _, window, cx| {
                    this.folds.insert(at.clone(), true);
                    card::open_adder(this, |b| &mut b.adder, &at, "What needs doing?", Rc::new(head.clone()), window, cx)
                }));
                let mut lines: Vec<AnyElement> = g.tasks.iter().map(|t| self.line(t, page, by == "status", &place, None, window, cx)).collect();
                lines.push(div().p(px(6.)).child(card::adder(&self.adder, |b| &mut b.adder, place.clone(), "Add task", "What needs doing?", &c, cx, add)).into_any_element());
                let section = Section { tasks: g.tasks.iter().map(|t| t.id.clone()).collect(), id: place, count: g.tasks.len(), color: g.color.as_deref().map(|n| dot_color(Some(n), &c)), points: model::points(&g.tasks), title: g.label, meta: None, action: Some(action.into_any_element()), open: true };
                self.section(section, page, || card::rows(lines, &c).into_any_element(), window, cx)
            })
            .collect();
        self.scroller("list", page, sections, window, cx)
    }

    /// The sprint a task is in, at the end of its line.
    fn sprint_key(&self, task: &Task, page: &Page) -> AnyElement {
        let (id, c) = (task.id.clone(), &page.c);
        press(SharedString::from(format!("to-sprint-{id}")), Shape::Bare, "Move to sprint", sprint_menu(&page.scope, Some(task.sprint_id.clone()), Rc::new(move |sprint, _, cx| data::patch(&id, json!({"sprintId": sprint}), cx)))).skip().child(icon(i!("rocket"), 15., c.muted_fg)).into_any_element()
    }

    fn sprint(&self, sprint: &Sprint, page: &Page, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        let own: Vec<&Task> = page.shown.iter().filter(|t| t.sprint_id.as_ref() == Some(&sprint.id)).collect();
        let (words, tone) = match sprint.state.as_str() {
            "active" => ("Active", c.success),
            "closed" => ("Closed", c.kind_read),
            _ => ("Planned", c.muted_fg),
        };
        let badge = row().flex_shrink_0().h(px(20.)).px(px(8.)).gap(px(5.)).rounded_full().bg(tone.opacity(0.1)).text_size(px(12.)).font_weight(FontWeight::MEDIUM).when(sprint.state != "planned", |d| d.text_color(tone)).child(div().size(px(6.)).rounded_full().bg(tone)).child(words);
        let p = model::sprint_progress(&page.scope.tasks, &sprint.id, &page.scope.statuses);
        let day = |at: Option<i64>| at.map_or("\u{2014}".to_string(), |at| ui::time::day(at));
        let left = sprint.end_at.filter(|_| sprint.state == "active").map(|at| ((at - crate::platform::now_ms()) as f64 / 86_400_000.).ceil() as i64);
        let facts = col()
            .w_full()
            .px(px(12.))
            .py(px(8.))
            .gap(px(4.))
            .text_size(px(12.))
            .line_height(px(17.))
            .text_color(c.muted_fg)
            .child(
                row()
                    .flex_wrap()
                    .gap_x(px(12.))
                    .gap_y(px(4.))
                    .child(row().gap(px(4.)).child(day(sprint.start_at)).child(icon(i!("arrow-right"), 12., c.muted_fg)).child(day(sprint.end_at)))
                    .when_some(left, |d, n| d.child(div().when(n < 0, |d| d.text_color(c.destructive)).child(if n < 0 { format!("{}d over", -n) } else { format!("{n}d left") })))
                    .child(format!("{}/{} done \u{b7} {}/{} pts", p.done, p.total, p.done_points, p.points))
                    .when(p.total > 0, |d| d.child(row().gap(px(8.)).child(bar(p.percent() as f32 / 100., 6., &c).w(px(96.))).child(format!("{}%", p.percent())))),
            )
            .when_some(sprint.goal.clone().filter(|g| !g.is_empty()), |d, goal| d.child(div().line_clamp(2).child(goal)));
        let (id, name) = (sprint.id.clone(), sprint.name.clone());
        let action = row()
            .flex_shrink_0()
            .gap(px(4.))
            .when(sprint.state == "planned", |d| {
                let (id, name) = (id.clone(), name.clone());
                d.child(button(SharedString::from(format!("start-{id}")), "Start").look(Look::Outline).glyph(i!("play")).on_click(move |_, _, cx| {
                    let (call, name) = (data::ask("POST", format!("/api/sprints/{id}/start"), Some(json!({})), cx), name.clone());
                    cx.spawn(async move |cx| {
                        let answer = call.await;
                        cx.update(|cx| match answer {
                            Ok(_) => data::say(crate::store::Tone::Success, &format!("{name} started"), cx),
                            Err(error) => crate::store::store(cx).update(cx, |s, cx| s.failed("Couldn't start the sprint", &error, cx)),
                        });
                    })
                    .detach();
                }))
            })
            .when(sprint.state == "active", |d| {
                let (scope, sprint) = (page.scope.clone(), sprint.clone());
                d.child(button(SharedString::from(format!("complete-{id}")), "Complete").look(Look::Outline).glyph(i!("circle-check")).on_click(move |_, window, cx| dialogs::complete_sprint(&scope, sprint.clone(), window, cx)))
            })
            .child({
                let (scope, sprint) = (page.scope.clone(), sprint.clone());
                key(SharedString::from(format!("sprint-menu-{id}")), i!("ellipsis"), format!("{name} options")).menu_from(From::TopRight, move |menu, _, _| {
                    let (scope, edit, gone) = (scope.clone(), sprint.clone(), sprint.clone());
                    menu.item(Item::new("Edit sprint\u{2026}").glyph(i!("pencil")).on_click(move |_, window, cx| dialogs::sprint(&scope, Some(edit.clone()), window, cx))).separator().item(Item::new("Delete sprint\u{2026}").glyph(i!("trash")).danger().on_click(move |_, window, cx| {
                        let id = gone.id.clone();
                        confirm(format!("Delete {}?", gone.name), "Its tasks return to the backlog.", "Delete sprint", window, cx, move |_, cx| data::send("DELETE", format!("/api/sprints/{id}"), None, "Couldn't delete the sprint", cx))
                    }))
                })
            });
        let place = format!("sprint-{id}");
        let mut lines = vec![facts.into_any_element()];
        lines.extend(own.iter().map(|t| self.line(t, page, false, &place, Some(self.sprint_key(t, page)), window, cx)));
        if own.is_empty() {
            lines.push(div().p(px(8.)).child(card::nothing("Nothing planned yet \u{2014} move tasks here from the backlog.", None, None, &c)).into_any_element());
        }
        if sprint.state != "closed" {
            lines.push(div().p(px(6.)).child(card::adder(&self.adder, |b| &mut b.adder, place.clone(), "Add task", "What needs doing?", &c, cx, move |this, title, window, cx| this.add(json!({"title": title, "sprintId": id}), window, cx))).into_any_element());
        }
        let section = Section { tasks: own.iter().map(|t| t.id.clone()).collect(), id: place, title: name, count: own.len(), color: None, points: model::points(own.iter().copied()), meta: Some(badge.into_any_element()), action: Some(action.into_any_element()), open: sprint.state != "closed" };
        self.section(section, page, || card::rows(lines, &c).into_any_element(), window, cx)
    }

    /// The active sprint, the planned ones, the backlog, and what has been closed.
    pub(super) fn sprints(&mut self, page: &Page, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = page.c;
        let make = |id: &'static str| {
            let scope = page.scope.clone();
            button(id, "New sprint").look(Look::Outline).glyph(i!("plus")).on_click(move |_, window, cx| dialogs::sprint(&scope, None, window, cx))
        };
        let mut out = vec![
            col()
                .w_full()
                .gap(px(12.))
                .child(row().w_full().px(px(4.)).child(div().flex_1().text_size(px(16.)).font_weight(FontWeight::MEDIUM).child("Sprints")).child(make("new-sprint")))
                .when(page.scope.sprints.is_empty(), |d| d.child(card::nothing("No sprints yet \u{2014} plan one to pull work out of the backlog.", None, Some(make("first-sprint").into_any_element()), &c)))
                .into_any_element(),
        ];
        let of = |state: &'static str| page.scope.sprints.iter().filter(move |s| s.state == state);
        out.extend(of("active").chain(of("planned")).map(|s| self.sprint(s, page, window, cx)));
        let rest: Vec<&Task> = page.shown.iter().filter(|t| t.sprint_id.is_none()).collect();
        let mut lines: Vec<AnyElement> = rest.iter().map(|t| self.line(t, page, false, "backlog", Some(self.sprint_key(t, page)), window, cx)).collect();
        if rest.is_empty() {
            lines.push(div().p(px(8.)).child(card::nothing("The backlog is empty.", None, None, &c)).into_any_element());
        }
        lines.push(div().p(px(6.)).child(card::adder(&self.adder, |b| &mut b.adder, "backlog", "Add task", "What needs doing?", &c, cx, |this, title, window, cx| this.add(json!({"title": title}), window, cx))).into_any_element());
        let backlog = Section { tasks: rest.iter().map(|t| t.id.clone()).collect(), id: "backlog".into(), title: "Backlog".into(), count: rest.len(), color: None, points: model::points(rest.iter().copied()), meta: None, action: None, open: true };
        out.push(self.section(backlog, page, || card::rows(lines, &c).into_any_element(), window, cx));
        out.extend(of("closed").map(|s| self.sprint(s, page, window, cx)));
        self.scroller("sprints", page, out, window, cx)
    }
}

fn with_title(taken: &Value, title: String) -> Value {
    let mut body = taken.clone();
    body["title"] = json!(title);
    body
}

