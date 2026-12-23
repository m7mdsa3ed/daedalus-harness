//! How the app looks on this device: its theme, its size, and how a thread reads.

use crate::theme::px;
use crate::{
    i,
    pages::fetch,
    prefs::{self, Align, Corner, Density, Effect, Elevation, Opening, Prefs, Scope, SendLabel, Subs, ThemeChoice},
    settings::{segments, toggle},
    store::store,
    theme::{self, Colors, colors, oklch},
    ui::{self, Look, button, col, key, row},
};
use crate::ui::Input;
use gpui_kit::{
    prelude::FluentBuilder as _,
    component::{
        input::InputState,
        slider::{Slider, SliderEvent, SliderState},
    },
    *,
};
use serde_json::{Map, Value, json};

/// A theme being made from three numbers.
struct Making {
    name: Entity<InputState>,
    hue: Entity<SliderState>,
    tint: Entity<SliderState>,
    brand: Entity<SliderState>,
    /// The saved theme this will replace.
    id: Option<String>,
}

pub struct Appearance {
    making: Option<Making>,
    /// Which of its three pages is open.
    tab: usize,
}

fn hex(color: Hsla) -> String {
    let c: Rgba = color.into();
    let byte = |v: f32| (v.clamp(0., 1.) * 255.).round() as u8;
    format!("#{:02x}{:02x}{:02x}", byte(c.r), byte(c.g), byte(c.b))
}

/// Both halves of a theme, from a hue, how much of it the greys take, and how strong the accent is.
/// The token names are the web client's, so a theme made here can be worn there.
pub fn ramp(hue: f32, tint: f32, brand: f32) -> (Value, Value) {
    let half = |dark: bool| {
        let grey = |l: f32| hex(oklch(l, tint * 0.03 * if dark { 1.3 } else { 1. }, hue));
        let (bg, fg, card, muted, accent, border, quiet) =
            if dark { (0.165, 0.97, 0.21, 0.27, 0.3, 0.32, 0.72) } else { (0.99, 0.18, 1., 0.955, 0.93, 0.905, 0.5) };
        let primary = if brand < 0.02 { grey(if dark { 0.92 } else { 0.22 }) } else { hex(oklch(if dark { 0.76 } else { 0.5 }, brand * 0.2, hue)) };
        let on_primary = if brand < 0.02 { grey(if dark { 0.2 } else { 0.985 }) } else { hex(oklch(if dark { 0.17 } else { 0.99 }, 0.01, hue)) };
        let mut t = Map::new();
        let pairs: &[(&[&str], String)] = &[
            (&["background"], grey(bg)),
            (&["foreground", "card-foreground", "popover-foreground", "secondary-foreground", "accent-foreground", "sidebar-foreground", "sidebar-accent-foreground"], grey(fg)),
            (&["card", "popover", "composer"], grey(card)),
            (&["muted", "secondary"], grey(muted)),
            (&["accent", "sidebar-accent"], grey(accent)),
            (&["border", "input", "sidebar-border"], grey(border)),
            (&["muted-foreground"], grey(quiet)),
            (&["primary", "ring", "sidebar-primary", "sidebar-ring"], primary),
            (&["primary-foreground", "sidebar-primary-foreground"], on_primary),
            (&["sidebar"], grey(if dark { 0.135 } else { 0.955 })),
            (&["destructive"], if dark { "#ff6467".into() } else { "#e7000b".into() }),
        ];
        for (names, value) in pairs {
            for name in *names {
                t.insert((*name).into(), json!(value));
            }
        }
        Value::Object(t)
    };
    (half(false), half(true))
}

impl Appearance {
    pub fn new(cx: &mut Context<Self>) -> Self {
        cx.observe(&store(cx), |_, _, cx| cx.notify()).detach();
        Self { making: None, tab: 0 }
    }

    fn make(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let slide = |max: f32, at: f32, cx: &mut Context<Self>| {
            let state = cx.new(|_| SliderState::new().min(0.).max(max).step(max / 200.).default_value(at));
            cx.subscribe(&state, |_, _, _: &SliderEvent, cx| cx.notify()).detach();
            state
        };
        let name = cx.new(|cx| InputState::new(window, cx).placeholder("Name").default_value("My theme"));
        self.making = Some(Making { name, hue: slide(360., 255., cx), tint: slide(1., 0.35, cx), brand: slide(1., 0.75, cx), id: None });
        cx.notify();
    }

    fn keep(&mut self, cx: &mut Context<Self>) {
        let Some(making) = self.making.take() else { return };
        let read = |s: &Entity<SliderState>| s.read(cx).value().end();
        let (light, dark) = ramp(read(&making.hue), read(&making.tint), read(&making.brand));
        let name = Some(making.name.read(cx).value().trim().to_string()).filter(|n| !n.is_empty()).unwrap_or("My theme".into());
        let id = making.id.unwrap_or_else(crate::platform::new_id);
        let theme = json!({"id": id, "name": name, "light": light, "dark": dark, "base": {}});
        // Worn at once from this device's copy; the server's row follows.
        let mut saved: Vec<Value> = crate::platform::load_json("daedalus.themes").unwrap_or_default();
        saved.push(theme.clone());
        crate::platform::save_json("daedalus.themes", &saved);
        prefs::update(cx, |p| p.color_theme = id);
        store(cx).update(cx, |s, cx| s.write("POST", "/api/themes", Some(theme), &["/api/themes"], "Couldn't save the theme", cx));
        cx.notify();
    }

    fn swatch(id: String, name: String, note: String, look: Colors, on: bool, c: &Colors, extra: Option<AnyElement>) -> AnyElement {
        let bar = |w: f32, color: Hsla| div().h(px(5.)).w(px(w)).rounded_full().bg(color);
        let wear = id.clone();
        col()
            .id(SharedString::from(format!("theme-{id}")))
            .group("swatch")
            .relative()
            .w(px(150.))
            .p(px(4.))
            .gap(px(6.))
            .rounded(px(14.))
            .bg(if on { c.lift } else { c.foreground.opacity(0.) })
            .border_1()
            .border_color(if on { c.foreground.opacity(0.35) } else { c.foreground.opacity(0.) })
            .cursor_pointer()
            .when(!on, |d| d.hover(|s| s.bg(c.hover)))
            .child(
                div().flex().h(px(74.)).w_full().rounded(px(10.)).overflow_hidden().bg(look.background)
                    .child(col().w(px(40.)).h_full().p(px(7.)).gap(px(5.)).bg(look.chrome).child(bar(22., look.foreground.opacity(0.5))).child(bar(26., look.muted_fg.opacity(0.4))).child(bar(18., look.muted_fg.opacity(0.4))))
                    .child(col().flex_1().h_full().p(px(8.)).gap(px(6.)).justify_end().child(row().justify_end().child(div().h(px(12.)).w(px(38.)).rounded_full().bg(look.muted))).child(bar(58., look.foreground.opacity(0.75))).child(bar(40., look.muted_fg.opacity(0.6))).child(row().h(px(14.)).px(px(4.)).rounded(px(5.)).bg(look.composer).shadow(ui::shadow_edge()).justify_end().child(div().h(px(7.)).w(px(14.)).rounded_full().bg(look.primary)))),
            )
            .child(col().px(px(6.)).pb(px(4.)).child(div().truncate().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(name)).child(div().truncate().text_size(px(11.5)).text_color(c.muted_fg).child(note)))
            .children(extra.map(|e| div().absolute().top(px(8.)).right(px(8.)).opacity(ui::resting()).group_hover("swatch", |s| s.opacity(1.)).child(e)))
            .on_click(move |_, _, cx| prefs::update(cx, |p| p.color_theme = wear.clone()))
            .into_any_element()
    }

    fn studio(&self, making: &Making, c: &Colors, cx: &Context<Self>) -> AnyElement {
        let read = |s: &Entity<SliderState>| s.read(cx).value().end();
        let (hue, tint, brand) = (read(&making.hue), read(&making.tint), read(&making.brand));
        let (light, dark) = ramp(hue, tint, brand);
        let theme = json!({"light": light, "dark": dark});
        let line = |label: &'static str, state: &Entity<SliderState>, says: String| row().gap(px(12.)).child(div().w(px(110.)).text_size(px(13.)).child(label)).child(div().flex_1().child(Slider::new(state))).child(div().w(px(44.)).text_right().text_size(px(12.)).text_color(c.muted_fg).child(says));
        ui::enter(
            "studio",
            240,
            col()
                .gap(px(14.))
                .p(px(16.))
                .rounded(px(18.))
                .border_1()
                .border_color(c.rim)
                .bg(c.card)
                .child(row().gap(px(10.)).child(div().flex_1().child(Input::new(&making.name))).child(button("keep", "Save and wear").look(Look::Primary).on_click(cx.listener(|this, _, _, cx| this.keep(cx)))).child(button("drop", "Cancel").look(Look::Ghost).on_click(cx.listener(|this, _, _, cx| {
                    this.making = None;
                    cx.notify();
                }))))
                .child(line("Colour", &making.hue, format!("{hue:.0}\u{b0}")))
                .child(line("In the greys", &making.tint, format!("{:.0}%", tint * 100.)))
                .child(line("In the accent", &making.brand, format!("{:.0}%", brand * 100.)))
                .child(
                    row()
                        .gap(px(10.))
                        .child(Self::swatch("light-try".into(), "Light".into(), "Preview".into(), theme::preview(&theme, false), false, c, None))
                        .child(Self::swatch("dark-try".into(), "Dark".into(), "Preview".into(), theme::preview(&theme, true), false, c, None)),
                ),
        )
        .into_any_element()
    }
}

fn step(id: &'static str, value: String, down: fn(&mut Prefs), up: fn(&mut Prefs), reset: fn(&mut Prefs), c: &Colors) -> AnyElement {
    row()
        .gap(px(2.))
        .child(key(SharedString::from(format!("{id}-down")), i!("minus"), "Less").on_click(move |_, _, cx| prefs::update(cx, down)))
        .child(div().id(id).w(px(52.)).text_center().text_size(px(13.)).cursor_pointer().hover(|s| s.text_color(c.muted_fg)).child(value).on_click(move |_, _, cx| prefs::update(cx, reset)))
        .child(key(SharedString::from(format!("{id}-up")), i!("plus"), "More").on_click(move |_, _, cx| prefs::update(cx, up)))
        .into_any_element()
}

/// One of a few looks to pick from, by a picture of it.
fn tile(id: String, name: &'static str, on: bool, picture: impl IntoElement, c: &Colors, set: impl Fn(&mut Prefs) + Copy + 'static) -> AnyElement {
    col()
        .id(SharedString::from(id))
        .role(Role::RadioButton)
        .aria_label(name)
        .w(px(if ui::narrow() { 132. } else { 148. }))
        .p(px(4.))
        .gap(px(5.))
        .rounded(px(13.))
        .border_1()
        .border_color(if on { c.foreground.opacity(0.35) } else { c.foreground.opacity(0.) })
        .when(on, |d| d.bg(c.lift))
        .when(!on, |d| d.hover(|s| s.bg(c.hover)))
        .cursor_pointer()
        .child(div().relative().w_full().h(px(66.)).rounded(px(9.)).overflow_hidden().bg(c.background).border_1().border_color(c.rim).child(picture))
        .child(div().px(px(5.)).pb(px(2.)).text_size(px(12.5)).when(on, |d| d.font_weight(FontWeight::MEDIUM)).child(name))
        .on_click(move |_, _, cx| prefs::update(cx, set))
        .into_any_element()
}

/// A setting with its pictures under it.
fn pictured(title: &'static str, says: String, tiles: Vec<AnyElement>, c: &Colors) -> AnyElement {
    col()
        .w_full()
        .child(ui::setting(title, says, c, Empty))
        .child(row().flex_wrap().items_start().gap(px(6.)).px(px(if ui::narrow() { 8. } else { 12. })).pb(px(12.)).children(tiles))
        .into_any_element()
}

/// The box in small: a line of words over a row of controls, with a strip on it or without.
fn small_box(strip: bool, c: &Colors) -> Div {
    let bar = |w: f32, tone: Hsla| div().h(px(4.)).w(px(w)).rounded_full().bg(tone);
    let quiet = c.muted_fg.opacity(0.45);
    col()
        .absolute()
        .left(px(12.))
        .right(px(12.))
        .bottom(px(8.))
        .when(strip, |d| d.child(row().h(px(12.)).px(px(6.)).gap(px(4.)).rounded_t(px(6.)).bg(c.shelf).border_1().border_b_0().border_color(c.rim).child(bar(18., quiet)).child(div().flex_1()).child(bar(8., quiet)).child(bar(8., quiet))))
        .child(
            col()
                .relative()
                .p(px(6.))
                .gap(px(8.))
                .rounded(px(8.))
                .when(strip, |d| d.rounded_t(px(0.)))
                .bg(c.composer)
                .border_1()
                .border_color(c.rim)
                .child(bar(52., c.foreground.opacity(0.5)))
                .child(row().gap(px(4.)).child(bar(6., quiet)).child(bar(24., quiet)).child(div().flex_1()).child(div().size(px(9.)).rounded_full().bg(c.primary))),
        )
}

/// How the box that is written in is laid out, and what it wears while a turn runs.
fn composer(p: &Prefs, c: &Colors) -> AnyElement {
    use crate::composer::run;
    let look = &p.composer;
    let layouts = [("Card", false), ("Strip", true)].map(|(name, strip)| tile(format!("layout-{name}"), name, look.strip == strip, small_box(strip, c), c, move |p| p.composer.strip = strip));
    let says = if look.strip { "The card with a strip of the project and every reading kept on it after the first message, above the card or below it." } else { "The text on top and a row of controls under it. Every control is always in view." };
    let mut rows = vec![
        pictured("Composer layout", says.into(), layouts.into(), c),
        ui::setting("Density", "How much room the box gives the text and controls.", c, segments("box-density", look.density, &[("Compact", Density::Compact), ("Default", Density::Default), ("Roomy", Density::Roomy)], c, |p, v| p.composer.density = v)).into_any_element(),
        ui::setting("Corners", "Square, the theme's own corner, or a full round.", c, segments("box-corner", look.corner, &[("Square", Corner::Square), ("Theme", Corner::Theme), ("Round", Corner::Round)], c, |p, v| p.composer.corner = v)).into_any_element(),
        ui::setting("Divider", "A hairline between what you type and the controls under it.", c, toggle("box-divider", look.divider, |p, on| p.composer.divider = on)).into_any_element(),
        ui::setting("Tools side", "Which end of the row + and Enhance sit at.", c, segments("box-tools", look.tools_end, &[("Start", false), ("End", true)], c, |p, v| p.composer.tools_end = v)).into_any_element(),
        ui::setting("Send label", "Name what Send does (Send, Queue, Steer) beside the arrow. Auto shows it where the composer has room.", c, segments("box-send", look.send_label, &[("Auto", SendLabel::Auto), ("Always", SendLabel::Always), ("Never", SendLabel::Never)], c, |p, v| p.composer.send_label = v)).into_any_element(),
        ui::setting("Elevation", "How far the box stands off the page.", c, segments("box-elevation", look.elevation, &[("Flat", Elevation::Flat), ("Raised", Elevation::Raised), ("Lifted", Elevation::Lifted)], c, |p, v| p.composer.elevation = v)).into_any_element(),
        ui::setting("Accent while typing", "The edge takes the accent colour while the box has the caret.", c, toggle("box-accent", look.accent, |p, on| p.composer.accent = on)).into_any_element(),
    ];
    if look.strip {
        rows.extend([
            ui::setting("Strip position", "Above the card, where the draft's scope row is, or in a quiet line under it.", c, segments("strip-at", look.strip_below, &[("Above", false), ("Below", true)], c, |p, v| p.composer.strip_below = v)).into_any_element(),
            ui::setting("Join strip to card", "Draw the strip and the card as one object. Off, the strip is a separate band with a gap.", c, toggle("strip-joined", look.strip_joined, |p, on| p.composer.strip_joined = on)).into_any_element(),
            ui::setting("Name the readings", "Write each reading's words in the strip. Off, they are marks only.", c, toggle("strip-labels", look.strip_labels, |p, on| p.composer.strip_labels = on)).into_any_element(),
            ui::setting("Strip alignment", "Project at the start and readings at the end, or everything at one side.", c, segments("strip-align", look.strip_align, &[("Split", Align::Split), ("Start", Align::Start), ("End", Align::End)], c, |p, v| p.composer.strip_align = v)).into_any_element(),
        ]);
    }
    const EFFECTS: [(Effect, &str, &str); 7] = [
        (Effect::Smoke, "Smoke", "Blurred puffs of the accent drifting along the top edge."),
        (Effect::Orbit, "Orbit", "The chart colours chase each other round the outline."),
        (Effect::Aurora, "Aurora", "Slow coloured light drifts across the ground under the text."),
        (Effect::Spectrum, "Spectrum", "An equaliser of coloured bars dances along the bottom edge."),
        (Effect::Embers, "Embers", "Sparks lift off the bottom edge and drift up through the box."),
        (Effect::Sonar, "Sonar", "Rings ripple out from the send key across the card."),
        (Effect::None, "None", "Nothing; the Stop key and the transcript say a turn is running."),
    ];
    // Only the one that is on moves: seven at once would be a page of nothing else.
    let small = |effect: Effect, moves: bool| div().absolute().left(px(10.)).right(px(10.)).top(px(18.)).bottom(px(8.)).rounded(px(9.)).bg(c.composer).border_1().border_color(c.rim).child(run::on_box(effect, !moves, 9.));
    let effects = EFFECTS.iter().map(|(effect, name, _)| { let effect = *effect; tile(format!("effect-{name}"), name, look.effect == effect, small(effect, look.effect == effect), c, move |p| p.composer.effect = effect) }).collect();
    let hint = EFFECTS.iter().find(|e| e.0 == look.effect).map_or("", |e| e.2);
    let calm = if p.calm_motion { "Calm motion is on, so the effect is drawn but held still. " } else { "" };
    rows.push(pictured("While a turn runs", format!("{calm}{hint}"), effects, c));
    if look.effect != Effect::None {
        let says = if matches!(look.effect, Effect::Orbit | Effect::Sonar) { "Orbit and Sonar are shapes of the card itself, so on the screen they stay on the card." } else { "Composer keeps it on the card. Screen draws it along the bottom of the page instead, behind the work. Both draws it in both places." };
        rows.push(ui::setting("Where it is drawn", says, c, segments("effect-scope", look.scope, &[("Composer", Scope::Composer), ("Screen", Scope::Screen), ("Both", Scope::Both)], c, |p, v| p.composer.scope = v)).into_any_element());
    }
    ui::hinted("Composer", "How the box you type into is arranged.", c).child(ui::rows(c, rows)).into_any_element()
}

impl Render for Appearance {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let p = prefs::get(cx).clone();
        let saved = fetch("/api/themes", cx).and_then(|v| v.as_array().cloned());
        if let Some(rows) = &saved {
            // Kept here so the first frame of the next launch already wears it.
            if crate::platform::load_json::<Vec<Value>>("daedalus.themes").as_ref() != Some(rows) && !rows.is_empty() {
                crate::platform::save_json("daedalus.themes", rows);
            }
        }
        let own = json!({"light": {}, "dark": {}});
        let look = |t: &Value| theme::preview(t, c.dark);
        let mut cards = vec![Self::swatch("default".into(), "Default".into(), "Black on white, and greys".into(), look(&own), p.color_theme == "default", &c, None)];
        cards.extend(saved.iter().flatten().map(|t| {
            let id = t["id"].as_str().unwrap_or_default().to_string();
            let drop = id.clone();
            let remove = key(SharedString::from(format!("drop-{id}")), i!("trash"), "Delete theme").look(Look::Secondary).dim(ui::Dim::Xs).on_click(move |_, window, cx| {
                let id = drop.clone();
                crate::sidebar::confirm("Delete this theme?", "It is removed from every device that uses this server.", "Delete", window, cx, move |_, cx| {
                    prefs::update(cx, |p| if p.color_theme == id { p.color_theme = "default".into() });
                    store(cx).update(cx, |s, cx| s.write("DELETE", &format!("/api/themes/{id}"), None, &["/api/themes"], "Couldn't delete the theme", cx));
                });
            });
            Self::swatch(id.clone(), t["name"].as_str().unwrap_or("Theme").into(), "Yours".into(), look(t), p.color_theme == id, &c, Some(remove.into_any_element()))
        }));
        cards.extend(theme::BUILTIN.iter().map(|t| {
            let id = t["id"].as_str().unwrap_or_default().to_string();
            Self::swatch(id.clone(), t["name"].as_str().unwrap_or_default().into(), t["note"].as_str().unwrap_or_default().into(), look(t), p.color_theme == id, &c, None)
        }));
        let (_, title, lead) = crate::settings::sections().find(|s| s.0 == "appearance").unwrap_or_default();
        let this = cx.entity();
        let head = col().w_full().child(ui::Head::new(title).glyph(i!("palette")).lead(lead).open().draw(&c)).child(ui::tabs("appearance-tabs", [(i!("palette"), "Theme"), (i!("sliders-horizontal"), "Interface"), (i!("messages-square"), "Transcript")], self.tab, &c, window, cx, move |n, _, cx| {
            this.update(cx, |this, cx| {
                this.tab = n;
                cx.notify();
            })
        }));
        let page = || col().gap(px(32.));
        let theme = page()
            .child(ui::section("Mode", &c).child(ui::rows(&c, vec![
                ui::setting("Light or dark", "System follows this device as it changes.", &c, segments("theme", p.theme, &[("System", ThemeChoice::System), ("Light", ThemeChoice::Light), ("Dark", ThemeChoice::Dark)], &c, |p, v| p.theme = v)).into_any_element(),
            ])))
            .child(
                col()
                    .gap(px(12.))
                    .child(row().px(px(4.)).child(div().flex_1().text_size(px(16.)).line_height(px(22.)).font_weight(FontWeight::MEDIUM).child("Colour theme")).child(button("make", "Make one").look(Look::Outline).glyph(i!("plus")).on_click(cx.listener(|this, _, window, cx| this.make(window, cx)))))
                    .children(self.making.as_ref().map(|m| self.studio(m, &c, cx)))
                    .child(ui::card(&c).p(px(10.)).child(row().flex_wrap().items_start().gap(px(8.)).children(cards))),
            );
        let tabs = ui::section("Tabs", &c).child(ui::rows(&c, {
                let says = match p.opening {
                    Opening::Replace => "A sidebar row, the palette or a link replaces the tab in front, even when another tab already shows that thread. Back in the tab returns to what it showed.",
                    Opening::NewTab => "A sidebar row, the palette or a link opens a new tab, unless a tab already shows that thread \u{2014} then it comes forward.",
                    Opening::Switch => "A sidebar row, the palette or a link brings forward a tab already showing that thread; otherwise it replaces the tab in front, and Back in the tab returns to what it showed.",
                    Opening::Ask => "A sidebar row, the palette or a link brings forward a tab already showing that thread; otherwise you are asked whether it takes the tab in front or a new one. Tick Remember there to stop asking.",
                };
                vec![
                    ui::setting("Opening a thread", says, &c, segments("opening", p.opening, &[("Ask", Opening::Ask), ("This tab", Opening::Switch), ("New tab", Opening::NewTab), ("Always replace", Opening::Replace)], &c, |p, v| p.opening = v)).into_any_element(),
                    ui::setting("Say when an open tab comes forward", "A short note when a thread you clicked was already open, with Open here too for when you meant a second copy.", &c, toggle("switch-hint", p.switch_hint, |p, on| p.switch_hint = on)).into_any_element(),
                    ui::setting("Hide tab strips", "Hide the workspace tab bars and use the sidebar to navigate. Open panels remain in your saved layout; turn this off to restore the tabs. Tabs inside thread panels are unchanged.", &c, toggle("hide-tabs", p.hide_tabs, |p, on| p.hide_tabs = on)).into_any_element(),
                    ui::setting("Second row on tabs", "The line under every tab's title: a thread's project and model, a page's section, a shell's directory. Off, tabs are a single, shorter line.", &c, toggle("tab-details", p.tab_details, |p, on| p.tab_details = on)).into_any_element(),
                    ui::setting("Marks on tabs", "Each tab's own mark at its start: a thread's agent (the same one its sidebar row wears), a page's section, a terminal's kind. Off, a tab starts at its title.", &c, toggle("tab-marks", p.tab_marks, |p, on| p.tab_marks = on)).into_any_element(),
                    ui::setting("Open the browser when an agent uses it", "The first time a thread's agent drives the project browser, its Browser panel opens beside the transcript on the tab the agent is on. Off, the panel opens only when you ask for it.", &c, toggle("browser-open", p.browser_auto_open, |p, on| p.browser_auto_open = on)).into_any_element(),
                ]
            }));
        let sidebar = ui::section("Sidebar", &c).child(ui::rows(&c, vec![
                ui::setting("Sub threads", "The subagents, asks and workflow steps a thread started, under it in the list.", &c, segments("subs", p.sidebar_subs, &[("All", Subs::All), ("At work", Subs::Active), ("Hidden", Subs::Hidden)], &c, |p, v| p.sidebar_subs = v)).into_any_element(),
                ui::setting("Show ages", "How long ago each thread moved.", &c, toggle("ages", p.sidebar_ages, |p, on| p.sidebar_ages = on)).into_any_element(),
                ui::setting("Show places", "Tasks, signals and the graph above the threads.", &c, toggle("places", p.sidebar_places, |p, on| p.sidebar_places = on)).into_any_element(),
            ]));
        let interface = page()
            .child(ui::section("Size and layout", &c).child(ui::rows(&c, vec![
                ui::setting("Text size", "Everything scales with it.", &c, step("text-size", format!("{}%", p.text_size), |p| p.text_size = (p.text_size - 5).max(80), |p| p.text_size = (p.text_size + 5).min(140), |p| p.text_size = 100, &c)).into_any_element(),
                ui::setting("Spacing", "How close together rows and controls sit.", &c, segments("density", p.compact, &[("Compact", true), ("Roomy", false)], &c, |p, v| p.compact = v)).into_any_element(),
                ui::setting("Page", "Meeting the sidebar and the tabs at a line, or floating as a card.", &c, segments("floating", p.floating, &[("Flush", false), ("Card", true)], &c, |p, v| p.floating = v)).into_any_element(),
                ui::setting("Thread width", "The column a conversation is read in.", &c, segments("width", p.chat_width, &[("Narrow", 640), ("Normal", 748), ("Wide", 920), ("Full", 1300)], &c, |p, v| p.chat_width = v)).into_any_element(),
                ui::setting("Calm motion", "Things appear in place instead of moving there.", &c, toggle("calm", p.calm_motion, |p, on| p.calm_motion = on)).into_any_element(),
            ])))
            .child(composer(&p, &c))
            .child(tabs)
            .child(sidebar)
            .child(ui::section("Diagnostics", &c).child(ui::rows(&c, vec![
                ui::setting("Frame times", "A live count over the page: how often the screen asks for a frame, how many the app draws, and how long each takes.", &c, toggle("frame-times", p.frame_times, |p, on| p.frame_times = on)).into_any_element(),
            ])));
        let transcript = page()
            .child(ui::section("Messages", &c).child(ui::rows(&c, vec![
                ui::setting("Answers only", "Fold the work into a line you can open: thinking, tool steps, plans and subagents are grouped away, leaving your messages and the agent's replies. Errors stay, and nothing is deleted.", &c, toggle("answers", p.answers_only, |p, on| p.answers_only = on)).into_any_element(),
                ui::setting("Timestamps", "Wall-clock time beside each message and step.", &c, toggle("times", p.show_timestamps, |p, on| p.show_timestamps = on)).into_any_element(),
                ui::setting("Turn rail", "A mark for each turn along the edge of the conversation. Point at one to see what was asked, click it to go there.", &c, toggle("turn-rail", p.turn_rail, |p, on| p.turn_rail = on)).into_any_element(),
                ui::setting("What turns cost", "Time, tokens and speed under each finished turn.", &c, toggle("costs", p.show_costs, |p, on| p.show_costs = on)).into_any_element(),
                ui::setting("Fold queued messages", "Draw each message waiting above the composer as its head and one line of its words. The queue's own Open all and Fold all do the same for the whole list either way.", &c, toggle("queue", p.queue_collapsed, |p, on| p.queue_collapsed = on)).into_any_element(),
                ui::setting("Setting changes", "The rows marking a mode, model, effort, profile or agent change. Off, the change still takes effect; only the row is silent.", &c, toggle("notices", p.show_config_notices, |p, on| p.show_config_notices = on)).into_any_element(),
                ui::setting("Suggestions", "Follow-ups an answer offers at its end.", &c, toggle("suggest", p.show_suggestions, |p, on| p.show_suggestions = on)).into_any_element(),
            ])))
            .child(ui::section("Thinking", &c).child(ui::rows(&c, vec![
                ui::setting("Thinking as a step", "Draw a thought the way a tool call is drawn: its own mark, the clock as the title, the reasoning one click behind it. It also groups with the calls around it. Off, thinking keeps its block.", &c, toggle("thought-step", p.thought_step, |p, on| p.thought_step = on)).into_any_element(),
                ui::setting("Lines shown", "How much of the reasoning stands under a closed thought's clock.", &c, segments("thought-peek", p.thought_peek, &[("None", 0u32), ("One line", 1), ("Three lines", 3)], &c, |p, v| p.thought_peek = v)).into_any_element(),
                ui::setting("Open while streaming", "Show the reasoning as it is written. It folds away the moment the step finishes.", &c, toggle("thinking", p.show_thinking, |p, on| p.show_thinking = on)).into_any_element(),
                ui::setting("Full height thinking", "Let an open thought run as tall as it is, with the transcript scrolling instead of the box.", &c, toggle("thought-full", p.thought_full, |p, on| p.thought_full = on)).into_any_element(),
            ])))
            .child(ui::section("Tool steps", &c).child(ui::rows(&c, vec![
                ui::setting("Show the command", "The command, path or pattern a step ran, under the sentence describing it. It is still in the step's own body.", &c, toggle("command", p.show_tool_command, |p, on| p.show_tool_command = on)).into_any_element(),
                ui::setting("Expand tool output", "Open every tool call's input and output by default, not just edits and diffs.", &c, toggle("tool-details", p.show_tool_details, |p, on| p.show_tool_details = on)).into_any_element(),
                ui::setting("Raw tool data", "The call exactly as the agent sent it, as JSON at the foot of every tool step.", &c, toggle("raw", p.show_raw, |p, on| p.show_raw = on)).into_any_element(),
            ])))
            .child(ui::section("Grouping", &c).child(ui::rows(&c, vec![
                ui::setting("Group similar steps", "Consecutive steps of one kind fold into one row you can open: reading several files, a few searches, calls to one integration.", &c, toggle("similar", p.group_similar, |p, on| p.group_similar = on)).into_any_element(),
                ui::setting("Group the agent's steps", "Fold consecutive tool calls into one expandable group, so a run of calls reads as one line you can open. The answer always stands outside.", &c, toggle("group-tools", p.group_tools, |p, on| p.group_tools = on)).into_any_element(),
                ui::setting("Notes inside groups", "A sentence the agent writes between two calls stays in their group, in its place. Off, every note ends the group.", &c, toggle("group-notes", p.group_notes, |p, on| p.group_notes = on)).into_any_element(),
                ui::setting("Keep the running group open", "The group the agent is working in stays expanded until it moves on.", &c, toggle("open-running", p.open_running_group, |p, on| p.open_running_group = on)).into_any_element(),
                ui::setting("Group parallel calls", "The calls the agent made in one response fold into a marked group of their own inside the run.", &c, toggle("parallel", p.parallel_groups, |p, on| p.parallel_groups = on)).into_any_element(),
                ui::setting("Parallel call window", "Calls from an agent that does not name the request they came from count as parallel when they start this close together.", &c, segments("burst", p.batch_burst, &[("100 ms", 100i64), ("250 ms", 250), ("1 s", 1_000)], &c, |p, v| p.batch_burst = v)).into_any_element(),
            ])))
            .child(ui::section("Code and diffs", &c).child(ui::rows(&c, vec![
                ui::setting("Expand edits by default", "Open file diffs automatically. Off, edits stay folded and join grouped tool calls.", &c, toggle("edits", p.expand_edits, |p, on| p.expand_edits = on)).into_any_element(),
                ui::setting("Split diffs", "Show file edits side by side (old and new) instead of as a unified list.", &c, toggle("split", p.split_diffs, |p, on| p.split_diffs = on)).into_any_element(),
                ui::setting("Wrap code", "Wrap long lines of code and diffs instead of scrolling them sideways.", &c, toggle("wrap", p.wrap_code, |p, on| p.wrap_code = on)).into_any_element(),
            ])))
            .child(ui::section("Following", &c).child(ui::rows(&c, vec![
                ui::setting("Follow the stream", "Keep the newest content in view while the agent is responding. Scroll up to read freely; following resumes when you come back to the bottom.", &c, toggle("follow", p.follow_stream, |p, on| p.follow_stream = on)).into_any_element(),
            ])));
        col().w_full().child(head).child(match self.tab {
            0 => theme,
            1 => interface,
            _ => transcript,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    /// WCAG's ratio, on the colours as they are drawn.
    fn contrast(a: Hsla, b: Hsla) -> f32 {
        let lum = |c: Hsla| {
            let c: Rgba = c.into();
            let lin = |v: f32| if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) };
            0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b)
        };
        let (a, b) = (lum(a), lum(b));
        (a.max(b) + 0.05) / (a.min(b) + 0.05)
    }

    #[test]
    fn any_theme_made_here_can_be_read() {
        for hue in (0..360).step_by(20) {
            for tint in [0., 0.5, 1.] {
                for brand in [0., 0.5, 1.] {
                    let (light, dark) = ramp(hue as f32, tint, brand);
                    let theme = json!({"light": light, "dark": dark});
                    for on in [false, true] {
                        let look = theme::preview(&theme, on);
                        assert!(contrast(look.foreground, look.background) > 10., "text, hue {hue}");
                        assert!(contrast(look.muted_fg, look.background) >= 4.5, "quiet text, hue {hue} dark {on}: {}", contrast(look.muted_fg, look.background));
                        assert!(contrast(look.primary_fg, look.primary) >= 4.5, "button, hue {hue} brand {brand} dark {on}: {}", contrast(look.primary_fg, look.primary));
                    }
                }
            }
        }
    }
}
