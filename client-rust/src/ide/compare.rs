//! A file against git. Both sides are named, and either can be a revision or the file on disk. A side
//! that does not exist is empty, not an error: a new file has nothing on its left.

use super::{
    parts::{Room, toolbar, trouble, why},
    patch::{Change, change_patch, changes, put_back, whole},
    state::{Moved, Watch, watch_of},
};
use crate::{
    i,
    net::encode,
    store::store,
    theme::{MONO, colors, px},
    ui::{Dim, Look, button, col, icon, key, row, skeleton},
};
use gpui_kit::{
    component::diff::{Diff, DiffFile, DiffHunkSeparator, DiffLinePosition, DiffMode, DiffSide, DiffState},
    prelude::FluentBuilder as _,
    *,
};
use serde_json::json;
use std::time::Duration;

#[derive(Clone, Debug, PartialEq)]
pub enum Side {
    Head,
    Index,
    Disk,
    /// As a commit has it. An empty one is what the first commit came after: nothing.
    Rev(String),
}

impl Side {
    fn label(&self) -> String {
        match self {
            Side::Head => "HEAD".into(),
            Side::Index => "Index".into(),
            Side::Disk => "Working tree".into(),
            Side::Rev(rev) if rev.is_empty() => "Nothing".into(),
            Side::Rev(rev) => rev.chars().take(7).collect(),
        }
    }
}

/// Which file, and what against what.
#[derive(Clone, Debug, PartialEq)]
pub struct Pair {
    pub path: String,
    pub left: Side,
    pub right: Side,
    /// The repository it is in. Given where one of its changes can be staged by itself.
    pub repo: Option<String>,
}

#[derive(Clone, Default)]
struct Text {
    words: String,
    version: String,
}

pub struct Compare {
    project: String,
    pair: Pair,
    old: Option<Text>,
    new: Option<Text>,
    error: Option<String>,
    diff: Option<Entity<DiffState>>,
    changes: Vec<Change>,
    /// The change the bar is on.
    at: usize,
    busy: bool,
    refused: Option<String>,
    room: Room,
    reading: Option<Task<()>>,
    _watch: Entity<Watch>,
}

/// Below this two texts side by side are too narrow to read.
const SPLIT: f32 = 900.;

impl Compare {
    pub fn new(project: String, root: &str, pair: Pair, cx: &mut Context<Self>) -> Self {
        let watch = watch_of(&project, root, &pair.path, cx);
        cx.subscribe(&watch, |this, _, moved: &Moved, cx| {
            // A revision does not move because somebody saved.
            if (this.pair.left == Side::Disk || this.pair.right == Side::Disk) && moved.touches(&this.pair.path) {
                this.read(300, cx);
            }
        })
        .detach();
        let mut this = Self { project, pair, old: None, new: None, error: None, diff: None, changes: Vec::new(), at: 0, busy: false, refused: None, room: Room::default(), reading: None, _watch: watch };
        this.read(0, cx);
        this
    }

    fn acts(&self) -> bool {
        self.pair.repo.is_some() && self.pair.right == Side::Disk && matches!(self.pair.left, Side::Index | Side::Rev(_))
    }

    fn read(&mut self, wait: u64, cx: &mut Context<Self>) {
        let route = |side: &Side| {
            let at = encode(&self.pair.path);
            match side {
                Side::Disk if super::nav::outside(&self.pair.path) => format!("file-outside?path={at}"),
                Side::Disk => format!("file?path={at}"),
                Side::Head => format!("git/file?path={at}&comparison=head"),
                Side::Index => format!("git/file?path={at}&comparison=staged"),
                Side::Rev(rev) if rev.is_empty() => String::new(),
                Side::Rev(rev) => format!("git/file?path={at}&rev={rev}"),
            }
        };
        let sides = [&self.pair.left, &self.pair.right].map(|side| (route(side), *side == Side::Disk));
        let base = format!("/api/projects/{}/", self.project);
        self.reading = Some(cx.spawn(async move |this, cx| {
            if wait > 0 {
                cx.background_executor().timer(Duration::from_millis(wait)).await;
            }
            let mut texts = Vec::new();
            for (route, disk) in sides {
                if route.is_empty() {
                    texts.push(Text::default());
                    continue;
                }
                let Ok(call) = this.update(cx, |_, cx| store(cx).update(cx, |s, cx| s.call("GET", &format!("{base}{route}"), None, cx))) else { return };
                match call.await {
                    Ok(answer) => texts.push(Text { words: answer["content"].as_str().unwrap_or_default().into(), version: answer["version"].as_str().unwrap_or_default().into() }),
                    // Deleted on disk is an answer, and an empty side is what it looks like.
                    Err(error) if disk && error.status == 404 => texts.push(Text::default()),
                    Err(error) => {
                        let _ = this.update(cx, |this, cx| {
                            this.error = Some(why(&error));
                            cx.notify();
                        });
                        return;
                    }
                }
            }
            let _ = this.update(cx, |this, cx| {
                this.new = texts.pop();
                this.old = texts.pop();
                this.error = None;
                this.lay_out(cx);
            });
        }));
        cx.notify();
    }

    fn lay_out(&mut self, cx: &mut Context<Self>) {
        let (Some(old), Some(new)) = (&self.old, &self.new) else { return };
        self.changes = changes(&old.words, &new.words);
        self.at = self.at.min(self.changes.len().saturating_sub(1));
        // Only the name's ending matters to it, and a name with a space or a quote in it would have
        // to be spelled the way git does.
        let name: String = super::nav::name(&self.pair.path).chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' }).collect();
        let lines = old.words.lines().count().max(new.words.lines().count());
        let text = whole(&name, &old.words, &new.words, lines + 1);
        let file = if text.is_empty() { vec![DiffFile::unchanged(name, &new.words)] } else { DiffFile::parse(&text).unwrap_or_default() };
        match &self.diff {
            Some(diff) => diff.update(cx, |d, cx| d.set_files(file, cx)),
            None => {
                let diff = cx.new(|cx| DiffState::new(file, cx).with_context_lines(Some(3)).with_min_collapsed_lines(6));
                // Its colours come after its lines, and only a view that says so is drawn again.
                cx.observe(&diff, |_, _, cx| cx.notify()).detach();
                self.diff = Some(diff);
            }
        }
        cx.notify();
    }

    fn go(&mut self, at: usize, cx: &mut Context<Self>) {
        self.at = at;
        if let (Some(change), Some(diff)) = (self.changes.get(at), &self.diff) {
            let (side, line) = if change.new.is_empty() { (DiffSide::Original, change.old.start) } else { (DiffSide::Modified, change.new.start) };
            diff.update(cx, |d, cx| {
                if let Some(path) = d.files().first().map(|f| f.path().clone()) {
                    d.scroll_to_line(DiffLinePosition::new(path, side, line + 1), cx);
                }
            });
        }
        cx.notify();
    }

    fn act(&mut self, stage: bool, cx: &mut Context<Self>) {
        let (Some(old), Some(new), Some(change)) = (&self.old, &self.new, self.changes.get(self.at)) else { return };
        let base = format!("/api/projects/{}", self.project);
        let repo = self.pair.repo.clone().unwrap_or_default();
        let (method, route, body) = if stage {
            // Git runs in the repository, so that is where the path starts.
            let inside = self.pair.path.strip_prefix(&format!("{repo}/")).filter(|_| !repo.is_empty()).unwrap_or(&self.pair.path);
            let mut body = json!({"patch": change_patch(inside, &old.words, &new.words, change), "cached": true});
            if !repo.is_empty() {
                body["repo"] = json!(repo);
            }
            ("POST", format!("{base}/git/apply"), body)
        } else {
            ("PUT", format!("{base}/file?path={}", encode(&self.pair.path)), json!({"content": put_back(&old.words, &new.words, change), "expectedVersion": new.version}))
        };
        (self.busy, self.refused) = (true, None);
        let call = store(cx).update(cx, |s, cx| s.call(method, &route, Some(body), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                match result {
                    Ok(_) => {
                        store(cx).update(cx, |s, cx| s.invalidate(&[&format!("{base}/git/status"), &format!("{base}/git/diff")], cx));
                        this.read(0, cx);
                    }
                    Err(error) if error.status == 409 && !stage => this.refused = Some("The file changed since this diff was read \u{2014} refresh and try again.".into()),
                    Err(error) => this.refused = Some(why(&error)),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
}

impl Render for Compare {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let page = col().relative().size_full().min_h_0().child(self.room.measure(cx));
        if let Some(error) = &self.error {
            return page.child(div().p(px(8.)).child(trouble("copy-error", error.clone(), &c)));
        }
        let mode = if self.room.width() >= SPLIT { DiffMode::Split } else { DiffMode::Unified };
        if let Some(diff) = self.diff.clone().filter(|d| d.read(cx).mode() != mode) {
            diff.update(cx, |d, cx| d.set_mode(mode, cx));
        }
        let (at, count) = (self.at, self.changes.len());
        page.child(
            toolbar(&c)
                .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(self.pair.path.clone()))
                .child(row().flex_shrink_0().gap(px(4.)).text_size(px(12.)).text_color(c.muted_fg).child(self.pair.left.label()).child(icon(i!("arrow-left-right"), 12., c.muted_fg)).child(self.pair.right.label()))
                .child(key("again", i!("refresh-cw"), "Read both sides again").dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| this.read(0, cx)))),
        )
        .when(self.acts() && count > 0, |d| {
            d.child(
                col()
                    .w_full()
                    .flex_shrink_0()
                    .border_b_1()
                    .border_color(c.border)
                    .child(
                        row()
                            .px(px(6.))
                            .py(px(4.))
                            .gap(px(4.))
                            .text_size(px(12.))
                            .child(key("previous", i!("chevron-left"), "Previous change").dim(Dim::Xs).disabled(at == 0).on_click(cx.listener(move |this, _, _, cx| this.go(at.saturating_sub(1), cx))))
                            .child(div().text_color(c.muted_fg).child(format!("Change {} of {count}", at + 1)))
                            .child(key("next", i!("chevron-right"), "Next change").dim(Dim::Xs).disabled(at + 1 >= count).on_click(cx.listener(move |this, _, _, cx| this.go(at + 1, cx))))
                            .child(div().flex_1())
                            .child(button("stage", "Stage").look(Look::Ghost).dim(Dim::Xs).tip("Stage this change only").disabled(self.busy).on_click(cx.listener(|this, _, _, cx| this.act(true, cx))))
                            .child(button("put-back", "Revert").look(Look::Ghost).dim(Dim::Xs).tip("Put this change's lines back as the left side has them").disabled(self.busy).on_click(cx.listener(|this, _, _, cx| this.act(false, cx)))),
                    )
                    .when_some(self.refused.clone(), |d, words| d.child(div().px(px(6.)).pb(px(6.)).child(trouble("copy-refused", words, &c)))),
            )
        })
        .child(match &self.diff {
            Some(diff) => div().flex_1().min_h_0().w_full().overflow_hidden().child(Diff::new(diff).header_visible(false).hunk_separator(DiffHunkSeparator::Simple).soft_wrap(true).size_full().text_size(px(12.5)).font_family(MONO)).into_any_element(),
            None => col().p(px(12.)).gap(px(16.)).children((0..3usize).map(|n| skeleton(("coming", n), 900., 110., &c))).into_any_element(),
        })
    }
}
