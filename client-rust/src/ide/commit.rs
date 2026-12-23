//! The commit box: say what the work is, and commit it. A model may write the words, sharpen the ones
//! that are there, or cut the whole working set into several commits, which are looked over before any
//! of them is made.

use super::{
    parts::{self, keys, sheet, trouble},
    scm::Scm,
    working::Counts,
};
use crate::{
    float, i,
    store::store,
    theme::{Colors, MONO, colors, px},
    ui::{self, Dim, Input, Look, button, col, key, row},
};
use gpui_kit::{
    component::input::{self, InputEvent, InputState, Textarea, TextareaState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};

/// One message in two boxes: its first line, and what follows the blank line.
pub fn cut(message: &str) -> (String, String) {
    message.split_once('\n').map_or((message.into(), String::new()), |(head, rest)| (head.into(), rest.trim_start_matches('\n').into()))
}

pub fn whole(summary: &str, description: &str) -> String {
    if description.is_empty() { summary.into() } else { format!("{summary}\n\n{description}") }
}

/// What the key will do, said on the key: "commit" with nothing staged means staging everything.
fn verb(amend: bool, counts: &Counts, branch: &str) -> String {
    let files = |n| ui::plural(n, "file");
    match (amend, counts.staged, counts.unstaged) {
        (true, 0, _) => "Amend message".into(),
        (true, n, _) => format!("Amend with {}", files(n)),
        (false, 0, 0) => format!("Commit to {branch}"),
        (false, 0, n) => format!("Stage all & commit {n} to {branch}"),
        (false, n, _) => format!("Commit {} to {branch}", files(n)),
    }
}

#[derive(Clone, Copy, PartialEq)]
pub enum Asking {
    Words,
    Plan,
}

pub struct Words {
    pub summary: Entity<InputState>,
    pub description: Entity<TextareaState>,
    pub amend: bool,
    /// What a model is being asked for. Letting go of the task takes the question back.
    pub asking: Option<(Asking, Task<()>)>,
}

impl Words {
    pub fn new(window: &mut Window, cx: &mut Context<Scm>) -> Self {
        let summary = cx.new(|cx| InputState::new(window, cx).placeholder("Commit summary"));
        let description = cx.new(|cx| TextareaState::new(window, cx).auto_grow(2, 9).placeholder("Description"));
        cx.subscribe_in(&summary, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { secondary: true, .. } => this.commit(window, cx),
            InputEvent::PressEnter { .. } => this.words.description.update(cx, |d, cx| d.focus(window, cx)),
            InputEvent::Change => cx.notify(),
            _ => {}
        })
        .detach();
        Self { summary, description, amend: false, asking: None }
    }

    fn message(&self, cx: &App) -> String {
        whole(self.summary.read(cx).value().trim_end(), self.description.read(cx).value().trim_end()).trim().into()
    }

    pub fn fill(&self, message: &str, window: &mut Window, cx: &mut App) {
        let (head, rest) = cut(message.trim());
        self.summary.update(cx, |s, cx| s.set_value(head, window, cx));
        self.description.update(cx, |d, cx| d.set_value(rest, window, cx));
    }
}

impl Scm {
    /// The first profile with an address behind it: the calls are made from the server, with its key.
    pub(super) fn helper(&self, cx: &App) -> Option<(String, String)> {
        store(cx).read(cx).profiles.iter().find(|p| !p.is_virtual && !p.hidden && !p.disabled && !p.base_url.trim().is_empty()).map(|p| (p.id.clone(), p.name.clone()))
    }

    fn commit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (message, amend) = (self.words.message(cx), self.words.amend);
        let counts = self.counts(cx);
        if self.busy || self.words.summary.read(cx).value().trim().is_empty() || (counts.total == 0 && !amend) {
            return;
        }
        let make = move |this: &mut Self, cx: &mut Context<Self>| {
            this.write_then("commit", json!({"message": message, "amend": amend}), cx, |this, done, window, cx| {
                // A commit that did not happen leaves the words where they can be put right.
                if done.is_some() {
                    this.words.fill("", window, cx);
                    this.set_amend(false, window, cx);
                }
            });
        };
        if counts.staged > 0 || amend {
            return make(self, cx);
        }
        let this = cx.entity().downgrade();
        let title = format!("Stage all {} and commit?", ui::plural(counts.unstaged, "change"));
        parts::confirm(title, "Nothing is staged yet, so everything changed goes into this commit.", "Stage all and commit", false, window, cx, move |_, cx| {
            let (paths, make) = (counts.to_stage.clone(), make.clone());
            let _ = this.update(cx, |this, cx| {
                this.write_then("stage", json!({"paths": paths}), cx, move |this, done, _, cx| {
                    if done.is_some() {
                        make(this, cx);
                    }
                })
            });
        });
    }

    fn set_amend(&mut self, on: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.words.amend = on;
        let hint = self.summary_hint(cx);
        self.words.summary.update(cx, |s, cx| s.set_placeholder(hint, window, cx));
        cx.notify();
    }

    fn summary_hint(&self, cx: &App) -> String {
        if self.words.amend {
            return "Amended summary".into();
        }
        self.repo_name(cx).map_or("Commit summary".into(), |name| format!("Commit to {name}"))
    }

    /// The box says which repository it is about, where there is more than one.
    pub(super) fn hint(&self, window: &mut Window, cx: &mut Context<Self>) {
        let hint = self.summary_hint(cx);
        self.words.summary.update(cx, |s, cx| s.set_placeholder(hint, window, cx));
    }

    fn turn_amend(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let on = !self.words.amend;
        self.set_amend(on, window, cx);
        if !on || !self.words.message(cx).is_empty() {
            return;
        }
        // The box holds the message that is being replaced.
        let route = self.route("commit?hash=HEAD", cx);
        let call = store(cx).update(cx, |s, cx| s.call("GET", &route, None, cx));
        cx.spawn_in(window, async move |this, cx| {
            let last = call.await;
            let _ = this.update_in(cx, |this, window, cx| match last {
                Ok(last) if this.words.amend && this.words.message(cx).is_empty() => this.words.fill(last["body"].as_str().unwrap_or_default(), window, cx),
                Ok(_) => {}
                Err(error) => this.fail(parts::why(&error), cx),
            });
        })
        .detach();
    }

    fn ask(&mut self, what: Asking, window: &mut Window, cx: &mut Context<Self>) {
        let Some((profile, _)) = self.helper(cx) else { return };
        let typed = self.words.message(cx);
        let mut body = json!({"profileId": profile});
        if !self.repo.is_empty() {
            body["repo"] = json!(self.repo);
        }
        // Empty asks for a message; anything else asks for that one to be sharpened.
        if what == Asking::Words && !typed.is_empty() {
            body["draft"] = json!(typed);
        }
        let route = format!("/api/projects/{}/git/{}", self.project, if what == Asking::Words { "draft-message" } else { "draft-plan" });
        self.fail(String::new(), cx);
        let call = store(cx).update(cx, |s, cx| s.call("POST", &route, Some(body), cx));
        let task = cx.spawn_in(window, async move |this, cx| {
            let answer = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                match (what, answer) {
                    (Asking::Words, Ok(answer)) => this.words.fill(answer["message"].as_str().unwrap_or_default(), window, cx),
                    (Asking::Plan, Ok(answer)) => Plan::open(cx.entity().downgrade(), this.branch.clone().unwrap_or_default(), &answer, window, cx),
                    (_, Err(error)) => this.fail(parts::why(&error), cx),
                }
                cx.notify();
                // Last: this is the task that is running.
                this.words.asking = None;
            });
        });
        self.words.asking = Some((what, task));
        cx.notify();
    }

    pub(super) fn commit_box(&self, counts: &Counts, can_amend: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let amend = self.words.amend;
        let summary = self.words.summary.read(cx).value();
        let long = summary.chars().count();
        let ready = !summary.trim().is_empty() && (counts.total > 0 || amend);
        let typed = !self.words.message(cx).is_empty();
        let asking = self.words.asking.as_ref().map(|a| a.0);
        let helper = self.helper(cx).map(|h| h.1);
        let branch = self.branch.clone().unwrap_or_else(|| "detached".into());
        col()
            .flex_shrink_0()
            .w_full()
            .gap(px(6.))
            .p(px(8.))
            .border_t_1()
            .border_color(c.border)
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                if e.keystroke.key == "enter" && e.keystroke.modifiers.secondary(cx) {
                    cx.stop_propagation();
                    this.commit(window, cx);
                }
            }))
            .child(
                row()
                    .gap(px(4.))
                    .child(div().flex_1().min_w_0().child(Input::new(&self.words.summary)))
                    .child(div().id("summary-length").flex_shrink_0().w(px(24.)).text_right().font_family(MONO).text_size(px(12.)).text_color(if long > 72 { c.warning } else { c.muted_fg }).tooltip(ui::tip_of("Summary length - 72 or fewer reads well in a log")).child(long.to_string()))
                    .when(can_amend, |d| {
                        d.child(
                            key("amend", i!("square-pen"), if amend { "Stop amending" } else { "Amend the last commit" })
                                .dim(Dim::Xs)
                                .when(amend, |b| b.look(Look::Secondary).tint(c.tint))
                                .disabled(self.busy)
                                .on_click(cx.listener(|this, _, window, cx| this.turn_amend(window, cx))),
                        )
                    })
                    .when_some(helper, |d, name| {
                        let words = match (asking == Some(Asking::Words), typed) {
                            (true, true) => "Rewriting the message\u{2026}".to_string(),
                            (true, false) => "Drafting the message\u{2026}".into(),
                            (false, true) => format!("Rewrite this message with {name}"),
                            (false, false) => format!("Draft the message with {name}"),
                        };
                        let plan = if asking == Some(Asking::Plan) { "Splitting into commits\u{2026}".to_string() } else { format!("Split into logical commits with {name}") };
                        d.child(key("draft", i!("sparkles"), words).dim(Dim::Xs).busy(asking == Some(Asking::Words)).disabled(self.busy || asking == Some(Asking::Plan) || counts.total == 0).on_click(cx.listener(|this, _, window, cx| this.ask(Asking::Words, window, cx))))
                            .child(key("plan", i!("layers"), plan).dim(Dim::Xs).busy(asking == Some(Asking::Plan)).disabled(self.busy || asking == Some(Asking::Words) || amend || counts.total == 0).on_click(cx.listener(|this, _, window, cx| this.ask(Asking::Plan, window, cx))))
                    }),
            )
            .child(Textarea::new(&self.words.description))
            .child(
                button("commit", verb(amend, counts, &branch))
                    .glyph(i!("check"))
                    .look(Look::Primary)
                    .w_full()
                    .busy(self.doing("commit"))
                    .disabled(self.busy || !ready)
                    .tip(format!("{} on {branch} ({})", if amend { "Amend the last commit" } else { "Commit" }, ui::chord("secondary-enter")))
                    .on_click(cx.listener(|this, _, window, cx| this.commit(window, cx))),
            )
            .into_any_element()
    }
}

// ---- several commits, looked over ----

struct Planned {
    message: Entity<TextareaState>,
    paths: Vec<String>,
}

/// Where a file goes: one of the commits, or none of them.
type To = Option<usize>;

/// Move a path from wherever it is.
fn shift(commits: &mut [&mut Vec<String>], left: &mut Vec<String>, path: &str, to: To) {
    commits.iter_mut().for_each(|paths| paths.retain(|p| p != path));
    left.retain(|p| p != path);
    match to.and_then(|n| commits.get_mut(n)) {
        Some(paths) => paths.push(path.into()),
        None => left.push(path.into()),
    }
}

pub struct Plan {
    scm: WeakEntity<Scm>,
    branch: String,
    commits: Vec<Planned>,
    left: Vec<String>,
    /// The file whose place is being chosen.
    moving: Option<String>,
    busy: bool,
    error: Option<String>,
}

impl Plan {
    fn open(scm: WeakEntity<Scm>, branch: String, plan: &Value, window: &mut Window, cx: &mut App) {
        let paths = |v: &Value| v.as_array().into_iter().flatten().filter_map(Value::as_str).map(String::from).collect::<Vec<_>>();
        let view = cx.new(|cx| {
            let commits = plan["commits"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|p| {
                    let text = p["message"].as_str().unwrap_or_default().to_string();
                    let message = cx.new(|cx| TextareaState::new(window, cx).auto_grow(2, 5).default_value(text));
                    cx.subscribe(&message, |_: &mut Plan, _, _: &InputEvent, cx| cx.notify()).detach();
                    Planned { message, paths: paths(&p["paths"]) }
                })
                .collect();
            Plan { scm, branch, commits, left: paths(&plan["unplanned"]), moving: None, busy: false, error: None }
        });
        window.defer(cx, move |window, cx| float::view("commit-plan", None, 672., view.into(), window, cx));
    }

    fn put(&mut self, path: &str, to: To, cx: &mut Context<Self>) {
        shift(&mut self.commits.iter_mut().map(|c| &mut c.paths).collect::<Vec<_>>(), &mut self.left, path, to);
        self.moving = None;
        cx.notify();
    }

    /// The commits that would be made. One with no files left says nothing anybody wants in a log.
    fn landing(&self, cx: &App) -> Vec<(String, Vec<String>)> {
        self.commits.iter().filter(|p| !p.paths.is_empty()).map(|p| (p.message.read(cx).value().trim().to_string(), p.paths.clone())).collect()
    }

    fn land(&mut self, cx: &mut Context<Self>) {
        let commits: Vec<Value> = self.landing(cx).into_iter().map(|(message, paths)| json!({"message": message, "paths": paths})).collect();
        let (this, count) = (cx.entity().downgrade(), commits.len());
        (self.busy, self.error) = (true, None);
        let _ = self.scm.update(cx, |scm, cx| {
            scm.write_then("commit-plan", json!({"commits": commits}), cx, move |scm, done, window, cx| {
                if done.is_some() {
                    scm.say(format!("Made {}.", ui::plural(count, "commit")), cx);
                    return float::close(window, cx);
                }
                let why = scm.trouble().unwrap_or_default();
                let _ = this.update(cx, |this, cx| {
                    (this.busy, this.error) = (false, Some(why));
                    cx.notify();
                });
            })
        });
        cx.notify();
    }

    fn file(&self, path: &str, at: To, cx: &mut Context<Self>) -> AnyElement {
        let name = |to: To| to.map_or("Leave out".to_string(), |n| format!("Commit {}", n + 1));
        let open = self.moving.as_deref() == Some(path);
        let own = path.to_string();
        let choices = open.then(|| {
            div().flex().flex_wrap().justify_end().gap(px(4.)).pb(px(4.)).children((0..self.commits.len()).map(Some).chain([None]).map(|to| {
                let own = path.to_string();
                button(SharedString::from(format!("to-{to:?}-{path}")), name(to)).look(if to == at { Look::Secondary } else { Look::Outline }).dim(Dim::Xs).on_click(cx.listener(move |this, _, _, cx| this.put(&own, to, cx)))
            }))
        });
        col()
            .gap(px(4.))
            .child(
                row().gap(px(8.)).child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(px(12.)).child(path.to_string())).child(
                    button(SharedString::from(format!("move-{path}")), name(at)).trailing(if open { i!("chevron-up") } else { i!("chevron-down") }).look(Look::Outline).dim(Dim::Xs).w(px(120.)).disabled(self.busy).on_click(cx.listener(move |this, _, _, cx| {
                        this.moving = if this.moving.as_ref() == Some(&own) { None } else { Some(own.clone()) };
                        cx.notify();
                    })),
                ),
            )
            .children(choices)
            .into_any_element()
    }
}

impl Render for Plan {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let landing = self.landing(cx);
        let ready = !landing.is_empty() && landing.iter().all(|(message, _)| !message.is_empty());
        let section = || col().gap(px(6.)).p(px(8.)).rounded(px(10.)).bg(c.well);
        let small = |d: Div| d.text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg);
        let commits: Vec<AnyElement> = self
            .commits
            .iter()
            .enumerate()
            .map(|(n, commit)| {
                section()
                    .child(small(row()).child(div().flex_1().child(format!("Commit {}", n + 1))).child(key(("remove-commit", n), i!("trash"), format!("Remove commit {}", n + 1)).dim(Dim::Xs).disabled(self.busy).on_click(cx.listener(move |this, _, _, cx| {
                        let gone = this.commits.remove(n);
                        this.left.extend(gone.paths);
                        this.moving = None;
                        cx.notify();
                    }))))
                    .child(div().font_family(MONO).text_size(px(12.)).child(Textarea::new(&commit.message)))
                    .map(|d| if commit.paths.is_empty() { d.child(small(div()).font_weight(FontWeight::NORMAL).child("No files - skipped.")) } else { d.children(commit.paths.iter().map(|p| self.file(p, Some(n), cx))) })
                    .into_any_element()
            })
            .collect();
        let tall = f32::from(window.viewport_size().height) * 0.8 / crate::theme::scale();
        col()
            .max_h(px(tall - 24.))
            .p(px(20.))
            .gap(px(12.))
            // A box that is being typed in would keep this to itself.
            .capture_action(cx.listener(|_, _: &input::Escape, window, cx| {
                cx.stop_propagation();
                window.defer(cx, float::close);
            }))
            .child(sheet(i!("layers"), c.tint, "Logical commits", &c).gap(px(8.)).child(div().text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child(format!("Committed to {} in this order, each with only its own files. Edit a message or move a file before committing.", self.branch))))
            .child(div().id("plan-body").flex_1().min_h_0().overflow_y_scroll().child(
                col().gap(px(12.)).children(commits).when(!self.left.is_empty(), |d| {
                    d.child(section().border_dashed().child(small(div()).child("Left uncommitted")).children(self.left.iter().map(|p| self.file(p, None, cx))))
                }),
            ))
            .when_some(self.error.clone(), |d, words| d.child(trouble("copy-plan-error", words, &c)))
            .child(keys(button("land", format!("Make {}", ui::plural(landing.len(), "commit"))).look(Look::Primary).dim(Dim::Md).busy(self.busy).disabled(!ready).on_click(cx.listener(|this, _, _, cx| this.land(cx)))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_message_is_two_boxes_and_one_blank_line() {
        assert_eq!(cut("Fix it\n\nBecause.\n\nTwice."), ("Fix it".into(), "Because.\n\nTwice.".into()));
        assert_eq!(cut("Fix it"), ("Fix it".into(), String::new()));
        assert_eq!(whole("Fix it", "Because."), "Fix it\n\nBecause.");
        assert_eq!(whole("Fix it", ""), "Fix it");
    }

    #[test]
    fn the_key_says_what_it_will_commit() {
        let counts = |staged, unstaged| Counts { total: 1, staged, unstaged, ..Default::default() };
        let says = [(false, 1, 0), (false, 3, 2), (false, 0, 2), (false, 0, 0), (true, 0, 4), (true, 2, 0)].map(|(amend, s, u)| verb(amend, &counts(s, u), "main"));
        assert_eq!(says, ["Commit 1 file to main", "Commit 3 files to main", "Stage all & commit 2 to main", "Commit to main", "Amend message", "Amend with 2 files"]);
    }

    #[test]
    fn a_moved_file_is_in_one_place() {
        let (mut a, mut b, mut left) = (vec!["x".to_string(), "y".into()], vec![], vec!["z".to_string()]);
        shift(&mut [&mut a, &mut b], &mut left, "x", Some(1));
        shift(&mut [&mut a, &mut b], &mut left, "y", None);
        shift(&mut [&mut a, &mut b], &mut left, "z", Some(0));
        assert_eq!((a.join(","), b.join(","), left.join(",")), ("z".into(), "x".into(), "y".into()));
    }
}
