//! What outlives the views: how this device likes the panel drawn, the edits nobody has saved, and
//! the word from the server that something on disk moved.

use super::nav::{remap, within};
use crate::{
    platform::{load_json, save_json},
    store::{StoreEvent, store},
};
use futures::StreamExt as _;
use gpui_kit::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    time::Duration,
};

// ---- what is heard ----

/// Hear of the routes that start like this, and of nothing else the store has to say: a panel that is
/// drawn again for every thread's every word is drawn all the time. No route is all of them.
pub fn hear<V: 'static>(prefix: String, cx: &mut Context<V>, told: impl Fn(&mut V, Option<&str>, &mut Context<V>) + 'static) {
    cx.subscribe(&store(cx), move |this, _, event: &StoreEvent, cx| match event {
        StoreEvent::Route(path) if path.starts_with(&prefix) => told(this, Some(path), cx),
        StoreEvent::Catalog | StoreEvent::Connected => told(this, None, cx),
        _ => {}
    })
    .detach();
}

// ---- how it is drawn here ----

pub const TREE: std::ops::RangeInclusive<f32> = 160. ..=480.;

/// The reader's own, on every project and every thread.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Look {
    /// The tree stands beside the file, where there is room for both.
    pub explorer: bool,
    pub width: f32,
    pub hidden: bool,
    pub ignored: bool,
    /// Changes stand in their folders. Until the reader has said, they do in a workbench only.
    pub change_tree: Option<bool>,
    /// Branches kept at the top, by project and repository.
    pub pins: BTreeMap<String, Vec<String>>,
}

impl Default for Look {
    fn default() -> Self {
        Self { explorer: true, width: 260., hidden: false, ignored: false, change_tree: None, pins: BTreeMap::new() }
    }
}

const LOOK: &str = "daedalus.ide.look";

/// The second is only held: it is the write that waits for an edge to come to rest.
struct Held(Look, #[allow(dead_code)] Option<Task<()>>);
impl Global for Held {}

pub fn look(cx: &mut App) -> Look {
    if !cx.has_global::<Held>() {
        let mut look: Look = load_json(LOOK).unwrap_or_default();
        look.width = look.width.clamp(*TREE.start(), *TREE.end());
        cx.set_global(Held(look, None));
    }
    cx.global::<Held>().0.clone()
}

pub fn set_look(cx: &mut App, edit: impl FnOnce(&mut Look)) {
    let now = look(cx);
    let mut next = now.clone();
    edit(&mut next);
    if next != now {
        // An edge in the hand says so at every step, and only where it is let go is worth writing.
        let kept = next.clone();
        let saving = cx.spawn(async move |cx| {
            crate::platform::sleep(300, cx).await;
            save_json(LOOK, &kept);
        });
        cx.set_global(Held(next, Some(saving)));
    }
}

/// Draw this again when the look changes.
pub fn follow_look<V: 'static>(cx: &mut Context<V>) {
    look(cx);
    cx.observe_global::<Held>(|_, cx| cx.notify()).detach();
}

fn pin_key(project: &str, repo: &str) -> String {
    format!("{project}/{repo}")
}

pub fn pins(project: &str, repo: &str, cx: &mut App) -> Vec<String> {
    look(cx).pins.get(&pin_key(project, repo)).cloned().unwrap_or_default()
}

pub fn pin(project: &str, repo: &str, name: &str, on: bool, cx: &mut App) {
    set_look(cx, |look| {
        let names = look.pins.entry(pin_key(project, repo)).or_default();
        names.retain(|n| n != name);
        if on {
            names.push(name.into());
        }
    });
}

// ---- edits nobody has saved ----

/// `base` is the text as it was last read or saved, and `version` the server's word for it. Opened
/// and untouched is not an edit. They are not kept on disk: one that outlived a reload would be laid
/// over a file that may have moved on.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Draft {
    pub text: SharedString,
    pub base: SharedString,
    pub version: String,
}

impl Draft {
    pub fn dirty(&self) -> bool {
        self.text != self.base
    }
}

/// Whether it is an edit is asked in every frame and answered once: the texts may be long.
struct Kept {
    draft: Draft,
    dirty: bool,
}

/// It says that it changed when a file became an edit or stopped being one, and each word typed as an
/// event.
#[derive(Default)]
pub struct Drafts(BTreeMap<(String, String), Kept>);

/// The text of this file is another.
pub struct Typed {
    pub project: String,
    pub path: String,
}
impl EventEmitter<Typed> for Drafts {}

struct AllDrafts(Entity<Drafts>);
impl Global for AllDrafts {}

pub fn drafts(cx: &mut App) -> Entity<Drafts> {
    if !cx.has_global::<AllDrafts>() {
        let held = cx.new(|_| Drafts::default());
        cx.set_global(AllDrafts(held));
    }
    cx.global::<AllDrafts>().0.clone()
}

impl Drafts {
    pub fn get(&self, project: &str, path: &str) -> Option<&Draft> {
        self.kept(project, path).map(|k| &k.draft)
    }
    fn kept(&self, project: &str, path: &str) -> Option<&Kept> {
        self.0.get(&(project.to_string(), path.to_string()))
    }
    pub fn dirty(&self, project: &str, path: &str) -> bool {
        self.kept(project, path).is_some_and(|k| k.dirty)
    }
    /// True when it is an edit now and was not, or the other way.
    pub fn put(&mut self, project: &str, path: &str, draft: Draft) -> bool {
        let dirty = draft.dirty();
        let was = self.0.insert((project.into(), path.into()), Kept { draft, dirty });
        was.is_some_and(|k| k.dirty) != dirty
    }
    /// What was typed. Nothing when it is what is held already, else as `put` says it.
    pub fn write(&mut self, project: &str, path: &str, text: SharedString) -> Option<bool> {
        let kept = self.0.get_mut(&(project.to_string(), path.to_string())).filter(|k| k.draft.text != text)?;
        kept.draft.text = text;
        let was = std::mem::replace(&mut kept.dirty, kept.draft.dirty());
        Some(was != kept.dirty)
    }
    /// The files of a project with edits in them, sorted.
    pub fn unsaved(&self, project: &str) -> Vec<String> {
        self.0.iter().filter(|((p, _), k)| p == project && k.dirty).map(|((_, path), _)| path.clone()).collect()
    }
    /// The edits of a renamed file, or of everything in a renamed folder, go with it.
    pub fn rename(&mut self, project: &str, from: &str, to: &str) {
        self.0 = std::mem::take(&mut self.0).into_iter().map(|((p, path), d)| if p == project { ((p, remap(&path, from, to)), d) } else { ((p, path), d) }).collect();
    }
    pub fn forget(&mut self, project: &str, path: &str) {
        self.0.retain(|(p, held), _| !(p == project && within(held, path)));
    }
}

// ---- what moved on disk ----

/// Paths that changed. None of them named means too much did to say.
#[derive(Clone, Debug)]
pub struct Moved(pub Option<Vec<String>>);

impl Moved {
    fn read(batch: &Value) -> Self {
        let paths = batch["events"].as_array().into_iter().flatten().filter_map(|e| e["path"].as_str()).map(Into::into).collect();
        Self((batch["overflow"] != true).then_some(paths))
    }
    pub fn touches(&self, path: &str) -> bool {
        self.0.as_ref().is_none_or(|paths| paths.iter().any(|p| p == path))
    }
    /// A repository appeared or went.
    fn repos(&self) -> bool {
        self.0.as_ref().is_none_or(|paths| paths.iter().any(|p| p == ".git" || p.ends_with("/.git")))
    }
}

/// One stream a project, however many views follow it. The last of them to go ends it.
pub struct Watch {
    /// What has moved since the lists were last read again.
    repos: bool,
    settling: Option<Task<()>>,
    _run: Task<()>,
}
impl EventEmitter<Moved> for Watch {}

#[derive(Default)]
struct Watches(HashMap<String, WeakEntity<Watch>>);
impl Global for Watches {}

pub fn watch(project: &str, cx: &mut App) -> Entity<Watch> {
    watch_in(project, "", cx)
}

/// The one that hears about this path: a thread's checkout has a watch of its own, because the
/// project's leaves it out.
pub fn watch_of(project: &str, root: &str, path: &str, cx: &mut App) -> Entity<Watch> {
    watch_in(project, if within(path, root) { root } else { "" }, cx)
}

pub fn watch_in(project: &str, root: &str, cx: &mut App) -> Entity<Watch> {
    // Another server's project of the same name is another project.
    let key = format!("{} {project} {root}", store(cx).read(cx).server().map_or("", |s| &s.id));
    if let Some(held) = cx.default_global::<Watches>().0.get(&key).and_then(WeakEntity::upgrade) {
        return held;
    }
    let (project, root) = (project.to_string(), root.to_string());
    let made = cx.new(|cx| Watch { repos: false, settling: None, _run: cx.spawn(async move |this, cx| run(project, root, this, cx).await) });
    cx.default_global::<Watches>().0.insert(key, made.downgrade());
    made
}

async fn run(project: String, root: String, this: WeakEntity<Watch>, cx: &mut AsyncApp) {
    let mut tries = 0;
    let route = if root.is_empty() { format!("/api/projects/{project}/watch") } else { format!("/api/projects/{project}/watch?under={}", crate::net::encode(&root)) };
    loop {
        let Some(server) = cx.update(|cx| store(cx).read(cx).server().cloned()) else { return };
        let mut parts = crate::net::follow(server, route.clone());
        while let Some(part) = parts.next().await {
            match part {
                Ok(batch) => {
                    tries = 0;
                    if this.update(cx, |w, cx| w.hear(&project, Moved::read(&batch), cx)).is_err() {
                        return;
                    }
                }
                // The project is gone, and asking again will not bring it back.
                Err(error) if error.status == 404 => return,
                Err(_) => {}
            }
        }
        // Whatever happened while nobody was listening is unknown.
        if this.update(cx, |w, cx| w.hear(&project, Moved(None), cx)).is_err() {
            return;
        }
        crate::platform::sleep((1_000u64 << tries).min(30_000), cx).await;
        tries = (tries + 1).min(5);
    }
}

impl Watch {
    fn hear(&mut self, project: &str, moved: Moved, cx: &mut Context<Self>) {
        self.repos |= moved.repos();
        cx.emit(moved);
        // A build writes in bursts; the lists are read again once it has drawn breath.
        let base = format!("/api/projects/{project}");
        self.settling = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(320)).await;
            let _ = this.update(cx, |this, cx| {
                let mut stale = ["tree", "files/", "git/status", "git/diff"].map(|r| format!("{base}/{r}")).to_vec();
                if std::mem::take(&mut this.repos) {
                    stale.push(format!("{base}/git/repos"));
                }
                let stale: Vec<&str> = stale.iter().map(String::as_str).collect();
                store(cx).update(cx, |s, cx| s.invalidate(&stale, cx));
            });
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    #[test]
    fn an_edit_follows_its_file_and_an_untouched_one_is_not_an_edit() {
        let mut held = Drafts::default();
        let draft = |text: &str| Draft { text: text.into(), base: "a".into(), version: "1".into() };
        held.put("p", "src/a.rs", draft("b"));
        held.put("p", "src/clean.rs", draft("a"));
        held.put("other", "src/a.rs", draft("c"));
        assert_eq!(held.unsaved("p"), ["src/a.rs"]);
        held.rename("p", "src", "lib");
        assert_eq!((held.unsaved("p"), held.unsaved("other")), (vec!["lib/a.rs".to_string()], vec!["src/a.rs".to_string()]));
        assert_eq!(held.write("p", "lib/a.rs", "b".into()), None, "it is what is held");
        assert_eq!(held.write("p", "lib/a.rs", "bc".into()), Some(false), "an edit still");
        assert_eq!(held.write("p", "lib/a.rs", "a".into()), Some(true), "typed back to what was read");
        assert_eq!(held.write("p", "lib/a.rs", "b".into()), Some(true));
        held.forget("p", "lib");
        assert!(held.unsaved("p").is_empty() && held.dirty("other", "src/a.rs"));
    }

    #[test]
    fn a_batch_too_big_to_list_touches_everything() {
        let some = Moved::read(&json!({"events": [{"path": "a", "kind": "change"}, {"path": "sub/.git"}], "overflow": false}));
        assert!(some.touches("a") && !some.touches("b") && some.repos());
        let much = Moved::read(&json!({"events": [], "overflow": true}));
        assert!(much.touches("b") && much.repos());
    }
}
