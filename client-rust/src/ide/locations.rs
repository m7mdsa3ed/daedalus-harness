//! The repository's named places: branches here and elsewhere, tags and stashes. A press finds the
//! place in the history; the key beside it goes there. Nothing is read whole: a shut group asks for
//! nothing and an open one for a page at a time.

use super::{
    parts::{confirm, foot, nothing, prompt, rows_coming, tick, trouble},
    scm::{Scm, Ticks},
    state::{pin, pins},
    walk::{self, Walked as _},
};
use crate::{
    cursor::Step,
    float::{Item, Menu},
    i,
    motion,
    net::encode,
    pages::{failed, fetch},
    theme::{Colors, MONO, px},
    ui::{Dim, Glyph, Input, Look, button, col, icon, key, resting, row, time},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Kind {
    Local,
    Remote,
    Tag,
}

const KINDS: [Kind; 3] = [Kind::Local, Kind::Remote, Kind::Tag];
const PAGE: usize = 30;

impl Kind {
    fn word(self) -> &'static str {
        ["local", "remote", "tag"][self as usize]
    }
    fn title(self) -> &'static str {
        ["Local branches", "Remote branches", "Tags"][self as usize]
    }
}

/// What a line of the places is. One that is pinned stands at the top too.
#[derive(Clone, Debug, PartialEq)]
pub enum Spot {
    Head(Kind),
    Place { kind: Kind, top: bool, name: String },
}

/// When a stash was made and what it says, and which of those it is that say the same. Its number is another as
/// soon as one is made or dropped.
pub type Stash = (i64, String, usize);

fn stash_of(list: &[Value], n: usize) -> Stash {
    let own = |s: &Value| (s["at"].as_i64().unwrap_or(0), s["message"].as_str().unwrap_or_default().to_string());
    let (at, words) = own(&list[n]);
    let same = list[..n].iter().filter(|s| s["at"].as_i64().unwrap_or(0) == at && s["message"].as_str().unwrap_or_default() == words).count();
    (at, words, same)
}

/// Whether each group is open, and how many pages of it have been asked for.
#[derive(Clone)]
pub struct Groups([(bool, usize); 3]);

impl Default for Groups {
    fn default() -> Self {
        Self([(true, 1), (false, 1), (false, 1)])
    }
}

impl Groups {
    /// Another filter starts every list from its top.
    pub fn rewind(&mut self) {
        self.0.iter_mut().for_each(|g| g.1 = 1);
    }
}

/// What the bulk delete says it is about.
fn named(ticks: &Ticks) -> String {
    let names: Vec<&str> = ticks.iter().take(8).map(|(_, n)| n.as_str()).collect();
    let more = if ticks.len() > 8 { format!(" and {} more", ticks.len() - 8) } else { String::new() };
    format!("{}{more}. Branches git considers unmerged are refused; tags are local only.", names.join(", "))
}

/// The ones a route has read, over as many pages as were asked for, and how many there are.
struct Names {
    names: Vec<String>,
    total: Option<usize>,
    waiting: bool,
    error: bool,
}

impl Scm {
    fn names(&self, kind: Kind, cx: &App) -> Names {
        let mut out = Names { names: Vec::new(), total: None, waiting: false, error: false };
        for page in 0..self.groups.0[kind as usize].1 {
            let q = if self.filter.is_empty() { String::new() } else { format!("&q={}", encode(&self.filter)) };
            let route = self.route(&format!("refs?kind={}&offset={}&limit={PAGE}{q}", kind.word(), page * PAGE), cx);
            let Some(found) = fetch(&route, cx) else {
                out.error = failed(&route, cx).is_some();
                out.waiting = !out.error;
                break;
            };
            out.total = out.total.or(found["total"].as_u64().map(|n| n as usize));
            out.names.extend(found["items"].as_array().into_iter().flatten().filter_map(Value::as_str).map(String::from));
        }
        out
    }

    fn checkout(&mut self, name: &str, remote: bool, cx: &mut Context<Self>) {
        self.write("checkout", if remote { json!({"branch": name, "track": true}) } else { json!({"branch": name}) }, cx);
    }

    fn drop_ref(&mut self, kind: Kind, name: String, cx: &mut Context<Self>) {
        let repo = self.repo.clone();
        self.write_then(if kind == Kind::Tag { "delete-tag" } else { "delete-branch" }, json!({"branch": name}), cx, move |this, done, _, cx| {
            if done.is_some() && kind == Kind::Local {
                pin(&this.project, &repo, &name, false, cx);
            }
        });
    }

    fn ask_drop(&mut self, kind: Kind, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let this = cx.entity().downgrade();
        let (title, detail) = if kind == Kind::Tag { (format!("Delete tag {name}?"), "Only the local tag is deleted.") } else { (format!("Delete branch {name}?"), "Git refuses if it has commits that are not merged anywhere else.") };
        confirm(title, detail, "Delete", true, window, cx, move |_, cx| {
            let _ = this.update(cx, |this, cx| this.drop_ref(kind, name.clone(), cx));
        });
    }

    /// One at a time, and the first refusal stops the run: what is gone stays gone.
    fn drop_ticked(&mut self, cx: &mut Context<Self>) {
        let Some((kind, name)) = self.ticks.first().cloned() else { return };
        let repo = self.repo.clone();
        self.write_then(if kind == Kind::Tag { "delete-tag" } else { "delete-branch" }, json!({"branch": name}), cx, move |this, done, _, cx| {
            if done.is_some() {
                this.ticks.remove(&(kind, name.clone()));
                if kind == Kind::Local {
                    pin(&this.project, &repo, &name, false, cx);
                }
                this.drop_ticked(cx);
            }
        });
    }

    fn rename(&mut self, name: String, to: String, cx: &mut Context<Self>) {
        let repo = self.repo.clone();
        self.write_then("rename-branch", json!({"branch": name, "to": to}), cx, move |this, done, _, cx| {
            // A pin goes with its branch.
            if done.is_some() && pins(&this.project, &repo, cx).contains(&name) {
                pin(&this.project, &repo, &name, false, cx);
                pin(&this.project, &repo, &to, true, cx);
            }
        });
    }

    /// What a right click offers on a place. Merge and rebase name both branches, because into what
    /// is the question.
    fn place_menu(menu: Menu, this: &WeakEntity<Self>, name: &str, kind: Kind, head: Option<&str>, pinned: bool) -> Menu {
        let act = |glyph: Glyph, label: String, f: fn(&mut Self, String, &mut Window, &mut Context<Self>)| {
            let (this, name) = (this.clone(), name.to_string());
            Item::new(label).glyph(glyph).on_click(move |_, window, cx| {
                let _ = this.update(cx, |this, cx| f(this, name.clone(), window, cx));
            })
        };
        let menu = menu.width(340.);
        if kind == Kind::Tag {
            return menu.item(act(i!("trash"), format!("Delete tag {name}\u{2026}"), |t, name, window, cx| t.ask_drop(Kind::Tag, name, window, cx)).danger());
        }
        let current = head == Some(name);
        let mut menu = menu;
        if !current {
            menu = if kind == Kind::Remote { menu.item(act(i!("cloud-download"), "Check out as tracking branch".into(), |t, n, _, cx| t.checkout(&n, true, cx))) } else { menu.item(act(i!("log-in"), "Check out".into(), |t, n, _, cx| t.checkout(&n, false, cx))) };
            if let Some(head) = head {
                menu = menu.separator().item(act(i!("git-merge"), format!("Merge {name} into {head}"), |t, n, _, cx| t.write("merge", json!({"branch": n}), cx))).item(act(i!("git-commit-horizontal"), format!("Rebase {head} onto {name}\u{2026}"), |t, n, window, cx| {
                    let this = cx.entity().downgrade();
                    let head = t.branch.clone().unwrap_or_default();
                    confirm(format!("Rebase {head} onto {n}?"), "Rewrites the commits of the current branch. If it conflicts, the rebase is aborted and nothing changes.", "Rebase", false, window, cx, move |_, cx| {
                        let _ = this.update(cx, |this, cx| this.write("rebase", json!({"branch": n}), cx));
                    });
                }));
            }
        }
        if kind == Kind::Local {
            menu = menu.separator().item(act(if pinned { i!("pin-off") } else { i!("pin") }, if pinned { "Unpin" } else { "Pin to top" }.into(), |t, n, _, cx| t.turn_pin(&n, cx))).item(act(i!("pencil"), "Rename\u{2026}".into(), |_, n, window, cx| {
                let this = cx.entity().downgrade();
                prompt(format!("Rename {n}"), &n.clone(), "Rename", window, cx, move |to, _, cx| {
                    if to != n {
                        let _ = this.update(cx, |this, cx| this.rename(n.clone(), to, cx));
                    }
                });
            }));
            if !current {
                menu = menu.item(act(i!("trash"), "Delete\u{2026}".into(), |t, n, window, cx| t.ask_drop(Kind::Local, n, window, cx)).danger());
            }
        }
        menu
    }

    fn turn_pin(&mut self, name: &str, cx: &mut Context<Self>) {
        let on = pins(&self.project, &self.repo, cx).iter().any(|n| n == name);
        pin(&self.project, &self.repo, name, !on, cx);
        cx.notify();
    }

    fn turn_tick(&mut self, at: (Kind, String), cx: &mut Context<Self>) {
        if !self.ticks.remove(&at) {
            self.ticks.insert(at);
        }
        cx.notify();
    }

    fn turn_kind(&mut self, kind: Kind, cx: &mut Context<Self>) {
        self.groups.0[kind as usize].0 ^= true;
        cx.notify();
    }

    /// Show where it is in the history.
    fn find_place(&mut self, kind: Kind, name: &str, cx: &mut Context<Self>) {
        let shown = if kind == Kind::Tag { format!("tag: {name}") } else { name.to_string() };
        self.find(&shown, cx);
    }

    /// The pinned branches that the filter leaves.
    fn pinned(&self, held: &[String], cx: &App) -> Vec<String> {
        let typed = self.filter_input.read(cx).value().trim().to_lowercase();
        held.iter().filter(|n| n.to_lowercase().contains(&typed)).cloned().collect()
    }

    /// Everything the arrows go to, as it is drawn.
    fn stops(&self, held: &[String], cx: &App) -> Vec<Spot> {
        let mut out: Vec<Spot> = self.pinned(held, cx).into_iter().map(|name| Spot::Place { kind: Kind::Local, top: true, name }).collect();
        for kind in KINDS {
            out.push(Spot::Head(kind));
            if self.groups.0[kind as usize].0 {
                out.extend(self.names(kind, cx).names.into_iter().map(|name| Spot::Place { kind, top: false, name }));
            }
        }
        out
    }

    /// The arrows come in at the branch that is checked out.
    fn first_stop(&self, stops: &[Spot]) -> usize {
        stops.iter().position(|s| matches!(s, Spot::Place { kind: Kind::Local, name, .. } if self.branch.as_ref() == Some(name))).unwrap_or(0)
    }

    /// The keys of the places. Enter finds one in the history, with Ctrl or Cmd it goes there, Space ticks it, and
    /// Delete asks first.
    fn places_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let held = pins(&self.project, &self.repo, cx);
        let stops = self.stops(&held, cx);
        let (len, first) = (stops.len(), self.first_stop(&stops));
        let spot = |n: usize| stops[n].clone();
        let Some(at) = self.places.at(window, len, spot, first) else { return };
        if walk::held(e) {
            return cx.stop_propagation();
        }
        let plain = !e.keystroke.modifiers.modified();
        let current = |kind: Kind, name: &String| kind == Kind::Local && self.branch.as_ref() == Some(name);
        match (e.keystroke.key.as_str(), &stops[at]) {
            ("space", Spot::Place { kind, name, .. }) if plain => {
                if *kind != Kind::Remote && !current(*kind, name) {
                    self.turn_tick((*kind, name.clone()), cx);
                }
            }
            ("delete", Spot::Place { kind, name, .. }) if plain => {
                if *kind != Kind::Remote && !current(*kind, name) && !self.busy {
                    self.ask_drop(*kind, name.clone(), window, cx);
                }
            }
            (_, on) => {
                let Some(step) = self.places.step(e, at, len, spot, false, cx) else { return };
                let open = if let Spot::Head(kind) = on { Some(self.groups.0[*kind as usize].0) } else { None };
                match (step, on) {
                    (Step::To(_), _) => {}
                    (Step::Menu, _) => self.places.menu(window, cx),
                    (Step::Leave, _) if self.ticks.is_empty() => return,
                    (Step::Leave, _) => self.ticks.clear(),
                    (Step::In, Spot::Head(_)) if open == Some(true) => self.places.to((at + 1).min(len - 1), len, spot),
                    (Step::Out, Spot::Head(_)) if open == Some(false) => {}
                    (_, Spot::Head(kind)) => self.turn_kind(*kind, cx),
                    (Step::Out, _) => {
                        if let Some(to) = stops[..at].iter().rposition(|s| matches!(s, Spot::Head(_))) {
                            self.places.to(to, len, spot);
                        }
                    }
                    (Step::Open, Spot::Place { kind, name, .. }) => self.find_place(*kind, name, cx),
                    (Step::OpenNew, Spot::Place { kind, name, .. }) => {
                        if *kind != Kind::Tag && !current(*kind, name) {
                            self.checkout(name, *kind == Kind::Remote, cx);
                        }
                    }
                    (Step::In, _) => {}
                }
            }
        }
        cx.stop_propagation();
        cx.notify();
    }

    /// `top` is for the pinned ones, which are drawn again further down.
    fn place(&self, name: &str, kind: Kind, pinned: bool, top: bool, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let current = kind == Kind::Local && self.branch.as_deref() == Some(name);
        let at = (kind, name.to_string());
        let ticks = kind != Kind::Remote && !current;
        let on = self.ticks.contains(&at);
        let spot = Spot::Place { kind, top, name: name.to_string() };
        let brought = if self.places.here(&spot) { 1. } else { resting() };
        let shy = if on || !self.ticks.is_empty() { 1. } else { brought };
        let quiet = |glyph: Glyph, id: &'static str, tip: String| key(id, glyph, tip).skip().dim(Dim::Xs).size(px(20.)).opacity(brought).group_hover("place", |s| s.opacity(1.));
        let (go, turn, here) = (name.to_string(), name.to_string(), spot.clone());
        let (this, own, head) = (cx.entity().downgrade(), name.to_string(), self.branch.clone());
        let double = name.to_string();
        row()
            .id(SharedString::from(format!("place-{}-{top}-{name}", kind.word())))
            .role(Role::TreeItem)
            .aria_label(name.to_string())
            .group("place")
            .h(px(if crate::ui::narrow() { 40. } else { 24. }))
            .w_full()
            .gap(px(4.))
            .pr(px(4.))
            .rounded(px(5.))
            .cursor_pointer()
            .text_size(px(14.))
            .when(current, |d| d.bg(c.accent.opacity(0.4)).font_weight(FontWeight::MEDIUM))
            .hover(|s| s.bg(c.accent.opacity(0.6)))
            .child(
                row()
                    .flex_shrink_0()
                    .justify_center()
                    .w(px(24.))
                    .when(current, |d| d.child(icon(i!("check"), 14., c.success)))
                    .when(ticks, |d| {
                        d.child(div().opacity(shy).group_hover("place", |s| s.opacity(1.)).child(tick("tick", Some(on), format!("Select {name}"), c).on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.turn_tick(at.clone(), cx)
                        }))))
                    }),
            )
            .child(div().flex_1().min_w_0().truncate().child(name.to_string()))
            .when(kind == Kind::Local, |d| {
                let b = quiet(if pinned { i!("pin-off") } else { i!("pin") }, "pin", format!("{} {name}", if pinned { "Unpin" } else { "Pin" }));
                d.child(if pinned { b.opacity(1.) } else { b }.on_click(cx.listener(move |this, _, _, cx| this.turn_pin(&turn, cx))))
            })
            .when(kind != Kind::Tag && !current, |d| d.child(quiet(i!("log-in"), "go", format!("Check out {name}")).on_click(cx.listener(move |this, _, _, cx| this.checkout(&go, kind == Kind::Remote, cx)))))
            .on_click(cx.listener(move |this, e: &ClickEvent, _, cx| {
                this.places.on = Some(here.clone());
                if e.click_count() > 1 && kind != Kind::Tag && !current {
                    return this.checkout(&double, kind == Kind::Remote, cx);
                }
                this.find_place(kind, &double, cx)
            }))
            .children(self.places.sight(&spot, &self.places_scroll))
            .row_with(&self.places, &spot, c, move |menu, _, _| Self::place_menu(menu, &this, &own, kind, head.as_deref(), pinned))
            .into_any_element()
    }

    fn caption(words: &'static str, c: &Colors) -> Div {
        div().flex_1().min_w_0().truncate().text_size(px(11.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(words.to_uppercase())
    }

    fn places(&self, kind: Kind, held: &[String], c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (open, pages) = self.groups.0[kind as usize];
        let found = open.then(|| self.names(kind, cx));
        let turned = motion::follow(("places", kind as usize), if open { 0.25 } else { 0. }, motion::QUICK, window, cx);
        let head = row()
            .id(kind.title())
            .role(Role::Button)
            .aria_label(kind.title())
            .aria_expanded(open)
            .h(px(28.))
            .px(px(8.))
            .gap(px(6.))
            .cursor_pointer()
            .hover(|s| s.bg(c.accent.opacity(0.4)))
            .child(icon(i!("chevron-right"), 12., c.muted_fg.opacity(0.7)).with_transformation(Transformation::rotate(percentage(turned))))
            .child(Self::caption(kind.title(), c))
            .children(found.as_ref().and_then(|f| f.total).map(|n| div().flex_shrink_0().text_size(px(11.)).text_color(c.muted_fg.opacity(0.7)).child(n.to_string())))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.places.on = Some(Spot::Head(kind));
                this.turn_kind(kind, cx)
            }))
            .children(self.places.sight(&Spot::Head(kind), &self.places_scroll))
            .row_of(&self.places, &Spot::Head(kind), c);
        let Some(found) = found else { return head.into_any_element() };
        let more = found.total.is_some_and(|n| found.names.len() < n) && !found.waiting && !found.error;
        let nobody = found.names.is_empty() && !found.waiting && !found.error;
        col()
            .w_full()
            .child(head)
            .child(
                col()
                    .pb(px(4.))
                    .children(found.names.iter().map(|n| self.place(n, kind, held.contains(n), false, c, cx)))
                    .when(found.error, |d| d.child(div().p(px(4.)).child(trouble(("copy-refs", kind as usize), format!("Could not load {}.", kind.title().to_lowercase()), c))))
                    .when(found.waiting, |d| d.child(rows_coming("refs-coming", if found.names.is_empty() { 3 } else { 1 }, 8., c)))
                    .when(nobody, |d| d.child(div().p(px(4.)).child(nothing(None, if self.filter.is_empty() { "None" } else { "No match" }, c))))
                    .when(more, |d| {
                        d.child(foot(cx, move |this: &mut Self, cx| {
                            // Asked once a page, however often the foot is seen.
                            if this.groups.0[kind as usize].1 == pages {
                                this.groups.0[kind as usize].1 += 1;
                                cx.notify();
                            }
                        }))
                    }),
            )
            .into_any_element()
    }

    fn stash_list(&self, cx: &App) -> Option<Vec<Value>> {
        let found = fetch(&self.route("stashes", cx), cx)?;
        // The server ends its list with an entry that names no stash.
        Some(found.as_array().into_iter().flatten().filter(|s| s["ref"].as_str().is_some_and(|r| !r.trim_matches('\0').is_empty())).cloned().collect())
    }

    /// The keys of the stashes. A press does nothing to one by itself, so Enter asks what is to be done with it.
    fn stashes_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let list = self.stash_list(cx).unwrap_or_default();
        let (len, spot) = (list.len(), |n: usize| stash_of(&list, n));
        let Some(at) = self.stashes.at(window, len, spot, 0) else { return };
        if walk::held(e) {
            return cx.stop_propagation();
        }
        if e.keystroke.key == "delete" && !e.keystroke.modifiers.modified() {
            if !self.busy {
                self.stash_act("drop", at as i64, &format!("stash@{{{at}}}"), &spot(at).1, window, cx);
            }
        } else {
            match self.stashes.step(e, at, len, spot, false, cx) {
                Some(Step::To(to)) => self.stashes_scroll.scroll_to_item(to),
                Some(Step::Open | Step::Menu) => self.stashes.menu(window, cx),
                _ => return,
            }
        }
        cx.stop_propagation();
        cx.notify();
    }

    fn stashes(&mut self, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let route = self.route("stashes", cx);
        let found = self.stash_list(cx);
        let coming = found.is_none();
        let list = found.unwrap_or_default();
        self.stashes.look(window, list.len(), |n| stash_of(&list, n), 0);
        let again = route.clone();
        let rows: AnyElement = if let Some(error) = failed(&route, cx) {
            div().p(px(4.)).child(trouble("copy-stash-error", error, c)).into_any_element()
        } else if coming {
            rows_coming("stashes-coming", 3, 8., c).into_any_element()
        } else if list.is_empty() {
            div().p(px(4.)).child(nothing(None, "Nothing is stashed.", c)).into_any_element()
        } else {
            self.stashes
                .hold(col().id("stashes").role(Role::List).aria_label("Stashes"), true)
                .on_key_down(cx.listener(Self::stashes_key))
                .max_h(px(168.))
                .overflow_y_scroll()
                .track_scroll(&self.stashes_scroll)
                .children(list.iter().enumerate().map(|(n, stash)| {
                    // Its place in the list. The server fills "index" from a dated name, which git takes and does nothing with.
                    let index = n as i64;
                    let words = stash["message"].as_str().unwrap_or_default().to_string();
                    let name = format!("stash@{{{n}}}");
                    let act = |verb: &'static str, glyph: Glyph, tip: String, cx: &mut Context<Self>| {
                        let (name, words) = (name.clone(), words.clone());
                        key((verb, n), glyph, tip).skip().dim(Dim::Xs).size(px(22.)).disabled(self.busy).on_click(cx.listener(move |this, _, window, cx| this.stash_act(verb, index, &name, &words, window, cx)))
                    };
                    let this = cx.entity().downgrade();
                    let (own, said, busy) = (name.clone(), words.clone(), self.busy);
                    let spot = stash_of(&list, n);
                    row()
                        .id(("stash", n))
                        .role(Role::ListItem)
                        .aria_label(words.clone())
                        .group("stash")
                        .relative()
                        .h(px(if crate::ui::narrow() { 44. } else { 28. }))
                        .w_full()
                        .gap(px(4.))
                        .pl(px(8.))
                        .pr(px(4.))
                        .rounded(px(8.))
                        .text_size(px(14.))
                        .hover(|s| s.bg(c.hover))
                        .child(div().flex_1().min_w_0().truncate().child(words.clone()))
                        .children(stash["at"].as_i64().map(|at| div().flex_shrink_0().font_family(MONO).text_size(px(12.)).text_color(c.muted_fg).child(time::age(at * 1000))))
                        .child(
                            row()
                                .when(!crate::ui::narrow(), |d| d.absolute().right(px(4.)).bg(crate::theme::mix(c.card, 96., c.foreground)).rounded(px(6.)))
                                .opacity(if self.stashes.here(&spot) { 1. } else { resting() })
                                .group_hover("stash", |s| s.opacity(1.))
                                .child(act("apply", i!("archive-restore"), format!("Apply {name} and keep it"), cx))
                                .child(act("pop", i!("archive-x"), format!("Pop {name}"), cx))
                                .child(act("drop", i!("trash"), format!("Drop {name}"), cx)),
                        )
                        .row_with(&self.stashes, &spot, c, move |menu, _, _| {
                            let act = |glyph: Glyph, label: &'static str, verb: &'static str| {
                                let (this, own, said) = (this.clone(), own.clone(), said.clone());
                                Item::new(label).glyph(glyph).disabled(busy).on_click(move |_, window, cx| {
                                    let _ = this.update(cx, |this, cx| this.stash_act(verb, index, &own, &said, window, cx));
                                })
                            };
                            menu.width(220.).item(act(i!("archive-restore"), "Apply (keep the stash)", "apply")).item(act(i!("archive-x"), "Pop", "pop")).separator().item(act(i!("trash"), "Drop\u{2026}", "drop").danger())
                        })
                }))
                .into_any_element()
        };
        col()
            .w_full()
            .pb(px(4.))
            .child(
                row()
                    .h(px(28.))
                    .pl(px(10.))
                    .pr(px(4.))
                    .gap(px(6.))
                    .text_size(px(12.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(c.muted_fg)
                    .child("Stashes")
                    .when(!list.is_empty(), |d| d.child(crate::ui::badge(list.len().to_string(), c.lift, c.foreground)))
                    .child(div().flex_1())
                    .child(key("stashes-again", i!("refresh-cw"), "Refresh stashes").dim(Dim::Xs).on_click(move |_, _, cx| {
                        let route = again.clone();
                        crate::store::store(cx).update(cx, |s, cx| s.invalidate(&[&route], cx))
                    })),
            )
            .child(rows)
            .into_any_element()
    }

    fn stash_act(&mut self, verb: &'static str, index: i64, name: &str, words: &str, window: &mut Window, cx: &mut Context<Self>) {
        let action = match verb {
            "apply" => "stash/apply",
            "pop" => "stash/pop",
            _ => "stash/drop",
        };
        if verb != "drop" {
            return self.write(action, json!({"index": index}), cx);
        }
        let this = cx.entity().downgrade();
        confirm(format!("Drop {name}?"), format!("\u{201c}{words}\u{201d} is thrown away. A dropped stash is not on any branch, so this cannot be undone."), "Drop", true, window, cx, move |_, cx| {
            let _ = this.update(cx, |this, cx| this.write(action, json!({"index": index}), cx));
        });
    }

    /// Three bands: the filter and the stashes stay put, and what is between them scrolls.
    pub(super) fn locations_pane(&mut self, can_stash: bool, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let held = pins(&self.project, &self.repo, cx);
        let stops = if self.places.focus.is_focused(window) { self.stops(&held, cx) } else { Vec::new() };
        let first = self.first_stop(&stops);
        self.places.look(window, stops.len(), |n| stops[n].clone(), first);
        let top: Vec<AnyElement> = self.pinned(&held, cx).iter().map(|n| self.place(n, Kind::Local, true, true, c, cx)).collect();
        let groups: Vec<AnyElement> = KINDS.into_iter().map(|k| self.places(k, &held, c, window, cx)).collect();
        let count = self.ticks.len();
        let stashes = self.stashes(c, window, cx);
        col()
            .size_full()
            .min_h_0()
            .child(
                col()
                    .flex_shrink_0()
                    .p(px(6.))
                    .gap(px(6.))
                    .border_b_1()
                    .border_color(c.border)
                    .child(row().h(px(32.)).px(px(10.)).gap(px(6.)).rounded(px(10.)).bg(c.well).child(icon(i!("search"), 14., c.muted_fg)).child(div().flex_1().min_w_0().child(Input::new(&self.filter_input).appearance(false))))
                    .when(count > 0, |d| {
                        d.child(
                            row()
                                .gap(px(4.))
                                .text_size(px(12.))
                                .child(div().flex_1().font_weight(FontWeight::MEDIUM).child(format!("{count} selected")))
                                .child(button("delete-ticked", "Delete").look(Look::Danger).dim(Dim::Xs).disabled(self.busy).on_click(cx.listener(move |this, _, window, cx| {
                                    let (own, detail) = (cx.entity().downgrade(), named(&this.ticks));
                                    confirm(format!("Delete {}?", crate::ui::plural(count, "ref")), detail, "Delete", true, window, cx, move |_, cx| {
                                        let _ = own.update(cx, |this, cx| this.drop_ticked(cx));
                                    });
                                })))
                                .child(button("clear-ticked", "Clear").look(Look::Ghost).dim(Dim::Xs).on_click(cx.listener(|this, _, _, cx| {
                                    this.ticks.clear();
                                    cx.notify();
                                }))),
                        )
                    }),
            )
            .child(
                self.places
                    .hold(div().id("places").role(Role::Tree).aria_label("Branches and tags"), true)
                    .on_key_down(cx.listener(Self::places_key))
                    .track_scroll(&self.places_scroll)
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .overflow_y_scroll()
                    .when(!top.is_empty(), |d| d.child(row().h(px(28.)).px(px(8.)).gap(px(6.)).child(icon(i!("pin"), 12., c.muted_fg.opacity(0.7))).child(Self::caption("Pinned", c))).child(col().pb(px(4.)).children(top)))
                    .children(groups),
            )
            .child(
                col()
                    .flex_shrink_0()
                    .border_t_1()
                    .border_color(c.border)
                    .child(
                        row()
                            .gap(px(4.))
                            .px(px(8.))
                            .py(px(6.))
                            .child(div().flex_1().min_w_0().child(Input::new(&self.stash_input)))
                            .child(key("stash", i!("archive"), "Stash the working directory").look(Look::Outline).dim(Dim::Md).disabled(self.busy || !can_stash).on_click(cx.listener(|this, _, window, cx| this.stash_typed(window, cx)))),
                    )
                    .child(stashes),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_long_run_of_refs_is_named_by_its_first_few() {
        let ticks: Ticks = (0..10).map(|n| (Kind::Local, format!("b{n}"))).collect();
        assert!(named(&ticks).starts_with("b0, b1, b2, b3, b4, b5, b6, b7 and 2 more. "));
        assert!(named(&[(Kind::Tag, "v1".to_string())].into_iter().collect()).starts_with("v1. Branches"));
    }

    #[test]
    fn two_stashes_that_say_the_same_are_told_apart() {
        let list = [json!({"at": 5, "message": "wip"}), json!({"at": 4, "message": "wip"}), json!({"at": 5, "message": "wip"})];
        assert_eq!([0, 1, 2].map(|n| stash_of(&list, n)), [(5, "wip".to_string(), 0), (4, "wip".into(), 0), (5, "wip".into(), 1)]);
    }
}
