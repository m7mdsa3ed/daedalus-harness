//! The panels about the signal as a whole: what it does when an event reaches a run, and its
//! settings, sections and limits.

use super::{
    bits::{eyebrow, hint, mono, spoken, tile},
    chooser::{self, Face},
    completion::Scope,
    fields::{Place, Step, drawn_fields, drop_stale, field},
    form::{self, Choice, Style, choose, section, small},
    ink::Ink,
    inspector::measured,
    meta,
    model::{self, list, put as set, text, unique_id},
    schema::{Both, Edit, adder, both, scoped},
    sources::{self, Again, Found},
    state::{Builder, META},
    structure::{SECTION_COLORS, new_section_id, paint, remove_section, sections},
    table::moved,
    values::{Ctx, flag, flip, number_of},
};
use crate::{
    chips::press,
    float::{self, From},
    i,
    pages::fetch,
    store::store,
    theme::{MONO, colors, px},
    ui::{self, Dim, col, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{cell::Cell, rc::Rc};

/// Change one key of the definition as it is now.
fn define(builder: &Entity<Builder>, key: &'static str, change: impl FnOnce(&mut Vec<Value>), cx: &mut App) {
    builder.update(cx, |b, cx| {
        let mut def = (**b.def()).clone();
        let mut all = list(&def, key).to_vec();
        change(&mut all);
        set(&mut def, key, (!all.is_empty()).then(|| all.into()));
        b.edit(def, cx)
    })
}

// ---- quick steps ----

/// A list of quick steps, in the order they run, with one more to add.
fn steps(key: &str, builder: &Entity<Builder>, all: &[Value], place: impl Fn(usize) -> Place, write: Rc<dyn Fn(Vec<Value>, &mut App)>, prefix: &'static str, wide: f32, ink: &Ink, window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    let c = ink.c;
    let mut out = Vec::new();
    let count = all.len();
    for (n, s) in all.iter().enumerate() {
        let id = text(s, "id").to_string();
        let one = Step { builder: builder.clone(), place: place(n) };
        drop_stale(&one, window, cx);
        let info = builder.read(cx).types.of(s).cloned();
        let label = info.as_ref().map_or(text(s, "type"), |i| text(i, "label")).to_string();
        let key = format!("{key}-s{n}");
        let step = |by: isize| {
            let (all, write) = (all.to_vec(), write.clone());
            move |_: &ClickEvent, _: &mut Window, cx: &mut App| {
                cx.stop_propagation();
                write(moved(&all, n, by), cx)
            }
        };
        let away = {
            let (all, write) = (all.to_vec(), write.clone());
            move |_: &ClickEvent, _: &mut Window, cx: &mut App| {
                cx.stop_propagation();
                let mut next = all.clone();
                next.remove(n);
                write(next, cx)
            }
        };
        let tone = ink.cat(info.as_ref().map_or("flow", |i| text(i, "category")));
        let glyph = meta::glyph(info.as_ref());
        let name = s["name"].as_str().filter(|x| !x.is_empty()).unwrap_or(&label).to_string();
        let tool = |what: &str, glyph, tip: &'static str| ui::key(SharedString::from(format!("{key}-{what}")), glyph, tip).dim(Dim::Xs).size(px(24.));
        let head = |open: bool| {
            row()
                .min_w_0()
                .gap(px(6.))
                .px(px(8.))
                .py(px(6.))
                .child(form::arrow(open, 12., ink))
                .child(tile(glyph, 24., tone))
                .child(div().flex_1().min_w_0().truncate().pl(px(2.)).text_size(px(12.5)).font_weight(FontWeight::MEDIUM).child(name))
                .child(mono(id.clone()).flex_shrink_0().max_w(px(110.)).truncate().text_size(px(10.)).text_color(c.muted_fg))
                .child(tool("up", i!("arrow-up"), "Move up").disabled(n == 0).on_click(step(-1)))
                .child(tool("down", i!("arrow-down"), "Move down").disabled(n + 1 == count).on_click(step(1)))
                .child(tool("away", i!("trash"), "Delete step").on_click(away))
                .into_any_element()
        };
        let body = |window: &mut Window, cx: &mut App| {
            let (a, b, d) = (one.clone(), one.clone(), one.clone());
            let name = form::line(format!("{key}-name"), text(s, "name"), Style::hint(label.clone()), Rc::new(move |t, _, cx| a.edit(|s| set(s, "name", model::filled(&t)), cx)), ink, window, cx);
            let id = form::line(format!("{key}-id"), text(s, "id"), Style::default().mono(), Rc::new(move |t, _, cx| b.edit(|s| s["id"] = json!(t.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')).collect::<String>()), cx)), ink, window, cx);
            let notes = form::page(format!("{key}-notes"), text(s, "notes"), Style::hint("What this step does and why.").rows(2, 6), Rc::new(move |t, _, cx| d.edit(|s| set(s, "notes", model::filled(&t)), cx)), ink, window, cx);
            let fields = drawn_fields(info.as_ref().map_or(&[], |i| list(i, "fields")), &s["config"]);
            let fields: Vec<AnyElement> = fields.iter().map(|f| field(f, &one, wide - 26., window, cx)).collect();
            col()
                .gap(px(16.))
                .p(px(12.))
                .border_t_1()
                .border_color(c.border)
                .child(row().items_start().gap(px(12.)).child(form::labelled("Name", name).flex_1()).child(form::labelled("Id", id).flex_1()))
                .child(notes)
                .when(info.is_none(), |d| d.child(div().text_size(px(12.)).text_color(c.destructive).child(format!("Unknown step type {}.", text(s, "type")))))
                .children(fields)
                .into_any_element()
        };
        out.push(form::folded(format!("{key}-fold"), false, head, body, window, cx).rounded(px(8.)).bg(c.muted.opacity(0.4)).into_any_element());
    }
    let types = builder.read(cx).types.clone();
    let ways = types.iter().filter(|t| t["handlerSafe"] == true).map(|t| Choice::new(text(t, "type"), text(t, "label").to_string()).detail(text(t, "type").to_string())).collect();
    let (builder, all) = (builder.clone(), all.to_vec());
    out.push(choose(format!("{key}-add"), "", "Add step\u{2026}", ways, Style::default(), Rc::new(move |kind, _, cx| {
        let info = types.get(&kind);
        let mut taken = model::taken_ids(builder.read(cx).def());
        taken.extend(all.iter().map(|s| text(s, "id").to_string()));
        let last = kind.rsplit('.').next().unwrap_or(&kind);
        let base: String = last.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' { c } else { '_' }).collect();
        let mut step = json!({"id": unique_id(&format!("{prefix}{base}"), &taken), "type": kind});
        set(&mut step, "name", info.map(|i| json!(text(i, "label"))));
        step["config"] = info.map(|i| i["guide"]["example"]["config"].clone()).filter(Value::is_object).unwrap_or_else(|| json!({}));
        let mut next = all.clone();
        next.push(step);
        write(next, cx)
    }), ink));
    out
}

// ---- what a run does when an event reaches it ----

pub struct Events {
    builder: Entity<Builder>,
    wide: Rc<Cell<f32>>,
    /// The handler the canvas asked for, until it was shown.
    shown: Option<String>,
    scroll: ScrollHandle,
    places: Rc<std::cell::RefCell<std::collections::HashMap<String, Bounds<Pixels>>>>,
    seek: Option<String>,
}

impl Events {
    pub fn new(builder: &Entity<Builder>, cx: &mut Context<Self>) -> Self {
        cx.observe(builder, |_, _, cx| cx.notify()).detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { builder: builder.clone(), wide: Rc::new(Cell::new(400.)), shown: None, scroll: ScrollHandle::new(), places: Default::default(), seek: None }
    }

    fn handler(&self, n: usize, h: &Value, focus: Option<&str>, ink: &Ink, window: &mut Window, cx: &mut App) -> AnyElement {
        let c = ink.c;
        let id = text(h, "id").to_string();
        let event = text(h, "event").to_string();
        let key = format!("handler-{n}");
        let lit = focus == Some(&id);
        let open = flag(&format!("{key}-{id}-open"), event.is_empty(), window, cx);
        if self.seek.as_deref() == Some(&id) && !*open.read(cx) {
            open.update(cx, |o, _| *o = true);
        }
        let on = *open.read(cx);
        let edit: Rc<dyn Fn(&'static str, Option<Value>, &mut App)> = {
            let builder = self.builder.clone();
            Rc::new(move |k, v, cx| define(&builder, "on", |all| if let Some(h) = all.get_mut(n) { set(h, k, v) }, cx))
        };
        let away = self.builder.clone();
        let places = self.places.clone();
        let mark = id.clone();
        let head = press::stop(row().id(SharedString::from(format!("{key}-head"))), &c)
            .role(Role::Button)
            .aria_expanded(on)
            .min_w_0()
            .gap(px(8.))
            .px(px(10.))
            .py(px(8.))
            .cursor_pointer()
            .child(form::arrow(on, 14., ink))
            .child(tile(i!("zap"), 24., ink.cat("handler")).rounded_full())
            .child(col().flex_1().min_w_0().child(div().truncate().text_size(px(13.)).line_height(px(18.)).font_weight(FontWeight::SEMIBOLD).child(format!("On \u{b7} {}", if event.is_empty() { "choose an event" } else { &event }))).child(mono(meta::handler_summary(h)).truncate().text_size(px(10.5)).text_color(c.muted_fg)))
            .child(small(SharedString::from(format!("{key}-away")), i!("trash"), "Delete handler").on_click(move |_, _, cx| {
                cx.stop_propagation();
                define(&away, "on", |all| {
                    all.remove(n);
                }, cx)
            }))
            .on_click(move |_, _, cx| flip(&open, !on, cx));
        let body = |window: &mut Window, cx: &mut App| {
            let (a, b, d, w) = (edit.clone(), edit.clone(), edit.clone(), edit.clone());
            let id_box = form::line(format!("{key}-id"), &id, Style::default().mono(), Rc::new(move |t, _, cx| a("id", Some(json!(t.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')).collect::<String>())), cx)), ink, window, cx);
            let env = scoped(&self.builder, Scope::Interrupt(event.clone()), cx);
            let ctx = Ctx { builder: self.builder.clone(), env, ink: *ink, own: None, wide: self.wide.get() - 60. };
            let def = self.builder.read(cx).def().clone();
            let platform = sources::options("events", None, &ctx, cx);
            let own = sources::own_events(&def);
            let beside = move |found: Found| Found { all: own.iter().cloned().chain(found.all.into_iter().map(|o| o.group("Platform"))).collect(), ..found };
            let again = platform.coming.clone().map(|again| -> Again { let beside = beside.clone(); Rc::new(move |cx: &App| beside(again(cx))) });
            let Found { all, none, .. } = beside(platform);
            let events = chooser::field(format!("{key}-event"), &event, all, Face { hint: "agent.follow_up_later".into(), none, coming: again, ..Default::default() }, Rc::new(move |v, _, cx| b("event", Some(json!(v.unwrap_or_default())), cx)), ink, window, cx);
            let when = super::values::expression(&format!("{key}-when"), h.get("when"), "event.reason != null", true, &ctx, Rc::new(move |v, _, cx| d("when", v, cx)), window, cx);
            let own = steps(&key, &self.builder, list(h, "steps"), |s| Place::Handler(n, s), Rc::new(move |v, cx| w("steps", Some(v.into()), cx)), "", self.wide.get() - 58., ink, window, cx);
            col()
                .gap(px(16.))
                .p(px(12.))
                .border_t_1()
                .border_color(c.border)
                .child(row().items_start().gap(px(12.)).child(form::labelled("Id", id_box).flex_1()).child(form::labelled("Event", events).flex_1()))
                .child(form::labelled("Only when", when).child(hint("Optional. Sees event, state, settings, subject.", ink)))
                .child(col().gap(px(8.)).child(eyebrow("Steps \u{b7} run in order", ink)).when(list(h, "steps").is_empty(), |d| d.child(hint("No steps yet.", ink))).children(own))
                .into_any_element()
        };
        let body = ui::fold(SharedString::from(format!("{key}-{id}-body")), on, window, cx, body);
        div()
            .relative()
            .rounded(px(10.))
            .border_1()
            .map(|d| if lit { d.border_color(c.tint) } else { d.border_dashed().border_color(c.border) })
            .child(canvas(move |b, _, _| { places.borrow_mut().insert(mark.clone(), b); }, |_, _, _, _| {}).absolute().inset_0())
            .child(head)
            .children(body)
            .into_any_element()
    }
}

/// How deep the panel has to be scrolled for something in it to stand at its top.
fn bring(scroll: &ScrollHandle, to: Bounds<Pixels>) {
    let frame = scroll.bounds();
    let at = scroll.offset();
    let y = at.y - (to.top() - frame.top()) + px(12.);
    scroll.set_offset(point(at.x, y.min(px(0.)).max(-scroll.max_offset().y)));
}

impl Render for Events {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let (def, focus) = {
            let b = self.builder.read(cx);
            (b.def().clone(), b.event.clone())
        };
        if focus != self.shown {
            (self.shown, self.seek) = (focus.clone(), focus.clone());
        }
        let handlers = list(&def, "on").to_vec();
        let rows: Vec<AnyElement> = handlers.iter().enumerate().map(|(n, h)| self.handler(n, h, focus.as_deref(), &ink, window, cx)).collect();
        if let Some(id) = self.seek.take() {
            // It has a place only once it was laid out open.
            let (scroll, places) = (self.scroll.clone(), self.places.clone());
            cx.spawn_in(window, async move |this, cx| {
                cx.background_executor().timer(std::time::Duration::from_millis(240)).await;
                let _ = this.update(cx, |_, cx| {
                    if let Some(b) = places.borrow().get(&id) {
                        bring(&scroll, *b);
                        cx.notify();
                    }
                });
            })
            .detach();
        }
        let add = self.builder.clone();
        let schema = fetch(META, cx).map(|m| m["schemas"]["interrupts"].clone()).unwrap_or_default();
        let env = scoped(&self.builder, Scope::Interrupt(String::new()), cx);
        let ctx = Ctx { builder: self.builder.clone(), env, ink, own: None, wide: self.wide.get() - 32. };
        let to = self.builder.clone();
        let interrupts = json!(list(&def, "interrupts"));
        let edit = Edit {
            parts: true,
            scope: Some(|i| Scope::Interrupt(text(i, "event").into())),
            ..Edit::new("interrupts", &schema, Some(&interrupts), Rc::new(move |v, _, cx| {
                let next = v.and_then(|v| v.as_array().cloned()).unwrap_or_default();
                define(&to, "interrupts", |all| *all = next, cx)
            }), &ctx)
        };
        let form = both(Both { edit, from: String::new(), complete: None, rows: 4 }, window, cx);
        let how = [
            "An event reaches a run when an agent reports one (`agent.<name>`), a Raise step sends one, or the system emits one for the run's subject (a call ends, the contact opts out).",
            "**Handlers** run their quick steps right away, beside the main flow: the run stays on the step it is on. They cannot wait, and their writes land in state.",
            "**Interrupts** stop the current step: `cancel` ends the run, `goto` moves it to another step.",
            "Both can be limited with a condition on the event (Only when). On the canvas they sit above the graph, linked to the steps they touch.",
        ];
        let rule = || div().h(px(1.)).bg(c.border);
        div().id("events").relative().size_full().overflow_y_scroll().track_scroll(&self.scroll).child(measured(&self.wide)).child(
            col()
                .child(section("How events work", "", None, &ink).child(col().gap(px(6.)).text_size(px(12.)).line_height(px(19.)).text_color(ink.soft).children(how.map(|l| div().child(spoken(l, &ink))))))
                .child(rule())
                .child(
                    section("Handlers", "Quick steps that run when an event reaches the run, e.g. plan a follow-up when the agent reports one.", None, &ink).child(
                        col().gap(px(8.)).when(rows.is_empty(), |d| d.child(hint("No handlers. Add one to plan a follow-up when an agent event or a raised event arrives.", &ink))).children(rows).child(adder("add-handler", "Add handler", &ink).on_click(move |_, _, cx| {
                            let id = unique_id("handler", &model::taken_ids(add.read(cx).def()));
                            define(&add, "on", |all| all.push(json!({"id": id, "event": "", "steps": []})), cx)
                        })),
                    ),
                )
                .child(rule())
                .child(section("Interrupts", "Events for the run's subject that cancel the run or move it to a step.", None, &ink).child(form)),
        )
    }
}

// ---- the settings ----

pub struct Settings {
    builder: Entity<Builder>,
    wide: Rc<Cell<f32>>,
}

impl Settings {
    pub fn new(builder: &Entity<Builder>, cx: &mut Context<Self>) -> Self {
        cx.observe(builder, |_, _, cx| cx.notify()).detach();
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { builder: builder.clone(), wide: Rc::new(Cell::new(400.)) }
    }

    /// The signal's parts: their names, colours and order.
    fn parts(&self, def: &Value, ink: &Ink, window: &mut Window, cx: &mut App) -> Div {
        let c = ink.c;
        let all = sections(def);
        let count = all.len();
        let mut rows = Vec::new();
        for (n, s) in all.iter().enumerate() {
            let steps = model::nodes(def).iter().filter(|x| x["section"] == s.id).count();
            let tone = ink.paint(&s.paint);
            let key = |what: &str| SharedString::from(format!("part-{}-{what}", s.id));
            let (at, builder, id) = (Rc::new(Cell::new(Bounds::default())), self.builder.clone(), s.id.clone());
            let seen = at.clone();
            let colour = div().relative().flex_shrink_0().child(canvas(move |b, _, _| seen.set(b), |_, _, _, _| {}).absolute().inset_0()).child(ui::Button::new(key("colour")).tip(format!("Colour of {}", s.title)).look(ui::Look::Outline).content(div().size(px(14.)).rounded_full().bg(tone)).size(px(28.)).p(px(0.)).on_click(move |_, window, cx| {
                let (builder, id) = (builder.clone(), id.clone());
                let view = super::bits::drawn(move |_, cx| swatches(&builder, &id, cx), cx);
                float::hang(at.get(), From::TopLeft, 156., view, window, cx)
            }));
            let to = self.builder.clone();
            let title = form::line(key("title"), &s.title, Style::default().small(), Rc::new(move |t, _, cx| define(&to, "sections", |all| if let Some(s) = all.get_mut(n) { s["title"] = json!(t) }, cx)), ink, window, cx);
            let step = |by: isize| {
                let builder = self.builder.clone();
                move |_: &ClickEvent, _: &mut Window, cx: &mut App| define(&builder, "sections", |all| *all = moved(all, n, by), cx)
            };
            let (away, id) = (self.builder.clone(), s.id.clone());
            rows.push(
                row()
                    .min_w_0()
                    .gap(px(6.))
                    .child(colour)
                    .child(div().flex_1().min_w_0().child(title))
                    .child(div().id(key("count")).w(px(28.)).text_right().font_family(MONO).text_size(px(10.5)).text_color(c.muted_fg).tooltip(ui::tip_of(ui::plural(steps, "step"))).child(steps.to_string()))
                    .child(small(key("up"), i!("arrow-up"), format!("Move {} earlier", s.title)).disabled(n == 0).on_click(step(-1)))
                    .child(small(key("down"), i!("arrow-down"), format!("Move {} later", s.title)).disabled(n + 1 == count).on_click(step(1)))
                    .child(small(key("away"), i!("trash"), format!("Delete section {}", s.title)).on_click(move |_, _, cx| {
                        away.update(cx, |b, cx| {
                            let def = remove_section(b.def(), &id);
                            b.edit(def, cx)
                        })
                    })),
            );
        }
        let add = self.builder.clone();
        col()
            .gap(px(8.))
            .when(rows.is_empty(), |d| d.child(hint("No sections yet. A section names a part of the signal (intake, review, what follows): its steps get a chip and a frame, and you can focus one at a time.", ink).line_height(px(19.))))
            .children(rows)
            .child(row().gap(px(8.)).child(adder("add-part", "Add section", ink).on_click(move |_, _, cx| {
                let def = add.read(cx).def().clone();
                let held = list(&def, "sections").len();
                let title = format!("Section {}", held + 1);
                let id = new_section_id(&def, &title);
                define(&add, "sections", |all| all.push(json!({"id": id, "title": title, "color": SECTION_COLORS[held % SECTION_COLORS.len()].0})), cx)
            })).when(count > 0, |d| d.child(hint("Tidy the layout (L) to draw them as bands, in this order.", ink).min_w_0().text_size(px(11.)))))
    }
}

fn swatches(builder: &Entity<Builder>, id: &str, cx: &mut App) -> AnyElement {
    let ink = Ink::new(&colors(cx));
    let now = sections(builder.read(cx).def()).into_iter().find(|s| s.id == id).map(|s| ink.paint(&s.paint));
    let wear = {
        let (builder, id) = (builder.clone(), id.to_string());
        move |n: usize, window: &mut Window, cx: &mut App| {
            let color = SECTION_COLORS[n].0;
            define(&builder, "sections", |all| all.iter_mut().filter(|s| s["id"] == *id).for_each(|s| s["color"] = json!(color)), cx);
            window.refresh();
        }
    };
    let worn = SECTION_COLORS.iter().enumerate().position(|(n, (color, ..))| now == Some(ink.paint(&paint(color, n))));
    press::choices(div().id("swatches"), worn, SECTION_COLORS.len(), &ink.c, wear.clone())
        .role(Role::RadioGroup)
        .aria_label("Colour")
        .rounded(px(9.))
        .grid()
        .grid_cols(4)
        .gap(px(6.))
        .p(px(8.))
        .children(SECTION_COLORS.iter().enumerate().map(|(n, (color, label, _))| {
            let tone = ink.paint(&paint(color, n));
            let wear = wear.clone();
            let on = now == Some(tone);
            row()
                .id(("swatch", n))
                .justify_center()
                .size(px(30.))
                .rounded(px(7.))
                .border_1()
                .border_color(if on { ink.c.foreground } else { ink.c.foreground.opacity(0.) })
                .cursor_pointer()
                .hover(move |s| s.border_color(ink.line_strong))
                .tooltip(ui::tip_of(*label))
                .child(div().size(px(16.)).rounded_full().bg(tone))
                .on_click(move |_, window, cx| wear(n, window, cx))
        }))
        .into_any_element()
}

impl Render for Settings {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ink = Ink::new(&colors(cx));
        let c = ink.c;
        let b = self.builder.read(cx);
        let (def, settings, functions) = (b.def().clone(), b.settings().clone(), b.functions());
        let grouped = store(cx).read(cx).has("signalSections");
        let env = scoped(&self.builder, Scope::Schedule, cx);
        let ctx = Ctx { builder: self.builder.clone(), env, ink, own: None, wide: self.wide.get() - 32. };
        let shaped = def.get("settingsSchema").filter(|s| s.is_object());
        let free = json!({"type": "object", "additionalProperties": true});
        let to = self.builder.clone();
        let edit = Edit { parts: true, fixed: true, ..Edit::new("settings", shaped.unwrap_or(&free), Some(&settings), Rc::new(move |v, _, cx| to.update(cx, |b, cx| b.set_settings(v.filter(Value::is_object).unwrap_or_else(|| json!({})), cx))), &ctx) };
        let values = both(Both { edit, from: if shaped.is_some() { "settings schema".into() } else { String::new() }, complete: None, rows: 12 }, window, cx);
        let of_schema = json!({"x-kind": "schema"});
        let to = self.builder.clone();
        let edit = Edit {
            parts: true,
            fixed: true,
            ..Edit::new("settings-schema", &of_schema, shaped, Rc::new(move |v, _, cx| {
                to.update(cx, |b, cx| {
                    let mut def = (**b.def()).clone();
                    set(&mut def, "settingsSchema", v.filter(|v| v.as_object().is_some_and(|o| !o.is_empty())));
                    b.edit(def, cx)
                })
            }), &ctx)
        };
        let shape = both(Both { edit, from: String::new(), complete: None, rows: 4 }, window, cx);
        let parts = grouped.then(|| self.parts(&def, &ink, window, cx));
        let failing = list(&def, "onFailure").to_vec();
        let to = self.builder.clone();
        let fails = steps("failure", &self.builder, &failing, Place::Failure, Rc::new(move |v, cx| define(&to, "onFailure", |all| *all = v, cx)), "failed_", self.wide.get() - 32., &ink, window, cx);
        let to = self.builder.clone();
        let age = form::line("max-age", &def["maxAgeDays"].as_f64().map(|n| model::number(n).to_string()).unwrap_or_default(), Style::hint("No limit"), Rc::new(move |t, _, cx| {
            let n = number_of(&t).and_then(|n| n.as_f64()).filter(|n| *n > 0.).map(|n| model::number(n.floor()));
            if n.is_some() || t.trim().is_empty() {
                to.update(cx, |b, cx| {
                    let mut def = (**b.def()).clone();
                    set(&mut def, "maxAgeDays", n);
                    b.edit(def, cx)
                })
            }
        }), &ink, window, cx);
        let rule = || div().h(px(1.)).bg(c.border);
        let about = if shaped.is_some() { "Values every expression can read as settings.*, in the shape the settings schema asks for (checked at publish)." } else { "Values every expression can read as settings.*: thresholds, calendars, cadence tables, operation names. Change behaviour here without touching the graph." };
        div().id("settings").relative().size_full().overflow_y_scroll().child(measured(&self.wide)).child(
            col()
                .child(section("Settings", about, None, &ink).child(values))
                .child(rule())
                .child(section("Settings schema", "Optional JSON Schema for the settings above: publish refuses settings that do not match, and the form follows it.", None, &ink).child(shape))
                .when_some(parts, |d, parts| d.child(rule()).child(section("Sections", "Named parts of the signal. Each step is put in one from its inspector; the canvas frames them, and a frame's title or the Sections menu focuses one.", None, &ink).child(parts)))
                .child(rule())
                .child(section("When a run fails", "Quick steps that run once when a run of this workflow fails: notify someone, log it in the CRM. They see the run's state and error.", None, &ink).child(col().gap(px(8.)).when(failing.is_empty(), |d| d.child(hint("Nothing runs on failure. Failed runs still show in the Inbox.", &ink))).children(fails)))
                .child(rule())
                .child(section("Run age limit", "Fail runs still parked after this many days (a wait nobody will answer). Empty: no limit.", None, &ink).child(div().max_w(px(160.)).child(age)))
                .child(rule())
                .child(
                    section("Expression reference", "", None, &ink)
                        .child(div().text_size(px(12.)).line_height(px(19.)).text_color(c.muted_fg).child(spoken("Scope: `input state settings nodes.<id> last event subject instance`. A value starting with `=` is an expression; `{{ }}` inside text is a template.", &ink)))
                        .child(row().flex_wrap().gap(px(4.)).children(functions.iter().enumerate().map(|(n, f)| {
                            let says = [text(f, "signature"), text(f, "description")].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(": ");
                            div().id(("function", n)).px(px(6.)).rounded(px(4.)).bg(c.muted).font_family(MONO).text_size(px(10.5)).line_height(px(18.)).text_color(ink.soft).when(!says.is_empty(), |d| d.tooltip(ui::tip_of(says))).child(format!("{}()", text(f, "name")))
                        }))),
                ),
        )
    }
}
