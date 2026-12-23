//! The file library as a file explorer: a tree of folders, the folder being looked at as a list or a
//! grid, and what is selected beside it. It answers the keys and the pointer the way a desktop's
//! own does. The state is here; `list` draws the folder, `side` what stands beside it.

mod list;
pub mod shelf;
mod side;
mod stage;

use crate::{
    disk,
    float::{From, Item, Menu},
    i,
    ide::parts::{Room, confirm},
    net::encode,
    pages::{failed, fetch},
    store::{Tone, store},
    theme::{Colors, colors, px, scale},
    ui::{self, Dim, Input, Look as Face, button, col, icon, key, row, segmented},
};
use gpui_kit::{
    component::{
        input::{InputEvent, InputState},
        slider::{Slider, SliderEvent, SliderState},
    },
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use shelf::{Column, Folder, INFO, Look, Record, SORTS, TILE_STEP, TILES, TREE, Way, sorted};
use stage::Stage;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    rc::Rc,
    sync::Arc,
    time::Duration,
};
use web_time::Instant;

const FILES: &str = "/api/files";
/// Narrower than these, what stands beside the listing is not drawn, whatever was asked for.
const TREE_ROOM: f32 = 640.;
const INFO_ROOM: f32 = 820.;

/// Rows on their way to another folder.
#[derive(Clone)]
struct Carried(Vec<String>, String);

impl Render for Carried {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        ui::carried(&c).child(if self.0.len() == 1 { self.1.clone() } else { ui::plural(self.0.len(), "item") })
    }
}

/// The edge between two panes: the tree's, or the details'.
#[derive(Clone)]
struct Edge(bool);
/// The edge of a column of the list.
#[derive(Clone)]
struct Rule(Column);
struct Nothing;
impl Render for Nothing {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

struct Clip {
    cut: bool,
    items: Vec<Record>,
}

struct Naming {
    id: String,
    old: String,
    input: Entity<InputState>,
    _heard: Subscription,
}

pub struct Library {
    look: Look,
    way: Way,
    query: Entity<InputState>,
    needle: String,
    settling: Option<Task<()>>,
    /// The listing as it was last drawn, which is what the keys walk.
    items: Rc<Vec<Record>>,
    selected: BTreeSet<String>,
    /// Where a range starts, and the row the keys are on.
    anchor: Option<String>,
    at: Option<String>,
    naming: Option<Naming>,
    clip: Option<Clip>,
    uploading: Option<(usize, usize)>,
    /// The look at a file takes the whole explorer, or the whole window.
    wide: bool,
    full: bool,
    facts: Option<bool>,
    thumbs: HashMap<String, Option<Arc<Image>>>,
    open: HashSet<String>,
    /// The folder whose place in the tree was last shown.
    shown_in_tree: Option<String>,
    stage: Option<Entity<Stage>>,
    focus: FocusHandle,
    stage_focus: FocusHandle,
    room: Room,
    list_room: Room,
    scroll: UniformListScrollHandle,
    strip: ScrollHandle,
    letters: (String, Instant),
    /// A column being widened: where the pointer took hold, and how wide it was.
    grip: Option<(f32, f32)>,
    slider: Entity<SliderState>,
}

/// One file or folder to change, and how.
type Write = (&'static str, String, Option<Value>);

impl Library {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let look = Look::load();
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Search the library"));
        cx.subscribe(&query, |this, query, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let typed = query.read(cx).value().trim().to_string();
                this.settling = Some(cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(Duration::from_millis(if typed.is_empty() { 0 } else { 200 })).await;
                    let _ = this.update(cx, |this, cx| {
                        this.needle = typed;
                        cx.notify();
                    });
                }));
                cx.notify();
            }
        })
        .detach();
        let slider = cx.new(|_| SliderState::new().min(*TILES.start()).max(*TILES.end()).step(TILE_STEP).default_value(look.grid_size));
        cx.subscribe(&slider, |this, _, event: &SliderEvent, cx| {
            if let SliderEvent::Change(value) = event {
                let to = value.end();
                this.set_look(cx, |l| l.grid_size = to);
            }
        })
        .detach();
        Self {
            look,
            way: Way::default(),
            query,
            needle: String::new(),
            settling: None,
            items: Rc::default(),
            selected: BTreeSet::new(),
            anchor: None,
            at: None,
            naming: None,
            clip: None,
            uploading: None,
            wide: false,
            full: false,
            facts: None,
            thumbs: HashMap::new(),
            open: HashSet::new(),
            shown_in_tree: None,
            stage: None,
            focus: cx.focus_handle(),
            stage_focus: cx.focus_handle(),
            room: Room::default(),
            list_room: Room::default(),
            scroll: UniformListScrollHandle::new(),
            strip: ScrollHandle::new(),
            letters: (String::new(), Instant::now()),
            grip: None,
            slider,
        }
    }

    fn set_look(&mut self, cx: &mut Context<Self>, edit: impl FnOnce(&mut Look)) {
        let mut next = self.look.clone();
        edit(&mut next);
        next = next.fitted();
        if next != self.look {
            next.save();
            self.look = next;
            cx.notify();
        }
    }

    fn resize_tiles(&mut self, by: f32, window: &mut Window, cx: &mut Context<Self>) {
        self.set_look(cx, |l| l.grid_size += by);
        let to = self.look.grid_size;
        self.slider.update(cx, |s, cx| s.set_value(to, window, cx));
    }

    fn searching(&self) -> bool {
        !self.needle.is_empty()
    }

    fn route(&self) -> String {
        if self.searching() { format!("{FILES}/search?q={}", encode(&self.needle)) } else { format!("{FILES}?parent={}", self.way.here.as_deref().unwrap_or("root")) }
    }

    fn picked(&self) -> Vec<Record> {
        self.items.iter().filter(|r| self.selected.contains(&r.id)).cloned().collect()
    }

    fn place(&self, id: Option<&str>) -> Option<usize> {
        self.items.iter().position(|r| Some(r.id.as_str()) == id)
    }

    /// A picture's own pixels, asked for once it is drawn.
    fn thumb(&mut self, record: &Record, cx: &mut Context<Self>) -> Option<Arc<Image>> {
        if !record.has_thumb() {
            return None;
        }
        if let Some(held) = self.thumbs.get(&record.id) {
            return held.clone();
        }
        self.thumbs.insert(record.id.clone(), None);
        let server = store(cx).read(cx).server().cloned()?;
        let (id, name) = (record.id.clone(), record.name.clone());
        cx.spawn(async move |this, cx| {
            let Ok(bytes) = crate::net::raw(&server, &format!("{FILES}/{id}/content")).await else { return };
            let _ = this.update(cx, |this, cx| {
                this.thumbs.insert(id, crate::ide::preview::sniff(&bytes, &name).map(|f| Arc::new(Image::from_bytes(f, bytes))));
                cx.notify();
            });
        })
        .detach();
        None
    }

    // ---- going about ----

    fn clear_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.query.update(cx, |q, cx| q.set_value("", window, cx));
        (self.needle, self.settling) = (String::new(), None);
        cx.notify();
    }

    /// Into a folder, with one of the things in it selected when it was asked for.
    fn go(&mut self, to: Option<String>, reveal: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        self.clear_search(window, cx);
        self.naming = None;
        self.way.go(to);
        self.selected = reveal.iter().cloned().collect();
        self.anchor = reveal.clone();
        self.at = reveal;
    }

    fn walk(&mut self, forward: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.clear_search(window, cx);
        self.way.step(forward);
        self.selected.clear();
        cx.notify();
    }

    fn up(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(here) = self.way.here.clone() else { return };
        let parent = self.steps(cx).iter().rev().nth(1).and_then(|s| s.0.clone());
        self.go(parent, Some(here), window, cx);
    }

    /// The folders from the top to here.
    fn steps(&self, cx: &App) -> Vec<(Option<String>, String)> {
        let answer = fetch(&format!("{FILES}?parent={}", self.way.here.as_deref().unwrap_or("root")), cx);
        let mut steps = vec![(None, "Library".to_string())];
        steps.extend(answer.iter().flat_map(|a| a["path"].as_array()).flatten().map(|s| (s["id"].as_str().map(String::from), shelf::text(&s["name"]))));
        steps
    }

    fn open_one(&mut self, record: &Record, window: &mut Window, cx: &mut Context<Self>) {
        if record.folder {
            return self.go(Some(record.id.clone()), None, window, cx);
        }
        self.only(&record.id, cx);
        self.widen(true, window, cx);
    }

    fn widen(&mut self, on: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.wide = on;
        window.focus(if on { &self.stage_focus } else { &self.focus }, cx);
        cx.notify();
    }

    // ---- what is selected ----

    fn only(&mut self, id: &str, cx: &mut Context<Self>) {
        self.selected = BTreeSet::from([id.to_string()]);
        self.anchor = Some(id.into());
        self.at = Some(id.into());
        cx.notify();
    }

    fn range(&mut self, to: usize, cx: &mut Context<Self>) {
        let from = self.place(self.anchor.as_deref().or(self.at.as_deref())).unwrap_or(to);
        self.selected = self.items[from.min(to)..=from.max(to)].iter().map(|r| r.id.clone()).collect();
        self.at = Some(self.items[to].id.clone());
        cx.notify();
    }

    fn press(&mut self, n: usize, event: &ClickEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(record) = self.items.get(n).cloned() else { return };
        window.focus(&self.focus, cx);
        let m = event.modifiers();
        // A finger has no double click and no keys: it opens a folder and looks at a file.
        if ui::narrow() || event.click_count() == 2 {
            return self.open_one(&record, window, cx);
        }
        if m.shift {
            return self.range(n, cx);
        }
        if !(m.control || m.platform) {
            return self.only(&record.id, cx);
        }
        if !self.selected.remove(&record.id) {
            self.selected.insert(record.id.clone());
        }
        (self.anchor, self.at) = (Some(record.id.clone()), Some(record.id));
        cx.notify();
    }

    /// A right click is about what is selected, or about what it lands on.
    fn point_at(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.selected.contains(id) {
            self.at = Some(id.into());
        } else {
            self.only(id, cx);
        }
        cx.notify();
    }

    // ---- changing it ----

    fn trouble(title: &str, error: &str, cx: &mut Context<Self>) {
        store(cx).update(cx, |s, cx| s.toast(Tone::Error, title, error, cx));
    }

    /// Every one is tried, the first that was refused is said, and the library is read again once.
    fn each(&mut self, writes: Vec<Write>, failure: &'static str, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            let mut refused = None;
            for (method, path, body) in writes {
                let Ok(call) = this.update(cx, |_, cx| store(cx).update(cx, |s, cx| s.call(method, &path, body, cx))) else { return };
                if let Err(error) = call.await {
                    refused.get_or_insert(error);
                }
            }
            let _ = this.update(cx, |_, cx| {
                store(cx).update(cx, |s, cx| {
                    if let Some(error) = &refused {
                        s.failed(failure, error, cx);
                    }
                    s.invalidate(&[FILES], cx);
                });
            });
        })
        .detach();
    }

    fn move_to(&mut self, ids: Vec<String>, into: Option<String>, cx: &mut Context<Self>) {
        let writes = ids.into_iter().filter(|id| Some(id) != into.as_ref()).map(|id| ("PATCH", format!("{FILES}/{id}"), Some(json!({"parentId": into})))).collect();
        self.each(writes, "Couldn't move everything", cx);
    }

    fn copy_to(&mut self, ids: Vec<String>, into: Option<String>, failure: &'static str, cx: &mut Context<Self>) {
        let writes = ids.into_iter().map(|id| ("POST", format!("{FILES}/{id}/copy"), Some(json!({"parentId": into})))).collect();
        self.each(writes, failure, cx);
    }

    fn dropped(&mut self, carried: &Carried, into: Option<String>, window: &Window, cx: &mut Context<Self>) {
        let m = window.modifiers();
        let ids = carried.0.iter().filter(|id| Some(*id) != into.as_ref()).cloned().collect();
        if m.alt || m.control { self.copy_to(ids, into, "Couldn't copy everything", cx) } else { self.move_to(ids, into, cx) }
    }

    fn paste(&mut self, into: Option<String>, cx: &mut Context<Self>) {
        let Some(clip) = &self.clip else { return };
        let ids = clip.items.iter().map(|r| r.id.clone()).collect();
        if clip.cut {
            self.clip = None;
            self.move_to(ids, into, cx);
        } else {
            self.copy_to(ids, into, "Couldn't copy everything", cx);
        }
        cx.notify();
    }

    fn hold(&mut self, cut: bool, items: Vec<Record>, cx: &mut Context<Self>) {
        self.clip = Some(Clip { cut, items });
        cx.notify();
    }

    fn remove(&mut self, items: Vec<Record>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(first) = items.first() else { return };
        let title = if items.len() == 1 { format!("Delete \u{201c}{}\u{201d}?", first.name) } else { format!("Delete {} items?", items.len()) };
        let detail = if items.iter().any(|r| r.folder) { "Folders are deleted with everything inside them. This cannot be undone." } else { "This cannot be undone." };
        let this = cx.entity().downgrade();
        confirm(title, detail, "Delete", true, window, cx, move |window, cx| {
            let writes = items.iter().map(|r| ("DELETE", format!("{FILES}/{}", r.id), None)).collect();
            let _ = this.update(cx, |this, cx| {
                this.each(writes, "Couldn't delete everything", cx);
                window.focus(&this.focus, cx);
            });
        });
    }

    fn name_it(&mut self, id: &str, old: &str, folder: bool, window: &mut Window, cx: &mut Context<Self>) {
        // The name without its ending, which is the part that changes.
        let stem = old.rfind('.').filter(|n| *n > 0 && !folder).unwrap_or(old.len());
        let input = cx.new(|cx| InputState::new(window, cx).default_value(old.to_string()));
        input.update(cx, |i, cx| {
            i.focus(window, cx);
            i.set_selections(vec![(0..stem, false)], cx);
        });
        let heard = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. } | InputEvent::Blur) {
                this.named(true, window, cx);
            }
        });
        self.naming = Some(Naming { id: id.into(), old: old.into(), input, _heard: heard });
        cx.notify();
    }

    fn named(&mut self, keep: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(naming) = self.naming.take() else { return };
        window.focus(&self.focus, cx);
        cx.notify();
        let typed = naming.input.read(cx).value().trim().to_string();
        if keep && !typed.is_empty() && typed != naming.old {
            self.each(vec![("PATCH", format!("{FILES}/{}", naming.id), Some(json!({"name": typed})))], "Couldn't rename that", cx);
        }
    }

    fn new_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let body = json!({"parentId": self.way.here, "name": "New folder"});
        let call = store(cx).update(cx, |s, cx| s.call("POST", &format!("{FILES}/folder"), Some(body), cx));
        cx.spawn_in(window, async move |this, cx| {
            let result = call.await;
            let _ = this.update_in(cx, |this, window, cx| match result {
                Ok(made) => {
                    store(cx).update(cx, |s, cx| s.invalidate(&[FILES], cx));
                    let made = Record::read(&made);
                    // It is not in the listing yet, and being selected must outlast that.
                    let mut items = (*this.items).clone();
                    items.push(made.clone());
                    this.items = Rc::new(items);
                    this.only(&made.id, cx);
                    this.name_it(&made.id, &made.name, true, window, cx);
                }
                Err(error) => store(cx).update(cx, |s, cx| s.failed("Couldn't create that folder", &error, cx)),
            });
        })
        .detach();
    }

    /// Files with the folders they were in. A folder is made when the first file in it comes.
    fn upload(&mut self, files: Vec<disk::Filed>, into: Option<String>, cx: &mut Context<Self>) {
        let Some(server) = store(cx).read(cx).server().cloned().filter(|_| !files.is_empty()) else { return };
        let total = files.len();
        self.uploading = Some((0, total));
        cx.notify();
        cx.spawn(async move |this, cx| {
            let mut made: HashMap<Vec<String>, Option<String>> = HashMap::from([(Vec::new(), into)]);
            let mut refused = None;
            for (n, (way, file)) in files.into_iter().enumerate() {
                let put = async || {
                    for deep in 1..=way.len() {
                        if made.contains_key(&way[..deep]) {
                            continue;
                        }
                        let body = json!({"parentId": made[&way[..deep - 1]], "name": way[deep - 1]});
                        let folder = crate::net::api(&server, "POST", &format!("{FILES}/folder"), Some(body)).await?;
                        made.insert(way[..deep].to_vec(), folder["id"].as_str().map(String::from));
                    }
                    let parent = made[&way].as_deref().unwrap_or("root");
                    crate::net::upload_to(&server, &format!("{FILES}?parent={parent}"), file.name, file.mime, file.bytes).await
                };
                if let Err(error) = put().await {
                    refused.get_or_insert(error);
                }
                let _ = this.update(cx, |this, cx| {
                    this.uploading = Some((n + 1, total));
                    cx.notify();
                });
            }
            let _ = this.update(cx, |this, cx| {
                this.uploading = None;
                store(cx).update(cx, |s, cx| {
                    if let Some(error) = &refused {
                        s.failed("Couldn't upload everything", error, cx);
                    }
                    s.invalidate(&[FILES], cx);
                });
                cx.notify();
            });
        })
        .detach();
    }

    fn pick_files(&mut self, folder: bool, cx: &mut Context<Self>) {
        let into = self.way.here.clone();
        let picked = if folder {
            disk::pick_folder(cx)
        } else {
            let files = disk::pick(true, cx);
            cx.spawn(async move |_, _| files.await.into_iter().map(|f| (Vec::new(), f)).collect())
        };
        cx.spawn(async move |this, cx| {
            let files = picked.await;
            let _ = this.update(cx, |this, cx| this.upload(files, into, cx));
        })
        .detach();
    }

    /// Files let go of over a folder. A page is only told their names, so there it is not offered.
    #[cfg_attr(target_family = "wasm", allow(unused_variables))]
    fn landed(&mut self, paths: &ExternalPaths, into: Option<String>, cx: &mut Context<Self>) {
        #[cfg(not(target_family = "wasm"))]
        {
            let paths = paths.paths().to_vec();
            let read = cx.background_executor().spawn(async move { disk::gather(&paths) });
            cx.spawn(async move |this, cx| {
                let files = read.await;
                let _ = this.update(cx, |this, cx| this.upload(files, into, cx));
            })
            .detach();
        }
    }

    fn fetched(&mut self, record: &Record, failure: &'static str, cx: &mut Context<Self>, then: impl FnOnce(Vec<u8>, &mut App) + 'static) {
        let Some(server) = store(cx).read(cx).server().cloned() else { return };
        let path = format!("{FILES}/{}/content", record.id);
        cx.spawn(async move |this, cx| {
            let read = crate::net::raw(&server, &path).await;
            let _ = this.update(cx, |_, cx| match read {
                Ok(bytes) => then(bytes, cx),
                Err(error) => Self::trouble(failure, &error.to_string(), cx),
            });
        })
        .detach();
    }

    fn download(&mut self, items: &[Record], cx: &mut Context<Self>) {
        for record in items.iter().filter(|r| !r.folder) {
            let name = record.name.clone();
            self.fetched(record, "Couldn't download that", cx, move |bytes, cx| {
                let saved = disk::save(&name, bytes, cx);
                cx.spawn(async move |cx| {
                    if let Err(error) = saved.await {
                        cx.update(|cx| store(cx).update(cx, |s, cx| s.toast(Tone::Error, "Couldn't download that", &error, cx)));
                    }
                })
                .detach();
            });
        }
    }

    // ---- the keys ----

    fn keys(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let m = event.keystroke.modifiers;
        let (key, held) = (event.keystroke.key.as_str(), m.control || m.platform);
        if self.naming.is_some() {
            return;
        }
        let at = self.place(self.at.as_deref());
        let here = at.map(|n| self.items[n].clone());
        let across = if self.look.grid() { self.across() } else { 1 };
        let last = self.items.len().saturating_sub(1);
        let back = |by: usize| at.map_or(0, |n| n.saturating_sub(by));
        let on = |by: usize| at.map_or(0, |n| n + by);
        let to = match key {
            "up" if m.alt => return self.answered(cx, |this, cx| this.up(window, cx)),
            "left" if m.alt => return self.answered(cx, |this, cx| this.walk(false, window, cx)),
            "right" if m.alt => return self.answered(cx, |this, cx| this.walk(true, window, cx)),
            "down" => Some(on(across)),
            "up" => Some(back(across)),
            "right" if across > 1 => Some(on(1)),
            "left" if across > 1 => Some(back(1)),
            "home" => Some(0),
            "end" => Some(last),
            "pagedown" => Some(on(across * 10)),
            "pageup" => Some(back(across * 10)),
            _ => None,
        };
        if let Some(to) = to {
            cx.stop_propagation();
            let to = to.min(last);
            let Some(id) = self.items.get(to).map(|r| r.id.clone()) else { return };
            self.scroll.scroll_to_item(to / across, ScrollStrategy::Nearest);
            if m.shift {
                self.range(to, cx);
            } else if held {
                self.at = Some(id);
                cx.notify();
            } else {
                self.only(&id, cx);
            }
            return;
        }
        let picked = self.picked();
        let about = if picked.is_empty() { here.iter().cloned().collect() } else { picked };
        let step = TILE_STEP * 2.;
        match (key, here) {
            ("enter", Some(record)) => self.open_one(&record, window, cx),
            ("space", Some(record)) => {
                self.only(&record.id, cx);
                if !record.folder {
                    self.widen(true, window, cx);
                }
            }
            ("backspace", _) if !held && !self.searching() => self.up(window, cx),
            ("delete" | "backspace", _) => self.remove(about, window, cx),
            ("f2", Some(record)) => self.name_it(&record.id, &record.name, record.folder, window, cx),
            ("a", _) if held => self.all(cx),
            ("c", _) if held && !about.is_empty() => self.hold(false, about, cx),
            ("x", _) if held && !about.is_empty() => self.hold(true, about, cx),
            ("v", _) if held && !self.searching() => self.paste(self.way.here.clone(), cx),
            ("=" | "+", _) if held && self.look.grid() => self.resize_tiles(step, window, cx),
            ("-", _) if held && self.look.grid() => self.resize_tiles(-step, window, cx),
            ("f", _) if held => self.query.update(cx, |q, cx| q.focus(window, cx)),
            ("escape", _) => {
                if self.clip.take().is_none() {
                    if !self.selected.is_empty() {
                        self.selected.clear();
                    } else if self.searching() {
                        self.clear_search(window, cx);
                    } else {
                        return;
                    }
                }
                cx.notify();
            }
            _ => {
                let Some(letter) = event.keystroke.key_char.clone().filter(|c| !held && !m.alt && c.chars().count() == 1) else { return };
                let fresh = self.letters.1.elapsed() > Duration::from_millis(700);
                let word = if fresh { letter.to_lowercase() } else { self.letters.0.clone() + &letter.to_lowercase() };
                self.letters = (word.clone(), Instant::now());
                let names: Vec<String> = self.items.iter().map(|r| r.name.clone()).collect();
                let Some(found) = shelf::typed(&names, at, &word) else { return };
                self.scroll.scroll_to_item(found / across, ScrollStrategy::Nearest);
                let id = self.items[found].id.clone();
                self.only(&id, cx);
            }
        }
        cx.stop_propagation();
    }

    fn answered(&mut self, cx: &mut Context<Self>, act: impl FnOnce(&mut Self, &mut Context<Self>)) {
        cx.stop_propagation();
        act(self, cx);
    }

    fn all(&mut self, cx: &mut Context<Self>) {
        self.selected = self.items.iter().map(|r| r.id.clone()).collect();
        cx.notify();
    }

    // ---- what a right click offers ----

    fn menu(this: &WeakEntity<Self>, menu: Menu, cx: &App) -> Menu {
        let Some(held) = this.upgrade() else { return menu };
        let lib = held.read(cx);
        type Act = fn(&mut Library, &mut Window, &mut Context<Library>);
        let act = |label: SharedString, glyph, f: Act| {
            let this = this.clone();
            Item::new(label).glyph(glyph).on_click(move |_, window, cx| {
                let _ = this.update(cx, |this, cx| f(this, window, cx));
            })
        };
        let picked = lib.picked();
        let menu = menu.width(224.);
        if picked.is_empty() {
            let (away, none) = (lib.searching(), lib.items.is_empty());
            let paste = lib.clip.as_ref().map_or("Paste".to_string(), |clip| format!("Paste {}", ui::plural(clip.items.len(), "item")));
            return menu
                .item(act("New folder".into(), i!("folder-plus"), |t, w, cx| t.new_folder(w, cx)).disabled(away))
                .item(act("Upload files\u{2026}".into(), i!("upload"), |t, _, cx| t.pick_files(false, cx)).disabled(away))
                .item(act("Upload a folder\u{2026}".into(), i!("folder-up"), |t, _, cx| t.pick_files(true, cx)).disabled(away))
                .item(act(paste.into(), i!("clipboard-paste"), |t, _, cx| t.paste(t.way.here.clone(), cx)).keys("secondary-v").disabled(away || lib.clip.is_none()))
                .separator()
                .item(act("Select all".into(), i!("square-check"), |t, _, cx| t.all(cx)).keys("secondary-a").disabled(none))
                .item(if lib.look.grid() { act("Show as list".into(), i!("list"), |t, _, cx| t.set_look(cx, |l| l.view = "list".into())) } else { act("Show as grid".into(), i!("layout-grid"), |t, _, cx| t.set_look(cx, |l| l.view = "grid".into())) })
                .item(act("Refresh".into(), i!("refresh-cw"), |_, _, cx| store(cx).update(cx, |s, cx| s.invalidate(&[FILES], cx))));
        }
        let one = (picked.len() == 1).then(|| picked[0].clone());
        let folder = one.as_ref().is_some_and(|r| r.folder);
        menu.when(one.is_some(), |menu| {
            menu.item(
                act(if folder { "Open" } else { "Preview" }.into(), i!("folder-open"), |t, w, cx| {
                    if let Some(r) = t.picked().first().cloned() {
                        t.open_one(&r, w, cx)
                    }
                })
                .keys(if folder { "enter" } else { "space" }),
            )
        })
        .when(lib.searching() && one.is_some(), |menu| {
            menu.item(act("Show in folder".into(), i!("folder-up"), |t, w, cx| {
                if let Some(r) = t.picked().first().cloned() {
                    t.go(r.parent, Some(r.id), w, cx)
                }
            }))
        })
        .when(picked.iter().any(|r| !r.folder), |menu| {
            menu.item(act("Download".into(), i!("download"), |t, _, cx| {
                let picked = t.picked();
                t.download(&picked, cx)
            }))
        })
        .separator()
        .item(act("Cut".into(), i!("scissors"), |t, _, cx| t.hold(true, t.picked(), cx)).keys("secondary-x"))
        .item(act("Copy".into(), i!("copy"), |t, _, cx| t.hold(false, t.picked(), cx)).keys("secondary-c"))
        .when(folder && lib.clip.is_some(), |menu| menu.item(act("Paste into folder".into(), i!("clipboard-paste"), |t, _, cx| t.paste(t.picked().first().map(|r| r.id.clone()), cx))))
        .item(act("Duplicate".into(), i!("copy-plus"), |t, _, cx| {
            let picked = t.picked();
            let into = picked.first().and_then(|r| r.parent.clone());
            t.copy_to(picked.into_iter().map(|r| r.id).collect(), into, "Couldn't duplicate everything", cx)
        }))
        .item(act("Move to\u{2026}".into(), i!("folder-input"), |t, w, cx| t.send_to(false, w, cx)))
        .item(act("Copy to\u{2026}".into(), i!("folder-input"), |t, w, cx| t.send_to(true, w, cx)))
        .when(one.is_some(), |menu| menu.separator().item(act("Rename".into(), i!("pencil"), |t, w, cx| t.rename_picked(w, cx)).keys("f2")))
        .separator()
        .item(act(if picked.len() > 1 { format!("Delete {} items", picked.len()) } else { "Delete".into() }.into(), i!("trash"), |t, w, cx| t.remove(t.picked(), w, cx)).keys("delete").danger())
    }

    fn rename_picked(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(r) = self.picked().first() {
            // The menu gives the focus back as it closes, which would end the naming at once.
            let (id, name, folder) = (r.id.clone(), r.name.clone(), r.folder);
            cx.defer_in(window, move |this, window, cx| this.name_it(&id, &name, folder, window, cx));
        }
    }

    fn view_menu(this: &WeakEntity<Self>, menu: Menu, cx: &App) -> Menu {
        let Some(held) = this.upgrade() else { return menu };
        let look = held.read(cx).look.clone();
        let turn = |label: SharedString, on: bool, f: Rc<dyn Fn(&mut Look)>| {
            let this = this.clone();
            Item::new(label).checked(on).stays().on_click(move |_, _, cx| {
                let _ = this.update(cx, |this, cx| this.set_look(cx, |l| f(l)));
            })
        };
        let mut menu = menu.width(224.).label("Sort by");
        for (sort, label) in SORTS {
            menu = menu.item(turn(label.into(), look.sort == sort, Rc::new(move |l| l.sort = sort)));
        }
        menu = menu
            .item(turn("Descending".into(), look.desc, Rc::new(|l| l.desc = !l.desc)))
            .item(turn("Folders first".into(), look.folders_first, Rc::new(|l| l.folders_first = !l.folders_first)))
            .separator()
            .label("Panes")
            .item(turn("Folder tree".into(), look.tree, Rc::new(|l| l.tree = !l.tree)))
            .item(turn("Details".into(), look.info, Rc::new(|l| l.info = !l.info)))
            .separator();
        if !look.grid() {
            menu = menu.label("List").item(turn("Image thumbnails".into(), look.list_thumbs, Rc::new(|l| l.list_thumbs = !l.list_thumbs)));
            for column in [Column::Modified, Column::Kind, Column::Size] {
                menu = menu.item(turn(format!("{} column", column.label()).into(), look.columns.has(column), Rc::new(move |l| l.columns.turn(column))));
            }
            let this = this.clone();
            return menu.item(Item::new("Reset column widths").on_click(move |_, _, cx| {
                let _ = this.update(cx, |this, cx| this.set_look(cx, |l| l.column_widths = Default::default()));
            }));
        }
        menu = menu
            .label("Grid")
            .item(turn("Names under tiles".into(), look.grid_labels, Rc::new(|l| l.grid_labels = !l.grid_labels)))
            .item(turn("Fill tiles (crop images)".into(), look.crop_thumbs, Rc::new(|l| l.crop_thumbs = !l.crop_thumbs)));
        for (size, label) in [(88., "Small tiles"), (120., "Medium tiles"), (176., "Large tiles"), (256., "Extra large tiles")] {
            menu = menu.item(turn(label.into(), look.grid_size == size, Rc::new(move |l| l.grid_size = size)));
        }
        menu
    }

    // ---- the frame round it ----

    fn toolbar(&mut self, room: f32, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let this = cx.entity().downgrade();
        let away = self.searching();
        let roomy = room >= 544.;
        let typed = !self.query.read(cx).value().is_empty();
        let search = row()
            .h(px(30.))
            .px(px(8.))
            .gap(px(6.))
            .rounded(px(9.))
            .bg(c.well)
            .map(|d| if roomy { d.w(px(224.)) } else { d.w_full() })
            .child(icon(i!("search"), 14., c.muted_fg))
            .child(div().flex_1().min_w_0().text_size(px(13.)).child(Input::new(&self.query).appearance(false)))
            .when(typed, |d| d.child(key("clear-search", i!("x"), "Clear search").dim(Dim::Xs).size(px(20.)).on_click(cx.listener(|this, _, window, cx| this.clear_search(window, cx)))))
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| match e.keystroke.key.as_str() {
                "escape" if !this.query.read(cx).value().is_empty() => {
                    cx.stop_propagation();
                    this.clear_search(window, cx);
                }
                "down" => {
                    cx.stop_propagation();
                    window.focus(&this.focus, cx);
                }
                _ => {}
            }));
        let (menu_of, view_of, uploads) = (this.clone(), this.clone(), this.clone());
        let side = |id: &'static str, glyph, on: bool, tip: &'static str| key(id, glyph, tip).look(if on { Face::Secondary } else { Face::Ghost });
        let bar = row()
            .flex_wrap()
            .p(px(4.))
            .gap(px(4.))
            .border_b_1()
            .border_color(c.border)
            .child(key("back", i!("arrow-left"), "Back (Alt+Left)").disabled(self.way.back.is_empty()).on_click(cx.listener(|this, _, window, cx| this.walk(false, window, cx))))
            .child(key("forward", i!("arrow-right"), "Forward (Alt+Right)").disabled(self.way.on.is_empty()).on_click(cx.listener(|this, _, window, cx| this.walk(true, window, cx))))
            .child(key("up", i!("arrow-up"), "Up a folder (Alt+Up)").disabled(self.way.here.is_none()).on_click(cx.listener(|this, _, window, cx| this.up(window, cx))))
            .child(div().mx(px(4.)).h(px(20.)).w(gpui_kit::px(1.)).bg(c.border))
            .child(if room >= 384. { button("new-folder", "New folder") } else { key("new-folder", i!("folder-plus"), "New folder") }.glyph(i!("folder-plus")).look(Face::Ghost).disabled(away).on_click(cx.listener(|this, _, window, cx| this.new_folder(window, cx))))
            .child(button("upload", "Upload").glyph(i!("upload")).look(Face::Primary).disabled(away).menu_from(From::TopLeft, move |menu, _, _| {
                let item = |label: &'static str, glyph, folder: bool| {
                    let this = uploads.clone();
                    Item::new(label).glyph(glyph).on_click(move |_, _, cx| {
                        let _ = this.update(cx, |this, cx| this.pick_files(folder, cx));
                    })
                };
                menu.width(180.).item(item("Files\u{2026}", i!("upload"), false)).item(item("A folder\u{2026}", i!("folder-up"), true))
            }))
            .child(div().flex_1());
        // Where there is no room beside the keys it has a line of its own under them.
        let (beside, under) = if roomy { (Some(search), None) } else { (None, Some(search)) };
        bar.children(beside).child(segmented("view", ["List", "Grid"], self.look.grid() as usize, move |n, _, cx| {
            let _ = view_of.update(cx, |this, cx| this.set_look(cx, |l| l.view = if n == 0 { "list" } else { "grid" }.into()));
        }))
        .when(self.look.grid() && room >= 800., |d| {
            d.child(
                row()
                    .gap(px(4.))
                    .px(px(4.))
                    .child(key("smaller-tiles", i!("zoom-out"), "Smaller tiles").dim(Dim::Xs).on_click(cx.listener(|this, _, window, cx| this.resize_tiles(-TILE_STEP * 2., window, cx))))
                    .child(div().w(px(96.)).child(Slider::new(&self.slider)))
                    .child(key("larger-tiles", i!("zoom-in"), "Larger tiles").dim(Dim::Xs).on_click(cx.listener(|this, _, window, cx| this.resize_tiles(TILE_STEP * 2., window, cx)))),
            )
        })
        .child(key("view-options", i!("sliders-horizontal"), "View options").menu_from(From::TopRight, move |menu, _, cx| Self::view_menu(&menu_of, menu, cx)))
        .when(room >= TREE_ROOM, |d| d.child(side("tree", i!("panel-left"), self.look.tree, if self.look.tree { "Hide the folder tree" } else { "Show the folder tree" }).on_click(cx.listener(|this, _, _, cx| this.set_look(cx, |l| l.tree = !l.tree)))))
        .when(room >= INFO_ROOM, |d| d.child(side("info", i!("panel-right"), self.look.info, if self.look.info { "Hide details" } else { "Show details" }).on_click(cx.listener(|this, _, _, cx| this.set_look(cx, |l| l.info = !l.info)))))
        .children(under)
        .into_any_element()
    }

    fn address(&mut self, steps: Vec<(Option<String>, String)>, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let bar = row().w_full().min_w_0().h(px(32.)).px(px(8.)).gap(px(4.)).border_b_1().border_color(c.border).bg(c.muted.opacity(0.5)).text_size(px(13.5)).text_color(c.muted_fg);
        if self.searching() {
            return bar.child(div().px(px(4.)).truncate().child(format!("Search results for \u{201c}{}\u{201d} across the library", self.needle))).into_any_element();
        }
        let last = steps.len() - 1;
        let lit = c.primary.opacity(0.1);
        bar.children(steps.into_iter().enumerate().flat_map(|(n, (id, name))| {
            let (to, into, paths_to) = (id.clone(), id.clone(), id);
            let step = row()
                .id(("step", n))
                .min_w_0()
                .gap(px(4.))
                .px(px(4.))
                .py(px(2.))
                .rounded(px(6.))
                .cursor_pointer()
                .hover(|s| s.bg(c.hover))
                .when(n == last, |d| d.font_weight(FontWeight::MEDIUM).text_color(c.foreground))
                .when(n == 0, |d| d.child(icon(i!("library"), 14., c.muted_fg)))
                .child(div().truncate().child(name))
                .drag_over::<Carried>(move |s, _, _, _| s.bg(lit))
                .drag_over::<ExternalPaths>(move |s, _, _, _| s.bg(lit))
                .on_drop(cx.listener(move |this, carried: &Carried, window, cx| this.dropped(carried, into.clone(), window, cx)))
                .on_drop(cx.listener(move |this, paths: &ExternalPaths, _, cx| this.landed(paths, paths_to.clone(), cx)))
                .on_click(cx.listener(move |this, _, window, cx| this.go(to.clone(), None, window, cx)));
            [(n > 0).then(|| icon(i!("chevron-right"), 14., c.muted_fg).into_any_element()), Some(step.into_any_element())]
        }).flatten())
        .into_any_element()
    }

    fn status(&mut self, picked: &[Record], c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let size: i64 = picked.iter().filter(|r| !r.folder).map(|r| r.size).sum();
        let mut words = ui::plural(self.items.len(), "item");
        if !picked.is_empty() {
            words += &format!(" \u{b7} {} selected", picked.len());
            if size > 0 {
                words += &format!(" ({})", shelf::bytes(size));
            }
        }
        row()
            .flex_wrap()
            .w_full()
            .min_h(px(32.))
            .px(px(12.))
            .py(px(4.))
            .gap(px(12.))
            .border_t_1()
            .border_color(c.border)
            .bg(c.muted.opacity(0.5))
            .text_size(px(12.))
            .text_color(c.muted_fg)
            .child(words)
            .when_some(self.uploading, |d, (done, total)| d.child(row().gap(px(4.)).text_color(c.foreground).child(ui::spinner(12., c.foreground)).child(format!("Uploading {} of {total}\u{2026}", (done + 1).min(total)))))
            .when_some(self.clip.as_ref().map(|clip| (clip.items.len(), clip.cut)), |d, (count, cut)| {
                d.child(
                    row().gap(px(4.)).child(format!("{count} {} \u{2014} paste with {}", if cut { "cut" } else { "copied" }, ui::chord("secondary-v"))).child(key("clear-clip", i!("x"), "Clear the clipboard").dim(Dim::Xs).size(px(20.)).on_click(cx.listener(|this, _, _, cx| {
                        this.clip = None;
                        cx.notify();
                    }))),
                )
            })
            .into_any_element()
    }

    /// The edge between two panes, to take hold of.
    fn edge(tree: bool, c: &Colors) -> AnyElement {
        let name = if tree { "tree-edge" } else { "info-edge" };
        div()
            .id(name)
            .group(name)
            .relative()
            .flex_shrink_0()
            .h_full()
            .w(gpui_kit::px(1.))
            .bg(c.border)
            .child(
                div()
                    .id("hold")
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .left(px(-4.))
                    .w(px(9.))
                    .cursor_col_resize()
                    .child(div().absolute().top_0().bottom_0().left(px(3.)).w(px(2.)).bg(c.tint).opacity(0.).group_hover(name, |s| s.opacity(0.6)))
                    .on_drag(Edge(tree), |_, _, _, cx| cx.new(|_| Nothing)),
            )
            .into_any_element()
    }

    /// Bring what is held in step with what the server last said.
    fn settle(&mut self, answer: Option<&Value>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(answer) = answer else { return };
        let list = answer["items"].as_array().into_iter().flatten().map(Record::read).collect();
        self.items = Rc::new(sorted(list, &self.look));
        let naming = self.naming.as_ref().map(|n| n.id.clone());
        let here = |id: &String| self.items.iter().any(|r| &r.id == id) || naming.as_ref() == Some(id);
        self.selected.retain(|id| here(id));
        if self.at.as_ref().is_some_and(|id| !here(id)) {
            self.at = None;
        }
        let picked = self.picked();
        let one = if let [one] = picked.as_slice() { Some(one).filter(|r| !r.folder) } else { None };
        match one {
            Some(record) => {
                let held = self.stage.as_ref().is_some_and(|s| s.read(cx).record.id == record.id);
                if held {
                    // A new name does not start a film again.
                    self.stage.iter().for_each(|s| s.update(cx, |s, _| s.record = record.clone()));
                } else {
                    self.stage = Some(cx.new(|cx| Stage::new(record.clone(), window, cx)));
                }
            }
            None => (self.stage, self.wide) = (None, false),
        }
        if self.stage.is_none() && self.full {
            self.full = false;
            if window.is_fullscreen() {
                window.toggle_fullscreen();
            }
        }
    }
}

impl Render for Library {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let route = self.route();
        let answer = fetch(&route, cx);
        let error = failed(&route, cx).filter(|_| answer.is_none());
        // A folder that went while it was open sends the reader home.
        if error.is_some() && self.way.here.is_some() && !self.searching() {
            (self.way.here, self.way.back) = (None, Vec::new());
            cx.notify();
        }
        self.settle(answer.as_deref(), window, cx);
        if self.full && !window.is_fullscreen() && !crate::platform::IS_WEB {
            self.full = false;
        }
        let steps = self.steps(cx);
        let name = steps.last().map_or("Library".to_string(), |s| s.1.clone());
        let picked = self.picked();
        let room = if self.room.width() == 0. { 800. } else { self.room.width() };
        let folders: Rc<Vec<Folder>> = Rc::new(fetch(&format!("{FILES}/folders"), cx).map(|a| shelf::folders(&a)).unwrap_or_default());
        let (tree, info) = (self.look.tree && room >= TREE_ROOM, self.look.info && room >= INFO_ROOM);
        let toolbar = self.toolbar(room, &c, cx);
        let address = self.address(steps, &c, cx);
        let body = if self.wide && self.stage.is_some() {
            div().size_full().child(self.panel(true, &c, window, cx)).into_any_element()
        } else {
            let wide_tree = self.look.tree_width.min(room * 0.4);
            let left = room - if tree { wide_tree } else { 0. } - 240.;
            let wide_info = self.look.info_width.min(left).min(room * 0.75).max(*INFO.start());
            div()
                .size_full()
                .flex()
                .on_drag_move(cx.listener(move |this, e: &DragMoveEvent<Edge>, _, cx| {
                    let (from, till) = ((e.event.position.x - e.bounds.left()), (e.bounds.right() - e.event.position.x));
                    if e.drag(cx).0 {
                        let to = f32::from(from) / scale();
                        this.set_look(cx, |l| l.tree_width = to.min(*TREE.end()));
                    } else {
                        let to = f32::from(till) / scale();
                        this.set_look(cx, |l| l.info_width = to.min(left.max(*INFO.start())));
                    }
                }))
                .when(tree, |d| d.child(div().id("folders").flex_shrink_0().w(px(wide_tree)).h_full().overflow_y_scroll().p(px(6.)).child(self.tree(&folders, &c, window, cx))).child(Self::edge(true, &c)))
                .child(div().relative().flex_1().min_w(px(200.)).h_full().child(self.list_room.measure(cx)).child(self.listing(answer.is_some(), error, &name, &c, window, cx)))
                .when(info, |d| {
                    let side = if self.stage.is_some() { self.panel(false, &c, window, cx) } else { self.details(&picked, &name, &c, cx) };
                    d.child(Self::edge(false, &c)).child(div().flex_shrink_0().w(px(wide_info)).h_full().child(side))
                })
                .into_any_element()
        };
        let status = self.status(&picked, &c, cx);
        // As tall as the page has room for under its title.
        let tall = (f32::from(window.viewport_size().height) / scale() - 210.).max(384.);
        let page = col().relative().w_full().h(px(tall)).overflow_hidden().rounded(px(16.)).bg(c.well).child(self.room.measure(cx)).child(toolbar).child(address).child(div().flex_1().min_h_0().w_full().child(body)).child(status);
        if !(self.full && self.stage.is_some()) {
            return page.into_any_element();
        }
        let view = window.viewport_size();
        page.child(deferred(anchored().position(point(gpui_kit::px(0.), gpui_kit::px(0.))).child(div().occlude().w(view.width).h(view.height).font_family(crate::theme::FONT).text_color(c.foreground).bg(c.background).child(self.panel(true, &c, window, cx)))).with_priority(1)).into_any_element()
    }
}
