//! The history as a table, one line a commit with its lanes at the left, and one commit opened. The
//! first line is not a commit but the working directory: choosing it makes the files pane the place
//! where the next one is put together.

use super::{
    download,
    lanes::{self, Row},
    parts::{self, counts, mark_tone, tag, toolbar, trouble},
    scm::{CommitFile, Log, Place, Scm, ScmEvent, step_in},
    working::{Twig, twigs},
};
use crate::{
    float::{Contextual as _, Item},
    i,
    pages::{failed, fetch},
    theme::{Colors, MONO, colors, px},
    ui::{Dim, col, icon, key, row, time},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;
use std::{collections::BTreeSet, rc::Rc};

const ROW: f32 = 24.;
const PAGE: usize = 50;

fn lane_tone(lane: usize, c: &Colors) -> Hsla {
    [c.tint, c.success, c.warning, c.kind_execute, c.destructive, c.kind_think][lane % 6]
}

/// One line's piece of the graph. `None` is the working directory, which hangs off the first lane.
fn lanes_of(at: Option<Row>, width: f32, c: Colors) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |bounds, _, window, _| {
            let to = |x: f32, y: f32| bounds.origin + point(px(x), px(y));
            let mid = ROW / 2.;
            let mut line = |from: Point<Pixels>, till: Point<Pixels>, bend: Option<Point<Pixels>>, tone: Hsla, dashed: bool| {
                let mut path = PathBuilder::stroke(px(2.));
                if dashed {
                    path = path.dash_array(&[px(3.), px(2.)]);
                }
                path.move_to(from);
                match bend {
                    Some(bend) => path.cubic_bezier_to(till, bend, bend),
                    None => path.line_to(till),
                }
                if let Ok(path) = path.build() {
                    window.paint_path(path, tone);
                }
            };
            let Some(at) = at else {
                line(to(lanes::x(0), mid), to(lanes::x(0), ROW), None, c.muted_fg.opacity(0.6), true);
                let dot = Bounds::centered_at(to(lanes::x(0), mid), size(px(9.), px(9.)));
                return window.paint_quad(quad(dot, px(4.5), c.card, px(2.), c.muted_fg, BorderStyle::Solid));
            };
            for lane in &at.above {
                line(to(lanes::x(*lane), 0.), to(lanes::x(*lane), mid), None, lane_tone(*lane, &c).opacity(0.8), false);
            }
            for lane in &at.below {
                line(to(lanes::x(*lane), mid), to(lanes::x(*lane), ROW), None, lane_tone(*lane, &c).opacity(0.8), false);
                // A merge's other parents leave it at a slant.
                if at.merge && *lane != at.lane {
                    line(to(lanes::x(at.lane), mid), to(lanes::x(*lane), ROW), Some(to(lanes::x(*lane), mid)), lane_tone(*lane, &c).opacity(0.8), false);
                }
            }
            let dot = Bounds::centered_at(to(lanes::x(at.lane), mid), size(px(10.), px(10.)));
            window.paint_quad(quad(dot, px(5.), lane_tone(at.lane, &c), px(2.), c.card, BorderStyle::Solid));
        },
    )
    .flex_shrink_0()
    .w(px(width))
    .h(px(ROW))
}

/// A branch here, a branch elsewhere and a tag each read differently at a glance.
fn badge(name: &str, current: Option<&str>, c: &Colors) -> Div {
    let base = div().flex_shrink_0().px(px(6.)).rounded(px(6.)).border_1().text_size(px(12.)).line_height(px(16.));
    let words = name.strip_prefix("tag: ").unwrap_or(name).to_string();
    let soft = |d: Div, tone: Hsla| d.border_color(tone.opacity(0.4)).bg(tone.opacity(0.1)).text_color(tone);
    if name.starts_with("tag: ") {
        soft(base, c.warning)
    } else if Some(name) == current || name == "HEAD" {
        base.border_color(c.primary).bg(c.primary).text_color(c.primary_fg).font_weight(FontWeight::MEDIUM)
    } else if name.contains('/') {
        soft(base, c.tint)
    } else {
        soft(base, c.success)
    }
    .child(words)
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}

/// A line of a commit's files.
enum Line {
    Dir { path: String, name: String, depth: usize, count: usize, shut: bool },
    File { depth: usize, file: CommitFile, added: Option<i64>, removed: Option<i64>, binary: bool },
}

/// The lines of a commit's files as they were last laid out, and from what.
pub struct Laid {
    from: Rc<Value>,
    folded: BTreeSet<String>,
    tree: bool,
    lines: Rc<Vec<Line>>,
}

fn lay_out(files: &[Value], folded: &BTreeSet<String>, tree: bool) -> Vec<Line> {
    let line = |f: &Value, depth: usize| Line::File { depth, file: CommitFile::read(f), added: f["insertions"].as_i64(), removed: f["deletions"].as_i64(), binary: f["insertions"].is_null() };
    if !tree {
        return files.iter().map(|f| line(f, 0)).collect();
    }
    twigs(files.iter().map(|f| text(f, "path")), &|path| folded.contains(path))
        .into_iter()
        .map(|twig| match twig {
            Twig::Folder { path, name, depth, files, shut } => Line::Dir { path, name, depth, count: files.len(), shut },
            Twig::File { at, depth } => line(&files[at], depth),
        })
        .collect()
}

impl Scm {
    /// Every page that has been asked for, as one list, and whether there may be more.
    pub(super) fn log(&self, cx: &App) -> (Rc<Vec<Value>>, bool, bool) {
        let (mut pages, mut more, mut loading) = (Vec::new(), true, false);
        for page in 0..self.log_pages {
            let route = self.route(&format!("log?limit={PAGE}&skip={}&all=1", page * PAGE), cx);
            let Some(found) = fetch(&route, cx) else {
                (more, loading) = (false, failed(&route, cx).is_none());
                break;
            };
            let last = found.as_array().map_or(0, Vec::len) < PAGE;
            pages.push(found);
            if last {
                more = false;
                break;
            }
        }
        let mut held = self.log_held.borrow_mut();
        // It holds the pages, so the same places in memory are the same answers.
        if held.pages.len() != pages.len() || !held.pages.iter().zip(&pages).all(|(a, b)| Rc::ptr_eq(a, b)) {
            let commits: Vec<Value> = pages.iter().filter_map(|p| p.as_array()).flatten().cloned().collect();
            *held = Log { rows: Rc::new(lanes::layout(commits.iter())), commits: Rc::new(commits), pages };
        }
        (held.commits.clone(), more, loading)
    }

    pub(super) fn choose(&mut self, hash: Option<String>, cx: &mut Context<Self>) {
        if hash.is_some() {
            cx.emit(ScmEvent::Commit);
        }
        if self.selected != hash {
            self.commit_folded.clear();
        }
        self.selected = hash;
        self.commit_file = None;
        cx.notify();
    }

    pub(super) fn history_pane(&mut self, changes: usize, branch: Option<String>, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let (commits, more, loading) = self.log(cx);
        let rows = self.log_held.borrow().rows.clone();
        let lanes_wide = lanes::width(&rows) + 4.;
        let room = self.history_room.width();
        let (roomy, wide) = (room >= 640., room >= 768.);
        if let Some(hash) = self.reveal.take() {
            let at = commits.iter().position(|x| text(x, "hash") == hash).map_or(0, |n| n + 1);
            self.history_scroll.scroll_to_item(at, ScrollStrategy::Nearest);
        }
        let head = |d: Div, words: &'static str| d.flex_shrink_0().child(words);
        let count = commits.len() + 1 + loading as usize;
        let list = uniform_list("commits", count, cx.processor(move |this, range: std::ops::Range<usize>, window, cx| {
            let c = colors(cx);
            if more && range.end + 8 >= count {
                // The next page, once this frame is done.
                let (this, pages) = (cx.entity().downgrade(), this.log_pages);
                window.defer(cx, move |_, cx| {
                    let _ = this.update(cx, |this, cx| {
                        if this.log_pages == pages {
                            this.log_pages += 1;
                            cx.notify();
                        }
                    });
                });
            }
            range
                .map(|n| {
                    let line = row().id(("commit", n)).w_full().h(px(ROW)).cursor_pointer().text_size(px(14.));
                    if n == 0 {
                        let on = this.selected.is_none();
                        let says = match changes {
                            0 => "clean".to_string(),
                            1 => "1 file changed".into(),
                            n => format!("{n} files changed"),
                        };
                        return line
                            .child(lanes_of(None, lanes_wide, c))
                            .child(row().flex_1().min_w_0().h_full().gap(px(8.)).pl(px(4.)).pr(px(12.)).map(|d| if on { d.bg(c.lift) } else { d.hover(|s| s.bg(c.hover)) }).child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).italic().child("Working Directory")).child(div().truncate().text_size(px(12.)).text_color(c.muted_fg).child(says)))
                            .on_click(cx.listener(|this, _, _, cx| this.choose(None, cx)))
                            .into_any_element();
                    }
                    let Some(commit) = commits.get(n - 1) else { return line.pl(px(lanes_wide)).child(crate::ui::skeleton("more-commits", 200., 12., &c)).into_any_element() };
                    let hash = text(commit, "hash").to_string();
                    let on = this.selected.as_ref() == Some(&hash);
                    let refs = commit["refs"].as_array().into_iter().flatten().filter_map(Value::as_str).map(|r| badge(r, branch.as_deref(), &c)).collect::<Vec<_>>();
                    let (take, subject) = (hash.clone(), text(commit, "subject").to_string());
                    let (short, message) = (text(commit, "short").to_string(), subject.clone());
                    line.child(lanes_of(rows.get(n - 1).cloned(), lanes_wide, c))
                        .child(
                            row()
                                .flex_1()
                                .min_w_0()
                                .h_full()
                                .gap(px(8.))
                                .pl(px(4.))
                                .pr(px(12.))
                                .map(|d| if on { d.bg(c.lift) } else { d.hover(|s| s.bg(c.hover)) })
                                .children(refs)
                                .child(div().flex_1().min_w_0().truncate().child(subject))
                                .when(roomy, |d| {
                                    d.child(div().flex_shrink_0().w(px(112.)).truncate().text_size(px(12.)).text_color(c.muted_fg).child(text(commit, "author").to_string()))
                                        .child(div().flex_shrink_0().w(px(56.)).text_right().text_size(px(12.)).text_color(c.muted_fg).child(time::age(commit["at"].as_i64().unwrap_or(0) * 1000)))
                                })
                                .when(wide, |d| d.child(div().flex_shrink_0().w(px(56.)).font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(short.clone()))),
                        )
                        .on_click(cx.listener(move |this, _, _, cx| this.choose(Some(hash.clone()), cx)))
                        .context(move |menu, _, _| {
                            let (a, b, said) = (take.clone(), message.clone(), format!("Copied {short}"));
                            menu.width(200.)
                                .item(Item::new("Copy hash").glyph(i!("copy")).on_click(move |_, _, cx| parts::copy(a.clone(), &said, cx)))
                                .item(Item::new("Copy message").glyph(i!("message-square")).on_click(move |_, _, cx| parts::copy(b.clone(), "Copied the message", cx)))
                        })
                        .into_any_element()
                })
                .collect::<Vec<_>>()
        }))
        .size_full()
        .track_scroll(&self.history_scroll);
        col()
            .relative()
            .size_full()
            .min_h_0()
            .child(self.history_room.measure(cx))
            .child(
                row()
                    .flex_shrink_0()
                    .h(px(24.))
                    .pl(px(lanes_wide))
                    .pr(px(12.))
                    .gap(px(8.))
                    .border_b_1()
                    .border_color(c.border)
                    .bg(c.muted.opacity(0.5))
                    .text_size(px(12.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(c.muted_fg)
                    .child(div().flex_1().min_w_0().pl(px(4.)).child("Message"))
                    .when(roomy, |d| d.child(head(div().w(px(112.)), "Author")).child(head(div().w(px(56.)).text_right(), "Date")))
                    .when(wide, |d| d.child(head(div().w(px(56.)), "Commit"))),
            )
            .child(div().flex_1().min_h_0().w_full().child(list))
            .into_any_element()
    }

    /// One commit: its whole message, who and when, and every file it changed.
    pub(super) fn commit_pane(&mut self, hash: &str, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let route = self.route(&format!("commit?hash={hash}"), cx);
        let detail = fetch(&route, cx);
        let (log, ..) = self.log(cx);
        let Some(commit) = log.iter().find(|x| text(x, "hash") == hash).cloned().or_else(|| detail.as_ref().map(|d| (**d).clone())) else {
            return parts::rows_coming("commit-coming", 4, 8., c).into_any_element();
        };
        let files = detail.as_ref().and_then(|d| d["files"].as_array()).map_or(&[][..], Vec::as_slice);
        // A pane always has a file open; a tab is only ever asked for.
        if !self.desk
            && let Some(first) = files.first()
            && !files.iter().any(|f| self.commit_file.as_ref().is_some_and(|o| o.path == text(f, "path")))
        {
            self.commit_file = Some(CommitFile::read(first));
        }
        let whole = detail.as_ref().map(|d| text(d, "body").to_string()).filter(|b| !b.is_empty()).unwrap_or_else(|| text(&commit, "subject").into());
        let (subject, body) = whole.split_once('\n').map_or((whole.clone(), String::new()), |(s, b)| (s.into(), b.trim().to_string()));
        let at = commit["at"].as_i64().unwrap_or(0) * 1000;
        let parents: Vec<String> = commit["parents"].as_array().into_iter().flatten().filter_map(Value::as_str).map(|p| p.chars().take(7).collect()).collect();
        let fact = |name: &'static str, value: AnyElement| row().items_start().gap(px(12.)).child(div().flex_shrink_0().w(px(66.)).text_color(c.muted_fg).child(name)).child(div().flex_1().min_w_0().child(value));
        let email = detail.as_ref().map(|d| text(d, "email").to_string()).filter(|e| !e.is_empty());
        let committer = detail.as_ref().filter(|d| text(d, "committer") != text(&commit, "author") || d["committedAt"] != commit["at"]).map(|d| format!("{} \u{b7} {}", text(d, "committer"), time::age(d["committedAt"].as_i64().unwrap_or(0) * 1000)));
        let refs: Vec<Div> = commit["refs"].as_array().into_iter().flatten().filter_map(Value::as_str).map(|r| tag(r.to_string(), c)).collect();
        let sum = |key: &str| detail.as_ref().and_then(|d| d[key].as_i64()).or(commit[key].as_i64());
        let count = if detail.is_some() { files.len() } else { commit["filesChanged"].as_u64().unwrap_or(0) as usize };
        let take = hash.to_string();
        let parent = commit["parents"][0].as_str().unwrap_or_default().to_string();
        let said = format!("Copied {}", text(&commit, "short"));
        let list: AnyElement = if let Some(error) = failed(&route, cx) {
            div().p(px(8.)).child(trouble("copy-commit-error", error, c)).into_any_element()
        } else if let Some(detail) = &detail {
            let tree = self.as_tree(cx);
            let lines = match self.commit_laid.as_ref().filter(|l| Rc::ptr_eq(&l.from, detail) && l.tree == tree && l.folded == self.commit_folded) {
                Some(laid) => laid.lines.clone(),
                None => {
                    let lines = Rc::new(lay_out(files, &self.commit_folded, tree));
                    self.commit_laid = Some(Laid { from: detail.clone(), folded: self.commit_folded.clone(), tree, lines: lines.clone() });
                    lines
                }
            };
            let (hash, high) = (hash.to_string(), if crate::ui::narrow() { 40. } else { 28. });
            uniform_list("commit-files", lines.len(), cx.processor(move |this, range: std::ops::Range<usize>, _, cx| {
                let c = colors(cx);
                range.filter_map(|n| Some((n, lines.get(n)?))).map(|(n, line)| div().w_full().h(px(high)).px(px(4.)).child(this.commit_line(n, line, tree, &hash, &parent, &c, cx))).collect::<Vec<_>>()
            }))
            .size_full()
            .into_any_element()
        } else {
            parts::rows_coming("files-coming", count.clamp(1, 6), 8., c).into_any_element()
        };
        col()
            .size_full()
            .min_h_0()
            .child(toolbar(c).child(div().flex_1()).child(div().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(text(&commit, "short").to_string())).child(key("copy-hash", i!("copy"), "Copy the hash").dim(Dim::Xs).on_click(move |_, _, cx| parts::copy(take.clone(), &said, cx))))
            .child(
                div()
                    .id("commit-detail")
                    .flex_shrink_0()
                    .max_h(relative(0.5))
                    .w_full()
                    .overflow_y_scroll()
                    .child(
                        col()
                            .gap(px(8.))
                            .px(px(12.))
                            .py(px(10.))
                            .border_b_1()
                            .border_color(c.border)
                            .child(div().text_size(px(14.)).line_height(px(20.)).font_weight(FontWeight::MEDIUM).child(subject))
                            .when(!body.is_empty(), |d| d.child(div().id("commit-body").max_h(px(192.)).overflow_y_scroll().text_size(px(12.)).line_height(px(17.)).text_color(c.muted_fg).child(body)))
                            .when(!refs.is_empty(), |d| d.child(div().flex().flex_wrap().gap(px(4.)).children(refs)))
                            .child(
                                col()
                                    .gap(px(2.))
                                    .text_size(px(12.))
                                    .line_height(px(17.))
                                    .child(fact("Author", row().gap(px(4.)).child(div().flex_shrink_0().child(text(&commit, "author").to_string())).children(email.map(|e| div().min_w_0().truncate().text_color(c.muted_fg).child(format!("<{e}>")))).into_any_element()))
                                    .child(fact("Date", div().child(format!("{} \u{b7} {}", time::exact(at), time::age(at))).into_any_element()))
                                    .children(committer.map(|who| fact("Committed", div().truncate().child(who).into_any_element())))
                                    .child(fact(if parents.len() > 1 { "Parents" } else { "Parent" }, div().font_family(MONO).child(if parents.is_empty() { "root commit".to_string() } else { parents.join(" ") }).into_any_element())),
                            ),
                    )
            )
            .child(
                row()
                    .flex_shrink_0()
                    .gap(px(8.))
                    .px(px(12.))
                    .pt(px(8.))
                    .pb(px(4.))
                    .text_size(px(12.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(c.muted_fg)
                    .child(format!("{} changed", crate::ui::plural(count, "file")))
                    .children(counts(sum("insertions"), sum("deletions"), c))
                    .when(parents.len() > 1, |d| d.child(div().flex_1()).child("vs first parent")),
            )
            .child(div().flex_1().min_h_0().w_full().child(list))
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn commit_line(&self, n: usize, line: &Line, tree: bool, hash: &str, parent: &str, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let base = row().id(("commit-file", n)).h_full().w_full().px(px(8.)).gap(px(8.)).rounded(px(8.)).cursor_pointer().text_size(px(14.));
        let (file, depth, added, removed, binary) = match line {
            Line::Dir { path, name, depth, count, shut } => {
                let turned = path.clone();
                return base
                    .role(Role::TreeItem)
                    .aria_label(name.clone())
                    .aria_expanded(!*shut)
                    .gap(px(6.))
                    .hover(|s| s.bg(c.hover))
                    .child(step_in(*depth))
                    .child(icon(if *shut { i!("chevron-right") } else { i!("chevron-down") }, 14., c.muted_fg))
                    .child(icon(if *shut { i!("folder") } else { i!("folder-open") }, 14., c.tint))
                    .child(div().flex_1().min_w_0().truncate().child(name.clone()))
                    .child(div().flex_shrink_0().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(count.to_string()))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.commit_folded.remove(&turned) {
                            this.commit_folded.insert(turned.clone());
                        }
                        cx.notify();
                    }))
                    .into_any_element();
            }
            Line::File { depth, file, added, removed, binary } => (file, *depth, *added, *removed, *binary),
        };
        let on = self.commit_file.as_ref().is_some_and(|o| o.path == file.path);
        let gone = file.status == "D";
        let (pick, path) = (file.clone(), self.spoken(&file.path));
        let place = Place::Commit { repo: self.repo.clone(), hash: hash.to_string(), parent: parent.to_string(), file: file.clone() };
        let (project, taken) = (self.project.clone(), place.clone());
        base.map(|d| if on { d.bg(c.lift) } else { d.hover(|s| s.bg(c.hover)) })
            .when(tree, |d| d.child(step_in(depth)))
            .child(div().flex_shrink_0().w(px(12.)).text_center().font_family(MONO).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(mark_tone(&file.status, c)).child(file.status.clone()))
            .child(div().flex_shrink_0().max_w(relative(0.7)).truncate().when(gone, |d| d.line_through().opacity(0.7)).child(super::nav::name(&file.path).to_string()))
            .child(div().flex_1().min_w_0().truncate().text_size(px(12.)).text_color(c.muted_fg).when(!tree, |d| d.child(super::nav::folder(&file.path).to_string())))
            .map(|d| if binary { d.child(div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child("binary")) } else { d.children(counts(added, removed, c)) })
            .on_click(cx.listener(move |this, _, _, cx| {
                this.commit_file = Some(pick.clone());
                cx.emit(ScmEvent::Open(place.clone()));
                cx.notify();
            }))
            .context(move |menu, _, cx| {
                let (path, project, taken) = (path.clone(), project.clone(), taken.clone());
                menu.width(200.)
                    .item(Item::new("Copy path").glyph(i!("copy")).on_click(move |_, _, cx| parts::copy(path.clone(), "Copied the path", cx)))
                    .when(!gone && download::offered(cx), |m| m.item(download::item("Download this version", project, taken.path(), taken.rev(), false)))
            })
            .into_any_element()
    }
}
