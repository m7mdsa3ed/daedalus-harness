//! How the app looks on this device: its theme, its size, and how a thread reads.

use crate::theme::px;
use crate::{
    float::{Contextual as _, Item},
    i,
    pages::{failed, fetch},
    prefs::{self, Align, ComposerLook, Corner, Density, Detail, Effect, Elevation, Filing, Hues, Layout, Opening, Pace, Prefs, Reach, Rule, Scope, SendLabel, Sign, Steps, Strength, Subs, ThemeChoice},
    settings::{segments, toggle},
    signals::rows::{self, Row},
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
use std::rc::Rc;

/// Where the themes the server has are kept on the device.
const THEMES: &str = "daedalus.themes";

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
    /// The saved themes as this device last kept them, and every theme there is as it looks: neither is
    /// worked out again for a frame of scrolling.
    kept: Option<Vec<Value>>,
    looks: std::cell::RefCell<std::collections::HashMap<(String, bool), Colors>>,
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
        Self { making: None, tab: 0, kept: None, looks: Default::default() }
    }

    fn make(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let slide = |max: f32, at: f32, cx: &mut Context<Self>| {
            let state = cx.new(|_| SliderState::new().min(0.).max(max).step(max / 200.).default_value(at));
            cx.subscribe(&state, |_, _, _: &SliderEvent, cx| cx.notify()).detach();
            state
        };
        let name = cx.new(|cx| InputState::new(window, cx).placeholder("Name").default_value("My theme"));
        // Asked for with a key, it is written in next.
        if window.last_input_was_keyboard() {
            name.update(cx, |name, cx| name.focus(window, cx));
        }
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
        let mut saved: Vec<Value> = crate::platform::load_json(THEMES).unwrap_or_default();
        saved.push(theme.clone());
        crate::platform::save_json(THEMES, &saved);
        prefs::update(cx, |p| p.color_theme = id);
        store(cx).update(cx, |s, cx| s.write("POST", "/api/themes", Some(theme), &["/api/themes"], "Couldn't save the theme", cx));
        cx.notify();
    }

    /// The app in small, wearing these colours. It rounds itself: what it stands in only clips square.
    fn window_in(look: &Colors, round: f32) -> Div {
        let bar = |w: f32, color: Hsla| div().h(px(5.)).w(px(w)).max_w_full().rounded_full().bg(color);
        div().flex().size_full().rounded(px(round)).bg(look.background)
            .child(col().w(px(40.)).flex_shrink_0().h_full().p(px(7.)).gap(px(5.)).rounded_l(px(round)).bg(look.chrome).child(bar(22., look.foreground.opacity(0.5))).child(bar(26., look.muted_fg.opacity(0.4))).child(bar(18., look.muted_fg.opacity(0.4))))
            .child(col().flex_1().min_w_0().h_full().p(px(6.)).gap(px(5.)).justify_end().child(row().justify_end().child(div().h(px(12.)).w(px(38.)).max_w_full().rounded_full().bg(look.muted))).child(bar(58., look.foreground.opacity(0.75))).child(bar(40., look.muted_fg.opacity(0.6))).child(row().h(px(14.)).px(px(4.)).rounded(px(5.)).bg(look.composer).shadow(ui::shadow_edge()).justify_end().child(div().h(px(7.)).w(px(14.)).rounded_full().bg(look.primary))))
    }

    /// Light, dark, or the device's own, each as the theme that is worn would have it.
    fn modes(light: Colors, dark: Colors, p: &Prefs, c: &Colors) -> AnyElement {
        // One window, dark from its middle on.
        let both = div()
            .relative()
            .size_full()
            .child(Self::window_in(&light, 8.))
            .child(div().absolute().top_0().bottom_0().right_0().w(relative(0.5)).overflow_hidden().child(div().absolute().top_0().bottom_0().right_0().w(relative(2.)).child(Self::window_in(&dark, 8.))));
        let tiles = vec![
            tile("mode-system".into(), "System", p.theme == ThemeChoice::System, both, c, |p| p.theme = ThemeChoice::System),
            tile("mode-light".into(), "Light", p.theme == ThemeChoice::Light, Self::window_in(&light, 8.), c, |p| p.theme = ThemeChoice::Light),
            tile("mode-dark".into(), "Dark", p.theme == ThemeChoice::Dark, Self::window_in(&dark, 8.), c, |p| p.theme = ThemeChoice::Dark),
        ];
        ui::card(c)
            .p(px(10.))
            .child(rows::list("modes", tiles, |tiles| div().child(picker(3).id("mode").role(Role::RadioGroup).aria_label("Mode").gap(px(8.)).children(tiles))).across().round())
            .into_any_element()
    }

    /// `remove` is for one that can be taken away: a key in its corner, and a line of its menu.
    fn swatch(id: String, name: String, note: String, look: Colors, on: bool, c: &Colors, remove: Option<Rc<dyn Fn(&mut Window, &mut App)>>) -> Row {
        let wear = id.clone();
        let corner = remove.clone().map(|remove| key(SharedString::from(format!("drop-{id}")), i!("trash"), "Delete theme").skip().look(Look::Secondary).dim(ui::Dim::Xs).on_click(move |_, window, cx| remove(window, cx)));
        let el = col()
            .id(SharedString::from(format!("theme-{id}")))
            .role(Role::RadioButton)
            .aria_label(name.clone())
            .aria_selected(on)
            .group("swatch")
            .relative()
            .map(|d| across(d, 150.))
            .p(px(4.))
            .gap(px(6.))
            .rounded(px(14.))
            .bg(if on { c.lift } else { c.foreground.opacity(0.) })
            .border_1()
            .border_color(if on { c.foreground.opacity(0.35) } else { c.foreground.opacity(0.) })
            .cursor_pointer()
            .when(!on, |d| d.hover(|s| s.bg(c.hover)))
            .child(
                div().h(px(74.)).w_full().rounded(px(10.)).overflow_hidden().child(Self::window_in(&look, 10.)),
            )
            .child(col().px(px(6.)).pb(px(4.)).child(div().truncate().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(name)).child(div().truncate().text_size(px(11.5)).text_color(c.muted_fg).child(note)))
            .children(corner.map(|e| div().absolute().top(px(8.)).right(px(8.)).opacity(ui::resting()).group_hover("swatch", |s| s.opacity(1.)).child(e)))
            .on_click(move |_, _, cx| prefs::update(cx, |p| p.color_theme = wear.clone()))
            .when_some(remove, |d, remove| {
                d.context(move |menu, _, _| {
                    let remove = remove.clone();
                    menu.item(Item::new("Delete theme").glyph(i!("trash")).danger().on_click(move |_, window, cx| remove(window, cx)))
                })
            });
        rows::row(id, el)
    }

    /// A theme of the reader's own that has not come yet, as `swatch` draws one.
    fn coming(n: usize, c: &Colors) -> AnyElement {
        let bar = |k: usize, w: f32, h: f32| ui::skeleton(("theme-coming", n * 3 + k), w, h, c);
        across(col(), 150.).overflow_hidden().p(px(5.)).gap(px(6.)).child(bar(0, 150., 74.)).child(col().px(px(6.)).pt(px(4.)).pb(px(7.)).gap(px(7.)).child(bar(1, 78., 11.)).child(bar(2, 40., 9.))).into_any_element()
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
                    rows::list(
                        "studio-try",
                        vec![
                            Self::swatch("light-try".into(), "Light".into(), "Preview".into(), theme::preview(&theme, false), false, c, None),
                            Self::swatch("dark-try".into(), "Dark".into(), "Preview".into(), theme::preview(&theme, true), false, c, None),
                        ],
                        |tries| picker(2).gap(px(10.)).children(tries),
                    )
                    .across()
                    .round(),
                ),
        )
        .into_any_element()
    }
}

fn step(id: &'static str, value: String, down: fn(&mut Prefs), up: fn(&mut Prefs), reset: fn(&mut Prefs), c: &Colors) -> AnyElement {
    row()
        .gap(px(2.))
        .child(key(SharedString::from(format!("{id}-down")), i!("minus"), "Less").on_click(move |_, _, cx| prefs::update(cx, down)))
        .child(rows::stop(div().id(id).role(Role::Button).aria_label(format!("{value}, back to the usual")).w(px(52.)).text_center().text_size(px(13.)).cursor_pointer().hover(|s| s.text_color(c.muted_fg)).child(value).on_click(move |_, _, cx| prefs::update(cx, reset)), c))
        .child(key(SharedString::from(format!("{id}-up")), i!("plus"), "More").on_click(move |_, _, cx| prefs::update(cx, up)))
        .into_any_element()
}

/// Tiles to pick from. A phone's stand in equal columns across the whole width; a wider page fits what it can.
fn picker(cols: u16) -> Div {
    if ui::narrow() { div().w_full().grid().grid_cols(cols) } else { row().flex_wrap().items_start() }
}

/// A tile's own width, which on a phone is its column's.
fn across<E: Styled>(tile: E, wide: f32) -> E {
    if ui::narrow() { tile.w_full().min_w_0() } else { tile.w(px(wide)) }
}

/// One of a few looks to pick from, by a picture of it.
fn tile(id: String, name: &'static str, on: bool, picture: impl IntoElement, c: &Colors, set: impl Fn(&mut Prefs) + Copy + 'static) -> Row {
    let key = id.clone();
    let el = col()
        .id(SharedString::from(id))
        .role(Role::RadioButton)
        .aria_label(name)
        .aria_selected(on)
        .map(|d| across(d, 148.))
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
        .on_click(move |_, _, cx| prefs::update(cx, set));
    rows::row(key, el)
}

/// A setting with its pictures under it.
fn pictured(title: &'static str, says: String, tiles: Vec<Row>, c: &Colors) -> AnyElement {
    col()
        .w_full()
        .child(ui::setting(title, says, c, Empty))
        .child(rows::list(title, tiles, |tiles| picker(2).gap(px(6.)).px(px(if ui::narrow() { 8. } else { 12. })).pb(px(12.)).children(tiles)).across().round())
        .into_any_element()
}

/// A layout in small: the same words, keys and Send, each where that layout has them.
fn small_box(layout: Layout, c: &Colors) -> Div {
    let bar = |w: f32, tone: Hsla| div().h(px(4.)).w(px(w)).flex_shrink_0().rounded_full().bg(tone);
    let faint = c.muted_fg.opacity(0.45);
    let said = |w: f32| bar(w, c.foreground.opacity(0.5));
    let send = || div().size(px(9.)).flex_shrink_0().rounded_full().bg(c.primary);
    let gap = || div().flex_1();
    let line = || row().gap(px(4.));
    let frame = || col().relative().bg(c.composer).border_1().border_color(c.rim);
    let whole = col().absolute().left(px(12.)).right(px(12.)).bottom(px(8.));
    let controls = || line().child(bar(6., faint)).child(bar(24., faint)).child(gap());
    match layout {
        Layout::Card => whole.child(frame().p(px(6.)).gap(px(8.)).rounded(px(8.)).child(said(52.)).child(controls().child(send()))),
        Layout::Strip => whole
            .child(line().h(px(12.)).px(px(6.)).rounded_t(px(6.)).bg(c.shelf).border_1().border_b_0().border_color(c.rim).child(bar(18., faint)).child(gap()).child(bar(8., faint)).child(bar(8., faint)))
            .child(frame().p(px(6.)).gap(px(8.)).rounded_b(px(8.)).child(said(52.)).child(controls().child(send()))),
        Layout::Line => whole.gap(px(4.)).child(frame().rounded_full().child(line().h(px(18.)).px(px(6.)).child(bar(5., faint)).child(said(40.)).child(gap()).child(send()))).child(line().px(px(7.)).child(bar(10., faint)).child(bar(24., faint)).child(gap()).child(bar(8., faint))),
        Layout::Page => whole.gap(px(9.)).pt(px(8.)).border_t_1().border_color(c.foreground.opacity(0.35)).child(said(64.)).child(said(38.)).child(controls().child(send())),
        Layout::Terminal => whole.child(
            frame()
                .rounded(px(5.))
                .child(line().h(px(22.)).px(px(6.)).font_family(theme::MONO).text_size(px(10.)).font_weight(FontWeight::SEMIBOLD).text_color(c.tint).child(">").child(said(44.)).child(gap()).child(send()))
                .child(line().h(px(12.)).px(px(6.)).rounded_b(px(4.)).bg(c.shelf).border_t_1().border_color(c.rim).child(bar(6., faint)).child(bar(24., faint)).child(gap()).child(bar(8., faint))),
        ),
        Layout::Dock => {
            let piece = || line().h(px(13.)).px(px(4.)).rounded_full().bg(c.composer).border_1().border_color(c.rim);
            whole.gap(px(4.)).child(frame().h(px(26.)).p(px(6.)).rounded(px(8.)).child(said(52.))).child(line().gap(px(3.)).child(piece().child(bar(9., faint))).child(piece().flex_1().child(bar(24., faint))).child(div().size(px(13.)).flex_shrink_0().rounded_full().bg(c.primary)))
        }
        Layout::Desk => whole.child(
            frame().rounded(px(8.)).child(
                div()
                    .flex()
                    .h(px(46.))
                    .child(col().flex_1().p(px(6.)).gap(px(5.)).child(said(46.)).child(said(30.)))
                    .child(col().w(px(38.)).p(px(5.)).gap(px(4.)).rounded_r(px(7.)).bg(c.shelf).border_l_1().border_color(c.rim).child(bar(22., faint)).child(bar(16., faint)).child(gap()).child(div().w_full().h(px(8.)).rounded_full().bg(c.primary))),
            ),
        ),
    }
}

const LAYOUTS: [(Layout, &str, &str); 7] = [
    (Layout::Card, "Card", "The text on top and a row of controls under it. Every control is always in view."),
    (Layout::Strip, "Strip", "The card with a strip of the project and every reading on it, above the card or below it."),
    (Layout::Line, "Line", "One slim row: add, write, send. A longer message takes the whole width, with the keys under it. The settings and readings lie on the page beside it, or only show while you write."),
    (Layout::Page, "Page", "No box. You write on the page itself, with a rule to say where the words begin."),
    (Layout::Terminal, "Terminal", "A prompt sign in front of the words, and a status bar with the project, branch, model and readings."),
    (Layout::Dock, "Dock", "The words in a box by themselves, and the controls in capsules that float beside it."),
    (Layout::Desk, "Desk", "A tall place to write, and a column beside it that names everything about the thread. In a narrow panel it is drawn as Card."),
];

/// How the box that is written in is laid out: which way, and what that way can be asked.
fn composer(p: &Prefs, c: &Colors) -> AnyElement {
    let look = &p.composer;
    let (layout, frame) = (look.layout(), look.frame());
    let tiles = LAYOUTS.iter().map(|(layout_, name, _)| { let own = *layout_; tile(format!("layout-{name}"), name, layout == own, small_box(own, c), c, move |p| p.composer.layout = Some(own)) }).collect();
    let (_, name, says) = LAYOUTS.iter().find(|l| l.0 == layout).unwrap_or(&LAYOUTS[0]);
    let mut rows = vec![pictured("Layout", format!("{says} {name} keeps the settings below for itself."), tiles, c)];
    rows.extend(match layout {
        Layout::Card => Vec::new(),
        Layout::Strip => vec![
            ui::setting("Strip position", "Above the card, or in a quiet line under it.", c, segments("strip-at", look.strip_below, &[("Above", false), ("Below", true)], c, |p, v| p.composer.strip_below = v)),
            ui::setting("Join strip to card", "Draw the strip and the card as one object. Off, the strip is a separate band with a gap.", c, toggle("strip-joined", look.strip_joined, |p, on| p.composer.strip_joined = on)),
            ui::setting("Name the readings", "Write each reading's words in the strip. Off, they are marks only.", c, toggle("strip-labels", look.strip_labels, |p, on| p.composer.strip_labels = on)),
            ui::setting("Strip alignment", "Project at the start and readings at the end, or everything at one side.", c, segments("strip-align", look.strip_align, &[("Split", Align::Split), ("Start", Align::Start), ("End", Align::End)], c, |p, v| p.composer.strip_align = v)),
        ],
        Layout::Line => vec![ui::setting("Settings line", "Where the project, model and readings stand. While writing, it shows when you write, point at the box or a turn runs.", c, segments("line-detail", look.line.detail, &[("Below", Detail::Below), ("Above", Detail::Above), ("While writing", Detail::Typing)], c, |p, v| p.composer.line.detail = v))],
        Layout::Page => vec![
            ui::setting("Rule", "A line over the words, one down their side, or none.", c, segments("page-rule", look.page.rule, &[("Top", Rule::Top), ("Side", Rule::Side), ("None", Rule::None)], c, |p, v| p.composer.page.rule = v)),
            ui::setting("Large text", "Write in bigger letters than the conversation is read in.", c, toggle("page-large", look.page.large, |p, on| p.composer.page.large = on)),
            ui::setting("Controls only when wanted", "Put the controls away until you write, point at the box or a turn runs.", c, toggle("page-quiet", look.page.quiet, |p, on| p.composer.page.quiet = on)),
        ],
        Layout::Terminal => vec![
            ui::setting("Prompt sign", "What stands in front of the words.", c, segments("term-sign", look.terminal.sign, &[(">", Sign::Angle), ("$", Sign::Dollar), ("%", Sign::Percent)], c, |p, v| p.composer.terminal.sign = v)),
            ui::setting("Status bar", "Over the words or under them.", c, segments("term-bar", look.terminal.bar_top, &[("Top", true), ("Bottom", false)], c, |p, v| p.composer.terminal.bar_top = v)),
            ui::setting("Monospace text", "Write in the face code is shown in.", c, toggle("term-mono", look.terminal.mono, |p, on| p.composer.terminal.mono = on)),
        ],
        Layout::Dock => vec![
            ui::setting("Controls", "Under the box or over it.", c, segments("dock-at", look.dock.over, &[("Under", false), ("Over", true)], c, |p, v| p.composer.dock.over = v)),
            ui::setting("One bar", "Draw the controls as one bar instead of a capsule for each. A phone always does.", c, toggle("dock-joined", look.dock.joined, |p, on| p.composer.dock.joined = on)),
            ui::setting("Gap", "How far apart the pieces float.", c, segments("dock-gap", look.dock.apart, &[("Near", false), ("Apart", true)], c, |p, v| p.composer.dock.apart = v)),
        ],
        Layout::Desk => vec![
            ui::setting("Column side", "Which side of the words the column is on.", c, segments("desk-side", look.desk.side_left, &[("Left", true), ("Right", false)], c, |p, v| p.composer.desk.side_left = v)),
            ui::setting("Column width", "Wide leaves long model and branch names whole.", c, segments("desk-width", look.desk.side_wide, &[("Narrow", false), ("Wide", true)], c, |p, v| p.composer.desk.side_wide = v)),
            ui::setting("Name the readings", "Write each reading's words in the column. Off, they are marks only.", c, toggle("desk-names", look.desk.names, |p, on| p.composer.desk.names = on)),
        ],
    });
    // The rest is asked of every layout it means something to, and kept for each.
    let boxed = matches!(layout, Layout::Card | Layout::Strip);
    rows.push(ui::setting("Density", if layout == Layout::Desk { "How much room the words have, and how many lines there are before you write any." } else { "How much room the box gives the text and controls." }, c, segments("box-density", frame.density, &[("Compact", Density::Compact), ("Default", Density::Default), ("Roomy", Density::Roomy)], c, |p, v| p.composer.frame_mut().density = v)));
    if layout != Layout::Page {
        rows.push(ui::setting("Corners", "Square, the theme's own corner, or a full round.", c, segments("box-corner", frame.corner, &[("Square", Corner::Square), ("Theme", Corner::Theme), ("Round", Corner::Round)], c, |p, v| p.composer.frame_mut().corner = v)));
        rows.push(ui::setting("Elevation", "How far the box stands off the page.", c, segments("box-elevation", frame.elevation, &[("Flat", Elevation::Flat), ("Raised", Elevation::Raised), ("Lifted", Elevation::Lifted)], c, |p, v| p.composer.frame_mut().elevation = v)));
    }
    if boxed {
        rows.push(ui::setting("Divider", "A hairline between what you type and the controls under it.", c, toggle("box-divider", frame.divider, |p, on| p.composer.frame_mut().divider = on)));
    }
    if boxed || layout == Layout::Page {
        rows.push(ui::setting("Tools side", "Which end of the row + and Enhance sit at.", c, segments("box-tools", frame.tools_end, &[("Start", false), ("End", true)], c, |p, v| p.composer.frame_mut().tools_end = v)));
    }
    if layout != Layout::Desk {
        rows.push(ui::setting("Send label", "Name what Send does (Send, Queue, Steer) beside the arrow. Auto shows it where the composer has room.", c, segments("box-send", frame.send_label, &[("Auto", SendLabel::Auto), ("Always", SendLabel::Always), ("Never", SendLabel::Never)], c, |p, v| p.composer.frame_mut().send_label = v)));
    }
    rows.push(ui::setting("Accent while typing", if layout == Layout::Page { "The rule takes the accent colour while the words have the caret." } else { "The edge takes the accent colour while the box has the caret." }, c, toggle("box-accent", frame.accent, |p, on| p.composer.frame_mut().accent = on)));
    ui::block("Composer", "How the box you type into is arranged. Each layout remembers its own settings.", c, ui::rows(c, rows)).into_any_element()
}

const EFFECTS: [(Effect, &str, &str); 15] = [
    (Effect::Smoke, "Smoke", "Blurred puffs of the accent drifting along the top edge."),
    (Effect::Aurora, "Aurora", "Curtains of coloured light drift across the ground under the text."),
    (Effect::Gemini, "Gemini", "Blue, violet and rose light runs round the edge, and small four-pointed sparkles come and go."),
    (Effect::Tide, "Tide", "Three swells roll along the bottom, one behind the other."),
    (Effect::Stars, "Stars", "Points of light drift about, joined by a line where they come near each other."),
    (Effect::Embers, "Embers", "Glowing sparks lift off the bottom edge, flicker and cool."),
    (Effect::Rain, "Rain", "Fine drops fall through the box and spread where they land."),
    (Effect::Spectrum, "Spectrum", "An equaliser of coloured bars dances along the bottom edge."),
    (Effect::Pulse, "Pulse", "A heartbeat's trace runs along the top edge."),
    (Effect::Shimmer, "Shimmer", "A band of light passes from side to side."),
    (Effect::Orbit, "Orbit", "The chart colours chase each other round the outline."),
    (Effect::Comet, "Comet", "Two bright heads race round the outline, each with a long tail."),
    (Effect::Halo, "Halo", "A soft glow round the outside of the box breathes in and out."),
    (Effect::Sonar, "Sonar", "Rings ripple out from the corner Send is in."),
    (Effect::None, "None", "Nothing; the Stop key and the transcript say a turn is running."),
];

/// What the box wears while a turn runs.
fn running(p: &Prefs, c: &Colors) -> AnyElement {
    let look = &p.composer;
    // Only the one that is on moves: all of them at once would be a page of nothing else.
    let tiles = EFFECTS
        .iter()
        .map(|(effect, name, _)| {
            let (effect, on) = (*effect, look.effect == *effect);
            let small = div().absolute().left(px(12.)).right(px(12.)).top(px(20.)).bottom(px(10.)).rounded(px(9.)).bg(c.composer).border_1().border_color(c.rim).child(crate::composer::run::on_box(&ComposerLook { effect, ..look.clone() }, !on, 9.));
            tile(format!("effect-{name}"), name, on, small, c, move |p| p.composer.effect = effect)
        })
        .collect();
    let hint = EFFECTS.iter().find(|e| e.0 == look.effect).map_or("", |e| e.2);
    let calm = if p.calm_motion { "Calm motion is on, so the effect is drawn but held still. " } else { "" };
    let mut rows = vec![pictured("Effect", format!("{calm}{hint}"), tiles, c)];
    if look.effect != Effect::None {
        let says = match (look.roams(), look.spreads()) {
            (false, _) => "This one is a shape of the box itself, so it stays on the box whichever you pick.",
            (_, false) => "Composer keeps it on the box. Screen draws it along the bottom of the page instead, behind the work. Both draws it in both places.",
            _ => "Composer keeps it on the box. Screen draws it on the page instead, along the bottom or over the whole of it. Both draws it in both places.",
        };
        rows.push(ui::setting("Where it is drawn", says, c, segments("effect-scope", look.scope, &[("Composer", Scope::Composer), ("Screen", Scope::Screen), ("Both", Scope::Both)], c, |p, v| p.composer.scope = v)));
        if look.spreads() && look.on_screen() {
            rows.push(ui::setting("How far it goes", "Along the bottom of the page, or over the whole of it, behind the conversation.", c, segments("effect-reach", look.reach, &[("Bottom", Reach::Foot), ("Whole screen", Reach::Whole)], c, |p, v| p.composer.reach = v)));
        }
        rows.extend([
            ui::setting("Colours", "The effect's own, only the theme's accent, or all of the chart colours.", c, segments("effect-hues", look.hues, &[("Its own", Hues::Own), ("Accent", Hues::Accent), ("All", Hues::Many)], c, |p, v| p.composer.hues = v)),
            ui::setting("Strength", "How much of it there is to see.", c, segments("effect-strength", look.strength, &[("Soft", Strength::Soft), ("Normal", Strength::Normal), ("Strong", Strength::Strong)], c, |p, v| p.composer.strength = v)),
            ui::setting("Speed", "How fast it moves.", c, segments("effect-pace", look.pace, &[("Slow", Pace::Slow), ("Normal", Pace::Normal), ("Fast", Pace::Fast)], c, |p, v| p.composer.pace = v)),
        ]);
    }
    ui::block("While a turn runs", "What the composer wears until the agent is done.", c, ui::rows(c, rows)).into_any_element()
}

/// Three steps in small, the last of them at work, as each design has them.
fn small_steps(design: Steps, c: &Colors) -> Div {
    let faint = c.muted_fg.opacity(0.45);
    let bar = |w: f32, tone: Hsla| div().h(px(4.)).w(px(w)).flex_shrink_0().rounded_full().bg(tone);
    let line = |tone: Hsla, w: f32, now: bool| row().gap(px(6.)).child(div().size(px(8.)).flex_shrink_0().rounded_full().bg(if now { tone } else { tone.opacity(0.4) })).child(bar(w, if now { c.foreground.opacity(0.6) } else { faint })).child(div().flex_1()).child(bar(8., faint));
    let whole = col().absolute().left(px(12.)).right(px(12.));
    match design {
        Steps::Stage => {
            let piece = |tone: Hsla, now: bool| div().flex_1().h(px(3.)).rounded_full().bg(if now { tone } else { tone.opacity(0.42) });
            let strip = col().px(px(6.)).py(px(6.)).gap(px(6.)).rounded(px(7.)).bg(crate::theme::mix(c.background, if c.dark { 88. } else { 94. }, c.kind_execute)).child(line(c.kind_execute, 40., true)).child(row().gap(px(2.)).child(piece(c.kind_read, false)).child(piece(c.kind_search, false)).child(piece(c.kind_execute, true)));
            whole.top(px(7.)).gap(px(5.)).child(row().justify_end().child(bar(40., c.tint.opacity(0.4)).h(px(8.)))).child(strip).child(bar(58., faint))
        }
        Steps::Cards => {
            let card = |now: bool| col().px(px(6.)).py(px(4.)).gap(px(5.)).rounded(px(5.)).bg(c.card).border_1().border_color(if now { ui::blend(c.border, c.primary, 0.3) } else { c.border });
            whole.top(px(9.)).gap(px(4.)).child(card(false).child(line(c.kind_read, 34., false)).child(line(c.kind_search, 46., false))).child(card(true).child(line(c.kind_execute, 40., true)))
        }
        Steps::Timeline => {
            let piece = || div().ml(px(3.)).my(px(2.)).w(px(2.)).h(px(9.)).bg(c.foreground.opacity(0.16));
            whole.top(px(9.)).child(line(c.kind_read, 34., false)).child(piece()).child(line(c.kind_search, 46., false)).child(piece()).child(line(c.kind_execute, 40., true))
        }
    }
}

/// Every design of the steps (`steps::Design`), and what is said of it.
const DESIGNS: [(Steps, &str, &str); 3] = [
    (Steps::Stage, "Stage", "All the work between two things said is one strip that turns into whatever the agent is on. It stays folded while it works; press it for the steps. Turn off Group similar steps to have a strip for each step."),
    (Steps::Cards, "Cards", "Each step is a card, and a group is one card with a line for each of its steps."),
    (Steps::Timeline, "Timeline", "Steps are beads on one line that grows as the agent works. One at work is filled and lit, a ring closes round it when it is done, and a group folds into a bead with a number."),
];

fn step_design(p: &Prefs, c: &Colors) -> AnyElement {
    let tiles = DESIGNS.iter().map(|(design, name, _)| { let own = *design; tile(format!("steps-{name}"), name, p.steps == own, small_steps(own, c), c, move |p| p.steps = own) }).collect();
    let says = DESIGNS.iter().find(|d| d.0 == p.steps).map_or("", |d| d.2);
    let calm = if p.calm_motion { " Calm motion is on, so it stands still." } else { "" };
    pictured("Design", format!("{says}{calm}"), tiles, c)
}

impl Render for Appearance {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let p = prefs::get(cx).clone();
        let saved = fetch("/api/themes", cx).and_then(|v| v.as_array().cloned());
        if let Some(rows) = &saved {
            // Kept here so the first frame of the next launch already wears it.
            if self.kept.as_ref() != Some(rows) {
                if !rows.is_empty() {
                    crate::platform::save_json(THEMES, rows);
                    cx.defer(prefs::reworn);
                }
                self.kept = Some(rows.clone());
                self.looks.borrow_mut().clear();
            }
        }
        let own = json!({"light": {}, "dark": {}});
        let shown = |t: &Value, dark: bool| *self.looks.borrow_mut().entry((t["id"].as_str().unwrap_or_default().to_string(), dark)).or_insert_with(|| theme::preview(t, dark));
        let look = |t: &Value| shown(t, c.dark);
        let mut cards = vec![Self::swatch("default".into(), "Default".into(), "Black on white, and greys".into(), look(&own), p.color_theme == "default", &c, None)];
        cards.extend(saved.iter().flatten().map(|t| {
            let id = t["id"].as_str().unwrap_or_default().to_string();
            let drop = id.clone();
            let remove: Rc<dyn Fn(&mut Window, &mut App)> = Rc::new(move |window, cx| {
                let id = drop.clone();
                crate::sidebar::confirm("Delete this theme?", "It is removed from every device that uses this server.", "Delete", window, cx, move |_, cx| {
                    prefs::update(cx, |p| if p.color_theme == id { p.color_theme = "default".into() });
                    store(cx).update(cx, |s, cx| s.write("DELETE", &format!("/api/themes/{id}"), None, &["/api/themes"], "Couldn't delete the theme", cx));
                });
            });
            Self::swatch(id.clone(), t["name"].as_str().unwrap_or("Theme").into(), "Yours".into(), look(t), p.color_theme == id, &c, Some(remove))
        }));
        if saved.is_none() && failed("/api/themes", cx).is_none() {
            // As many as there were the last time, which is none for most readers.
            let count = crate::platform::load_json::<Vec<Value>>(THEMES).map_or(0, |t| t.len());
            cards.extend((0..count).map(|n| rows::still(Self::coming(n, &c))));
        }
        cards.extend(theme::BUILTIN.iter().map(|t| {
            let id = t["id"].as_str().unwrap_or_default().to_string();
            Self::swatch(id.clone(), t["name"].as_str().unwrap_or_default().into(), t["note"].as_str().unwrap_or_default().into(), look(t), p.color_theme == id, &c, None)
        }));
        let worn = saved.iter().flatten().chain(theme::BUILTIN.iter()).find(|t| t["id"] == *p.color_theme).unwrap_or(&own);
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
            .child(ui::block("Mode", "System follows this device as it changes.", &c, Self::modes(shown(worn, false), shown(worn, true), &p, &c)))
            .child(ui::block_with(
                "Colour theme",
                "Worn on this device. The ones you make are kept on the server.",
                Some(button("make", "Make one").look(Look::Outline).glyph(i!("plus")).on_click(cx.listener(|this, _, window, cx| this.make(window, cx))).into_any_element()),
                &c,
                col()
                    .gap(px(12.))
                    .children(self.making.as_ref().map(|m| self.studio(m, &c, cx)))
                    .child(ui::card(&c).p(px(10.)).child(rows::list("themes", cards, |cards| picker(2).gap(px(8.)).children(cards)).across().round())),
            ));
        // What no theme moves, and the way to have it move again.
        let set: Vec<AnyElement> = crate::look::PARTS
            .into_iter()
            .filter(|(part, _)| p.chosen.as_ref().is_some_and(|chosen| chosen.contains(part)))
            .map(|(part, name)| ui::setting(name, "", &c, button(SharedString::from(format!("follow-{name}")), "Follow theme").look(Look::Outline).on_click(move |_, _, cx| prefs::update(cx, |p| p.follow(part)))))
            .collect();
        let theme = theme.when(!set.is_empty(), |d| d.child(ui::block("Set on this device", "These stay as you set them, whichever theme is on.", &c, ui::rows(&c, set))));
        let tabs = ui::block("Tabs", "What opening something does, and what a tab says.", &c, ui::rows(&c, {
                let says = match p.opening {
                    Opening::Replace => "A sidebar row, the palette or a link replaces the tab in front, even when another tab already shows that thread. Back in the tab returns to what it showed.",
                    Opening::NewTab => "A sidebar row, the palette or a link opens a new tab, unless a tab already shows that thread \u{2014} then it comes forward.",
                    Opening::Switch => "A sidebar row, the palette or a link brings forward a tab already showing that thread; otherwise it replaces the tab in front, and Back in the tab returns to what it showed.",
                    Opening::Ask => "A sidebar row, the palette or a link brings forward a tab already showing that thread; otherwise you are asked whether it takes the tab in front or a new one. Tick Remember there to stop asking.",
                };
                let mut rows = vec![
                    ui::setting("Opening a thread", says, &c, segments("opening", p.opening, &[("Ask", Opening::Ask), ("This tab", Opening::Switch), ("New tab", Opening::NewTab), ("Always replace", Opening::Replace)], &c, |p, v| p.opening = v)).into_any_element(),
                    ui::setting("Say when an open tab comes forward", "A short note when a thread you clicked was already open, with Open here too for when you meant a second copy.", &c, toggle("switch-hint", p.switch_hint, |p, on| p.switch_hint = on)).into_any_element(),
                    ui::setting("Hide tab strips", "Hide the workspace tab bars and use the sidebar to navigate. Open panels remain in your saved layout; turn this off to restore the tabs. Tabs inside thread panels are unchanged.", &c, toggle("hide-tabs", p.hide_tabs, |p, on| p.hide_tabs = on)).into_any_element(),
                    ui::setting("Second row on tabs", "The line under every tab's title: a thread's project and model, a page's section, a shell's directory. Off, tabs are a single, shorter line.", &c, toggle("tab-details", p.tab_details, |p, on| p.tab_details = on)).into_any_element(),
                    ui::setting("Keep tabs grouped", "File each strip's tabs into named, coloured groups as they open: by project, by the agent of a thread, or by kind of page. A tab with no other like it stays ungrouped, and groups you made yourself are left alone.", &c, segments("group-tabs", p.filing(), &[("Off", None), ("Project", Some(Filing::Project)), ("Agent", Some(Filing::Agent)), ("Kind", Some(Filing::Kind))], &c, |p, v| {
                        p.group_tabs = v.is_some();
                        p.tabs_by = v.unwrap_or(p.tabs_by);
                    })).into_any_element(),
                    ui::setting("Marks on tabs", "Each tab's own mark at its start: a thread's agent (the same one its sidebar row wears), a page's section, a terminal's kind. Off, a tab starts at its title.", &c, toggle("tab-marks", p.tab_marks, |p, on| p.tab_marks = on)).into_any_element(),
                ];
                // It stands beside the agent's mark, so with the marks off there is nothing for it to do.
                rows.extend(p.tab_marks.then(|| ui::setting("Project mark on tabs", "A thread's project beside its agent. A project with no logo draws its initial. The sidebar has its own switch, below.", &c, toggle("tab-projects", p.tab_projects, |p, on| p.tab_projects = on)).into_any_element()));
                rows.push(ui::setting("Open the browser when an agent uses it", "The first time a thread's agent drives the project browser, its Browser panel opens beside the transcript on the tab the agent is on. Off, the panel opens only when you ask for it.", &c, toggle("browser-open", p.browser_auto_open, |p, on| p.browser_auto_open = on)).into_any_element());
                rows
            }));
        let sidebar = ui::block("Sidebar", "How the thread list looks and what it carries.", &c, ui::rows(&c, {
            use prefs::Rows;
            let look = p.row_look;
            let mut rows = vec![
                ui::setting("Thread rows", "One line is a thread's name. Two lines put its mark on a tile, and under the name say how it is doing, its project and its model, as the list under the tab strip's arrow does. The list of tabs on a phone follows this.", &c, segments("thread-rows", look.rows, &[("One line", Rows::Line), ("Two lines", Rows::Double)], &c, |p, v| p.row_look.rows = v)).into_any_element(),
            ];
            if look.double() {
                rows.extend([
                    ui::setting("Marks on tiles", "A tile behind each agent's mark, which takes the colour of a thread that needs you or failed. This and the two below also count in the lists of tabs.", &c, toggle("row-tile", look.tile, |p, on| p.row_look.tile = on)).into_any_element(),
                    ui::setting("Project on the second line", "Its mark and its name. Left out under a heading that already names it.", &c, toggle("row-project", look.project, |p, on| p.row_look.project = on)).into_any_element(),
                    ui::setting("Model on the second line", "The model each thread is set to.", &c, toggle("row-model", look.model, |p, on| p.row_look.model = on)).into_any_element(),
                ]);
            } else {
                rows.push(ui::setting("Project mark", "The project's mark beside the agent's, on each thread's row. A project with no logo draws its initial. Tabs have their own switch, above.", &c, toggle("sidebar-projects", p.sidebar_projects, |p, on| p.sidebar_projects = on)).into_any_element());
            }
            rows.extend([
                ui::setting("Sub threads", "The subagents, asks and workflow steps a thread started, under it in the list.", &c, segments("subs", p.sidebar_subs, &[("All", Subs::All), ("At work", Subs::Active), ("Hidden", Subs::Hidden)], &c, |p, v| p.sidebar_subs = v)).into_any_element(),
                ui::setting("Show ages", "How long ago each thread moved.", &c, toggle("ages", p.sidebar_ages, |p, on| p.sidebar_ages = on)).into_any_element(),
                ui::setting("Show places", "Tasks and signals above the threads.", &c, toggle("places", p.sidebar_places, |p, on| p.sidebar_places = on)).into_any_element(),
            ]);
            rows
        }));
        let rail = ui::block("Project rail", "Your projects beside the sidebar, each with what its threads are up to.", &c, ui::rows(&c, {
            use prefs::{RailShape, RailSize, RailStatus};
            let look = p.rail_look;
            let mut rows = vec![
                ui::setting("Show the rail", "A slim column of your projects beside the sidebar. Pick one to list only its threads; pick it again to fold the list away, and the column stays. On a phone it is in the drawer.", &c, toggle("project-rail", p.project_rail, |p, on| p.project_rail = on)).into_any_element(),
            ];
            if p.project_rail {
                rows.extend([
                    ui::setting("Size", "How wide the rail is, and how large the marks on it. A right click on the rail has these settings too.", &c, segments("rail-size", look.size, &[("Small", RailSize::Small), ("Normal", RailSize::Normal), ("Large", RailSize::Large)], &c, |p, v| p.rail_look.size = v)).into_any_element(),
                    ui::setting("Marks", "The shape of a project's logo or initial. A circle cuts the corners off a square logo.", &c, segments("rail-shape", look.marks, &[("Square", RailShape::Square), ("Circle", RailShape::Circle)], &c, |p, v| p.rail_look.marks = v)).into_any_element(),
                    ui::setting("Status", "What a mark shows of its threads: a green dot while one runs, a green ring while one only works in the background, a number for those that need you, a dot for what is unread. Pointing at a mark always says all of it.", &c, segments("rail-status", look.status, &[("All", RailStatus::All), ("Needs you", RailStatus::Needs), ("None", RailStatus::None)], &c, |p, v| p.rail_look.status = v)).into_any_element(),
                    ui::setting("Names", "Each project's name under its mark. The rail is a little wider for it.", &c, toggle("rail-names", look.names, |p, on| p.rail_look.names = on)).into_any_element(),
                    ui::setting("Darker than the sidebar", "Off, the rail has the sidebar's own colour and a line between them.", &c, toggle("rail-deep", look.deep, |p, on| p.rail_look.deep = on)).into_any_element(),
                ]);
            }
            rows
        }));
        let interface = page()
            .child(ui::block("Size and layout", "How large and how close together everything is.", &c, ui::rows(&c, vec![
                ui::setting("Text size", "Everything scales with it.", &c, step("text-size", format!("{}%", p.text_size), |p| p.text_size = (p.text_size - 5).max(80), |p| p.text_size = (p.text_size + 5).min(140), |p| p.text_size = 100, &c)).into_any_element(),
                ui::setting("Spacing", "How close together rows and controls sit.", &c, segments("density", p.compact, &[("Compact", true), ("Roomy", false)], &c, |p, v| p.compact = v)).into_any_element(),
                ui::setting("Page", "Meeting the sidebar and the tabs at a line, or floating as a card. A thread's panels follow it.", &c, segments("floating", p.floating, &[("Flush", false), ("Card", true)], &c, |p, v| p.floating = v)).into_any_element(),
                ui::setting("Thread width", "The column a conversation is read in.", &c, segments("width", p.chat_width, &[("Narrow", 640), ("Normal", 748), ("Wide", 920), ("Full", 1300)], &c, |p, v| p.chat_width = v)).into_any_element(),
                ui::setting("Calm motion", "Things appear in place instead of moving there.", &c, toggle("calm", p.calm_motion, |p, on| p.calm_motion = on)).into_any_element(),
                ui::setting("Blur", "What is behind bars, menus and panels goes out of focus. Off, scrolling is lighter work, which a phone feels most.", &c, toggle("blur", p.blur, |p, on| p.blur = on)).into_any_element(),
            ])))
            .child(composer(&p, &c))
            .child(running(&p, &c))
            .child(tabs)
            .child(sidebar)
            .child(rail)
            .child(ui::block("Diagnostics", "For finding out why something is slow.", &c, ui::rows(&c, [
                Some(ui::setting("Frame times", "A live count over the page: how often the screen asks for a frame, how many the app draws, and how long each takes.", &c, toggle("frame-times", p.frame_times, |p, on| p.frame_times = on)).into_any_element()),
                crate::store::store(cx).read(cx).has("perfTests").then(|| ui::setting("Performance testing", "Let an agent play tests on this device: scrolling, streaming, panels, switching, typing and threads side by side, on sample threads, while the app is open. It sends back how long frames took. A test shows a Stop button and takes the page while it runs.", &c, toggle("perf-tests", p.perf_tests, |p, on| p.perf_tests = on)).into_any_element()),
            ].into_iter().flatten().collect())));
        let transcript = page()
            .child(ui::block("Messages", "What stands beside the answers.", &c, ui::rows(&c, vec![
                ui::setting("Answers only", "Fold the work into a line you can open: thinking, tool steps, plans and subagents are grouped away, leaving your messages and the agent's replies. Errors stay, and nothing is deleted.", &c, toggle("answers", p.answers_only, |p, on| p.answers_only = on)).into_any_element(),
                ui::setting("Timestamps", "Wall-clock time beside each message and step.", &c, toggle("times", p.show_timestamps, |p, on| p.show_timestamps = on)).into_any_element(),
                ui::setting("Keep your message in view", "Your last message stays at the top while you read its answer. Scrolled up, it is the message of the turn on screen. Click it to go there.", &c, toggle("stick-message", p.stick_message, |p, on| p.stick_message = on)).into_any_element(),
                ui::setting("Turn rail", "A mark for each turn along the edge of the conversation. Point at one to see what was asked, click it to go there.", &c, toggle("turn-rail", p.turn_rail, |p, on| p.turn_rail = on)).into_any_element(),
                ui::setting("What turns cost", "Time, tokens and speed under each finished turn.", &c, toggle("costs", p.show_costs, |p, on| p.show_costs = on)).into_any_element(),
                ui::setting("Fold queued messages", "Draw each message waiting above the composer as one line. Click a message to read all of it, or the head of the list to hide the list.", &c, toggle("queue", p.queue_collapsed, |p, on| p.queue_collapsed = on)).into_any_element(),
                ui::setting("Setting changes", "The rows marking a mode, model, effort, profile or agent change. Off, the change still takes effect; only the row is silent.", &c, toggle("notices", p.show_config_notices, |p, on| p.show_config_notices = on)).into_any_element(),
                ui::setting("Suggestions", "Follow-ups an answer offers at its end.", &c, toggle("suggest", p.show_suggestions, |p, on| p.show_suggestions = on)).into_any_element(),
            ])))
            .child(ui::block("Thinking", "How the agent's reasoning is drawn.", &c, ui::rows(&c, vec![
                ui::setting("Thinking as a step", "Draw a thought the way a tool call is drawn: its own mark, the clock as the title, the reasoning one click behind it. It also groups with the calls around it. Off, thinking keeps its block.", &c, toggle("thought-step", p.thought_step, |p, on| p.thought_step = on)).into_any_element(),
                ui::setting("Lines shown", "How much of the reasoning stands under a closed thought's clock.", &c, segments("thought-peek", p.thought_peek, &[("None", 0u32), ("One line", 1), ("Three lines", 3)], &c, |p, v| p.thought_peek = v)).into_any_element(),
                ui::setting("Open while streaming", "Show the reasoning as it is written. It folds away the moment the step finishes.", &c, toggle("thinking", p.show_thinking, |p, on| p.show_thinking = on)).into_any_element(),
                ui::setting("Full height thinking", "Let an open thought run as tall as it is, with the transcript scrolling instead of the box.", &c, toggle("thought-full", p.thought_full, |p, on| p.thought_full = on)).into_any_element(),
            ])))
            .child(ui::block("Tool steps", "How a step looks, and what it shows before you open it.", &c, ui::rows(&c, vec![
                step_design(&p, &c),
                ui::setting("Show the command", "The command, path or pattern a step ran, under the sentence describing it. A long one scrolls sideways. It is still in the step's own body.", &c, toggle("command", p.show_tool_command, |p, on| p.show_tool_command = on)).into_any_element(),
                ui::setting("Expand tool output", "Open every tool call's input and output by default, not just edits and diffs.", &c, toggle("tool-details", p.show_tool_details, |p, on| p.show_tool_details = on)).into_any_element(),
                ui::setting("Raw tool data", "The call exactly as the agent sent it, as JSON at the foot of every tool step.", &c, toggle("raw", p.show_raw, |p, on| p.show_raw = on)).into_any_element(),
                ui::setting("Sources", "The icons of the sites a web search found or a fetch read, on the step.", &c, toggle("sources", p.show_sources, |p, on| p.show_sources = on)).into_any_element(),
                ui::setting("Sources beside the title", "Put those icons on the step's first line instead of under it.", &c, toggle("sources-beside", p.sources_beside, |p, on| p.sources_beside = on)).into_any_element(),
            ])))
            .child(ui::block("Grouping", "How runs of steps fold together.", &c, ui::rows(&c, vec![
                ui::setting("Group similar steps", "Consecutive steps of one kind fold into one row you can open: reading several files, a few searches, calls to one integration.", &c, toggle("similar", p.group_similar, |p, on| p.group_similar = on)).into_any_element(),
                ui::setting("Group the agent's steps", "Fold consecutive tool calls into one expandable group, so a run of calls reads as one line you can open. The answer always stands outside.", &c, toggle("group-tools", p.group_tools, |p, on| p.group_tools = on)).into_any_element(),
                ui::setting("Notes inside groups", "A sentence the agent writes between two calls stays in their group, in its place. Off, every note ends the group.", &c, toggle("group-notes", p.group_notes, |p, on| p.group_notes = on)).into_any_element(),
                ui::setting("Keep the running group open", "The group the agent is working in stays expanded until it moves on.", &c, toggle("open-running", p.open_running_group, |p, on| p.open_running_group = on)).into_any_element(),
                ui::setting("Group parallel calls", "The calls the agent made in one response fold into a marked group of their own inside the run.", &c, toggle("parallel", p.parallel_groups, |p, on| p.parallel_groups = on)).into_any_element(),
                ui::setting("Parallel call window", "Calls from an agent that does not name the request they came from count as parallel when they start this close together.", &c, segments("burst", p.batch_burst, &[("100 ms", 100i64), ("250 ms", 250), ("1 s", 1_000)], &c, |p, v| p.batch_burst = v)).into_any_element(),
            ])))
            .child(ui::block("Code and diffs", "How an edit is drawn.", &c, ui::rows(&c, vec![
                ui::setting("Expand edits by default", "Open file diffs automatically. Off, edits stay folded and join grouped tool calls.", &c, toggle("edits", p.expand_edits, |p, on| p.expand_edits = on)).into_any_element(),
                ui::setting("Split diffs", "Show file edits side by side (old and new) instead of as a unified list.", &c, toggle("split", p.split_diffs, |p, on| p.split_diffs = on)).into_any_element(),
                ui::setting("Wrap code", "Wrap long lines of code and diffs instead of scrolling them sideways.", &c, toggle("wrap", p.wrap_code, |p, on| p.wrap_code = on)).into_any_element(),
            ])))
            .child(ui::block("Following", "What the page does while an answer arrives.", &c, ui::rows(&c, vec![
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
