//! Source control: one repository at a time, as four panes that read one selection. The history's
//! first line is the working directory, where the next commit is put together; any other line is a
//! commit opened. Every write answers with the next status, which is what is drawn.

use super::{
    commit::Words,
    compare::{Compare, Pair, Side},
    download,
    hunks::{Hunks, Shown},
    locations::{Groups, Kind},
    nav::{folder, join, name},
    panes::{ALL, Layout, Node, Pane, RAIL, ZONES, Zone},
    parts::{self, Rolls, Room, confirm, counts, mark_tone, message, nothing, rows_coming, slid, stop, tag, tick, toolbar, trouble},
    state::{Watch, follow_look, hear, look, set_look, watch, watch_in},
    walk::{self, Walk, Walked as _},
    working::{self, Counts, File, Group, Twig},
};
use crate::{
    cursor::Step,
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
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{cell::RefCell, collections::{BTreeMap, BTreeSet, HashMap}, rc::Rc, time::Duration};

pub type Ticks = BTreeSet<(Kind, String)>;

/// A file a commit changed.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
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

/// One file's change, by where it is to be found. Paths are the repository's own.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Place {
    /// Not committed yet. It stays on its file when that is staged or taken back.
    Working { repo: String, path: String, staged: bool },
    Commit { repo: String, hash: String, parent: String, file: CommitFile },
}

impl Place {
    pub fn repo(&self) -> &str {
        match self {
            Place::Working { repo, .. } | Place::Commit { repo, .. } => repo,
        }
    }
    /// As the project's own routes want it.
    pub fn path(&self) -> String {
        match self {
            Place::Working { repo, path, .. } => join(repo, path),
            Place::Commit { repo, file, .. } => join(repo, &file.path),
        }
    }
    /// The commit it is of.
    pub fn rev(&self) -> Option<String> {
        if let Place::Commit { hash, .. } = self { Some(hash.clone()) } else { None }
    }
    /// The same change, wherever git holds it now.
    pub fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Place::Working { repo: a, path: b, .. }, Place::Working { repo: c, path: d, .. }) => a == c && b == d,
            _ => self == other,
        }
    }
}

/// What was picked, for a panel that shows it somewhere else.
pub enum ScmEvent {
    Open(Place),
    /// The whole file, side by side.
    Whole(Place),
    /// A commit, whose files are to be seen.
    Commit,
}
impl EventEmitter<ScmEvent> for Scm {}

/// A folder of changes, with everything under it.
struct Dir {
    group: Group,
    path: String,
    name: String,
    depth: usize,
    shut: bool,
    files: Vec<File>,
}

/// A line of the files pane. All of them are the same height.
enum Line {
    Group(Group, Rc<Vec<File>>),
    Dir(Rc<Dir>),
    /// How deep it stands. In a list all of them stand at the edge, and say their folder.
    File(Group, usize, File),
}

/// What a line of the files pane is, wherever it stands.
#[derive(Clone, Debug, PartialEq)]
enum Spot {
    Group(Group),
    Dir(Group, String),
    File(Group, String),
}

impl Line {
    fn spot(&self) -> Spot {
        match self {
            Line::Group(group, _) => Spot::Group(*group),
            Line::Dir(dir) => Spot::Dir(dir.group, dir.path.clone()),
            Line::File(group, _, file) => Spot::File(*group, file.path.clone()),
        }
    }
    /// How deep it stands, with its group over all of them.
    fn depth(&self) -> usize {
        match self {
            Line::Group(..) => 0,
            Line::Dir(dir) => dir.depth + 1,
            Line::File(_, depth, _) => depth + 1,
        }
    }
}

/// Where the arrows come into the lines: at the file that is on show.
fn lit_line(lines: &[Line], active: Option<&(Group, File)>) -> usize {
    active.and_then(|(group, file)| lines.iter().position(|l| matches!(l, Line::File(g, _, f) if g == group && f.path == file.path))).unwrap_or(0)
}

type Changed = Vec<(Group, Vec<File>)>;

/// What `git status` said, read once for each answer however many frames are drawn from it.
struct Git {
    from: Rc<Value>,
    groups: Rc<Changed>,
    counts: Rc<Counts>,
    /// Every changed file by the project's path to it, with git's letter for what happened to it.
    marks: Rc<BTreeMap<String, &'static str>>,
}

impl Git {
    fn read(repo: &str, from: Rc<Value>) -> Self {
        let groups = working::groups(&from);
        let mut marks = BTreeMap::new();
        // What is on disk is said over what is staged, and a conflict over both.
        for (group, files) in groups.iter().rev() {
            for file in files {
                let path = join(repo, &file.path);
                if *group == Group::Merge {
                    marks.insert(path, "U");
                } else {
                    marks.entry(path).or_insert(file.mark);
                }
            }
        }
        Self { counts: Rc::new(working::counts(&from)), groups: Rc::new(groups), marks: Rc::new(marks), from }
    }
}

/// The lines of the files pane as they were last laid out, and from what.
struct Laid {
    from: Rc<Changed>,
    shut: BTreeSet<Group>,
    folded: BTreeSet<(Group, String)>,
    tree: bool,
    lines: Rc<Vec<Line>>,
}

fn lay_out(groups: &Changed, shut: &BTreeSet<Group>, folded: &BTreeSet<(Group, String)>, tree: bool) -> Vec<Line> {
    let mut lines = Vec::new();
    for (group, files) in groups {
        lines.push(Line::Group(*group, Rc::new(files.clone())));
        if shut.contains(group) {
            continue;
        }
        if !tree {
            lines.extend(files.iter().map(|f| Line::File(*group, 0, f.clone())));
            continue;
        }
        let closed = |path: &str| folded.contains(&(*group, path.to_string()));
        lines.extend(working::twigs(files.iter().map(|f| f.path.as_str()), &closed).into_iter().map(|twig| match twig {
            Twig::Folder { path, name, depth, files: under, shut } => Line::Dir(Rc::new(Dir { group: *group, path, name, depth, shut, files: under.into_iter().map(|n| files[n].clone()).collect() })),
            Twig::File { at, depth } => Line::File(*group, depth, files[at].clone()),
        }));
    }
    lines
}

/// How far in a line stands. Past a point the names need the room more.
pub(super) fn step_in(depth: usize) -> Div {
    div().flex_shrink_0().w(px(depth.min(10) as f32 * 12.))
}

fn paths(files: &[File]) -> Vec<String> {
    files.iter().map(|f| f.path.clone()).collect()
}

fn tracked(files: &[File]) -> Vec<String> {
    files.iter().filter(|f| !f.untracked).map(|f| f.path.clone()).collect()
}

/// The commit log as one list, with what it was put together from.
#[derive(Default)]
pub(super) struct Log {
    pub(super) pages: Vec<Rc<Value>>,
    pub(super) commits: Rc<Vec<Value>>,
    pub(super) rows: Rc<Vec<super::lanes::Row>>,
}

pub struct Scm {
    pub(super) project: String,
    /// The thread's own checkout, when it has one: there is nothing to choose then.
    pinned: Option<String>,
    /// Its parts are drawn by a workbench, which has a place of its own for a diff.
    pub(super) desk: bool,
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
    anchor: Option<(Group, String)>,
    shut: BTreeSet<Group>,
    /// The folders that are closed, in each group and in the commit that is open.
    folded: BTreeSet<(Group, String)>,
    pub(super) commit_folded: BTreeSet<String>,
    git: RefCell<HashMap<String, Rc<Git>>>,
    laid: Option<Laid>,
    pub(super) log_held: RefCell<Log>,
    pub(super) commit_laid: Option<super::history::Laid>,

    /// What the arrows are on, in each of the lists.
    changes: Walk<Spot>,
    changes_scroll: UniformListScrollHandle,
    /// By its hash. The working directory has none.
    pub(super) commits: Walk<String>,
    /// Whether it is a folder, and its path.
    pub(super) commit_files: Walk<(bool, String)>,
    pub(super) commit_scroll: UniformListScrollHandle,
    pub(super) places: Walk<super::locations::Spot>,
    pub(super) places_scroll: ScrollHandle,
    pub(super) stashes: Walk<super::locations::Stash>,
    pub(super) stashes_scroll: ScrollHandle,
    /// A hunk, and a line in it. Its heading is no line.
    pub(super) lines: Walk<(usize, Option<usize>)>,
    /// A commit's facts, and its message in them.
    pub(super) facts: Rolls,
    pub(super) message: Rolls,

    saving: Option<Task<()>>,
    pub(super) words: Words,
    pub(super) hunks: Hunks,
    /// The diffs of the other tabs, each where it was left.
    shelf: HashMap<String, Hunks>,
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
    _watch: Vec<Entity<Watch>>,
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
        follow_look(cx);
        hear(format!("/api/projects/{project}/git/"), cx, |this: &mut Self, _, cx| {
            // The branch menu is drawn by somebody else, and waits for the same answer.
            if this.picking {
                cx.refresh_windows();
            }
            cx.notify();
        });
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
        // What is committed is told of in the project's own .git, so a checkout is followed in both.
        let watches = [Some(watch(&project, cx)), pinned.as_deref().map(|root| watch_in(&project, root, cx))].into_iter().flatten().collect();
        Self {
            repo: pinned.clone().unwrap_or_default(),
            pinned,
            desk: false,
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
            folded: BTreeSet::new(),
            commit_folded: BTreeSet::new(),
            git: RefCell::default(),
            laid: None,
            log_held: RefCell::default(),
            commit_laid: None,
            changes: Walk::new(cx),
            changes_scroll: UniformListScrollHandle::new(),
            commits: Walk::new(cx),
            commit_files: Walk::new(cx),
            commit_scroll: UniformListScrollHandle::new(),
            places: Walk::new(cx),
            places_scroll: ScrollHandle::new(),
            stashes: Walk::new(cx),
            stashes_scroll: ScrollHandle::new(),
            lines: Walk::new(cx),
            facts: Rolls::new(cx),
            message: Rolls::new(cx),
            saving: None,
            words: Words::new(window, cx),
            hunks: Hunks::default(),
            shelf: HashMap::new(),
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
            _watch: watches,
            project,
        }
    }

    /// The same, for a workbench to draw in parts.
    pub fn for_desk(project: String, pinned: Option<String>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        Self { desk: true, narrow: true, ..Self::new(project, pinned, window, cx) }
    }

    // ---- what it reads ----

    pub(super) fn route(&self, what: &str, _: &App) -> String {
        self.route_in(&self.repo, what)
    }

    fn route_in(&self, repo: &str, what: &str) -> String {
        let repo = if repo.is_empty() { String::new() } else { format!("{}repo={}", if what.contains('?') { '&' } else { '?' }, encode(repo)) };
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

    fn git_in(&self, repo: &str, cx: &App) -> Option<Rc<Git>> {
        let status = fetch(&self.route_in(repo, "status"), cx)?;
        let mut held = self.git.borrow_mut();
        // It is held here too, so the same place in memory is the same answer.
        if let Some(git) = held.get(repo).filter(|g| Rc::ptr_eq(&g.from, &status)) {
            return Some(git.clone());
        }
        let git = Rc::new(Git::read(repo, status));
        held.insert(repo.into(), git.clone());
        Some(git)
    }

    fn git(&self, cx: &App) -> Option<Rc<Git>> {
        self.git_in(&self.repo, cx)
    }

    fn changed(&self, cx: &App) -> Rc<Changed> {
        self.git(cx).map(|g| g.groups.clone()).unwrap_or_default()
    }

    pub(super) fn counts(&self, cx: &App) -> Rc<Counts> {
        self.git(cx).map(|g| g.counts.clone()).unwrap_or_default()
    }

    /// Whether changes stand in their folders here.
    pub(super) fn as_tree(&self, cx: &mut App) -> bool {
        look(cx).change_tree.unwrap_or(self.desk)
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

    /// `done` is told what git said, or nothing when it refused. A body that names a repository is
    /// about that one, and any other about the one on show.
    pub(super) fn write_then(&mut self, action: &'static str, mut body: Value, cx: &mut Context<Self>, done: impl FnOnce(&mut Self, Option<&Value>, &mut Window, &mut Context<Self>) + 'static) {
        if self.busy {
            return;
        }
        (self.busy, self.error, self.notice) = (true, None, None);
        self.doing = Some((if action == "commit-plan" { "commit" } else { action }, false));
        let repo = body["repo"].as_str().map_or_else(|| self.repo.clone(), String::from);
        if repo.is_empty() {
            body.as_object_mut().map(|b| b.remove("repo"));
        } else {
            body["repo"] = json!(repo);
        }
        let base = format!("/api/projects/{}/git", self.project);
        let status = self.route_in(&repo, "status");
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
    pub(super) fn full_diff(&mut self, place: Place, cx: &mut Context<Self>) {
        if self.desk {
            return cx.emit(ScmEvent::Whole(place));
        }
        self.full = self.whole(&place, cx);
        cx.notify();
    }

    /// The whole file against its other side. Nothing when the change is no longer there.
    pub(super) fn whole(&self, place: &Place, cx: &mut Context<Self>) -> Option<Entity<Compare>> {
        let pair = if let Place::Commit { repo, hash, parent, file } = place {
            Pair {
                path: join(repo, &file.path),
                left: Side::Rev(if file.status == "A" { String::new() } else { parent.clone() }),
                right: Side::Rev(if file.status == "D" { String::new() } else { hash.clone() }),
                repo: None,
            }
        } else {
            let (group, file) = self.held(place, cx)?;
            let (left, right) = if file.untracked || group == Group::Merge || (group == Group::Changes && file.mark == "A") {
                (Side::Head, Side::Disk)
            } else if group == Group::Staged {
                (Side::Head, Side::Index)
            } else {
                (Side::Index, Side::Disk)
            };
            Pair { path: place.path(), left, right, repo: Some(place.repo().to_string()) }
        };
        let (project, root) = (self.project.clone(), self.pinned.clone().unwrap_or_default());
        Some(cx.new(|cx| Compare::new(project, &root, pair, cx)))
    }

    /// A change that is not committed, as the repository has it now: as it was asked for, else in its
    /// other state.
    fn held(&self, place: &Place, cx: &App) -> Option<(Group, File)> {
        let Place::Working { repo, path, staged } = place else { return None };
        let groups = self.git_in(repo, cx)?.groups.clone();
        let flat = || groups.iter().flat_map(|(g, files)| files.iter().map(move |f| (*g, f))).filter(|(_, f)| f.path == *path);
        flat().find(|(g, _)| *staged == (*g == Group::Staged)).or_else(|| flat().next()).map(|(g, f)| (g, f.clone()))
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
            // Beside tabs, a row is lit only for the one in front.
            .or_else(|| flat().next().filter(|_| !self.desk))
            .map(|(g, f)| (g, f.clone()))
    }

    /// The rows between the last one and this go with it, as they stand on the page.
    fn pick(&mut self, group: Group, path: &str, range: bool, cx: &mut Context<Self>) {
        let order: Vec<&String> = self.laid.iter().flat_map(|l| l.lines.iter()).filter_map(|l| if let Line::File(g, _, f) = l { (*g == group).then_some(&f.path) } else { None }).collect();
        let Some(at) = order.iter().position(|p| *p == path) else { return };
        let from = self.anchor.as_ref().filter(|(g, _)| range && *g == group).and_then(|(_, last)| order.iter().position(|p| *p == last)).unwrap_or(at);
        let on = !self.picks.contains(&(group, path.to_string()));
        let run: Vec<(Group, String)> = order[from.min(at)..=from.max(at)].iter().map(|p| (group, p.to_string())).collect();
        for one in run {
            if on { self.picks.insert(one) } else { self.picks.remove(&one) };
        }
        self.anchor = Some((group, path.into()));
        cx.notify();
    }

    /// Whether these are ticked: all of them, none, or some.
    fn ticked(&self, group: Group, files: &[File]) -> Option<bool> {
        let on = if self.picks.is_empty() { 0 } else { files.iter().filter(|f| self.picks.contains(&(group, f.path.clone()))).count() };
        if on == 0 { Some(false) } else if on == files.len() { Some(true) } else { None }
    }

    fn tick_all(&mut self, group: Group, files: &[File], cx: &mut Context<Self>) {
        let off = self.ticked(group, files) == Some(true);
        for path in paths(files) {
            if off { self.picks.remove(&(group, path)) } else { self.picks.insert((group, path)) };
        }
        cx.notify();
    }

    fn bulk(&mut self, verb: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        let groups = self.changed(cx);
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
        let shut = self.shut.contains(&group);
        let (added, removed) = working::lines(files);
        let (all, moved, dropped, own) = (files.clone(), files.clone(), files.clone(), files.clone());
        let state = self.ticked(group, files);
        let (this, busy) = (cx.entity().downgrade(), self.busy);
        let can_discard = group == Group::Changes && files.iter().any(|f| !f.untracked);
        let words = match group {
            Group::Staged => "Unstage All",
            Group::Merge => "Mark Resolved",
            Group::Changes => "Stage All",
        };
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
                this.tick_all(group, &all, cx);
            })))
            .child(icon(if shut { i!("chevron-right") } else { i!("chevron-down") }, 15., c.muted_fg))
            .child(div().min_w_0().truncate().child(group.title()))
            .child(div().flex_shrink_0().font_family(MONO).child(format!("({})", files.len())))
            .children(counts(Some(added), Some(removed), c))
            .child(div().flex_1())
            .when(can_discard, |d| d.child(Self::word("discard-all", "Discard All").skip().disabled(busy).on_click(cx.listener(move |this, _, window, cx| this.discard_all(&dropped, window, cx)))))
            .child(Self::word("move-all", words).skip().disabled(busy).on_click(cx.listener(move |this, _, _, cx| this.move_files(group, &moved, cx))))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.changes.on = Some(Spot::Group(group));
                this.turn_group(group, cx)
            }))
            .row_with(&self.changes, &Spot::Group(group), c, move |menu, _, _| {
                let (mover, picker, dropper) = (this.clone(), this.clone(), this.clone());
                let (moved, picked, gone) = (own.clone(), own.clone(), own.clone());
                let menu = menu
                    .width(220.)
                    .item(Item::new(words).glyph(if group == Group::Staged { i!("minus") } else { i!("plus") }).disabled(busy).on_click(move |_, _, cx| {
                        let _ = mover.update(cx, |this, cx| this.move_files(group, &moved, cx));
                    }))
                    .item(Item::new(if state == Some(true) { "Deselect all" } else { "Select all" }).glyph(i!("square-check")).on_click(move |_, _, cx| {
                        let _ = picker.update(cx, |this, cx| this.tick_all(group, &picked, cx));
                    }));
                if !can_discard {
                    return menu;
                }
                menu.separator().item(Item::new("Discard all\u{2026}").glyph(i!("undo-2")).danger().disabled(busy).on_click(move |_, window, cx| {
                    let _ = dropper.update(cx, |this, cx| this.discard_all(&gone, window, cx));
                }))
            })
            .into_any_element()
    }

    fn turn_group(&mut self, group: Group, cx: &mut Context<Self>) {
        if !self.shut.remove(&group) {
            self.shut.insert(group);
        }
        cx.notify();
    }

    /// Into the next commit, or back out of it.
    fn move_files(&mut self, group: Group, files: &[File], cx: &mut Context<Self>) {
        self.write(if group == Group::Staged { "unstage" } else { "stage" }, json!({"paths": paths(files)}), cx);
    }

    fn discard_all(&mut self, files: &[File], window: &mut Window, cx: &mut Context<Self>) {
        let gone = tracked(files);
        let what = format!("all {} files", gone.len());
        self.discard(gone, what, window, cx);
    }

    fn fold(&mut self, dir: &Dir, cx: &mut Context<Self>) {
        let at = (dir.group, dir.path.clone());
        if !self.folded.remove(&at) {
            self.folded.insert(at);
        }
        cx.notify();
    }

    fn discard_under(&mut self, dir: &Dir, window: &mut Window, cx: &mut Context<Self>) {
        let gone = tracked(&dir.files);
        let what = format!("{} in {}", ui::plural(gone.len(), "file"), dir.path);
        self.discard(gone, what, window, cx);
    }

    /// A folder of changes. What is done to it is done to everything under it.
    fn dir_line(&self, dir: &Rc<Dir>, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let (group, state) = (dir.group, self.ticked(dir.group, &dir.files));
        let spot = Spot::Dir(group, dir.path.clone());
        let brought = if self.changes.here(&spot) { 1. } else { resting() };
        let shy = if state != Some(false) || !self.picks.is_empty() { 1. } else { brought };
        let (verb, words, glyph) = match group {
            Group::Staged => ("unstage", "Unstage this folder", i!("minus")),
            Group::Merge => ("stage", "Mark this folder resolved", i!("plus")),
            Group::Changes => ("stage", "Stage this folder", i!("plus")),
        };
        let can_discard = group == Group::Changes && dir.files.iter().any(|f| !f.untracked);
        let (all, turned, moved, dropped, own) = (dir.clone(), dir.clone(), dir.clone(), dir.clone(), dir.clone());
        let (this, busy, spoken) = (cx.entity().downgrade(), self.busy, self.spoken(&dir.path));
        row()
            .id(SharedString::from(format!("{}-dir-{}", group.title(), dir.path)))
            .role(Role::TreeItem)
            .aria_label(dir.name.clone())
            .aria_expanded(!dir.shut)
            .group("scm-file")
            .h_full()
            .w_full()
            .gap(px(6.))
            .pl(px(10.))
            .pr(px(4.))
            .cursor_pointer()
            .hover(|s| s.bg(c.hover))
            .child(div().opacity(shy).group_hover("scm-file", |s| s.opacity(1.)).child(tick("tick", state, format!("Select everything in {}", dir.path), c).on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                this.tick_all(all.group, &all.files, cx);
            }))))
            .child(step_in(dir.depth))
            .child(icon(if dir.shut { i!("chevron-right") } else { i!("chevron-down") }, 14., c.muted_fg))
            .child(icon(if dir.shut { i!("folder") } else { i!("folder-open") }, 14., c.tint))
            .child(div().min_w_0().truncate().text_size(px(13.5)).child(dir.name.clone()))
            .child(div().flex_1())
            .child(div().flex_shrink_0().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(dir.files.len().to_string()))
            .child(
                row()
                    .flex_shrink_0()
                    .opacity(brought)
                    .group_hover("scm-file", |s| s.opacity(1.))
                    .when(can_discard, |d| {
                        d.child(key("discard", i!("undo-2"), "Discard the changes in this folder").skip().dim(Dim::Xs).size(px(22.)).disabled(busy).on_click(cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.discard_under(&dropped, window, cx)
                        })))
                    })
                    .child(key("move", glyph, words).skip().dim(Dim::Xs).size(px(22.)).disabled(busy).on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.write(verb, json!({"paths": paths(&moved.files)}), cx)
                    }))),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.changes.on = Some(Spot::Dir(turned.group, turned.path.clone()));
                this.fold(&turned, cx)
            }))
            .row_with(&self.changes, &spot, c, move |menu, _, _| {
                let (stage, discard, dir, gone, path) = (this.clone(), this.clone(), own.clone(), own.clone(), spoken.clone());
                let menu = menu
                    .width(230.)
                    .item(Item::new(words).glyph(glyph).disabled(busy).on_click(move |_, _, cx| {
                        let _ = stage.update(cx, |this, cx| this.write(verb, json!({"paths": paths(&dir.files)}), cx));
                    }))
                    .item(Item::new("Copy path").glyph(i!("copy")).on_click(move |_, _, cx| parts::copy(path.clone(), "Copied the path", cx)));
                if !can_discard {
                    return menu;
                }
                menu.separator().item(Item::new("Discard\u{2026}").glyph(i!("undo-2")).danger().disabled(busy).on_click(move |_, window, cx| {
                    let _ = discard.update(cx, |this, cx| this.discard_under(&gone, window, cx));
                }))
            })
            .into_any_element()
    }

    /// `depth` is given where it stands in its folders.
    fn file_line(&self, group: Group, depth: Option<usize>, file: &File, active: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let on = self.picks.contains(&(group, file.path.clone()));
        let spot = Spot::File(group, file.path.clone());
        let brought = if self.changes.here(&spot) { 1. } else { resting() };
        let shy = if on || !self.picks.is_empty() { 1. } else { brought };
        let (tone, gone, short) = (mark_tone(file.mark, c), file.mark == "D", name(&file.path).to_string());
        let beside = file.from.clone().unwrap_or_else(|| if depth.is_some() { String::new() } else { folder(&file.path).to_string() });
        let ticked = file.path.clone();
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
        let project_path = self.spoken(&file.path);
        let (project, on_disk) = (self.project.clone(), join(&self.repo, &file.path));
        row()
            .id(SharedString::from(format!("{}-{}", group.title(), file.path)))
            .role(Role::TreeItem)
            .aria_label(short.clone())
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
                this.pick(group, &ticked, e.modifiers().shift, cx)
            }))))
            .children(depth.map(step_in))
            .child(row().flex_shrink_0().justify_center().size(px(16.)).rounded(px(5.)).bg(tone.opacity(0.1)).font_family(MONO).text_size(px(12.)).font_weight(FontWeight::MEDIUM).text_color(tone).child(file.mark))
            .child(div().flex_shrink_0().max_w(relative(0.7)).truncate().text_size(px(14.)).when(gone, |d| d.line_through().opacity(0.7)).child(short.clone()))
            .child(row().flex_1().min_w_0().gap(px(4.)).text_size(px(12.)).text_color(c.muted_fg).when(file.from.is_some(), |d| d.child(icon(i!("arrow-left"), 12., c.muted_fg))).child(div().min_w_0().truncate().child(beside)))
            .children(counts(file.added, file.removed, c))
            .child(
                row()
                    .flex_shrink_0()
                    .opacity(brought)
                    .group_hover("scm-file", |s| s.opacity(1.))
                    .when(can_discard, |d| d.child(key("discard", i!("undo-2"), format!("Discard {short}")).skip().dim(Dim::Xs).size(px(22.)).disabled(self.busy).on_click(cx.listener(move |this, _, window, cx| this.discard(vec![drop.clone()], what.clone(), window, cx)))))
                    .child(key("move", if staged { i!("minus") } else { i!("plus") }, move_words.clone()).skip().dim(Dim::Xs).size(px(22.)).disabled(self.busy).on_click(cx.listener(move |this, _, _, cx| this.write(move_verb, json!({"paths": [stage]}), cx)))),
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                this.changes.on = Some(Spot::File(group, open.clone()));
                this.open_file(open.clone(), staged, cx)
            }))
            .row_with(&self.changes, &spot, c, move |menu, _, cx| {
                let act = |label: &'static str, glyph: Glyph, f: fn(&mut Self, String, bool, &mut Window, &mut Context<Self>)| {
                    let (this, own) = (this.clone(), own.clone());
                    Item::new(label).glyph(glyph).disabled(busy).on_click(move |_, window, cx| {
                        let _ = this.update(cx, |this, cx| f(this, own.clone(), staged, window, cx));
                    })
                };
                let path = project_path.clone();
                let menu = menu
                    .width(220.)
                    .item(act("Full diff", i!("external-link"), |t, p, staged, _, cx| t.open_whole(p, staged, cx)))
                    .item(Item::new("Copy path").glyph(i!("copy")).on_click(move |_, _, cx| parts::copy(path.clone(), "Copied the path", cx)))
                    .when(!gone && download::offered(cx), |m| m.item(download::item("Download", project.clone(), on_disk.clone(), None, false)))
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

    fn open_file(&mut self, path: String, staged: bool, cx: &mut Context<Self>) {
        self.open = Some((path.clone(), staged));
        cx.emit(ScmEvent::Open(Place::Working { repo: self.repo.clone(), path, staged }));
        cx.notify();
    }

    fn open_whole(&mut self, path: String, staged: bool, cx: &mut Context<Self>) {
        self.open = Some((path.clone(), staged));
        self.full_diff(Place::Working { repo: self.repo.clone(), path, staged }, cx)
    }

    /// The keys of the files pane. Space moves a line into the commit or back, with Shift it ticks it, and Delete
    /// asks before anything is thrown away.
    fn files_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let (tree, groups) = (self.as_tree(cx), self.changed(cx));
        let lines = self.laid(tree, cx);
        let (first, len) = (lit_line(&lines, self.active(&groups).as_ref()), lines.len());
        let spot = |n: usize| lines[n].spot();
        let Some(at) = self.changes.at(window, len, spot, first) else { return };
        if walk::held(e) {
            return cx.stop_propagation();
        }
        let (line, m) = (&lines[at], e.keystroke.modifiers);
        match (e.keystroke.key.as_str(), line) {
            ("space", _) if m.shift && m.number_of_modifiers() == 1 => match line {
                Line::Group(group, files) => self.tick_all(*group, files, cx),
                Line::Dir(dir) => self.tick_all(dir.group, &dir.files, cx),
                Line::File(group, _, file) => self.pick(*group, &file.path, false, cx),
            },
            ("space", Line::Dir(dir)) if !m.modified() => self.move_files(dir.group, &dir.files, cx),
            ("space", Line::File(group, _, file)) if !m.modified() => self.move_files(*group, std::slice::from_ref(file), cx),
            ("delete", _) if !m.modified() => match line {
                _ if self.busy => {}
                Line::Group(Group::Changes, files) if files.iter().any(|f| !f.untracked) => self.discard_all(files, window, cx),
                Line::Dir(dir) if dir.group == Group::Changes && dir.files.iter().any(|f| !f.untracked) => self.discard_under(dir, window, cx),
                Line::File(Group::Changes, _, file) if !file.untracked => self.discard(vec![file.path.clone()], name(&file.path).to_string(), window, cx),
                _ => {}
            },
            _ => {
                let Some(step) = self.changes.step(e, at, len, spot, false, cx) else { return };
                let shut = match line {
                    Line::Group(group, _) => Some(self.shut.contains(group)),
                    Line::Dir(dir) => Some(dir.shut),
                    Line::File(..) => None,
                };
                let to = match (step, shut) {
                    (Step::To(to), _) => Some(to),
                    (Step::Menu, _) => {
                        self.changes.menu(window, cx);
                        None
                    }
                    (Step::Leave, _) if self.picks.is_empty() => return,
                    (Step::Leave, _) => {
                        self.picks.clear();
                        None
                    }
                    (Step::In, Some(false)) => Some((at + 1).min(len - 1)),
                    (Step::Out, None | Some(true)) => walk::above(at, |n| lines[n].depth()),
                    (step, _) => {
                        match line {
                            Line::File(group, _, file) if step == Step::Open => self.open_file(file.path.clone(), *group == Group::Staged, cx),
                            Line::File(group, _, file) if step == Step::OpenNew => self.open_whole(file.path.clone(), *group == Group::Staged, cx),
                            Line::File(..) => {}
                            Line::Group(group, _) => self.turn_group(*group, cx),
                            Line::Dir(dir) => self.fold(dir, cx),
                        }
                        None
                    }
                };
                if let Some(to) = to {
                    self.changes.to(to, len, spot);
                    self.changes_scroll.scroll_to_item(to, ScrollStrategy::Nearest);
                }
            }
        }
        cx.stop_propagation();
        cx.notify();
    }

    /// The keyboard goes to what the column shows. False when there is nothing in it yet that could have it.
    pub(super) fn take_focus(&self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.status(cx).is_none() || (self.selected.is_some() && self.commit_laid.is_none()) {
            return false;
        }
        let to = if self.selected.is_some() {
            self.commit_files.focus.clone()
        } else if self.changed(cx).is_empty() {
            self.words.summary.read(cx).focus_handle(cx)
        } else {
            self.changes.focus.clone()
        };
        to.focus(window, cx);
        true
    }

    fn laid(&mut self, tree: bool, cx: &App) -> Rc<Vec<Line>> {
        let groups = self.changed(cx);
        if let Some(laid) = self.laid.as_ref().filter(|l| Rc::ptr_eq(&l.from, &groups) && l.tree == tree && l.shut == self.shut && l.folded == self.folded) {
            return laid.lines.clone();
        }
        let lines = Rc::new(lay_out(&groups, &self.shut, &self.folded, tree));
        self.laid = Some(Laid { from: groups, shut: self.shut.clone(), folded: self.folded.clone(), tree, lines: lines.clone() });
        lines
    }

    fn files_pane(&mut self, status: &Value, groups: &[(Group, Vec<File>)], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let tree = self.as_tree(cx);
        let lines = self.laid(tree, cx);
        if !self.picks.is_empty() {
            // A tick on a row that moved or went is not acted on.
            let live: BTreeSet<(Group, &str)> = groups.iter().flat_map(|(g, files)| files.iter().map(|f| (*g, f.path.as_str()))).collect();
            self.picks.retain(|(g, p)| live.contains(&(*g, p.as_str())));
        }
        let picked = |test: &dyn Fn(Group, &str) -> bool| self.picks.iter().any(|(g, p)| test(*g, p));
        let untracked = |path: &str| groups.iter().flat_map(|(_, f)| f).any(|f| f.untracked && f.path == path);
        let (some_stage, some_unstage) = (picked(&|g, _| g != Group::Staged), picked(&|g, _| g == Group::Staged));
        let (some_discard, all_merge) = (picked(&|g, p| g == Group::Changes && !untracked(p)), !picked(&|g, _| g != Group::Merge));
        let count = self.picks.len();
        let active = self.active(groups);
        let high = if ui::narrow() { 44. } else { 24. };
        let total = lines.len();
        if let Some(at) = self.changes.look(window, total, |n| lines[n].spot(), lit_line(&lines, active.as_ref())) {
            self.changes_scroll.scroll_to_item(at, ScrollStrategy::Nearest);
        }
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
                            Line::Dir(dir) => this.dir_line(dir, &c, cx),
                            Line::File(group, depth, file) => {
                                let on = active.as_ref().is_some_and(|(g, f)| g == group && f.path == file.path);
                                this.file_line(*group, tree.then_some(*depth), file, on, &c, cx)
                            }
                        })
                    })
                    .collect::<Vec<_>>()
            }))
            .track_scroll(&self.changes_scroll)
            .size_full()
            .into_any_element()
        };
        let body = self.changes.hold(div().id("scm-changes").size_full().role(Role::Tree).aria_label("Changes"), total > 0).on_key_down(cx.listener(Self::files_key)).child(body);
        let counts = self.counts(cx);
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
        let place = if let Some(hash) = &self.selected {
            let (log, ..) = self.log(cx);
            let parent = log.iter().find(|x| x["hash"] == **hash).and_then(|x| x["parents"][0].as_str()).unwrap_or_default().to_string();
            Place::Commit { repo: self.repo.clone(), hash: hash.clone(), parent, file: self.commit_file.clone()? }
        } else {
            let (group, file) = self.active(groups)?;
            Place::Working { repo: self.repo.clone(), path: file.path, staged: group == Group::Staged }
        };
        self.shown_at(place, cx)
    }

    fn shown_at(&self, place: Place, cx: &App) -> Option<Shown> {
        let at = |path: &str, from: &Option<String>, rest: String| self.route_in(place.repo(), &format!("diff?path={}{}{rest}", encode(path), from.as_ref().map_or(String::new(), |f| format!("&from={}", encode(f)))));
        if let Place::Commit { hash, file, .. } = &place {
            return Some(Shown { route: at(&file.path, &file.from, format!("&rev={hash}")), path: file.path.clone(), from: file.from.clone(), acts: false, staged: false, untracked: false, place });
        }
        let (group, file) = self.held(&place, cx)?;
        let staged = group == Group::Staged;
        let rest = format!("&comparison={}{}", if staged { "staged" } else { "worktree" }, if file.untracked { "&untracked=1" } else { "" });
        Some(Shown { route: at(&file.path, &file.from, rest), path: file.path, from: file.from, acts: group != Group::Merge, staged, untracked: file.untracked, place })
    }

    // ---- for a workbench ----

    /// A path as whoever works in this checkout would say it.
    pub(super) fn spoken(&self, path: &str) -> String {
        let whole = join(&self.repo, path);
        if self.desk { super::nav::inside(&whole, self.pinned.as_deref().unwrap_or_default()).to_string() } else { whole }
    }

    /// The branch, how far it is from its remote, and that in words. Nothing where there is no repository.
    pub(super) fn head_line(&self, cx: &App) -> Option<(String, i64, i64, String, bool)> {
        let status = self.status(cx).filter(|s| s["repository"] == true)?;
        let unborn = status["unborn"] == true;
        let branch = self.branch.clone().unwrap_or_else(|| if unborn { "no commits yet" } else { "detached" }.into());
        Some((branch, number(&status, "ahead"), number(&status, "behind"), working::standing(&status), unborn))
    }

    pub(super) fn marks(&self, cx: &App) -> Rc<BTreeMap<String, &'static str>> {
        self.git(cx).map(|g| g.marks.clone()).unwrap_or_default()
    }

    /// Settle on a repository, which the parts cannot be drawn without. False until there is one.
    pub(super) fn ready(&mut self, cx: &App) -> bool {
        if let Some(pinned) = &self.pinned {
            self.repo.clone_from(pinned);
        } else {
            let Some(repos) = fetch(&format!("/api/projects/{}/git/repos", self.project), cx) else { return false };
            let repos = repos.as_array().map_or(&[][..], Vec::as_slice);
            let Some(first) = repos.first() else { return false };
            if !repos.iter().any(|r| r["path"] == *self.repo) {
                self.repo = first["path"].as_str().unwrap_or_default().into();
            }
        }
        self.branch = self.status(cx).and_then(|s| s["branch"].as_str().map(String::from));
        true
    }

    /// The change that a file of the project has here, if it has one.
    pub(super) fn change_of(&self, path: &str, cx: &App) -> Option<Place> {
        let inside = if self.repo.is_empty() { path } else { path.strip_prefix(&self.repo)?.strip_prefix('/')? };
        let place = Place::Working { repo: self.repo.clone(), path: inside.into(), staged: false };
        self.held(&place, cx).map(|_| place)
    }

    /// Whether there is a file to open behind a change.
    pub(super) fn there(&self, place: &Place, cx: &App) -> bool {
        match place {
            Place::Commit { file, .. } => file.status != "D",
            _ => self.held(place, cx).is_some_and(|(_, f)| f.mark != "D"),
        }
    }

    /// Light the row of what is in front, in the list it is a row of.
    pub(super) fn follow(&mut self, place: Option<&Place>, cx: &mut Context<Self>) {
        match place.filter(|p| p.repo() == self.repo) {
            Some(Place::Working { path, staged, .. }) => (self.selected, self.commit_file, self.open) = (None, None, Some((path.clone(), *staged))),
            Some(Place::Commit { hash, file, .. }) => (self.selected, self.commit_file) = (Some(hash.clone()), Some(file.clone())),
            None => (self.open, self.commit_file) = (None, None),
        }
        cx.notify();
    }

    /// The same for a file, which leaves the commit that is being read open.
    pub(super) fn light(&mut self, path: &str, cx: &mut Context<Self>) {
        let place = self.change_of(path, cx);
        self.open = place.and_then(|p| if let Place::Working { path, staged, .. } = p { Some((path, staged)) } else { None });
        self.commit_file = None;
        cx.notify();
    }

    /// The changes and the box to commit them from, or the commit that was picked.
    pub(super) fn column(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> Div {
        self.framed(col().size_full().min_h_0(), c, window, cx, |this, status, groups, c, window, cx| {
            let Some(hash) = this.selected.clone() else { return Some(this.files_pane(status, groups, c, window, cx)) };
            let back = toolbar(c).child(button("working", "Working directory").glyph(i!("arrow-left")).look(Look::Ghost).dim(Dim::Xs).on_click(cx.listener(|this, e: &ClickEvent, window, cx| {
                this.choose(None, cx);
                // The key goes with the commit, and the keyboard would be nowhere.
                if matches!(e, ClickEvent::Keyboard(_)) {
                    this.changes.focus.focus(window, cx);
                }
            })));
            Some(col().size_full().min_h_0().child(back).child(div().flex_1().min_h_0().w_full().child(this.commit_pane(&hash, c, window, cx))).into_any_element())
        })
    }

    /// The history or the branches, under the file.
    pub(super) fn drawer(&mut self, pane: Pane, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(status) = self.status(cx) else {
            return match failed(&self.route("status", cx), cx) {
                Some(error) => div().p(px(12.)).child(trouble("copy-drawer-error", error, c)),
                None => rows_coming("drawer-coming", 4, 8., c),
            }
            .into_any_element();
        };
        let groups = self.changed(cx);
        self.body(pane, &status, &groups, c, window, cx)
    }

    /// One change on its own, for a tab.
    pub(super) fn diff_at(&mut self, place: &Place, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if let Some(shown) = self.shown_at(place.clone(), cx) {
            if self.hunks.route() != shown.route {
                let next = self.shelf.remove(&shown.route).unwrap_or_default();
                let last = std::mem::replace(&mut self.hunks, next);
                if self.shelf.len() > 24 {
                    self.shelf.clear();
                }
                self.shelf.insert(last.route().to_string(), last);
                self.lines.forget();
            }
            return self.diff_pane(Some(shown), c, window, cx);
        }
        let route = self.route_in(place.repo(), "status");
        let page = div().p(px(12.));
        match (failed(&route, cx), fetch(&route, cx)) {
            (Some(error), _) => page.child(trouble("copy-place-error", error, c)),
            (_, None) => page.child(rows_coming("place-coming", 5, 0., c)),
            _ => page.child(nothing(Some(i!("check")), "This file has no changes left to commit.", c)),
        }
        .into_any_element()
    }

    // ---- the panes ----

    fn keep_layout(&mut self, edit: impl FnOnce(&mut Layout), cx: &mut Context<Self>) {
        edit(&mut self.layout);
        // A line in the hand says so at every step, and only where it is let go is worth writing.
        let kept = self.layout.clone();
        self.saving = Some(cx.spawn(async move |_, cx| {
            crate::platform::sleep(300, cx).await;
            save_json(LAYOUT, &kept);
        }));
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
            Pane::History => self.history_pane(self.counts(cx).total, self.branch.clone(), c, window, cx),
            Pane::Files => match self.selected.clone() {
                Some(hash) => self.commit_pane(&hash, c, window, cx),
                None => self.files_pane(status, groups, c, window, cx),
            },
            Pane::Diff => {
                let shown = self.shown(groups, cx);
                self.diff_pane(shown, c, window, cx)
            }
        }
    }

    /// Where a pane can go, for whoever does not drag it there.
    fn pane_menu(this: &WeakEntity<Self>, menu: Menu, pane: Pane, cx: &App) -> Menu {
        // The places have a column of their own, and a stack is not cut into panes.
        let beside = |t: &Self| ALL.into_iter().filter(|p| !t.narrow && *p != pane && *p != Pane::Locations && t.layout.holds(*p)).collect::<Vec<_>>();
        let others = this.read_with(cx, |t, _| beside(t)).unwrap_or_default();
        let any = !others.is_empty();
        let menu = others.into_iter().fold(menu, |menu, other| {
            let own = this.clone();
            menu.page(Item::new(format!("Move to {}", other.title())).glyph(other.glyph()), move |menu, _, _| {
                ZONES.into_iter().fold(menu, |menu, (zone, label, glyph)| {
                    let own = own.clone();
                    menu.item(Item::new(label).glyph(glyph).on_click(move |_, _, cx| {
                        let _ = own.update(cx, |this, cx| this.keep_layout(|l| l.shift(pane, other, zone), cx));
                    }))
                })
            })
        });
        let own = this.clone();
        menu.when(any, |m| m.separator()).item(Item::new(format!("Hide {}", pane.title())).glyph(i!("x")).on_click(move |_, _, cx| {
            let _ = own.update(cx, |this, cx| this.turn(pane, cx));
        }))
    }

    fn card_tab(&self, pane: Pane, on: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let this = cx.entity().downgrade();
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
            .map(|d| stop(d, c))
            .on_key_down(cx.listener(move |this, e: &KeyDownEvent, _, cx| {
                if e.keystroke.key == "delete" && !e.keystroke.modifiers.modified() && !e.is_held {
                    cx.stop_propagation();
                    this.turn(pane, cx);
                }
            }))
            .context(move |menu, _, cx| Self::pane_menu(&this, menu.width(210.), pane, cx))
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

    fn seam(at: Seam, across: bool, c: &Colors) -> Stateful<Div> {
        let id: SharedString = format!("seam-{:?}", at.0).into();
        let group = id.clone();
        div()
            .id(id)
            .group(group.clone())
            .absolute()
            .map(|d| if across { d.top_0().bottom_0().right(px(-4.)).w(px(8.)).cursor_col_resize() } else { d.left_0().right_0().bottom(px(-4.)).h(px(8.)).cursor_row_resize() })
            .child(div().absolute().bg(c.tint).opacity(0.).group_hover(group, |s| s.opacity(0.6)).map(|d| if across { d.top_0().bottom_0().left(px(3.)).w(px(2.)) } else { d.left_0().right_0().top(px(3.)).h(px(2.)) }))
            .map(|d| parts::grip(d, c))
            .on_drag(at, |at, _, _, cx| cx.new(|_| at.clone()))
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
        let (own, moved) = (way.clone(), way.clone());
        // Until somebody moves the line nothing says how large the first one is, so a key asks where it is drawn.
        let (whole, part) = (ui::Seat::default(), ui::Seat::default());
        let measure = |seat: &ui::Seat| {
            let seat = seat.clone();
            canvas(move |bounds, _, _| seat.set(bounds), |_, _, _, _| {}).absolute().inset_0()
        };
        let (all, some) = (measure(&whole), measure(&part));
        let seam = Self::seam(Seam(Some(way)), row, c).on_key_down(cx.listener(move |this, e: &KeyDownEvent, _, cx| {
            let Some(by) = slid(&e.keystroke, row) else { return };
            let long = |seat: &ui::Seat| f32::from(if row { seat.get().size.width } else { seat.get().size.height });
            cx.stop_propagation();
            if long(&whole) > 0. {
                let ratio = long(&part) / long(&whole) + by * 0.03;
                this.keep_layout(|l| l.set_ratio(&moved, ratio), cx)
            }
        }));
        div()
            .relative()
            .size_full()
            .flex()
            .child(all)
            .map(|d| if row { d.flex_row() } else { d.flex_col() })
            .on_drag_move(cx.listener(move |this, e: &DragMoveEvent<Seam>, _, cx| {
                if e.drag(cx).0.as_ref() != Some(&own) {
                    return;
                }
                let (at, b) = (e.event.position, e.bounds);
                let ratio = if row { (at.x - b.left()) / b.size.width } else { (at.y - b.top()) / b.size.height };
                this.keep_layout(|l| l.set_ratio(&own, ratio), cx)
            }))
            .child(size(div().relative().min_w_0().min_h_0(), true).child(some).child(first).child(seam))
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
                    .map(|d| stop(d, c))
                    .on_click(cx.listener(|this, _, _, cx| this.keep_layout(|l| l.rail_shut = !l.rail_shut, cx))),
            )
            .children(body.map(|b| div().flex_1().min_w_0().h_full().overflow_hidden().border_r_1().border_color(c.border).child(div().w(px(width - STRIP)).h_full().child(b))))
            .when(!shut, |d| {
                d.child(Self::seam(Seam(None), true, c).on_key_down(cx.listener(move |this, e: &KeyDownEvent, _, cx| {
                    let Some(by) = slid(&e.keystroke, true) else { return };
                    cx.stop_propagation();
                    this.keep_layout(|l| l.rail_width = (width + by * 16.).clamp(*RAIL.start(), *RAIL.end()), cx)
                })))
            })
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

    pub(super) fn branch_menu(this: &WeakEntity<Self>, menu: Menu, unborn: bool) -> Menu {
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
        let counts = self.counts(cx);
        let tree = self.as_tree(cx);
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
            .when(here, |d| {
                d.child(key("as-tree", if tree { i!("list") } else { i!("list-tree") }, if tree { "Show files as a list" } else { "Show files in their folders" }).dim(Dim::Xs).on_click(move |_, _, cx| set_look(cx, |l| l.change_tree = Some(!tree))))
            })
            .child({
                let base = format!("/api/projects/{}/git/", self.project);
                key("refresh", i!("refresh-cw"), "Refresh repository status").dim(Dim::Xs).on_click(move |_, _, cx| {
                    let base = base.clone();
                    store(cx).update(cx, |s, cx| s.invalidate(&[&base], cx))
                })
            })
            .when(here, |d| {
                let (staged, total, paths, desk) = (counts.staged, counts.total, counts.to_unstage.clone(), self.desk);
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
                    let menu = if desk { menu } else { Self::panes_menu(&more, menu, cx).separator() };
                    menu.item(act("Undo last commit", i!("undo-2"), unborn, Rc::new(|t, window, cx| t.undo(window, cx))))
                }))
            })
            .into_any_element()
    }

    /// Another repository of the project: nothing that was chosen in the last one means anything here.
    fn look_at(&mut self, repo: String, window: &mut Window, cx: &mut Context<Self>) {
        self.repo = repo;
        (self.selected, self.commit_file, self.open, self.full, self.log_pages) = (None, None, None, None, 1);
        self.picks.clear();
        self.folded.clear();
        self.commit_folded.clear();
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
        self.framed(page, &c, window, cx, Self::panes)
    }
}

type Drawn = Option<AnyElement>;

impl Scm {
    /// The head over a body that needs the status to be drawn, or why there is neither.
    fn framed(&mut self, page: Div, c: &Colors, window: &mut Window, cx: &mut Context<Self>, body: impl FnOnce(&mut Self, &Value, &[(Group, Vec<File>)], &Colors, &mut Window, &mut Context<Self>) -> Drawn) -> Div {
        let Some(repos) = self.repos(cx) else {
            let error = failed(&format!("/api/projects/{}/git/repos", self.project), cx);
            return page.child(match error {
                Some(error) => div().p(px(12.)).child(trouble("copy-repos-error", error, c)),
                None => rows_coming("repos-coming", 4, 8., c),
            });
        };
        if !self.ready(cx) {
            return page.child(div().p(px(12.)).child(nothing(Some(i!("git-branch")), "No repository found. This project does not contain a Git repository.", c)));
        }
        let status = self.status(cx);
        let head = self.head(&repos, status.as_deref(), c, cx);
        let page = page
            .child(head)
            .when_some(self.error.clone(), |d, words| d.child(div().p(px(12.)).child(trouble("copy-git-error", words, c))))
            .when_some(self.notice.clone(), |d, words| {
                let close = key("dismiss", i!("x"), "Dismiss message").dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                    this.notice = None;
                    cx.notify();
                }));
                d.child(div().p(px(12.)).child(message(parts::Tone::Info, None, words, vec![close.into_any_element()], c)))
            });
        let Some(status) = status else {
            return page.child(match failed(&self.route("status", cx), cx) {
                Some(error) => div().p(px(12.)).child(trouble("copy-status-error", error, c)),
                None => rows_coming("status-coming", 6, 8., c),
            });
        };
        let groups = self.changed(cx);
        let body = body(self, &status, &groups, c, window, cx);
        let bare = body.is_none();
        page.child(div().flex_1().min_h_0().w_full().children(body).when(bare, |d| {
            d.child(div().p(px(12.)).child(nothing(None, "Every pane is hidden. Show one from the More menu.", c)))
        }))
    }

    /// The panes as the reader has arranged them.
    fn panes(&mut self, status: &Value, groups: &[(Group, Vec<File>)], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> Drawn {
        if self.narrow {
            let stack = self.stack.clone();
            let front = stack.iter().position(|p| *p == self.stack_front).unwrap_or(0);
            if stack.is_empty() { None } else { Some(div().size_full().p(px(4.)).child(self.card(&stack, front, true, status, groups, c, window, cx)).into_any_element()) }
        } else {
            let layout = self.layout.clone();
            let rail = layout.rail.then(|| self.rail(status, groups, c, window, cx));
            let grid = layout.grid().map(|g| self.grid(g, Vec::new(), true, status, groups, c, window, cx));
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
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn changes_are_laid_out_as_a_list_or_in_their_folders() {
        let status = json!({"staged": [{"path": "src/a.rs", "index": "modified"}], "unstaged": [{"path": "src/a.rs", "worktree": "modified"}, {"path": "src/ide/b.rs", "worktree": "deleted"}], "untracked": [{"path": "new.txt"}], "conflicted": []});
        let git = Git::read("app", Rc::new(status));
        let shape = |shut: &[Group], folded: &[(Group, &str)], tree: bool| -> Vec<String> {
            let folded = folded.iter().map(|(g, p)| (*g, p.to_string())).collect();
            lay_out(&git.groups, &shut.iter().copied().collect(), &folded, tree)
                .iter()
                .map(|l| match l {
                    Line::Group(g, files) => format!("{} {}", g.title(), files.len()),
                    Line::Dir(d) => format!("{}{}/ {}", d.depth, d.name, d.files.len()),
                    Line::File(_, depth, f) => format!("{depth}{}", f.path),
                })
                .collect()
        };
        assert_eq!(shape(&[], &[], false), ["Staged Changes 1", "0src/a.rs", "Changes 3", "0new.txt", "0src/a.rs", "0src/ide/b.rs"]);
        assert_eq!(shape(&[], &[], true), ["Staged Changes 1", "0src/ 1", "1src/a.rs", "Changes 3", "0src/ 2", "1ide/ 1", "2src/ide/b.rs", "1src/a.rs", "0new.txt"]);
        assert_eq!(shape(&[Group::Staged], &[(Group::Changes, "src")], true), ["Staged Changes 1", "Changes 3", "0src/ 2", "0new.txt"]);
        assert_eq!(*git.marks, BTreeMap::from([("app/new.txt".to_string(), "?"), ("app/src/a.rs".into(), "M"), ("app/src/ide/b.rs".into(), "D")]));
    }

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
