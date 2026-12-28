//! The builder as a page: the canvas with its controls floating over it, and the panels beside it.

use super::{
    bits::hint,
    canvas::Canvas,
    checks,
    dialogs::{Delete, Publish},
    ink::Ink,
    meta::{self, STATUS},
    model::{self, list, nodes, text, trigger_of},
    picker,
    sides::{Edge, Node, Sides, Slot},
    state::{Builder, Cue, NODE_TYPES, Panel},
};
use crate::{
    chips::press,
    dock::go,
    float::{self, Contextual as _, From, Item, Menu},
    i, keys,
    pages::{failed, waiting},
    route::Route,
    theme::{MONO, colors, px},
    ui::{self, Button, Dim, Glyph, Look, button, col, icon, key, row, tip_of},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{
    cell::Cell,
    collections::HashMap,
    rc::Rc,
};

impl Panel {
    fn face(self, trigger: bool) -> (&'static str, Glyph) {
        match self {
            Panel::Node => (if trigger { "Trigger" } else { "Step" }, i!("sliders-horizontal")),
            Panel::Assistant => ("Assistant", i!("sparkles")),
            Panel::Outline => ("Outline", i!("list-tree")),
            Panel::State => ("State", i!("variable")),
            Panel::Events => ("Events", i!("zap")),
            Panel::Settings => ("Settings", i!("sliders-horizontal")),
            Panel::Runs => ("Runs", i!("activity")),
            Panel::Simulate => ("Simulate", i!("bug-play")),
            Panel::Versions => ("Versions", i!("history")),
        }
    }
}

#[derive(Clone)]
struct Carried(Slot, SharedString);
impl Render for Carried {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        ui::carried(&colors(cx)).h(px(30.)).px(px(12.)).rounded(px(9.)).text_size(px(12.5)).child(self.1.clone())
    }
}

#[derive(Clone)]
struct Pull(Vec<bool>);
impl Render for Pull {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

pub struct Page {
    builder: Entity<Builder>,
    canvas: Entity<Canvas>,
    focus: FocusHandle,
    sides: Sides,
    views: HashMap<Panel, AnyView>,
    /// How far each row of tabs is scrolled, and which tab it last went to.
    strips: HashMap<u64, (ScrollHandle, usize)>,
    place: Rc<Cell<Bounds<Pixels>>>,
    /// The canvas's own width, which its controls go by.
    room: Rc<Cell<f32>>,
    /// How far down the controls at its top reach.
    bar: Rc<Cell<f32>>,
    full: bool,
    narrow: bool,
    /// The panel whose card is closing on it.
    leaving: Option<Panel>,
    /// The panel that went from in front of others, and the group it is still drawn over.
    gone: Option<(u64, Panel, AnyView)>,
    gliders: HashMap<u64, crate::motion::Glider>,
}

/// What the first panel takes of the width.
fn part(whole: f32) -> f32 {
    let want = (whole * 0.34).clamp(380., 480.);
    (want / whole.max(1.)).clamp(0.12, 0.7)
}

impl Page {
    pub fn new(id: String, query: &[(String, String)], window: &mut Window, cx: &mut Context<Self>) -> Self {
        super::values::keep_for(cx);
        let builder = cx.new(|cx| Builder::new(id, query, cx));
        let canvas = cx.new(|cx| Canvas::new(builder.clone(), window, cx));
        cx.observe(&builder, |_, _, cx| cx.notify()).detach();
        cx.subscribe(&builder, |this, _, cue, cx| {
            let whole = f32::from(this.place.get().size.width);
            match cue {
                Cue::Open(p) => this.sides.open(*p, part(whole), this.narrow),
                Cue::Shut(p) => this.shut(*p, cx),
                _ => return,
            }
            cx.notify();
        })
        .detach();
        let mut sides = Sides::new();
        let (run, ask) = {
            let b = builder.read(cx);
            (b.inspected.is_some(), b.ask.is_some())
        };
        for (_, p) in [(run, Panel::Runs), (ask, Panel::Assistant)].into_iter().filter(|x| x.0) {
            sides.open(p, 0.34, ui::narrow());
        }
        sides.front(None);
        let focus = cx.focus_handle();
        Self { builder, canvas, focus, sides, views: HashMap::new(), strips: HashMap::new(), place: Default::default(), room: Rc::new(Cell::new(1200.)), bar: Rc::new(Cell::new(48.)), full: false, narrow: ui::narrow(), leaving: None, gone: None, gliders: HashMap::new() }
    }

    fn shut(&mut self, panel: Panel, cx: &mut Context<Self>) {
        let last = !self.narrow && self.sides.alone(panel) && !crate::motion::calm();
        if last && self.leaving != Some(panel) {
            // The last one in its card closes the card, and is gone when that has.
            if let Some(old) = self.leaving.replace(panel) {
                self.sides.close(old);
                self.views.remove(&old);
            }
            cx.spawn(async move |this, cx| {
                crate::platform::sleep(ui::LEAVE, cx).await;
                let _ = this.update(cx, |t, cx| {
                    if t.leaving == Some(panel) {
                        t.shut(panel, cx);
                        cx.notify();
                    }
                });
            })
            .detach();
            return;
        }
        let closed = self.leaving.take_if(|l| *l == panel).is_some();
        let front = self.sides.groups.iter().find(|g| g.slots.get(g.active) == Some(&Some(panel))).map(|g| g.id);
        self.sides.close(panel);
        let view = self.views.remove(&panel);
        let over = front.filter(|g| !closed && !crate::motion::calm() && self.sides.group(*g).is_some());
        if let (Some(group), Some(view)) = (over, view) {
            // Drawn a little longer than it is there, so that it is seen going.
            self.gone = Some((group, panel, view));
            cx.spawn(async move |this, cx| {
                crate::platform::sleep(ui::LEAVE, cx).await;
                let _ = this.update(cx, |t, cx| {
                    if t.gone.take_if(|g| g.1 == panel).is_some() {
                        cx.notify();
                    }
                });
            })
            .detach();
        }
    }
    fn toggle(&mut self, panel: Panel, cx: &mut Context<Self>) {
        if self.leaving == Some(panel) {
            // Called back before it had gone.
            self.leaving = None;
        } else if self.sides.is_open(panel) {
            self.shut(panel, cx);
        } else {
            self.sides.open(panel, part(f32::from(self.place.get().size.width)), self.narrow);
        }
        cx.notify();
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        self.builder.update(cx, |b, cx| {
            if b.dirty {
                b.save(cx).detach();
            }
        });
    }
    fn tidy(&mut self, turn: bool, cx: &mut Context<Self>) {
        self.builder.update(cx, |b, cx| {
            let down = model::down(b.def());
            b.tidy(down != turn, cx)
        });
    }
    fn pick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let at = self.canvas.read(cx).bounds();
        let from = point(at.center().x - px(180.), at.top() + at.size.height / 3.);
        picker::open(&self.builder, picker::For::default(), Bounds::new(from, size(px(2.), px(2.))), window, cx);
    }
    fn fill(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.full = !self.full;
        window.dispatch_action(Box::new(keys::ToggleZen), cx);
        cx.notify();
    }

    fn key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let k = e.keystroke.key.as_str();
        let m = e.keystroke.modifiers;
        let held = m.secondary(cx);
        let builder = self.builder.clone();
        if held && k == "s" {
            self.save(cx);
            cx.stop_propagation();
            return;
        }
        // A step is gone over from anywhere on the page, but not by whoever is writing.
        if !held && !m.alt && !writing(window) && super::simulate::review_key(&builder, k, cx) {
            cx.stop_propagation();
            return;
        }
        // The rest belong to the canvas, and are letters to whoever is writing in a panel.
        if !(self.canvas.read(cx).focus.is_focused(window) || self.focus.is_focused(window)) {
            return;
        }
        match (held, m.shift, k) {
            (true, _, "c") => builder.update(cx, |b, cx| {
                let picked = b.picked();
                b.copy(&picked, cx)
            }),
            (true, _, "v") => builder.update(cx, |b, cx| b.paste(None, cx)),
            (true, _, "a") => builder.update(cx, |b, cx| {
                let all = nodes(b.def()).iter().map(|n| text(n, "id").to_string()).chain(list(b.def(), "triggers").iter().map(|t| model::trigger_card(text(t, "id")))).collect();
                b.pick_all(all, cx)
            }),
            (true, true, "z") | (true, _, "y") => builder.update(cx, |b, cx| b.redo(cx)),
            (true, false, "z") => builder.update(cx, |b, cx| b.undo(cx)),
            (false, true, "f") => self.fill(window, cx),
            (false, false, "f") => self.canvas.update(cx, |c, cx| c.fit(None, 0.2, 240, cx)),
            (false, false, "l") => self.tidy(false, cx),
            (false, false, "v") => self.tidy(true, cx),
            (false, _, "delete" | "backspace") => self.canvas.update(cx, |c, cx| c.remove_picked(cx)),
            (false, _, "escape") => {
                if self.full {
                    self.fill(window, cx);
                }
                self.canvas.update(cx, |c, cx| c.let_go(cx));
                builder.update(cx, |b, cx| b.select(None, cx));
            }
            _ => return,
        }
        cx.stop_propagation();
    }

    // ---- what floats over the canvas ----

    fn island(&self, ink: &Ink) -> Div {
        row().occlude().min_w_0().h(px(32.)).p(px(3.)).gap(px(1.)).rounded(px(11.)).bg(ink.c.card).shadow(ui::shadow_card(&ink.c))
    }

    /// The signal's name and how it stands, on the left.
    fn title(&self, wide: f32, ink: &Ink, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let c = ink.c;
        let b = self.builder.read(cx);
        let s = b.signal();
        let status = text(s, "status").to_string();
        let tone = match status.as_str() {
            "active" => c.success,
            "dry_run" => ink.cat("flow"),
            "paused" | "draining" => c.warning,
            _ => c.muted_fg,
        };
        let about = [text(s, "name"), text(s, "slug"), text(s, "description")].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
        let live = b.versions().iter().find(|v| v["id"] == s["activeVersionId"]).map(|v| v["version"].to_string());
        let versions: Vec<_> = b.versions().iter().map(|v| (v["version"].to_string(), v["id"] == s["activeVersionId"], v["createdAt"].as_i64().unwrap_or(0), text(v, "note").to_string())).collect();
        let this = cx.entity();
        self.island(ink)
            .max_w(px(if wide > 672. { (wide * 0.5).min(384.) } else { wide - 16. }))
            .gap(px(4.))
            .pr(px(4.))
            .child(key("all-signals", i!("arrow-left"), "All signals").dim(Dim::Xs).on_click(|e, window, cx| go(Route::Signals(None), e, window, cx)))
            .when(s["protected"] == true, |d| d.child(div().id("kept").tooltip(tip_of("Built-in workflow: it can be edited or paused, not deleted.")).child(icon(i!("lock"), 12., c.muted_fg))))
            .child(div().id("signal-name").min_w_0().truncate().text_size(px(13.)).font_weight(FontWeight::SEMIBOLD).tooltip(tip_of(about)).child(text(s, "name").to_string()))
            .child(div().id("status").flex_shrink_0().px(px(3.)).tooltip(tip_of(STATUS.iter().find(|x| x.0 == status).map_or(status.replace('_', " "), |x| format!("{}: {}", x.1, x.2)))).child(if status == "active" { ui::beat("live", 7., tone).into_any_element() } else { div().size(px(7.)).rounded_full().bg(tone).into_any_element() }))
            .when(b.dirty, |d| d.child(div().id("unsaved").flex_shrink_0().size(px(6.)).rounded_full().bg(c.warning).tooltip(tip_of("Unsaved changes"))))
            .when(wide > 448., |d| {
                if versions.is_empty() {
                    return d.child(div().flex_shrink_0().px(px(4.)).text_size(px(11.)).text_color(c.muted_fg).child("draft only"));
                }
                d.child(button("version", format!("v{}", live.unwrap_or("?".into()))).look(Look::Ghost).dim(Dim::Xs).trailing(i!("chevron-down")).font_family(MONO).text_size(px(11.)).menu(move |menu, _, _| {
                    versions.iter().fold(menu.width(352.).label("Versions"), |menu, (n, live, at, note)| {
                        let this = this.clone();
                        menu.item(Item::new(format!("v{n}")).glyph(i!("history")).value(if *live { "live" } else { "" }).detail(ui::time::stamp(*at)).detail(if note.is_empty() { "No note".to_string() } else { note.clone() }).on_click(move |_, _, cx| this.update(cx, |t, cx| t.open(Panel::Versions, cx))))
                    })
                }))
            })
    }

    fn open(&mut self, panel: Panel, cx: &mut Context<Self>) {
        self.sides.open(panel, part(f32::from(self.place.get().size.width)), self.narrow);
        cx.notify();
    }

    fn switch(&self, panel: Panel, worded: bool, ink: &Ink, cx: &mut Context<Self>) -> Button {
        let (name, glyph) = panel.face(false);
        let on = self.sides.is_open(panel);
        let b = Button::new(SharedString::from(format!("side-{name}"))).glyph(glyph).look(Look::Ghost).dim(Dim::Xs).px(px(4.)).when(on, |b| b.tint(ink.c.foreground).bg(ink.c.muted));
        let b = if worded { b.label(name) } else { b.tip(name) };
        b.on_click(cx.listener(move |this, _, _, cx| this.toggle(panel, cx)))
    }

    fn controls(&mut self, wide: f32, ink: &Ink, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let c = ink.c;
        let effects = self.builder.update(cx, |b, _| b.effects());
        let this = cx.entity();
        let (md, lg, words) = (wide > 448., wide > 560., wide >= 768.);
        let b = self.builder.read(cx);
        let (undo, redo, dirty, saving, publishing) = (b.history.can_undo(), b.history.can_redo(), b.dirty, b.saving, b.publishing);
        let (status, published, kept) = (text(b.signal(), "status").to_string(), b.published(), b.signal()["protected"] == true);
        let bad = b.issues.iter().filter(|i| i["level"] == "error").count();
        let count = b.issues.len();
        let (mark, tone) = if bad > 0 { (i!("circle-alert"), c.destructive) } else if count > 0 { (i!("triangle-alert"), c.warning) } else { (i!("circle-check"), c.success) };
        let checks_from: Rc<Cell<Bounds<Pixels>>> = Default::default();
        let seen = checks_from.clone();
        let builder = self.builder.clone();
        let checks = div().relative().child(canvas(move |b, _, _| seen.set(b), |_, _, _, _| {}).absolute().inset_0()).child(
            Button::new("checks")
                .look(Look::Ghost)
                .dim(Dim::Xs)
                .px(px(4.))
                .tip(format!("Checks: {bad} errors, {} warnings", count - bad))
                .content(row().gap(px(5.)).child(icon(mark, 14., tone)).when(words, |d| d.child("Checks")).when(count > 0, |d| d.child(div().font_family(MONO).text_size(px(11.)).text_color(tone).child(count.to_string()))).child(icon(i!("chevron-down"), 12., c.muted_fg)))
                .on_click(move |_, window, cx| checks::open(&builder, checks_from.get(), window, cx)),
        );
        let test = {
            let this = this.clone();
            let on = self.sides.is_open(Panel::Simulate) || self.sides.is_open(Panel::Runs);
            let b = Button::new("test").glyph(i!("flask-conical")).trailing(i!("chevron-down")).look(Look::Ghost).dim(Dim::Xs).px(px(4.)).when(on, |b| b.tint(c.foreground).bg(c.muted));
            let b = if words { b.label("Test") } else { b.content(div()).tip("Test and runs") };
            b.menu_from(From::TopRight, move |menu, _, _| {
                let (a, b) = (this.clone(), this.clone());
                menu.width(256.)
                    .item(Item::new("Simulate").glyph(i!("bug-play")).detail("Drive the draft with your own data").on_click(move |_, _, cx| a.update(cx, |t, cx| t.open(Panel::Simulate, cx))))
                    .item(Item::new("Runs").glyph(i!("activity")).detail("Live and past instances").on_click(move |_, _, cx| b.update(cx, |t, cx| t.open(Panel::Runs, cx))))
            })
        };
        let options = {
            let builder = self.builder.clone();
            move |menu: float::Menu, _: &mut Window, _: &mut App| {
                let set = |label: &'static str, glyph: Glyph, to: &'static str, can: bool| {
                    let b = builder.clone();
                    Item::new(label).glyph(glyph).detail(meta::status_help(to, &effects)).wrapped().disabled(!can).on_click(move |_, _, cx| b.update(cx, |b, cx| b.set_status(to, cx)))
                };
                let runs = matches!(status.as_str(), "active" | "dry_run");
                let shown = |p: Panel| {
                    let (this, (name, glyph)) = (this.clone(), p.face(false));
                    Item::new(name).glyph(glyph).on_click(move |_, _, cx| this.update(cx, |t, cx| t.open(p, cx)))
                };
                let mut menu = menu
                    .width(272.)
                    .item(set("Activate", i!("play"), "active", published && status != "active"))
                    .item(set("Dry run", i!("square-dashed-mouse-pointer"), "dry_run", published && status != "dry_run"))
                    .item(set("Drain", i!("hourglass"), "draining", runs))
                    .item(set("Pause", i!("pause"), "paused", runs || status == "draining"))
                    .separator()
                    .item(shown(Panel::Versions));
                if !lg {
                    let this = this.clone();
                    menu = menu.item(Item::new(if dirty { "Save draft" } else { "Saved" }).glyph(i!("save")).disabled(!dirty || saving).on_click(move |_, _, cx| this.update(cx, |t, cx| t.save(cx))));
                }
                if !md {
                    menu = [Panel::Assistant, Panel::Outline, Panel::State, Panel::Events, Panel::Settings, Panel::Runs, Panel::Simulate].into_iter().fold(menu, |m, p| m.item(shown(p)));
                }
                let b = builder.clone();
                menu.separator().item(if kept { Item::new("Built-in: can't be deleted").glyph(i!("lock")).disabled(true) } else { Item::new("Delete workflow").glyph(i!("trash")).danger().on_click(move |_, window, cx| Delete::open(&b, window, cx)) })
            }
        };
        let publish = self.builder.clone();
        row()
            .ml_auto()
            .flex_wrap()
            .justify_end()
            .gap(px(if wide > 1080. { 8. } else { 6. }))
            .when(md, |d| {
                d.child(
                    self.island(ink)
                        .child(key("undo", i!("undo-2"), format!("Undo ({})", ui::chord("secondary-z"))).dim(Dim::Xs).disabled(!undo).on_click(cx.listener(|t, _, _, cx| t.builder.update(cx, |b, cx| b.undo(cx)))))
                        .child(key("redo", i!("redo-2"), format!("Redo ({})", ui::chord("secondary-shift-z"))).dim(Dim::Xs).disabled(!redo).on_click(cx.listener(|t, _, _, cx| t.builder.update(cx, |b, cx| b.redo(cx)))))
                        .child(key("full", if self.full { i!("minimize-2") } else { i!("maximize-2") }, format!("{} ({})", if self.full { "Exit full screen" } else { "Full screen" }, ui::chord("shift-f"))).dim(Dim::Xs).on_click(cx.listener(|t, _, window, cx| t.fill(window, cx)))),
                )
            })
            .child(self.island(ink).child(checks))
            .when(md, |d| {
                d.child(
                    self.island(ink)
                        .child(self.switch(Panel::Assistant, words, ink, cx))
                        .when(lg, |d| d.child(self.switch(Panel::Outline, words, ink, cx)).child(self.switch(Panel::State, words, ink, cx)))
                        .child(test)
                        .when(lg, |d| d.child(self.switch(Panel::Events, words, ink, cx)).child(self.switch(Panel::Settings, words, ink, cx))),
                )
            })
            .child(
                row()
                    .occlude()
                    .gap(px(6.))
                    .when(lg, |d| d.child(button("save", if dirty { "Save" } else { "Saved" }).look(Look::Outline).dim(Dim::Md).text_size(px(12.5)).busy(saving).disabled(!dirty).tip(ui::chord("secondary-s")).on_click(cx.listener(|t, _, _, cx| t.save(cx)))))
                    .child(
                        row()
                            .gap(px(1.))
                            .child({
                                let b = Button::new("publish").glyph(i!("rocket")).look(Look::Primary).dim(Dim::Md).text_size(px(12.5)).rounded_r(px(0.)).busy(publishing).on_click(move |_, window, cx| Publish::open(&publish, window, cx));
                                if md { b.label("Publish") } else { b.tip("Publish") }
                            })
                            .child(Button::new("run-options").trailing(i!("chevron-down")).tip("Run options").look(Look::Primary).dim(Dim::Md).w(px(26.)).rounded_l(px(0.)).menu_from(From::TopRight, options)),
                    ),
            )
    }

    /// The step button, the sections and what is lit up at the moment.
    fn second_row(&mut self, top: f32, ink: &Ink, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let c = ink.c;
        let (sections, focused, active) = self.builder.update(cx, |b, _| (b.sections(), b.focused_section(), b.active_key()));
        let b = self.builder.read(cx);
        let bare = list(b.def(), "triggers").is_empty();
        let counts: Vec<usize> = sections.iter().map(|s| nodes(b.def()).iter().filter(|n| n["section"] == s.id).count()).collect();
        let traced = b.activity().is_some().then_some(b.inspected.is_some());
        let pill = |words: AnyElement| row().occlude().h(px(30.)).pl(px(12.)).pr(px(4.)).gap(px(8.)).rounded(px(10.)).bg(c.card).shadow(ui::shadow_edge()).text_size(px(12.)).child(words);
        let from: Rc<Cell<Bounds<Pixels>>> = Default::default();
        let seen = from.clone();
        let builder = self.builder.clone();
        let named = sections.iter().find(|s| Some(&s.id) == focused.as_ref()).map_or("Sections".to_string(), |s| s.title.clone());
        let lit = focused.is_some() || active.is_some();
        row()
            .absolute()
            .left(px(12.))
            .right(px(12.))
            .top(gpui_kit::px(top + 12.))
            .items_start()
            .justify_between()
            .gap(px(8.))
            .child(
                row()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(div().relative().occlude().child(canvas(move |b, _, _| seen.set(b), |_, _, _, _| {}).absolute().inset_0()).child(button("add-step", if bare { "Add trigger" } else { "Add step" }).look(Look::Primary).glyph(i!("plus")).on_click(move |_, window, cx| {
                        let at = from.get();
                        picker::open(&builder, picker::For::default(), Bounds::new(point(at.left(), at.bottom() + px(6.)), size(px(2.), px(2.))), window, cx)
                    })))
                    .when(!sections.is_empty(), |d| {
                        let builder = self.builder.clone();
                        let ink = *ink;
                        d.child(div().occlude().child(button("sections", named).look(Look::Outline).glyph(i!("layers")).trailing(i!("chevron-down")).max_w(px(224.)).menu(move |menu, _, _| {
                            let all = builder.clone();
                            let menu = menu.width(240.).label("Focus a section").item(Item::new("All sections").glyph(i!("layers")).on_click(move |_, _, cx| all.update(cx, |b, cx| b.focus_section(None, cx))));
                            sections.iter().zip(&counts).fold(menu, |menu, (s, n)| {
                                let (b, id, tone) = (builder.clone(), s.id.clone(), ink.paint(&s.paint));
                                menu.item(Item::new(s.title.clone()).known_as(id.clone()).value(n.to_string()).lead(move |_, _| row().size(px(16.)).justify_center().child(div().size(px(8.)).rounded_full().bg(tone)).into_any_element()).on_click(move |_, _, cx| b.update(cx, |b, cx| b.focus_section(Some(id.clone()), cx))))
                            })
                        })))
                    })
                    .when(lit, |d| {
                        let words = match active {
                            Some(k) => row().gap(px(4.)).child("Steps using").child(div().font_family(MONO).child(format!("state.{k}"))).into_any_element(),
                            None => div().child("One section in focus").into_any_element(),
                        };
                        d.child(pill(words).child(key("unlight", i!("x"), "Show every step").dim(Dim::Xs).on_click(cx.listener(|t, _, _, cx| t.builder.update(cx, |b, cx| b.focus_section(None, cx))))))
                    }),
            )
            .children(traced.map(|run| {
                pill(row().gap(px(8.)).child(div().size(px(6.)).rounded_full().bg(c.primary)).child(if run { "Tracing a run" } else { "Showing simulation path" }).into_any_element())
                    .child(key("untrace", i!("x"), "Clear trace").dim(Dim::Xs).on_click(cx.listener(|t, _, _, cx| t.builder.update(cx, |b, cx| b.clear_trace(cx)))))
            }))
    }

    fn corner(&self, ink: &Ink, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let b = self.builder.read(cx);
        let (down, map) = (model::down(b.def()), b.show_map);
        let on = |b: Button, on: bool| b.when(on, |b| b.bg(ink.accent_soft).tint(ink.c.foreground));
        let zoom = |by: f32| cx.listener(move |t: &mut Self, _: &ClickEvent, _: &mut Window, cx: &mut Context<Self>| t.canvas.update(cx, |c, cx| c.zoom_by(by, cx)));
        let turn = |to: bool| {
            cx.listener(move |t: &mut Self, _: &ClickEvent, _: &mut Window, cx: &mut Context<Self>| t.builder.update(cx, |b, cx| b.tidy(to, cx)))
        };
        self.island(ink)
            .h(px(34.))
            .p(px(4.))
            .gap(px(2.))
            .child(key("zoom-out", i!("zoom-out"), "Zoom out").dim(Dim::Xs).on_click(zoom(1. / 1.2)))
            .child(key("zoom-in", i!("zoom-in"), "Zoom in").dim(Dim::Xs).on_click(zoom(1.2)))
            .child(key("fit", i!("maximize"), "Fit to screen (F)").dim(Dim::Xs).on_click(cx.listener(|t, _, _, cx| t.canvas.update(cx, |c, cx| c.fit(None, 0.2, 240, cx)))))
            .child(div().w(px(1.)).h(px(18.)).mx(px(3.)).bg(ink.c.border))
            .child(key("tidy", i!("network"), "Tidy layout (L)").dim(Dim::Xs).on_click(turn(down)))
            .child(on(key("to-right", i!("arrow-right"), "Flow left to right").dim(Dim::Xs), !down).on_click(turn(false)))
            .child(on(key("to-bottom", i!("arrow-down"), "Flow top to bottom (V)").dim(Dim::Xs), down).on_click(turn(true)))
            .child(on(key("map", i!("map"), if map { "Hide map" } else { "Show map" }).dim(Dim::Xs), map).on_click(cx.listener(|t, _, _, cx| {
                t.builder.update(cx, |b, cx| {
                    b.show_map = !b.show_map;
                    cx.notify();
                })
            })))
    }

    fn surface(&mut self, ink: &Ink, cx: &mut Context<Self>) -> AnyElement {
        let wide = self.room.get();
        let seen = self.room.clone();
        let c = ink.c;
        let b = self.builder.read(cx);
        let empty = nodes(b.def()).is_empty() && list(b.def(), "triggers").is_empty();
        let (map, elsewhere) = (b.show_map && !self.narrow && b.review.current().is_none(), b.elsewhere.is_some());
        self.canvas.update(cx, |c, _| c.map = map);
        let bar_h: Rc<Cell<f32>> = self.bar.clone();
        let top = bar_h.get();
        let bar = row()
            .absolute()
            .left_0()
            .right_0()
            .top_0()
            .p(px(8.))
            .flex_wrap()
            .items_start()
            .gap(px(6.))
            .child(canvas(move |b, window, _| {
                let h = f32::from(b.size.height);
                if (bar_h.get() - h).abs() > 0.5 {
                    bar_h.set(h);
                    window.request_animation_frame();
                }
            }, |_, _, _, _| {}).absolute().inset_0())
            .child(self.title(wide, ink, cx))
            .child(self.controls(wide, ink, cx));
        div()
            .relative()
            .size_full()
            .overflow_hidden()
            .child(canvas(move |b, window, _| {
                let w = f32::from(b.size.width) / crate::theme::scale();
                if (seen.get() - w).abs() > 0.5 {
                    seen.set(w);
                    window.request_animation_frame();
                }
            }, |_, _, _, _| {}).absolute().inset_0())
            .child(self.canvas.clone())
            .child(bar)
            .child(self.second_row(top, ink, cx))
            .child(div().absolute().left(px(12.)).bottom(px(12.)).child(self.corner(ink, cx)))
            .when(elsewhere, |d| {
                d.child(
                    row().absolute().left_0().right_0().bottom(px(58.)).justify_center().child(
                        row()
                            .occlude()
                            .flex_wrap()
                            .gap(px(10.))
                            .max_w(px(560.))
                            .p(px(10.))
                            .pl(px(14.))
                            .rounded(px(12.))
                            .bg(c.card)
                            .shadow(ui::shadow_float(&c))
                            .child(icon(i!("triangle-alert"), 16., c.warning))
                            .child(col().flex_1().min_w(px(260.)).child(div().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child("This draft was changed somewhere else")).child(hint("Saving yours would write over that change.", ink)))
                            .child(button("take-theirs", "Load theirs").look(Look::Outline).on_click(cx.listener(|t, _, _, cx| t.builder.update(cx, |b, cx| b.settle_elsewhere(true, cx)))))
                            .child(button("keep-mine", "Keep mine").look(Look::Ghost).on_click(cx.listener(|t, _, _, cx| t.builder.update(cx, |b, cx| b.settle_elsewhere(false, cx))))),
                    ),
                )
            })
            .when(empty, |d| {
                d.child(
                    row().absolute().inset_0().justify_center().child(ui::enter(
                        "empty-flow",
                        420,
                        col()
                            .relative()
                            .occlude()
                            .items_center()
                            .text_center()
                            .max_w(px(384.))
                            .p(px(24.))
                            .rounded(px(14.))
                            .border_1()
                            .border_dashed()
                            .border_color(ink.line_strong)
                            .bg(c.card)
                            .child(div().text_size(px(14.)).font_weight(FontWeight::SEMIBOLD).child("An empty workflow"))
                            .child(div().mt(px(4.)).text_size(px(13.)).line_height(px(19.)).text_color(ink.soft).child("Start with what kicks it off: an event such as an inbound call, a schedule, a poll of a list, or a manual start. Steps follow from the trigger."))
                            .child(div().mt(px(16.)).child(button("first-trigger", "Add a trigger").look(Look::Primary).glyph(i!("plus")).on_click(cx.listener(|t, _, window, cx| t.pick(window, cx))))),
                    )),
                )
            })
            .into_any_element()
    }

    // ---- the panels beside it ----

    /// What a hand does with a tab by carrying it, and with the edge of its panel by pulling it.
    fn tab_menu(this: &Entity<Self>, slot: Slot, group: u64, menu: Menu, cx: &App) -> Menu {
        let page = this.read(cx);
        let trigger = page.builder.read(cx).selected.as_deref().and_then(trigger_of).is_some();
        let called = |slot: Slot| slot.map_or("Canvas", |p| p.face(trigger).0);
        let Some(own) = page.sides.group(group) else { return menu };
        let Some(at) = own.slots.iter().position(|s| *s == slot) else { return menu };
        let count = own.slots.len();
        let line = |label: SharedString, glyph: Glyph, f: Rc<dyn Fn(&mut Page, &mut Context<Page>)>| {
            let this = this.clone();
            Item::new(label).glyph(glyph).on_click(move |_, _, cx| {
                this.update(cx, |t, cx| {
                    f(t, cx);
                    cx.notify();
                })
            })
        };
        let mut menu = menu.width(240.);
        if count > 1 {
            menu = menu
                .item(line("Move left".into(), i!("arrow-left"), Rc::new(move |t, _| t.sides.into_group(slot, group, at.saturating_sub(1)))).disabled(at == 0))
                .item(line("Move right".into(), i!("arrow-right"), Rc::new(move |t, _| t.sides.into_group(slot, group, at + 2))).disabled(at + 1 == count))
                .separator();
        }
        if !page.narrow {
            // Beside the ones it is among, or beside another group.
            for other in page.sides.groups.iter().filter(|g| g.id != group || count > 1) {
                let (id, end) = (other.id, other.slots.len());
                let name = if id == group { "the others" } else { called(other.slots.get(other.active).copied().flatten()) };
                if id != group {
                    menu = menu.item(line(format!("Move to the tabs of {name}").into(), i!("app-window"), Rc::new(move |t, _| t.sides.into_group(slot, id, end))));
                }
                for (words, glyph, edge) in [("left of", i!("arrow-left"), Edge::Left), ("right of", i!("arrow-right"), Edge::Right), ("above", i!("arrow-up"), Edge::Top), ("under", i!("arrow-down"), Edge::Bottom)] {
                    let words = if matches!(edge, Edge::Left | Edge::Right) { format!("Put to the {words} {name}") } else { format!("Put {words} {name}") };
                    menu = menu.item(line(words.into(), glyph, Rc::new(move |t, _| t.sides.beside(slot, id, edge))));
                }
                menu = menu.separator();
            }
            if page.sides.cards() {
                menu = menu
                    .item(line("Make it larger".into(), i!("maximize-2"), Rc::new(move |t, _| t.sides.grow(group, 0.05))).stays())
                    .item(line("Make it smaller".into(), i!("minimize-2"), Rc::new(move |t, _| t.sides.grow(group, -0.05))).stays())
                    .separator();
            }
        }
        match slot {
            Some(p) => menu.item(line("Close this panel".into(), i!("x"), Rc::new(move |t, cx| t.shut(p, cx)))),
            None => menu,
        }
    }

    fn tab(&self, group: u64, at: usize, slot: Slot, on: bool, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let c = ink.c;
        let trigger = self.builder.read(cx).selected.as_deref().and_then(trigger_of).is_some();
        let (name, glyph) = slot.map_or(("Canvas", i!("workflow")), |p| p.face(trigger));
        let glider = self.gliders.get(&group).cloned().unwrap_or_default();
        let lit = on && self.sides.focused == group;
        let mark = icon(glyph, 15., if lit { c.primary } else if on { c.foreground } else { c.muted_fg });
        crate::panel::sign(SharedString::from(format!("panel-tab-{name}")).into(), mark, &name.into(), div().truncate().child(name).into_any_element(), on, &glider, &c, window, cx)
            .tooltip(ui::tip_of(name))
            .context({
                let this = cx.entity();
                move |menu, _, cx| Self::tab_menu(&this, slot, group, menu, cx)
            })
            .on_click(cx.listener(move |t, _, _, cx| {
                t.sides.front(slot);
                cx.notify();
            }))
            .when(!self.narrow, |d| d.on_drag(Carried(slot, name.into()), |d, _, _, cx| cx.new(|_| d.clone())))
            .drag_over::<Carried>(move |s, _, _, _| s.bg(c.tint.opacity(0.14)))
            .on_drop(cx.listener(move |t, d: &Carried, _, cx| {
                t.sides.into_group(d.0, group, at);
                cx.notify();
            }))
            .when_some(slot, |d, p| {
                d.on_mouse_down(MouseButton::Middle, cx.listener(move |t, _, _, cx| {
                    t.shut(p, cx);
                    cx.notify();
                }))
            })
    }

    fn group(&mut self, id: u64, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = ink.c;
        let Some(g) = self.sides.group(id) else { return Empty.into_any_element() };
        let (slots, active) = (g.slots.clone(), g.active);
        let bare = slots == [None];
        // What comes to the front rises into its card.
        let face = |p: Panel, view: AnyView| ui::enter(SharedString::from(format!("panel-in-{id}-{}", p.face(false).0)), 300, div().relative().size_full().bg(c.background).child(view));
        let shown = slots.get(active).copied().flatten();
        let gone = self.gone.as_ref().filter(|g| g.0 == id && Some(g.1) != shown).map(|(_, p, view)| {
            let part = ui::left(SharedString::from(format!("panel-gone-{id}-{}", p.face(false).0)), true, window, cx);
            // The strip over it went at once.
            let top = px(if bare { 44. } else { 0. });
            div().absolute().left_0().right_0().bottom_0().top(top).overflow_hidden().occlude().child(ui::leave(part, face(*p, view.clone())))
        });
        let body = match slots.get(active).copied().flatten() {
            None => self.surface(ink, cx),
            Some(p) => {
                let view = match self.views.get(&p) {
                    Some(v) => v.clone(),
                    None => {
                        let v = super::panel(p, &self.builder, window, cx);
                        self.views.insert(p, v.clone());
                        v
                    }
                };
                let part = ui::left(SharedString::from(format!("panel-out-{id}-{}", p.face(false).0)), self.leaving == Some(p), window, cx);
                ui::leave(part, face(p, view)).into_any_element()
            }
        };
        let zones = [Edge::Left, Edge::Right, Edge::Top, Edge::Bottom].map(|edge| {
            let d = div().id(SharedString::from(format!("beside-{id}-{edge:?}"))).absolute();
            let d = match edge {
                Edge::Left => d.left_0().top_0().bottom_0().w(relative(0.24)),
                Edge::Right => d.right_0().top_0().bottom_0().w(relative(0.24)),
                Edge::Top => d.left(relative(0.24)).right(relative(0.24)).top_0().h(relative(0.3)),
                Edge::Bottom => d.left(relative(0.24)).right(relative(0.24)).bottom_0().h(relative(0.3)),
            };
            d.drag_over::<Carried>(move |s, _, _, _| s.bg(c.tint.opacity(0.12)).border_2().border_color(c.tint.opacity(0.6))).on_drop(cx.listener(move |t, d: &Carried, _, cx| {
                t.sides.beside(d.0, id, edge);
                cx.notify();
            }))
        });
        let end = slots.len();
        let (strip, at) = self.strips.entry(id).or_insert_with(|| (ScrollHandle::new(), usize::MAX));
        if *at != active {
            *at = active;
            strip.scroll_to_item(active);
        }
        let strip = strip.clone();
        let glider = self.gliders.entry(id).or_default().clone();
        let lit = self.sides.focused == id;
        // The canvas is the ground the cards lie on, so only they are cards.
        let card = if self.narrow || slots.contains(&None) { 0. } else { 1. };
        let front = slots.get(active).copied().flatten();
        col()
            .size_full()
            .relative()
            .min_w_0()
            .rounded(px(crate::panel::ROUND * card))
            .when(card > 0., |d| d.bg(c.background))
            .on_mouse_down(MouseButton::Left, cx.listener(move |t, _, _, cx| if std::mem::replace(&mut t.sides.focused, id) != id { cx.notify() }))
            .when(!bare, |d| {
                let (this, own, each) = (cx.entity(), slots.clone(), slots.clone());
                let tabs: Vec<AnyElement> = slots.iter().enumerate().map(|(n, s)| self.tab(id, n, *s, n == active, ink, window, cx).into_any_element()).collect();
                d.child(
                    row()
                        .flex_shrink_0()
                        .h(px(44.))
                        .w_full()
                        .px(px(8.))
                        .gap(px(6.))
                        .child({
                            let turned = this.clone();
                            // One stop of the Tab key: the arrows bring the next panel to the front, whose menu says the rest.
                            press::choices(crate::panel::capsule(("panel-strip", id).into(), lit, &glider, &c), Some(active), own.len(), &c, move |n, _, cx| {
                                turned.update(cx, |t, cx| {
                                    t.sides.front(own[n]);
                                    cx.notify();
                                })
                            })
                            .track_scroll(&strip)
                            .children(tabs)
                            // After the tabs, which are scrolled to by their number.
                            .context(move |menu, _, cx| Self::tab_menu(&this, each.get(active).copied().flatten(), id, menu, cx))
                        })
                        .child(div().id(("panel-strip-end", id)).flex_1().h_full().rounded(px(12.)).drag_over::<Carried>(move |s, _, _, _| s.bg(c.tint.opacity(0.14))).on_drop(cx.listener(move |t, d: &Carried, _, cx| {
                            t.sides.into_group(d.0, id, end);
                            cx.notify();
                        })))
                        .children(front.map(|p| key(("panel-shut", id), i!("x"), "Close this panel").dim(Dim::Xs).on_click(cx.listener(move |t, _, _, cx| {
                            t.shut(p, cx);
                            cx.notify();
                        })))),
                )
            })
            .child(div().relative().flex_1().min_h_0().w_full().child(body).children(gone).when(cx.has_active_drag(), |d| d.children(zones)))
            .children(crate::panel::frame(ink.canvas, card, &c))
            .into_any_element()
    }

    fn node(&mut self, path: Vec<bool>, bounds: Bounds<Pixels>, ink: &Ink, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let mut node = &self.sides.root;
        for step in &path {
            if let Node::Split { a, b, .. } = node {
                node = if *step { b } else { a };
            }
        }
        let (across, ratio) = match node {
            Node::Group(id) => {
                let id = *id;
                return self.group(id, ink, window, cx);
            }
            Node::Split { row, ratio, .. } => (*row, *ratio),
        };
        let goes = |node: &Node| matches!(node, Node::Group(id) if self.leaving.is_some_and(|p| self.sides.group(*id).is_some_and(|g| g.slots == [Some(p)])));
        let to = match node {
            Node::Split { b, .. } if goes(b) => 1.,
            Node::Split { a, .. } if goes(a) => 0.,
            _ => ratio,
        };
        let feel = if cx.has_active_drag() { crate::motion::AT_ONCE } else { crate::motion::MORPH };
        let ratio = crate::motion::arrive(SharedString::from(format!("pulled-{}-{path:?}", self.builder.entity_id())), 1., to, feel, window, cx).clamp(0., 1.);
        let (mut a_at, mut b_at) = (bounds, bounds);
        if across {
            a_at.size.width = bounds.size.width * ratio;
            b_at.origin.x += a_at.size.width;
            b_at.size.width -= a_at.size.width;
        } else {
            a_at.size.height = bounds.size.height * ratio;
            b_at.origin.y += a_at.size.height;
            b_at.size.height -= a_at.size.height;
        }
        let step = |s: bool| path.iter().copied().chain([s]).collect::<Vec<_>>();
        let a = self.node(step(false), a_at, ink, window, cx);
        let b = self.node(step(true), b_at, ink, window, cx);
        let c = ink.c;
        let name = SharedString::from(format!("pull-{path:?}"));
        div()
            .size_full()
            .flex()
            .map(|d| if across { d.flex_row() } else { d.flex_col() })
            .on_drag_move(cx.listener({
                let path = path.clone();
                move |t, e: &DragMoveEvent<Pull>, _, cx| {
                    if e.drag(cx).0 == path {
                        let at = e.event.position;
                        t.sides.resize(&path, if across { (at.x - bounds.left()) / bounds.size.width } else { (at.y - bounds.top()) / bounds.size.height });
                        cx.notify();
                    }
                }
            }))
            .child(div().min_w_0().min_h_0().map(|d| if across { d.w(relative(ratio)).h_full() } else { d.h(relative(ratio)).w_full() }).child(a))
            .child(crate::panel::grip(name.into(), across, crate::panel::AIR, 0., &c).on_drag(Pull(path), |d, _, _, cx| cx.new(|_| d.clone())))
            .child(div().flex_1().min_w_0().min_h_0().overflow_hidden().child(b))
            .into_any_element()
    }
}

impl Focusable for Page {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

/// Whether the caret is in something that is written in.
fn writing(window: &Window) -> bool {
    window.context_stack().iter().any(|c| c.contains("Input"))
}

/// A flow before its steps are known: a few of its cards and the wires between them.
fn shape(ink: &Ink) -> Div {
    let c = &ink.c;
    let step = |n: usize| {
        let bar = |k: usize, w: f32, h: f32| ui::skeleton(("step-coming", n * 3 + k), w, h, c);
        col()
            .flex_shrink_0()
            .w(px(meta::NODE_W))
            .h(px(meta::HEADER_H))
            .justify_center()
            .px(px(12.))
            .gap(px(8.))
            .rounded(px(12.))
            .border_1()
            .border_color(c.border)
            .bg(c.card)
            .child(bar(0, 62., 14.))
            .child(bar(1, 168. - 22. * n as f32, 12.))
            .child(bar(2, 112. + 26. * n as f32, 9.))
    };
    let wire = || div().flex_shrink_0().w(px(60.)).h(px(1.5)).bg(ink.edge);
    row().child(step(0)).child(wire()).child(step(1)).child(wire()).child(step(2))
}

impl Render for Page {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let ink = Ink::new(&c);
        let page = div().size_full().relative().bg(c.background).text_color(c.foreground);
        if !self.builder.read(cx).ready() {
            // None of its steps can be drawn without the kinds there are.
            let kinds = self.builder.read(cx).types.is_empty() && failed(NODE_TYPES, cx).is_some();
            let path = if kinds { NODE_TYPES.to_string() } else { self.builder.read(cx).path() };
            let gone = failed(&path, cx).is_some();
            return page.child(
                col().size_full().overflow_hidden().justify_center().items_center().gap(px(12.)).when(!gone, |d| d.bg(ink.canvas)).child(waiting(&path, shape(&ink), &c, cx)).when(gone, |d| d.child(button("back", "Back to signals").look(Look::Ghost).on_click(|e, window, cx| go(Route::Signals(None), e, window, cx)))),
            );
        }
        let narrow = ui::narrow();
        if narrow != self.narrow {
            self.narrow = narrow;
            if narrow { self.sides.stack() } else { self.sides.unstack(part(f32::from(self.place.get().size.width))) }
        }
        let place = self.place.clone();
        let bounds = place.get();
        let body = self.node(Vec::new(), bounds, &ink, window, cx);
        // Where a card stands there is air on its other sides too.
        let cards = !self.narrow && self.sides.cards();
        let air = crate::motion::follow(SharedString::from(format!("builder-air-{}", self.builder.entity_id())), if cards && self.leaving.is_none() { crate::panel::AIR } else { 0. }, crate::motion::MORPH, window, cx).max(0.);
        press::home(page.track_focus(&self.focus), &self.focus)
            .key_context("SignalBuilder")
            .on_key_down(cx.listener(Self::key))
            .on_action(cx.listener(|this, _: &keys::TogglePalette, window, cx| this.pick(window, cx)))
            .child(canvas(move |b, window, _| {
                if place.get() != b {
                    place.set(b);
                    window.request_animation_frame();
                }
            }, |_, _, _, _| {}).absolute().inset_0())
            .child(div().size_full().bg(ink.canvas).p(px(air)).pl(px(0.)).child(body))
    }
}
