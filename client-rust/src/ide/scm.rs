//! Source control: one repository at a time, as four panes that read one selection. The history's
//! first line is the working directory, where the next commit is put together; any other line is a
//! commit opened. Every write answers with the next status, which is what is drawn.

use super::{
    commit::Words,
    compare::{Compare, Pair, Side},
    hunks::{Hunks, Shown},
    locations::{Groups, Kind},
    nav::{folder, join, name},
    panes::{ALL, Layout, Node, Pane, RAIL, Zone},
    parts::{self, Room, confirm, counts, mark_tone, message, nothing, rows_coming, tag, tick, toolbar, trouble},
    state::{Watch, watch},
    working::{self, Counts, File, Group},
};
use crate::{
    float::{Contextual as _, From, Item, Menu, type_in},
    i,
    net::encode,
    pages::{failed, fetch},
    platform::{load_json, save_json},
    store::store,
    theme::{Colors, MONO, colors, px, scale},
    ui::{self, Button, Dim, Glyph, Look, button, col, icon, key, resting, row},
};
use gpui_kit::{
    component::input::{InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use std::{collections::BTreeSet, rc::Rc, time::Duration};

pub type Ticks = BTreeSet<(Kind, String)>;

/// A file a commit changed.
#[derive(Clone, Debug, PartialEq)]
pub struct CommitFile {
    pub path: String,
    pub from: Option<String>,
    pub status: String,
}

impl CommitFile {
    pub fn read(file: &Value) -> Self {
        let text = |k: &str| file[k].as_str().map(String::from);
        Self { path: text("path").unwrap_or_default(), from: text("from"), status: text("status").unwrap_or_default() }
    }
}

/// A line of the files pane. All of them are the same height.
#[derive(Clone)]
enum Line {
    Group(Group, Rc<Vec<File>>),
    File(Group, usize, File),
}

pub struct Scm {
    pub(super) project: String,
    /// The thread's own checkout, when it has one: there is nothing to choose then.
    pinned: Option<String>,
    pub(super) repo: String,
    pub(super) branch: Option<String>,
    window: AnyWindowHandle,

    layout: Layout,
    /// Too narrow to be cut into panes: they are the tabs of one.
    stack: Vec<Pane>,
    stack_front: Pane,
    room: Room,
    narrow: bool,

    pub(super) busy: bool,
    /// The key that is being answered, and then, for a moment, that has been.
    doing: Option<(&'static str, bool)>,
    settling: Option<Task<()>>,
    error: Option<String>,
    notice: Option<String>,

    pub(super) selected: Option<String>,
    pub(super) commit_file: Option<CommitFile>,
    open: Option<(String, bool)>,
    picks: BTreeSet<(Group, String)>,
    anchor: Option<(Group, usize)>,
    shut: BTreeSet<Group>,
    pub(super) words: Words,
    pub(super) hunks: Hunks,
    pub(super) diff_room: Room,
    full: Option<Entity<Compare>>,

    pub(super) log_pages: usize,
    pub(super) reveal: Option<String>,
    pub(super) history_scroll: UniformListScrollHandle,
    pub(super) history_room: Room,

    pub(super) groups: Groups,
    pub(super) ticks: Ticks,
    pub(super) filter: String,
    pub(super) filter_input: Entity<InputState>,
    pausing: Option<Task<()>>,
    pub(super) stash_input: Entity<InputState>,

    /// The branch menu is open, and what a model is being asked to call one.
    picking: bool,
    naming: Option<Task<()>>,
    naming_error: Option<String>,
    _watch: Entity<Watch>,
}

const LAYOUT: &str = "daedalus.ide.panes";
/// Below this there is no room for panes beside each other.
const NARROW: f32 = 640.;
const BRANCHES: usize = 50;

/// A pane in the hand.
#[derive(Clone)]
struct Held(Pane);
impl Render for Held {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        ui::carried(&c).h(px(28.)).px(px(10.)).rounded(px(9.)).text_size(px(13.)).child(self.0.title())
    }
}

/// A line between two panes, by the way to it. `None` is the one beside the places.
#[derive(Clone)]
struct Seam(Option<Vec<bool>>);
impl Render for Seam {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

/// The branches a menu offers for what is typed, the checked-out one and the pinned ones first, and
/// the remote ones that are not here already.
fn offered(answer: &Value, current: Option<&str>, pinned: &[String], typed: &str) -> (Vec<String>, Vec<String>, bool) {
    let list = |k: &str| answer[k].as_array().into_iter().flatten().filter_map(Value::as_str).map(String::from).collect::<Vec<_>>();
    let (all, needle) = (list("branches"), typed.to_lowercase());
    let mut locals: Vec<String> = Vec::new();
    for b in current.map(String::from).into_iter().chain(pinned.iter().cloned()).filter(|b| all.contains(b)).chain(all.iter().cloned()) {
        if !locals.contains(&b) {
            locals.push(b);
        }
    }
    let here = |remote: &str| remote.split_once('/').map_or(String::new(), |(_, b)| b.into());
    let remotes = list("remotes");
    let known = all.iter().any(|b| b == typed) || remotes.iter().any(|r| here(r) == typed);
    let remotes = remotes.into_iter().filter(|r| !all.contains(&here(r)) && r.to_lowercase().contains(&needle)).collect();
    locals.retain(|b| b.to_lowercase().contains(&needle));
    (locals, remotes, !typed.is_empty() && !known && !typed.starts_with('-'))
}

fn number(v: &Value, key: &str) -> i64 {
    v[key].as_i64().unwrap_or(0)
}

impl Scm {
    pub fn new(project: String, pinned: Option<String>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |this, _, cx| {
            // The branch menu is drawn by somebody else, and waits for the same answer.
            if this.picking {
                cx.refresh_windows();
            }
            cx.notify();
        })
        .detach();
        let filter_input = cx.new(|cx| InputState::new(window, cx).placeholder("Filter branches and tags"));
        cx.subscribe(&filter_input, |this: &mut Self, input, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.pausing = Some(cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(Duration::from_millis(250)).await;
                    let _ = this.update(cx, |this, cx| {
                        this.filter = input.read(cx).value().trim().to_string();
                        this.groups.rewind();
                        cx.notify();
                    });
                }));
                cx.notify();
            }
        })
        .detach();
        let stash_input = cx.new(|cx| InputState::new(window, cx).placeholder("Stash message"));
        cx.subscribe_in(&stash_input, window, |this, _, event: &InputEvent, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) && this.counts(cx).total > 0 {
                this.stash_typed(window, cx);
            }
        })
        .detach();
        Self {
            repo: pinned.clone().unwrap_or_default(),
            pinned,
            branch: None,
            window: window.window_handle(),
            layout: load_json(LAYOUT).unwrap_or_default(),
            stack: vec![Pane::Files, Pane::Locations, Pane::History, Pane::Diff],
            stack_front: Pane::Files,
            room: Room::default(),
            narrow: false,
            busy: false,
            doing: None,
            settling: None,
            error: None,
            notice: None,
            selected: None,
            commit_file: None,
            open: None,
            picks: BTreeSet::new(),
            anchor: None,
            shut: BTreeSet::new(),
            words: Words::new(window, cx),
            hunks: Hunks::default(),
            diff_room: Room::default(),
            full: None,
            log_pages: 1,
            reveal: None,
            history_scroll: UniformListScrollHandle::new(),
            history_room: Room::default(),
            groups: Groups::default(),
            ticks: Ticks::new(),
            filter: String::new(),
            filter_input,
            pausing: None,
            stash_input,
            picking: false,
            naming: None,
            naming_error: None,
            _watch: watch(&project, cx),
            project,
        }
    }

    // ---- what it reads ----

    pub(super) fn route(&self, what: &str, _: &App) -> String {
        let repo = if self.repo.is_empty() { String::new() } else { format!("{}repo={}", if what.contains('?') { '&' } else { '?' }, encode(&self.repo)) };
        format!("/api/projects/{}/git/{what}{repo}", self.project)
    }

    fn repos(&self, cx: &App) -> Option<Vec<Value>> {
        if let Some(path) = &self.pinned {
            return Some(vec![json!({"path": path, "name": if path.is_empty() { "Project" } else { name(path) }, "branch": null, "worktree": false})]);
        }
        fetch(&format!("/api/projects/{}/git/repos", self.project), cx).map(|v| v.as_array().cloned().unwrap_or_default())
    }

    /// What the repository is called, where there is more than one to tell apart.
    pub(super) fn repo_name(&self, cx: &App) -> Option<String> {
        let repos = self.repos(cx).filter(|r| r.len() > 1)?;
        repos.iter().find(|r| r["path"] == *self.repo).map(working::repo_label)
    }

    fn status(&self, cx: &App) -> Option<Rc<Value>> {
        fetch(&self.route("status", cx), cx)
    }

    pub(super) fn counts(&self, cx: &App) -> Counts {
        self.status(cx).map(|s| working::counts(&s)).unwrap_or_default()
    }

    // ---- what it writes ----

    pub(super) fn doing(&self, what: &str) -> bool {
        self.doing.is_some_and(|(d, done)| d == what && !done)
    }

    pub(super) fn trouble(&self) -> Option<String> {
        self.error.clone()
    }

    /// Say why something did not work; nothing takes it back.
    pub(super) fn fail(&mut self, words: String, cx: &mut Context<Self>) {
        self.error = Some(words).filter(|w| !w.is_empty());
        cx.notify();
    }

    pub(super) fn say(&mut self, words: String, cx: &mut Context<Self>) {
        self.notice = Some(words);
        cx.notify();
    }

    pub(super) fn write(&mut self, action: &'static str, body: Value, cx: &mut Context<Self>) {
        self.write_then(action, body, cx, |_, _, _, _| {});
    }

    /// `done` is told what git said, or nothing when it refused.
    pub(super) fn write_then(&mut self, action: &'static str, mut body: Value, cx: &mut Context<Self>, done: impl FnOnce(&mut Self, Option<&Value>, &mut Window, &mut Context<Self>) + 'static) {
        if self.busy {
            return;
        }
        (self.busy, self.error, self.notice) = (true, None, None);
        self.doing = Some((if action == "commit-plan" { "commit" } else { action }, false));
        if !self.repo.is_empty() {
            body["repo"] = json!(self.repo);
        }
        let base = format!("/api/projects/{}/git", self.project);
        let status = self.route("status", cx);
        let call = store(cx).update(cx, |s, cx| s.call("POST", &format!("{base}/{action}"), Some(body), cx));
        let window = self.window;
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = cx.update_window(window, |_, window, cx| {
                let _ = this.update(cx, |this, cx| this.answered(action, result, &base, &status, done, window, cx));
            });
        })
        .detach();
        cx.notify();
    }

    #[allow(clippy::too_many_arguments)]
    fn answered(&mut self, action: &'static str, result: Result<Value, crate::net::ApiError>, base: &str, status: &str, done: impl FnOnce(&mut Self, Option<&Value>, &mut Window, &mut Context<Self>), window: &mut Window, cx: &mut Context<Self>) {
        self.busy = false;
        let shared = store(cx);
        let answer = match result {
            Ok(answer) => answer,
            Err(error) => {
                (self.error, self.doing) = (Some(parts::why(&error)), None);
                shared.update(cx, |s, cx| s.invalidate(&[status], cx));
                done(self, None, window, cx);
                return cx.notify();
            }
        };
        let now = if answer["status"].is_object() { answer["status"].clone() } else { answer.clone() };
        shared.update(cx, |s, cx| {
            s.foresee(status, |v| *v = now, cx);
            let mut stale = vec![format!("{base}/diff")];
            // These move HEAD or a ref, which is what the history and the places draw.
            if !matches!(action, "stage" | "unstage" | "discard" | "apply") {
                stale.extend(["log", "branches", "refs", "stashes", "repos"].map(|r| format!("{base}/{r}")));
            }
            s.invalidate(&stale.iter().map(String::as_str).collect::<Vec<_>>(), cx);
        });
        let said = answer["output"].as_str().and_then(|o| o.lines().map(str::trim).find(|l| !l.is_empty())).map(String::from);
        self.notice = match action {
            "commit" => said.or(Some("Commit created.".into())),
            "pull" => said.or(Some("Pull complete.".into())),
            "push" => said.or(Some("Push complete.".into())),
            "fetch" => said.or(Some("Fetched.".into())),
            "stash" => Some(if answer["created"] == true { "Working tree stashed." } else { "Nothing to stash." }.into()),
            "undo" => {
                let message = answer["output"].as_str().unwrap_or_default().trim().to_string();
                if !message.is_empty() {
                    self.words.fill(&message, window, cx);
                }
                Some(format!("Undid \u{201c}{}\u{201d} \u{2014} its changes are staged.", message.lines().next().unwrap_or_default()))
            }
            _ => None,
        };
        // The key wears a tick for a moment, so that a press that changed nothing on screen is seen
        // to have worked.
        self.doing = self.doing.map(|(d, _)| (d, true));
        self.settling = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(1500)).await;
            let _ = this.update(cx, |this, cx| {
                if this.doing.is_some_and(|d| d.1) {
                    this.doing = None;
                    cx.notify();
                }
            });
        }));
        done(self, Some(&answer), window, cx);
        cx.notify();
    }

    fn discard(&mut self, paths: Vec<String>, what: String, window: &mut Window, cx: &mut Context<Self>) {
        let this = cx.entity().downgrade();
        confirm(format!("Discard changes in {what}?"), "The working-tree changes are thrown away. Untracked files are left alone. This cannot be undone.", "Discard", true, window, cx, move |_, cx| {
            let _ = this.update(cx, |this, cx| {
                this.write_then("discard", json!({"paths": paths}), cx, |this, done, _, _| {
                    if done.is_some() {
                        this.picks.clear();
                    }
                })
            });
        });
    }

    fn undo(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(status) = self.status(cx) else { return };
        let upstream = status["upstream"].as_str().filter(|_| number(&status, "ahead") == 0);
        let detail = upstream.map_or("The commit is taken back, its changes stay staged, and its message goes back in the box.".to_string(), |u| format!("It is already on {u}, so pushing afterwards rewrites the remote's history. Its changes stay staged."));
        let this = cx.entity().downgrade();
        confirm("Undo the last commit?", detail, "Undo commit", upstream.is_some(), window, cx, move |_, cx| {
            let _ = this.update(cx, |this, cx| this.write("undo", json!({}), cx));
        });
    }

    pub(super) fn stash_typed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let message = self.stash_input.read(cx).value().trim().to_string();
        self.stash_input.update(cx, |i, cx| i.set_value("", window, cx));
        self.write("stash", json!({"message": message}), cx);
    }

    /// Find a ref in the history.
    pub(super) fn find(&mut self, place: &str, cx: &mut Context<Self>) {
        let (log, ..) = self.log(cx);
        let hash = log.iter().find(|x| x["refs"].as_array().is_some_and(|r| r.iter().any(|r| r == place))).and_then(|x| x["hash"].as_str()).map(String::from);
        if let Some(hash) = hash {
            self.reveal = Some(hash.clone());
            self.choose(Some(hash), cx);
        }
    }

    /// The whole file against its other side, in place of the panes.
    pub(super) fn full_diff(&mut self, cx: &mut Context<Self>) {
        let pair = if let (Some(hash), Some(file)) = (&self.selected, &self.commit_file) {
            let (log, ..) = self.log(cx);
            let parent = log.iter().find(|x| x["hash"] == **hash).and_then(|x| x["parents"][0].as_str()).unwrap_or_default().to_string();
            Pair {
                path: join(&self.repo, &file.path),
                left: Side::Rev(if file.status == "A" { String::new() } else { parent }),
                right: Side::Rev(if file.status == "D" { String::new() } else { hash.clone() }),
                repo: None,
            }
        } else {
            let Some((group, file)) = self.active(&self.status(cx).map(|s| working::groups(&s)).unwrap_or_default()) else { return };
            let (left, right) = if file.untracked || group == Group::Merge || (group == Group::Changes && file.mark == "A") {
                (Side::Head, Side::Disk)
            } else if group == Group::Staged {
                (Side::Head, Side::Index)
            } else {
                (Side::Index, Side::Disk)
            };
            Pair { path: join(&self.repo, &file.path), left, right, repo: Some(self.repo.clone()) }
        };
        let project = self.project.clone();
        self.full = Some(cx.new(|cx| Compare::new(project, pair, cx)));
        cx.notify();
    }

    // ---- the files pane ----

    /// The file whose diff is on show: the one picked, else the same path in its other state, else
    /// the first.
    fn active(&self, groups: &[(Group, Vec<File>)]) -> Option<(Group, File)> {
        let flat = || groups.iter().flat_map(|(g, files)| files.iter().map(move |f| (*g, f)));
        let open = self.open.as_ref();
        flat()
            .find(|(g, f)| open.is_some_and(|(p, staged)| *p == f.path && *staged == (*g == Group::Staged)))
            .or_else(|| flat().find(|(_, f)| open.is_some_and(|(p, _)| *p == f.path)))
            .or_else(|| flat().next())
            .map(|(g, f)| (g, f.clone()))
    }

    fn pick(&mut self, group: Group, index: usize, files: &[File], range: bool, cx: &mut Context<Self>) {
        let from = self.anchor.filter(|(g, _)| range && *g == group).map_or(index, |(_, n)| n);
        let on = files.get(index).is_some_and(|f| !self.picks.contains(&(group, f.path.clone())));
        for file in files.iter().take(from.max(index) + 1).skip(from.min(index)) {
            let at = (group, file.path.clone());
            if on { self.picks.insert(at) } else { self.picks.remove(&at) };
        }
        self.anchor = Some((group, index));
        cx.notify();
    }

    fn bulk(&mut self, verb: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        let groups = self.status(cx).map(|s| working::groups(&s)).unwrap_or_default();
        let paths: Vec<String> = groups
            .iter()
            .flat_map(|(g, files)| files.iter().map(move |f| (*g, f)))
            .filter(|(g, f)| self.picks.contains(&(*g, f.path.clone())))
            .filter(|(g, f)| match verb {
                "unstage" => *g == Group::Staged,
                "stage" => *g != Group::Staged,
                _ => *g == Group::Changes && !f.untracked,
            })
            .map(|(_, f)| f.path.clone())
            .collect();
        if verb == "discard" {
            let what = format!("{} files", paths.len());
            return self.discard(paths, what, window, cx);
        }
        self.write_then(verb, json!({"paths": paths}), cx, |this, done, _, _| {
            if done.is_some() {
                this.picks.clear();
            }
        });
    }

    fn word(id: impl Into<ElementId>, label: &'static str) -> Button {
        button(id, label).look(Look::Ghost).dim(Dim::Xs).h(px(20.)).px(px(6.))
    }

    fn group_line(&self, group: Group, files: &Rc<Vec<File>>, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let on = files.iter().filter(|f| self.picks.contains(&(group, f.path.clone()))).count();
        let shut = self.shut.contains(&group);
        let paths: Vec<String> = files.iter().map(|f| f.path.clone()).collect();
        let tracked: Vec<String> = files.iter().filter(|f| !f.untracked).map(|f| f.path.clone()).collect();
        let (added, removed) = working::lines(files);
        let all = files.clone();
        let state = if on == 0 { Some(false) } else if on == files.len() { Some(true) } else { None };
        row()
            .id(group.title())
            .h_full()
            .w_full()
            .gap(px(8.))
            .pl(px(10.))
            .pr(px(4.))
            .bg(c.muted)
            .cursor_pointer()
            .text_size(px(12.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(c.muted_fg)
            .child(tick("tick-group", state, format!("Select all in {}", group.title()), c).on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                for f in all.iter() {
                    let at = (group, f.path.clone());
                    if state == Some(true) { this.picks.remove(&at) } else { this.picks.insert(at) };
                }
                cx.notify();
            })))
            .child(icon(if shut { i!("chevron-right") } else { i!("chevron-down") }, 15., c.muted_fg))
            .child(div().min_w_0().truncate().child(group.title()))
            .child(div().flex_shrink_0().font_family(MONO).child(format!("({})", files.len())))
            .children(counts(Some(added), Some(removed), c))
            .child(div().flex_1())
            .when(group == Group::Changes && !tracked.is_empty(), |d| {
                d.child(Self::word("discard-all", "Discard All").disabled(self.busy).on_click(cx.listener(move |this, _, window, cx| {
                    let what = format!("all {} files", tracked.len());
                    this.discard(tracked.clone(), what, window, cx)
                })))
            })
            .child(
                Self::word("move-all", match group {
                    Group::Staged => "Unstage All",
                    Group::Merge => "Mark Resolved",
                    Group::Changes => "Stage All",
                })
                .disabled(self.busy)
                .on_click(cx.listener(move |this, _, _, cx| this.write(if group == Group::Staged { "unstage" } else { "stage" }, json!({"paths": paths}), cx))),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                if !this.shut.remove(&group) {
                    this.shut.insert(group);
                }
                cx.notify();
            }))
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn file_line(&self, group: Group, n: usize, file: &File, files: Rc<Vec<File>>, active: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let on = self.picks.contains(&(group, file.path.clone()));
        let shy = if on || !self.picks.is_empty() { 1. } else { resting() };
        let (tone, gone, short) = (mark_tone(file.mark, c), file.mark == "D", name(&file.path).to_string());
        let beside = file.from.as_ref().cloned().unwrap_or_else(|| folder(&file.path).to_string());
        let staged = group == Group::Staged;
        let move_verb = if staged { "unstage" } else { "stage" };
        let move_words = match group {
            Group::Staged => format!("Unstage {short}"),
            Group::Merge => format!("Mark {short} resolved"),
            Group::Changes => format!("Stage {short}"),
        };
        let can_discard = group == Group::Changes && !file.untracked;
        let (open, stage, drop) = (file.path.clone(), file.path.clone(), file.path.clone());
        let what = short.clone();
        let (this, own, busy) = (cx.entity().downgrade(), file.path.clone(), self.busy);
        let project_path = join(&self.repo, &file.path);
        row()
            .id(SharedString::from(format!("{}-{}", group.title(), file.path)))
            .group("scm-file")
            .h_full()
            .w_full()
            .gap(px(8.))
            .pl(px(8.))
            .pr(px(4.))
            .border_l_2()
            .border_color(if active { c.primary } else { transparent_black() })
            .when(group == Group::Merge, |d| d.bg(c.destructive.opacity(0.1)))
            .when(active, |d| d.bg(c.accent))
            .when(on, |d| d.bg(c.tint.opacity(0.1)))
            .cursor_pointer()
            .hover(|s| s.bg(c.hover))
            .child(div().opacity(shy).group_hover("scm-file", |s| s.opacity(1.)).child(tick("tick", Some(on), format!("Select {short}"), c).on_click(cx.listener(move |this, e: &ClickEvent, _, cx| {
                cx.stop_propagation();
                this.pick(group, n, &files, e.modifiers().shift, cx)
            }))))
            .child(row().flex_shrink_0().justify_center().size(px(16.)).rounded(px(5.)).bg(tone.opacity(0.1)).font_family(MONO).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(file.mark))
            .child(div().flex_shrink_0().max_w(relative(0.7)).truncate().text_size(px(14.)).when(gone, |d| d.line_through().opacity(0.7)).child(short.clone()))
            .child(row().flex_1().min_w_0().gap(px(4.)).text_size(px(12.)).text_color(c.muted_fg).when(file.from.is_some(), |d| d.child(icon(i!("arrow-left"), 12., c.muted_fg))).child(div().min_w_0().truncate().child(beside)))
            .children(counts(file.added, file.removed, c))
            .child(
                row()
                    .flex_shrink_0()
                    .opacity(resting())
                    .group_hover("scm-file", |s| s.opacity(1.))
                    .when(can_discard, |d| d.child(key("discard", i!("undo-2"), format!("Discard {short}")).dim(Dim::Xs).size(px(22.)).disabled(self.busy).on_click(cx.listener(move |this, _, window, cx| this.discard(vec![drop.clone()], what.clone(), window, cx)))))
                    .child(key("move", if staged { i!("minus") } else { i!("plus") }, move_words.clone()).dim(Dim::Xs).size(px(22.)).disabled(self.busy).on_click(cx.listener(move |this, _, _, cx| this.write(move_verb, json!({"paths": [stage]}), cx)))),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open = Some((open.clone(), staged));
                cx.notify();
            }))
            .context(move |menu, _, _| {
                let act = |label: &'static str, glyph: Glyph, f: fn(&mut Self, String, bool, &mut Window, &mut Context<Self>)| {
                    let (this, own) = (this.clone(), own.clone());
                    Item::new(label).glyph(glyph).disabled(busy).on_click(move |_, window, cx| {
                        let _ = this.update(cx, |this, cx| f(this, own.clone(), staged, window, cx));
                    })
                };
                let path = project_path.clone();
                let menu = menu
                    .width(220.)
                    .item(act("Full diff", i!("external-link"), |t, p, staged, _, cx| {
                        t.open = Some((p, staged));
                        t.full_diff(cx)
                    }))
                    .item(Item::new("Copy path").glyph(i!("copy")).on_click(move |_, _, cx| parts::copy(path.clone(), "Copied the path", cx)))
                    .separator()
                    .item(act(match group {
                        Group::Staged => "Unstage",
                        Group::Merge => "Mark resolved",
                        Group::Changes => "Stage",
                    }, if staged { i!("minus") } else { i!("plus") }, |t, p, staged, _, cx| t.write(if staged { "unstage" } else { "stage" }, json!({"paths": [p]}), cx)));
                if can_discard {
                    menu.item(act("Discard\u{2026}", i!("undo-2"), |t, p, _, window, cx| {
                        let what = name(&p).to_string();
                        t.discard(vec![p], what, window, cx)
                    }).danger())
                } else {
                    menu
                }
            })
            .into_any_element()
    }

    fn files_pane(&mut self, status: &Value, groups: &[(Group, Vec<File>)], c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let mut lines = Vec::new();
        for (group, files) in groups {
            let files = Rc::new(files.clone());
            lines.push(Line::Group(*group, files.clone()));
            if !self.shut.contains(group) {
                lines.extend(files.iter().enumerate().map(|(n, f)| Line::File(*group, n, f.clone())));
            }
        }
        let held: std::collections::HashMap<Group, Rc<Vec<File>>> = lines.iter().filter_map(|l| if let Line::Group(g, f) = l { Some((*g, f.clone())) } else { None }).collect();
        let live: BTreeSet<(Group, String)> = groups.iter().flat_map(|(g, files)| files.iter().map(|f| (*g, f.path.clone()))).collect();
        // A tick on a row that moved or went is not acted on.
        self.picks.retain(|p| live.contains(p));
        let picked = |test: &dyn Fn(Group, &str) -> bool| self.picks.iter().any(|(g, p)| test(*g, p));
        let untracked: BTreeSet<&str> = groups.iter().flat_map(|(_, f)| f).filter(|f| f.untracked).map(|f| f.path.as_str()).collect();
        let (some_stage, some_unstage) = (picked(&|g, _| g != Group::Staged), picked(&|g, _| g == Group::Staged));
        let (some_discard, all_merge) = (picked(&|g, p| g == Group::Changes && !untracked.contains(p)), !picked(&|g, _| g != Group::Merge));
        let count = self.picks.len();
        let active = self.active(groups);
        let high = if ui::narrow() { 44. } else { 24. };
        let total = lines.len();
        let body = if groups.is_empty() {
            div().p(px(12.)).child(nothing(Some(i!("file")), "Working tree is clean. Changes will appear here as the project moves.", c)).into_any_element()
        } else {
            uniform_list("scm-files", total, cx.processor(move |this, range: std::ops::Range<usize>, _, cx| {
                let c = colors(cx);
                range
                    .filter_map(|n| lines.get(n))
                    .map(|line| {
                        div().w_full().h(px(high)).child(match line {
                            Line::Group(group, files) => this.group_line(*group, files, &c, cx),
                            Line::File(group, n, file) => {
                                let on = active.as_ref().is_some_and(|(g, f)| g == group && f.path == file.path);
                                this.file_line(*group, *n, file, held.get(group).cloned().unwrap_or_default(), on, &c, cx)
                            }
                        })
                    })
                    .collect::<Vec<_>>()
            }))
            .size_full()
            .into_any_element()
        };
        let counts = working::counts(status);
        let remote = status["unborn"] != true;
        col()
            .size_full()
            .min_h_0()
            .child(div().flex_1().min_h_0().w_full().child(body))
            .when(count > 0, |d| {
                d.child(
                    row()
                        .flex_shrink_0()
                        .flex_wrap()
                        .gap(px(4.))
                        .px(px(8.))
                        .py(px(4.))
                        .border_t_1()
                        .border_color(c.border)
                        .bg(c.accent)
                        .text_size(px(12.))
                        .child(div().flex_1().font_weight(FontWeight::MEDIUM).child(format!("{count} selected")))
                        .when(some_stage, |d| d.child(Self::word("bulk-stage", if all_merge { "Mark Resolved" } else { "Stage" }).disabled(self.busy).on_click(cx.listener(|this, _, window, cx| this.bulk("stage", window, cx)))))
                        .when(some_unstage, |d| d.child(Self::word("bulk-unstage", "Unstage").disabled(self.busy).on_click(cx.listener(|this, _, window, cx| this.bulk("unstage", window, cx)))))
                        .when(some_discard, |d| d.child(Self::word("bulk-discard", "Discard").disabled(self.busy).on_click(cx.listener(|this, _, window, cx| this.bulk("discard", window, cx)))))
                        .child(key("clear-picks", i!("x"), "Clear selection").dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                            this.picks.clear();
                            cx.notify();
                        }))),
                )
            })
            .child(self.commit_box(&counts, remote, c, cx))
            .into_any_element()
    }

    /// Which diff goes with what is chosen.
    fn shown(&self, groups: &[(Group, Vec<File>)], cx: &App) -> Option<Shown> {
        let at = |path: &str, from: &Option<String>, rest: String| self.route(&format!("diff?path={}{}{rest}", encode(path), from.as_ref().map_or(String::new(), |f| format!("&from={}", encode(f)))), cx);
        if let Some(hash) = &self.selected {
            let file = self.commit_file.as_ref()?;
            return Some(Shown { route: at(&file.path, &file.from, format!("&rev={hash}")), path: file.path.clone(), from: file.from.clone(), acts: false, staged: false, untracked: false });
        }
        let (group, file) = self.active(groups)?;
        let staged = group == Group::Staged;
        let rest = format!("&comparison={}{}", if staged { "staged" } else { "worktree" }, if file.untracked { "&untracked=1" } else { "" });
        Some(Shown { route: at(&file.path, &file.from, rest), path: file.path, from: file.from, acts: group != Group::Merge, staged, untracked: file.untracked })
    }

    // ---- the panes ----

    fn keep_layout(&mut self, edit: impl FnOnce(&mut Layout), cx: &mut Context<Self>) {
        edit(&mut self.layout);
        save_json(LAYOUT, &self.layout);
        cx.notify();
    }

    fn has(&self, pane: Pane) -> bool {
        if self.narrow { self.stack.contains(&pane) } else { self.layout.holds(pane) }
    }

    fn turn(&mut self, pane: Pane, cx: &mut Context<Self>) {
        if !self.narrow {
            return self.keep_layout(|l| l.toggle(pane), cx);
        }
        if let Some(at) = self.stack.iter().position(|p| *p == pane) {
            self.stack.remove(at);
            if self.stack_front == pane {
                self.stack_front = self.stack.get(at).or(self.stack.last()).copied().unwrap_or(Pane::Files);
            }
        } else {
            self.stack.push(pane);
            self.stack_front = pane;
        }
        cx.notify();
    }

    fn reset(&mut self, cx: &mut Context<Self>) {
        (self.stack, self.stack_front) = (vec![Pane::Files, Pane::Locations, Pane::History, Pane::Diff], Pane::Files);
        if self.narrow { cx.notify() } else { self.keep_layout(|l| *l = Layout::default(), cx) }
    }

    fn panes_menu(this: &WeakEntity<Self>, mut menu: Menu, cx: &App) -> Menu {
        for pane in ALL {
            let own = this.clone();
            let on = this.read_with(cx, |t, _| t.has(pane)).unwrap_or(false);
            menu = menu.item(Item::new(pane.title()).glyph(pane.glyph()).checked(on).on_click(move |_, _, cx| {
                let _ = own.update(cx, |this, cx| this.turn(pane, cx));
            }));
        }
        let own = this.clone();
        menu.separator().item(Item::new("Reset layout").glyph(i!("undo-2")).on_click(move |_, _, cx| {
            let _ = own.update(cx, |this, cx| this.reset(cx));
        }))
    }

    fn body(&mut self, pane: Pane, status: &Value, groups: &[(Group, Vec<File>)], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        match pane {
            Pane::Locations => self.locations_pane(groups.iter().any(|g| !g.1.is_empty()), c, window, cx),
            Pane::History => self.history_pane(working::counts(status).total, self.branch.clone(), c, cx),
            Pane::Files => match self.selected.clone() {
                Some(hash) => self.commit_pane(&hash, c, cx),
                None => self.files_pane(status, groups, c, cx),
            },
            Pane::Diff => {
                let shown = self.shown(groups, cx);
                self.diff_pane(shown, c, cx)
            }
        }
    }

    fn card_tab(&self, pane: Pane, on: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        row()
            .id(pane.title())
            .group("pane-tab")
            .role(Role::Tab)
            .aria_label(pane.title())
            .aria_selected(on)
            .flex_shrink_0()
            .h(px(28.))
            .gap(px(6.))
            .pl(px(9.))
            .pr(px(4.))
            .rounded(px(9.))
            .border_1()
            .border_color(if on { c.foreground.opacity(0.1) } else { transparent_black() })
            .cursor_pointer()
            .text_size(px(13.))
            .font_weight(FontWeight::MEDIUM)
            .map(|d| if on { d.bg(crate::theme::mix(c.card, 93., c.foreground)) } else { d.text_color(c.muted_fg).hover(|s| s.bg(c.foreground.opacity(0.05)).text_color(c.foreground)) })
            .child(pane.title())
            .child(
                row()
                    .id("hide")
                    .role(Role::Button)
                    .aria_label(format!("Hide {}", pane.title()))
                    .justify_center()
                    .size(px(20.))
                    .rounded(px(6.))
                    .hover(|s| s.bg(c.foreground.opacity(0.1)))
                    .when(!on, |d| d.opacity(0.).group_hover("pane-tab", |s| s.opacity(1.)))
                    .tooltip(ui::tip_of(format!("Hide {}", pane.title())))
                    .child(icon(i!("x"), 12., c.muted_fg))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.turn(pane, cx)
                    })),
            )
            .when(!self.narrow, |d| d.on_drag(Held(pane), |held, _, _, cx| cx.new(|_| held.clone())))
            .on_click(cx.listener(move |this, _, _, cx| {
                if this.narrow {
                    this.stack_front = pane;
                    cx.notify();
                } else {
                    this.keep_layout(|l| l.front(pane), cx)
                }
            }))
            .into_any_element()
    }

    /// A group of panes, as a card with its tabs in its head.
    #[allow(clippy::too_many_arguments)]
    fn card(&mut self, panes: &[Pane], front: usize, corner: bool, status: &Value, groups: &[(Group, Vec<File>)], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(&shown) = panes.get(front).or(panes.first()) else { return div().into_any_element() };
        let body = self.body(shown, status, groups, c, window, cx);
        let tabs: Vec<AnyElement> = panes.iter().map(|p| self.card_tab(*p, *p == shown, c, cx)).collect();
        let this = cx.entity().downgrade();
        let zones = cx.has_active_drag().then(|| {
            [Zone::Into, Zone::Left, Zone::Right, Zone::Above, Zone::Below].map(|zone| {
                let d = div().id(("drop", zone as usize)).absolute();
                let (far, near) = (relative(0.), relative(0.25));
                match zone {
                    Zone::Into => d.left(near).right(near).top(near).bottom(near),
                    Zone::Left => d.left(far).top(far).bottom(far).w(near),
                    Zone::Right => d.right(far).top(far).bottom(far).w(near),
                    Zone::Above => d.left(near).right(near).top(far).h(near),
                    Zone::Below => d.left(near).right(near).bottom(far).h(near),
                }
                .drag_over::<Held>(move |s, _, _, cx| s.bg(colors(cx).tint.opacity(0.14)).rounded(px(12.)))
                .on_drop(cx.listener(move |this, held: &Held, _, cx| this.keep_layout(|l| l.shift(held.0, shown, zone), cx)))
            })
        });
        div()
            .size_full()
            .p(px(4.))
            .child(
                col()
                    .relative()
                    .size_full()
                    .overflow_hidden()
                    .rounded(px(14.))
                    .bg(c.card)
                    .shadow(ui::shadow_card(c))
                    .child(
                        row()
                            .flex_shrink_0()
                            .h(px(40.))
                            .w_full()
                            .px(px(8.))
                            .gap(px(4.))
                            .border_b_1()
                            .border_color(c.border.opacity(0.7))
                            .child(row().id("pane-tabs").role(Role::TabList).flex_1().min_w_0().gap(px(4.)).overflow_x_scroll().children(tabs))
                            .when(corner, |d| d.child(key("panes", i!("layout-panel-left"), "Show or hide panes").dim(Dim::Xs).menu_from(From::TopRight, move |menu, _, cx| Self::panes_menu(&this, menu.width(200.), cx)))),
                    )
                    .child(div().flex_1().min_h_0().w_full().child(body))
                    .children(zones.into_iter().flatten()),
            )
            .into_any_element()
    }

    fn seam(at: Seam, across: bool, c: &Colors) -> AnyElement {
        let id: SharedString = format!("seam-{:?}", at.0).into();
        let group = id.clone();
        div()
            .id(id)
            .group(group.clone())
            .absolute()
            .map(|d| if across { d.top_0().bottom_0().right(px(-4.)).w(px(8.)).cursor_col_resize() } else { d.left_0().right_0().bottom(px(-4.)).h(px(8.)).cursor_row_resize() })
            .child(div().absolute().bg(c.tint).opacity(0.).group_hover(group, |s| s.opacity(0.6)).map(|d| if across { d.top_0().bottom_0().left(px(3.)).w(px(2.)) } else { d.left_0().right_0().top(px(3.)).h(px(2.)) }))
            .on_drag(at, |at, _, _, cx| cx.new(|_| at.clone()))
            .into_any_element()
    }

    /// `corner` says that this part meets the grid's top right, where the panes' own key is.
    #[allow(clippy::too_many_arguments)]
    fn grid(&mut self, node: &Node, way: Vec<bool>, corner: bool, status: &Value, groups: &[(Group, Vec<File>)], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (row, ratio, a, b) = match node {
            Node::Group { panes, front } => return self.card(panes, *front, corner, status, groups, c, window, cx),
            Node::Split { row, ratio, a, b } => (*row, *ratio, a, b),
        };
        let step = |second: bool| way.iter().copied().chain([second]).collect::<Vec<_>>();
        let first = self.grid(a, step(false), corner && !row, status, groups, c, window, cx);
        let second = self.grid(b, step(true), corner && row, status, groups, c, window, cx);
        // Nobody has moved the line yet: a column is as wide, and the history as tall, as it was drawn.
        let holds = |node: &Node, pane: Pane| matches!(node, Node::Group { panes, .. } if panes.contains(&pane));
        let (fixed_first, fixed) = if row { (!holds(a, Pane::Diff), 300.) } else { (holds(a, Pane::History), 220.) };
        let size = |d: Div, first: bool| match ratio {
            Some(r) => {
                let part = relative(if first { r } else { 1. - r });
                if row { d.w(part).h_full() } else { d.h(part).w_full() }
            }
            None if first == fixed_first => if row { d.w(px(fixed)).max_w(relative(0.6)).h_full() } else { d.h(px(fixed)).max_h(relative(0.6)).w_full() }.flex_shrink_0(),
            None => if row { d.flex_1().h_full() } else { d.flex_1().w_full() },
        };
        let own = way.clone();
        div()
            .size_full()
            .flex()
            .map(|d| if row { d.flex_row() } else { d.flex_col() })
            .on_drag_move(cx.listener(move |this, e: &DragMoveEvent<Seam>, _, cx| {
                if e.drag(cx).0.as_ref() != Some(&own) {
                    return;
                }
                let (at, b) = (e.event.position, e.bounds);
                let ratio = if row { (at.x - b.left()) / b.size.width } else { (at.y - b.top()) / b.size.height };
                this.keep_layout(|l| l.set_ratio(&own, ratio), cx)
            }))
            .child(size(div().relative().min_w_0().min_h_0(), true).child(first).child(Self::seam(Seam(Some(way)), row, c)))
            .child(size(div().relative().min_w_0().min_h_0(), false).child(second))
            .into_any_element()
    }

    /// The places' column: a strip that folds it, and what it holds.
    fn rail(&mut self, status: &Value, groups: &[(Group, Vec<File>)], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        const STRIP: f32 = 40.;
        let shut = self.layout.rail_shut;
        let width = self.layout.rail_width.clamp(*RAIL.start(), *RAIL.end());
        let open = crate::motion::follow(("rail", cx.entity_id()), if shut { 0. } else { 1. }, crate::motion::Feel(0.28, 1.), window, cx).clamp(0., 1.);
        let body = (open > 0.01).then(|| self.body(Pane::Locations, status, groups, c, window, cx));
        let ink = if shut { c.muted_fg } else { c.foreground };
        div()
            .relative()
            .flex()
            .flex_shrink_0()
            .h_full()
            .w(px(STRIP + (width - STRIP) * open))
            .child(
                col()
                    .id("rail-tab")
                    .role(Role::Button)
                    .aria_label("Locations")
                    .aria_expanded(!shut)
                    .items_center()
                    .flex_shrink_0()
                    .w(px(STRIP))
                    .h_full()
                    .pt(px(10.))
                    .gap(px(8.))
                    .border_r_1()
                    .border_color(c.border)
                    .cursor_pointer()
                    .tooltip(ui::tip_of(if shut { "Show Locations" } else { "Collapse Locations" }))
                    .child(icon(if shut { i!("panel-left-open") } else { i!("panel-left-close") }, 14., ink))
                    // Words do not turn here, so this one is a drawing of itself.
                    .child(svg().path(i!("word-locations")).w(px(12.5)).h(px(12.5 * 4.393)).text_color(ink))
                    .on_click(cx.listener(|this, _, _, cx| this.keep_layout(|l| l.rail_shut = !l.rail_shut, cx))),
            )
            .children(body.map(|b| div().flex_1().min_w_0().h_full().overflow_hidden().border_r_1().border_color(c.border).child(div().w(px(width - STRIP)).h_full().child(b))))
            .when(!shut, |d| d.child(Self::seam(Seam(None), true, c)))
            .into_any_element()
    }

    // ---- the head ----

    fn suggest(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((profile, _)) = self.helper(cx) else { return };
        let mut body = json!({"profileId": profile, "kind": "branch"});
        if !self.repo.is_empty() {
            body["repo"] = json!(self.repo);
        }
        let call = store(cx).update(cx, |s, cx| s.call("POST", &format!("/api/projects/{}/git/draft-message", self.project), Some(body), cx));
        self.naming_error = None;
        self.naming = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = call.await;
            let _ = this.update_in(cx, |this, window, cx| {
                match answer {
                    // It fills the box; making the branch is still a press of its own.
                    Ok(answer) => type_in(answer["message"].as_str().unwrap_or_default().trim().into(), window, cx),
                    Err(error) => this.naming_error = Some(parts::why(&error)),
                }
                cx.refresh_windows();
                this.naming = None;
            });
        }));
        cx.refresh_windows();
    }

    fn branch_menu(this: &WeakEntity<Self>, menu: Menu, unborn: bool) -> Menu {
        let (opened, closed, own) = (this.clone(), this.clone(), this.clone());
        let turn = |this: WeakEntity<Self>, on: bool| {
            move |_: &mut Window, cx: &mut App| {
                let _ = this.update(cx, |this, _| {
                    this.picking = on;
                    // The answer had one place to land.
                    (this.naming, this.naming_error) = (None, None);
                });
            }
        };
        menu.width(272.).search(if unborn { "Search branch name\u{2026}" } else { "Search branches\u{2026}" }).on_open(turn(opened, true)).on_close(turn(closed, false)).answers(move |mut menu, typed, _, cx| {
            let Ok((route, current, project, repo, naming, error, helper)) = own.read_with(cx, |t, cx| (t.route("branches", cx), t.branch.clone(), t.project.clone(), t.repo.clone(), t.naming.is_some(), t.naming_error.clone(), t.helper(cx).is_some())) else { return menu };
            let pinned = super::state::pins(&project, &repo, cx);
            let answer = fetch(&route, cx);
            let (locals, remotes, make) = offered(answer.as_deref().unwrap_or(&Value::Null), current.as_deref(), &pinned, typed);
            let (locals, remotes) = if unborn { (Vec::new(), Vec::new()) } else { (locals, remotes) };
            let hidden = locals.len().saturating_sub(BRANCHES) + remotes.len().saturating_sub(BRANCHES);
            let go = |label: SharedString, glyph: Glyph, branch: String, extra: Option<&'static str>, stay: bool| {
                let own = own.clone();
                Item::new(label).glyph(glyph).on_click(move |_, _, cx| {
                    let mut body = json!({"branch": branch});
                    if let Some(extra) = extra {
                        body[extra] = json!(true);
                    }
                    if !stay {
                        let _ = own.update(cx, |this, cx| this.write("checkout", body, cx));
                    }
                })
            };
            if answer.is_none() {
                menu = menu.item(Item::new("Branches").waiting());
            }
            if !locals.is_empty() {
                menu = menu.section("Branches");
            }
            let nobody = locals.is_empty() && remotes.is_empty() && !make && answer.is_some();
            for b in locals.into_iter().take(BRANCHES) {
                let on = current.as_ref() == Some(&b);
                menu = menu.item(go(b.clone().into(), if on { i!("check") } else { i!("git-branch") }, b, None, on));
            }
            if !remotes.is_empty() {
                menu = menu.section("Remote \u{2014} checked out as a tracking branch");
            }
            for b in remotes.into_iter().take(BRANCHES) {
                menu = menu.item(go(b.clone().into(), i!("cloud-download"), b, Some("track"), false));
            }
            if hidden > 0 {
                menu = menu.item(Item::new(format!("{hidden} more \u{2014} type to narrow")).disabled(true));
            }
            if make {
                menu = menu.section("").item(go(format!("Create {typed}").into(), i!("plus"), typed.into(), Some("create"), false));
            }
            if nobody {
                menu = menu.item(Item::new(if unborn { "No commits yet \u{2014} type a name to start a branch." } else { "No branches." }).disabled(true));
            }
            if helper {
                let own = own.clone();
                menu = menu.section("").item(Item::new(if naming { "Reading the changes\u{2026}" } else { "Name it from the changes" }).glyph(i!("sparkles")).disabled(naming).stays().on_click(move |_, window, cx| {
                    let _ = own.update(cx, |this, cx| this.suggest(window, cx));
                }));
            }
            if let Some(error) = error {
                menu = menu.item(Item::new(error).wrapped().danger().disabled(true));
            }
            menu
        })
    }

    fn act_key(&self, what: &'static str, glyph: Glyph, label: Option<String>, tip: String, off: bool, c: &Colors, cx: &mut Context<Self>) -> Button {
        let done = self.doing == Some((what, true));
        let base = match label {
            Some(label) => button(what, label).glyph(if done { i!("check") } else { glyph }).look(Look::Outline).tip(tip),
            None => key(what, if done { i!("check") } else { glyph }, tip),
        };
        base.dim(Dim::Xs).when(done, |b| b.tint(c.success)).busy(self.doing(what)).disabled(self.busy || off).on_click(cx.listener(move |this, _, _, cx| this.write(what, json!({}), cx)))
    }

    fn head(&mut self, repos: &[Value], status: Option<&Value>, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let empty = Value::Null;
        let s = status.unwrap_or(&empty);
        let here = s["repository"] == true;
        let unborn = s["unborn"] == true;
        let repo = repos.iter().find(|r| r["path"] == *self.repo).unwrap_or(&empty).clone();
        let label = working::repo_label(&repo);
        let branch = s["branch"].as_str().or(repo["branch"].as_str()).map_or_else(|| if unborn { "no commits yet" } else { "detached" }.to_string(), String::from);
        let upstream = s["upstream"].as_str().map(String::from);
        let (ahead, behind) = (number(s, "ahead"), number(s, "behind"));
        let counts = working::counts(s);
        let wide = !self.narrow;
        let figure = |word: &str, n: i64| if n > 0 { format!("{word} {n}") } else { word.to_string() };
        let this = cx.entity().downgrade();
        let choice: AnyElement = if repos.len() > 1 {
            // The checkouts a project keeps come before the worktrees cut from them.
            let mut sorted = repos.to_vec();
            sorted.sort_by_key(|r| (r["worktree"] == true, r["path"].as_str().unwrap_or_default().to_string()));
            let (own, now) = (this.clone(), self.repo.clone());
            button("repo", label)
                .look(Look::Ghost)
                .dim(Dim::Xs)
                .trailing(i!("chevron-down"))
                .max_w(px(190.))
                .tip(repo["path"].as_str().filter(|p| !p.is_empty()).unwrap_or("the project directory").to_string())
                .menu(move |menu, _, _| {
                    sorted.iter().fold(menu.width(320.), |menu, r| {
                        let path = r["path"].as_str().unwrap_or_default().to_string();
                        let place = if path.is_empty() { ".".to_string() } else { path.clone() };
                        let own = own.clone();
                        menu.item(
                            Item::new(r["name"].as_str().unwrap_or("Project").to_string())
                                .known_as(path.clone())
                                .detail(r["branch"].as_str().map_or(place.clone(), |b| format!("{place} \u{b7} {b}")))
                                .glyph(if r["worktree"] == true { i!("git-fork") } else { i!("folder-closed") })
                                .mono()
                                .value(if r["worktree"] == true { "worktree" } else { "" })
                                .checked(path == now)
                                .on_click(move |_, window, cx| {
                                    let _ = own.update(cx, |this, cx| this.look_at(path.clone(), window, cx));
                                }),
                        )
                    })
                })
                .into_any_element()
        } else {
            row().min_w_0().max_w(px(176.)).gap(px(8.)).text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(div().truncate().child(label)).when(repo["worktree"] == true, |d| d.child(tag("worktree", c))).into_any_element()
        };
        let (menu_of, more) = (this.clone(), this.clone());
        let busy = self.busy;
        let standing = status.map(working::standing).unwrap_or_default();
        toolbar(c)
            .flex_wrap()
            .child(choice)
            .child(
                button("branch", branch)
                    .glyph(i!("git-branch"))
                    .look(Look::Outline)
                    .dim(Dim::Xs)
                    .font_family(MONO)
                    .text_size(px(13.5))
                    .max_w(px(260.))
                    .flex_shrink_1()
                    .when(!standing.is_empty(), |b| b.tip(standing))
                    .disabled(busy || !here)
                    .menu(move |menu, _, _| Self::branch_menu(&menu_of, menu, unborn)),
            )
            .when(upstream.is_some() && (ahead > 0 || behind > 0), |d| {
                let words = [(ahead, '\u{2191}'), (behind, '\u{2193}')].iter().filter(|(n, _)| *n > 0).map(|(n, a)| format!("{a}{n}")).collect::<Vec<_>>().join(" ");
                d.child(div().id("tracking").flex_shrink_0().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).tooltip(ui::tip_of(format!("{ahead} ahead of and {behind} behind {}", upstream.as_deref().unwrap_or_default()))).child(words))
            })
            .child(div().flex_1())
            .child(self.act_key("fetch", i!("cloud-download"), None, "Fetch all remotes (updates ahead/behind)".into(), !here, c, cx))
            .child(self.act_key("pull", i!("arrow-down-to-line"), wide.then(|| figure("Pull", behind)), upstream.as_ref().map_or("Pull".into(), |u| format!("Pull from {u} (fast-forward only)")), !here || unborn, c, cx))
            .child(self.act_key("push", i!("arrow-up-from-line"), wide.then(|| if upstream.is_some() { figure("Push", ahead) } else { "Publish".into() }), upstream.as_ref().map_or("Publish this branch to origin".into(), |u| format!("Push to {u}")), !here || unborn, c, cx))
            .child({
                let base = format!("/api/projects/{}/git/", self.project);
                key("refresh", i!("refresh-cw"), "Refresh repository status").dim(Dim::Xs).on_click(move |_, _, cx| {
                    let base = base.clone();
                    store(cx).update(cx, |s, cx| s.invalidate(&[&base], cx))
                })
            })
            .when(here, |d| {
                let (staged, total, paths) = (counts.staged, counts.total, counts.to_unstage);
                d.child(key("more", i!("ellipsis"), "More").dim(Dim::Xs).menu_from(From::TopRight, move |menu, _, cx| {
                    let act = |label: &'static str, glyph: Glyph, off: bool, f: Rc<dyn Fn(&mut Self, &mut Window, &mut Context<Self>)>| {
                        let own = more.clone();
                        Item::new(label).glyph(glyph).disabled(busy || off).on_click(move |_, window, cx| {
                            let _ = own.update(cx, |this, cx| f(this, window, cx));
                        })
                    };
                    let paths = paths.clone();
                    let menu = menu
                        .width(230.)
                        .item(act("Fetch all remotes", i!("cloud-download"), false, Rc::new(|t, _, cx| t.write("fetch", json!({}), cx))))
                        .item(act("Unstage everything", i!("minus"), staged == 0, Rc::new(move |t, _, cx| t.write("unstage", json!({"paths": paths}), cx))))
                        .item(act("Stash everything", i!("archive"), total == 0, Rc::new(|t, _, cx| t.write("stash", json!({"message": ""}), cx))))
                        .separator();
                    Self::panes_menu(&more, menu, cx).separator().item(act("Undo last commit", i!("undo-2"), unborn, Rc::new(|t, window, cx| t.undo(window, cx))))
                }))
            })
            .into_any_element()
    }

    /// Another repository of the project: nothing that was chosen in the last one means anything here.
    fn look_at(&mut self, repo: String, window: &mut Window, cx: &mut Context<Self>) {
        self.repo = repo;
        (self.selected, self.commit_file, self.open, self.full, self.log_pages) = (None, None, None, None, 1);
        self.picks.clear();
        self.ticks.clear();
        self.groups = Groups::default();
        self.words = Words::new(window, cx);
        self.hint(window, cx);
        cx.notify();
    }
}

impl Render for Scm {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let page = col().relative().size_full().min_h_0().child(self.room.measure(cx));
        let room = if self.room.width() == 0. { f32::from(window.viewport_size().width) / scale() } else { self.room.width() };
        self.narrow = room < NARROW;
        if let Some(full) = &self.full {
            return page
                .child(toolbar(&c).gap(px(8.)).child(button("full-back", "Back").glyph(i!("arrow-left")).look(Look::Ghost).dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                    this.full = None;
                    cx.notify();
                }))))
                .child(div().flex_1().min_h_0().w_full().child(full.clone()));
        }
        let Some(repos) = self.repos(cx) else {
            let error = failed(&format!("/api/projects/{}/git/repos", self.project), cx);
            return page.child(match error {
                Some(error) => div().p(px(12.)).child(trouble("copy-repos-error", error, &c)),
                None => rows_coming("repos-coming", 4, 8., &c),
            });
        };
        let Some(first) = repos.first() else {
            return page.child(div().p(px(12.)).child(nothing(Some(i!("git-branch")), "No repository found. This project does not contain a Git repository.", &c)));
        };
        if !repos.iter().any(|r| r["path"] == *self.repo) {
            self.repo = first["path"].as_str().unwrap_or_default().into();
        }
        let status = self.status(cx);
        self.branch = status.as_ref().and_then(|s| s["branch"].as_str()).map(String::from);
        let head = self.head(&repos, status.as_deref(), &c, cx);
        let page = page
            .child(head)
            .when_some(self.error.clone(), |d, words| d.child(div().p(px(12.)).child(trouble("copy-git-error", words, &c))))
            .when_some(self.notice.clone(), |d, words| {
                let close = key("dismiss", i!("x"), "Dismiss message").dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                    this.notice = None;
                    cx.notify();
                }));
                d.child(div().p(px(12.)).child(message(parts::Tone::Info, None, words, vec![close.into_any_element()], &c)))
            });
        let Some(status) = status else {
            return page.child(match failed(&self.route("status", cx), cx) {
                Some(error) => div().p(px(12.)).child(trouble("copy-status-error", error, &c)),
                None => rows_coming("status-coming", 6, 8., &c),
            });
        };
        let groups = working::groups(&status);
        let body = if self.narrow {
            let stack = self.stack.clone();
            let front = stack.iter().position(|p| *p == self.stack_front).unwrap_or(0);
            if stack.is_empty() { None } else { Some(div().size_full().p(px(4.)).child(self.card(&stack, front, true, &status, &groups, &c, window, cx)).into_any_element()) }
        } else {
            let layout = self.layout.clone();
            let rail = layout.rail.then(|| self.rail(&status, &groups, &c, window, cx));
            let grid = layout.grid().map(|g| self.grid(g, Vec::new(), true, &status, &groups, &c, window, cx));
            (rail.is_some() || grid.is_some()).then(|| {
                div()
                    .size_full()
                    .flex()
                    .on_drag_move(cx.listener(|this, e: &DragMoveEvent<Seam>, _, cx| {
                        if e.drag(cx).0.is_none() {
                            let at = f32::from(e.event.position.x - e.bounds.left()) / scale();
                            this.keep_layout(|l| l.rail_width = at.clamp(*RAIL.start(), *RAIL.end()), cx)
                        }
                    }))
                    .children(rail)
                    .child(div().flex_1().min_w_0().h_full().p(px(4.)).children(grid))
                    .into_any_element()
            })
        };
        let bare = body.is_none();
        page.child(div().flex_1().min_h_0().w_full().children(body).when(bare, |d| {
            d.child(div().p(px(12.)).child(nothing(None, "Every pane is hidden. Show one from the More menu.", &c)))
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn the_branch_menu_offers_what_is_not_here_yet_and_makes_what_is_nowhere() {
        let answer = json!({"branches": ["a", "main", "fix/x"], "remotes": ["origin/main", "origin/new"]});
        let (locals, remotes, make) = offered(&answer, Some("main"), &["fix/x".into(), "gone".into()], "");
        assert_eq!((locals.join(" "), remotes.join(" "), make), ("main fix/x a".into(), "origin/new".into(), false));
        assert!(offered(&answer, None, &[], "fresh").2);
        for taken in ["main", "new", "-x"] {
            assert!(!offered(&answer, None, &[], taken).2, "{taken}");
        }
        assert_eq!(offered(&answer, None, &[], "FIX").0, ["fix/x"]);
    }
}
