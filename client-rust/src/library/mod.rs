//! The file library, opened over the page from the composer and laid out as the Finder is: a sidebar of
//! folders, a toolbar, one folder as icons, a list, columns or a gallery, and Quick Look on one file.
//! Files are uploaded, sorted out and attached here, and nowhere else. It answers the keys and the
//! pointer the way a desktop's own explorer does. The state is here; `frame` draws what stands round
//! the folder, `views` the folder itself, `side` the look at one file.

mod frame;
pub mod shelf;
mod side;
mod stage;
mod views;

use crate::{
    disk,
    float::{self, Item, Menu},
    i,
    ide::parts::{Room, confirm},
    keys::{Back, Forward, NextTab, PreviousTab},
    net::encode,
    pages::{failed, fetch},
    sheet,
    store::{Tone, store},
    theme::{colors, px},
    ui::{self, col},
};
use gpui_kit::{
    component::{
        input::{InputEvent, InputState},
        slider::{SliderEvent, SliderState},
    },
    prelude::FluentBuilder as _,
    *,
};
use serde_json::{Value, json};
use shelf::{ICON_STEP, ICONS, Look, Record, View, Way, sorted};
use stage::Stage;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    rc::Rc,
    sync::Arc,
    time::Duration,
};
use crate::instant::Instant;

const FILES: &str = "/api/files";
/// What a search found is scrolled as if it were a folder of this name.
const FOUND: &str = "?";

/// Rows on their way to another folder.
#[derive(Clone)]
struct Carried(Vec<String>, String);

impl Render for Carried {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        ui::carried(&c).child(if self.0.len() == 1 { self.1.clone() } else { ui::plural(self.0.len(), "item") })
    }
}

/// What a file shows of itself on its icon.
#[derive(Clone)]
enum Peek {
    Picture(Arc<Image>),
    Words(SharedString),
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

type Attach = Rc<dyn Fn(Vec<Record>, &mut Window, &mut App)>;

pub struct Library {
    /// What is done with the files that are chosen, and the sheet this stands in.
    done: Attach,
    sheet: u64,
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
    /// Quick Look is open, or fills the whole window.
    wide: bool,
    full: bool,
    facts: bool,
    peeks: HashMap<String, Option<Peek>>,
    stage: Option<Entity<Stage>>,
    focus: FocusHandle,
    stage_focus: FocusHandle,
    /// The keyboard is on what is in the folder, so the thing it is on is shown even where nothing is selected.
    keyed: bool,
    /// Where that thing was drawn, for its menu.
    seat: ui::Seat,
    /// The folders of the sidebar have the keys, on this one, or on the one that is open.
    tree_focus: FocusHandle,
    tree_at: Option<Option<String>>,
    tree_scroll: ScrollHandle,
    room: Room,
    list_room: Room,
    /// How far each folder is scrolled.
    scrolls: HashMap<Option<String>, UniformListScrollHandle>,
    strip: ScrollHandle,
    columns_at: ScrollHandle,
    columns_drawn: usize,
    /// The folders of the sidebar that are open, and the one whose place in it was last shown.
    open: HashSet<String>,
    shown_in_tree: Option<String>,
    letters: (String, Instant),
    slider: Entity<SliderState>,
}

/// One file or folder to change, and how.
type Write = (&'static str, String, Option<Value>);

/// Open the explorer over the page. `done` is given the files that are chosen.
pub fn open(done: impl Fn(Vec<Record>, &mut Window, &mut App) + 'static, window: &mut Window, cx: &mut App) {
    let library = cx.new(|cx| Library::new(done, window, cx));
    let own = library.clone();
    let id = sheet::open(1160., library.clone().into(), move |window, cx| {
        // The whole window is given back before the sheet goes.
        if !own.update(cx, |l, cx| l.full && l.step_out(window, cx)) {
            sheet::close(own.read(cx).sheet, window, cx)
        }
    }, window, cx);
    library.update(cx, |l, cx| {
        l.sheet = id;
        window.focus(&l.focus, cx);
    });
}

impl Library {
    pub fn new(done: impl Fn(Vec<Record>, &mut Window, &mut App) + 'static, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        let look = Look::load();
        let query = cx.new(|cx| InputState::new(window, cx).placeholder("Search"));
        cx.subscribe(&query, |this, query, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let typed = query.read(cx).value().trim().to_string();
                this.settling = Some(cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(Duration::from_millis(if typed.is_empty() { 0 } else { 200 })).await;
                    let _ = this.update(cx, |this, cx| {
                        this.needle = typed;
                        this.scrolls.remove(&Some(FOUND.into()));
                        cx.notify();
                    });
                }));
                cx.notify();
            }
        })
        .detach();
        let slider = cx.new(|_| SliderState::new().min(*ICONS.start()).max(*ICONS.end()).step(ICON_STEP).default_value(look.size));
        cx.subscribe(&slider, |this, _, event: &SliderEvent, cx| {
            if let SliderEvent::Change(value) = event {
                let to = value.end();
                this.set_look(cx, |l| l.size = to);
            }
        })
        .detach();
        Self {
            done: Rc::new(done),
            sheet: 0,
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
            facts: false,
            peeks: HashMap::new(),
            stage: None,
            focus: cx.focus_handle().tab_stop(true),
            stage_focus: cx.focus_handle().tab_stop(true),
            keyed: false,
            seat: Default::default(),
            tree_focus: cx.focus_handle().tab_stop(true),
            tree_at: None,
            tree_scroll: ScrollHandle::new(),
            room: Room::default(),
            list_room: Room::default(),
            scrolls: HashMap::new(),
            strip: ScrollHandle::new(),
            columns_at: ScrollHandle::new(),
            columns_drawn: 0,
            open: HashSet::new(),
            shown_in_tree: None,
            letters: (String::new(), Instant::now()),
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

    fn resize_icons(&mut self, by: f32, window: &mut Window, cx: &mut Context<Self>) {
        self.set_look(cx, |l| l.size += by);
        let to = self.look.size;
        self.slider.update(cx, |s, cx| s.set_value(to, window, cx));
    }

    fn searching(&self) -> bool {
        !self.needle.is_empty()
    }

    fn route(&self) -> String {
        if self.searching() { format!("{FILES}/search?q={}", encode(&self.needle)) } else { format!("{FILES}?parent={}", self.way.here.as_deref().unwrap_or("root")) }
    }

    /// What is in a folder, in the reader's order, once the server has said.
    fn listing(&self, folder: Option<&str>, cx: &App) -> Option<Vec<Record>> {
        let answer = fetch(&format!("{FILES}?parent={}", folder.unwrap_or("root")), cx)?;
        Some(sorted(answer["items"].as_array().into_iter().flatten().map(Record::read).collect(), &self.look))
    }

    /// To the folder something stands in, when it is in another column than the reader is.
    fn bring(&mut self, record: &Record, window: &mut Window, cx: &mut Context<Self>) {
        if self.searching() || record.parent == self.way.here {
            return;
        }
        if let Some(list) = self.listing(record.parent.as_deref(), cx) {
            self.go(record.parent.clone(), None, window, cx);
            self.items = Rc::new(list);
        }
    }

    fn picked(&self) -> Vec<Record> {
        self.items.iter().filter(|r| self.selected.contains(&r.id)).cloned().collect()
    }

    /// The files among what is selected: a folder is not attached.
    fn chosen(&self) -> Vec<Record> {
        self.picked().into_iter().filter(|r| !r.folder).collect()
    }

    fn attach(&mut self, files: Vec<Record>, window: &mut Window, cx: &mut Context<Self>) {
        if files.is_empty() {
            return;
        }
        let (sheet, done) = (self.sheet, self.done.clone());
        window.defer(cx, move |window, cx| {
            sheet::close(sheet, window, cx);
            done(files, window, cx);
        });
    }

    /// Into a folder, or a file attached with whatever is selected beside it.
    fn choose(&mut self, record: &Record, window: &mut Window, cx: &mut Context<Self>) {
        if record.folder {
            return self.open_one(record, window, cx);
        }
        let files = if self.selected.contains(&record.id) { self.chosen() } else { vec![record.clone()] };
        self.attach(files, window, cx);
    }

    fn place(&self, id: Option<&str>) -> Option<usize> {
        self.items.iter().position(|r| Some(r.id.as_str()) == id)
    }

    /// What is in a file, asked for once its icon is drawn.
    fn peek(&mut self, record: &Record, cx: &mut Context<Self>) -> Option<Peek> {
        let words = record.has_words();
        if !words && !record.has_thumb() {
            return None;
        }
        if let Some(held) = self.peeks.get(&record.id) {
            return held.clone();
        }
        self.peeks.insert(record.id.clone(), None);
        let server = store(cx).read(cx).server().cloned()?;
        let (id, name) = (record.id.clone(), record.name.clone());
        cx.spawn(async move |this, cx| {
            let Ok(bytes) = crate::net::raw(&server, &format!("{FILES}/{id}/content")).await else { return };
            let seen = if words {
                let text: Vec<String> = String::from_utf8_lossy(&bytes).lines().take(18).map(|l| l.chars().take(90).collect()).collect();
                Some(Peek::Words(text.join("\n").into()))
            } else {
                crate::ide::preview::sniff(&bytes, &name).map(|f| Peek::Picture(Arc::new(Image::from_bytes(f, bytes))))
            };
            let _ = this.update(cx, |this, cx| {
                this.peeks.insert(id, seen);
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
        self.tree_at = None;
        self.selected = reveal.iter().cloned().collect();
        self.anchor = reveal.clone();
        self.at = reveal;
        window.focus(&self.focus, cx);
    }

    fn walk(&mut self, forward: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.clear_search(window, cx);
        self.way.step(forward);
        self.tree_at = None;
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

    /// One step back from the look at a file. Whether there was one to take.
    fn step_out(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.full {
            self.fill_window(window, cx);
        } else if self.wide {
            self.widen(false, window, cx);
        } else {
            return false;
        }
        true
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

    fn press(&mut self, record: &Record, event: &ClickEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(n) = self.place(Some(&record.id)) else { return };
        if self.wide {
            return self.only(&record.id, cx);
        }
        window.focus(&self.focus, cx);
        let m = event.modifiers();
        // A finger has no double click and no keys: it opens a folder, and selects files one by one.
        let finger = ui::narrow();
        let opens = if finger { record.folder } else { event.click_count() == 2 };
        if opens {
            return self.choose(record, window, cx);
        }
        if m.shift {
            return self.range(n, cx);
        }
        if !(m.control || m.platform || finger) {
            return self.only(&record.id, cx);
        }
        self.turn(n, cx);
    }

    /// Into the selection, or out of it, and the others stay as they are.
    fn turn(&mut self, n: usize, cx: &mut Context<Self>) {
        let Some(id) = self.items.get(n).map(|r| r.id.clone()) else { return };
        if !self.selected.remove(&id) {
            self.selected.insert(id.clone());
        }
        (self.anchor, self.at) = (Some(id.clone()), Some(id));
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

    fn trouble(title: &str, error: &str, cx: &mut App) {
        store(cx).update(cx, |s, cx| s.toast(Tone::Error, title, error, cx));
    }

    /// Every one is tried, the first that was refused is said, and the library is read again once. It
    /// goes on after the explorer is closed.
    fn each(&mut self, writes: Vec<Write>, failure: &'static str, cx: &mut Context<Self>) {
        cx.spawn(async move |_, cx| {
            let mut refused = None;
            for (method, path, body) in writes {
                let call = cx.update(|cx| store(cx).update(cx, |s, cx| s.call(method, &path, body, cx)));
                if let Err(error) = call.await {
                    refused.get_or_insert(error);
                }
            }
            cx.update(|cx| {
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
                cx.notify();
            });
            // The explorer may have been closed since.
            cx.update(|cx| {
                store(cx).update(cx, |s, cx| {
                    if let Some(error) = &refused {
                        s.failed("Couldn't upload everything", error, cx);
                    }
                    s.invalidate(&[FILES], cx);
                });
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
        cx.spawn(async move |_, cx| {
            let read = crate::net::raw(&server, &path).await;
            cx.update(|cx| match read {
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
        if float::menu_key(&event.keystroke)
            && let Some(record) = &here
        {
            cx.stop_propagation();
            self.point_at(&record.id, cx);
            let (this, seat) = (cx.entity().downgrade(), self.seat.get());
            // It reads what is selected, which this is still at work on.
            return window.defer(cx, move |window, cx| float::menu_by_key(seat, Rc::new(move |menu, _, cx| Self::menu(&this, menu, cx)), window, cx));
        }
        let columns = self.view() == View::Columns;
        let to = match key {
            "up" if m.alt => return self.answered(cx, |this, cx| this.up(window, cx)),
            "left" if m.alt => return self.answered(cx, |this, cx| this.walk(false, window, cx)),
            "right" if m.alt => return self.answered(cx, |this, cx| this.walk(true, window, cx)),
            // From column to column.
            "left" if columns => return self.answered(cx, |this, cx| this.up(window, cx)),
            "right" if columns => {
                return self.answered(cx, |this, cx| {
                    let Some(folder) = here.filter(|r| r.folder) else { return };
                    let first = this.listing(Some(&folder.id), cx).and_then(|l| l.first().map(|r| r.id.clone()));
                    this.go(Some(folder.id), first, window, cx)
                });
            }
            // One thing under another has nothing beside it.
            "left" | "right" if self.view() == View::List => None,
            _ => views::beside(at, self.items.len(), self.across(), key),
        };
        if let Some(to) = to {
            cx.stop_propagation();
            let Some(id) = self.items.get(to).map(|r| r.id.clone()) else { return };
            self.reveal(to);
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
        match (key, here) {
            ("enter", Some(record)) => self.choose(&record, window, cx),
            // With the arrows that only go there, one thing after another comes into the selection.
            ("space", Some(_)) if held => at.into_iter().for_each(|n| self.turn(n, cx)),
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
            ("=" | "+", _) if held => self.resize_icons(ICON_STEP * 2., window, cx),
            ("-", _) if held => self.resize_icons(-ICON_STEP * 2., window, cx),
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
                self.reveal(found);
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

    /// What one of the app's own chords does here. Under Quick Look, or while a name is written, nothing.
    fn instead(&mut self, cx: &mut Context<Self>, act: impl FnOnce(&mut Self, &mut Context<Self>)) {
        cx.stop_propagation();
        if !self.wide && self.naming.is_none() {
            act(self, cx);
        }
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
                .item(act("Refresh".into(), i!("refresh-cw"), |_, _, cx| store(cx).update(cx, |s, cx| s.invalidate(&[FILES], cx))));
        }
        let one = (picked.len() == 1).then(|| picked[0].clone());
        let folder = one.as_ref().is_some_and(|r| r.folder);
        let files = picked.iter().filter(|r| !r.folder).count();
        menu.when(files > 0, |menu| menu.item(act(attach_words(files).into(), i!("paperclip"), |t, w, cx| t.attach(t.chosen(), w, cx)).keys("enter")).separator()).when(one.is_some(), |menu| {
            menu.item(
                act(if folder { "Open" } else { "Quick Look" }.into(), if folder { i!("folder-open") } else { i!("eye") }, |t, w, cx| {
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
        .when(files > 0, |menu| {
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
        // A gallery always has something large in it.
        let gallery = self.view() == View::Gallery;
        if gallery && self.selected.is_empty() {
            let first = self.items.first().map(|r| r.id.clone());
            self.selected.extend(first.clone());
            (self.anchor, self.at) = (first.clone(), first);
        }
        let picked = self.picked();
        let one = if let [one] = picked.as_slice() { Some(one).filter(|r| (self.wide || gallery) && !r.folder) } else { None };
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

fn attach_words(files: usize) -> String {
    if files > 1 { format!("Attach {files} files") } else { "Attach".into() }
}

impl Render for Library {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let route = self.route();
        let answer = fetch(&route, cx);
        let error = failed(&route, cx).filter(|_| answer.is_none());
        let reading = answer.is_none() && error.is_none();
        // A folder that went while it was open sends the reader home.
        if error.is_some() && self.way.here.is_some() && !self.searching() {
            (self.way.here, self.way.back) = (None, Vec::new());
            cx.notify();
        }
        self.settle(answer.as_deref(), window, cx);
        if self.full && !window.is_fullscreen() && !crate::platform::IS_WEB && !cfg!(target_os = "android") {
            self.full = false;
        }
        // One height whatever is in it, so going from folder to folder moves nothing.
        let page = div().relative().w_full().h(sheet::cap(true, window).min(px(760.))).overflow_hidden().child(self.room.measure(cx));
        // These chords are the tabs' too, which would move about under the sheet.
        let page = page
            .capture_action(cx.listener(|this, _: &Back, window, cx| this.instead(cx, |this, cx| this.walk(false, window, cx))))
            .capture_action(cx.listener(|this, _: &Forward, window, cx| this.instead(cx, |this, cx| this.walk(true, window, cx))))
            .capture_action(cx.listener(|this, _: &PreviousTab, window, cx| this.instead(cx, |this, cx| if crate::platform::IS_WEB || cfg!(target_os = "android") { this.up(window, cx) })))
            .capture_action(cx.listener(|this, _: &NextTab, _, cx| this.instead(cx, |_, _| {})));
        if !self.wide {
            let steps = self.steps(cx);
            let name = steps.last().map_or("Library".to_string(), |s| s.1.clone());
            let picked = self.picked();
            let room = if self.room.width() == 0. { 1100. } else { self.room.width() };
            let shown = self.look.sidebar && room >= frame::SIDEBAR_ROOM && !ui::narrow();
            let sidebar = shown.then(|| self.sidebar(&c, window, cx));
            let toolbar = self.toolbar(&name, reading, room, shown, &c, cx);
            let contents = self.contents(answer.is_some(), error, &name, window, cx);
            let foot = self.foot(steps, &picked, reading, &c, cx);
            let main = col().flex_1().min_w_0().h_full().child(toolbar).child(div().relative().flex_1().min_h_0().w_full().child(self.list_room.measure(cx)).child(contents)).child(foot);
            return page.child(div().flex().size_full().children(sidebar).child(main)).into_any_element();
        }
        let panel = self.panel(&c, window, cx);
        if !self.full {
            return page.child(panel).into_any_element();
        }
        let view = window.viewport_size();
        page.child(deferred(anchored().position(point(gpui_kit::px(0.), gpui_kit::px(0.))).child(div().occlude().w(view.width).h(view.height).font_family(crate::theme::FONT).text_color(c.foreground).bg(c.background).child(panel))).with_priority(1)).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use std::cell::RefCell;

    #[gpui_kit::test]
    fn what_is_attached_is_the_files_selected_and_never_a_folder(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::init(cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let cx = cx.add_empty_window();
        let given: Rc<RefCell<Vec<String>>> = Rc::default();
        let taken = given.clone();
        let library = cx.update(|window, cx| cx.new(|cx| Library::new(move |files, _, _| taken.borrow_mut().extend(files.into_iter().map(|r| r.id)), window, cx)));
        let items = [("folder", true), ("one", false), ("two", false), ("three", false)].map(|(id, folder)| Record { id: id.into(), name: id.into(), folder, ..Default::default() });
        let mut choose = |n: usize| {
            let items = items.clone();
            cx.update(|window, cx| {
                library.update(cx, |l, cx| {
                    l.items = Rc::new(items.to_vec());
                    l.selected = ["folder", "one", "two"].map(String::from).into();
                    l.choose(&items[n], window, cx);
                })
            });
            cx.run_until_parked();
            given.take()
        };
        assert_eq!(choose(1), ["one", "two"]);
        assert_eq!(choose(3), ["three"]);
        assert!(choose(0).is_empty());
        library.read_with(cx, |l, _| assert_eq!(l.way.here.as_deref(), Some("folder")));
    }
}
