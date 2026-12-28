//! The page furniture these pages share: a header, tabs, figures, sections, a table and its pager.
//! Widths are the pane's and not the window's, so half a window beside a terminal reads as a phone.

use super::rows::{self, Row};
use crate::{
    cursor::{self, Step},
    dock,
    float::{self, Contextual as _, From, Item, Menu},
    i,
    route::Route,
    theme::{Colors, px},
    ui::{self, Dim, Glyph, Look, button, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{cell::Cell, rc::Rc};

pub type Act = Rc<dyn Fn(&ClickEvent, &mut Window, &mut App)>;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Tone {
    Ok,
    Warn,
    Bad,
    Info,
    Neutral,
}

impl Tone {
    pub fn color(self, c: &Colors) -> Hsla {
        match self {
            Tone::Ok => c.success,
            Tone::Warn => c.warning,
            Tone::Bad => c.destructive,
            Tone::Info => c.primary,
            Tone::Neutral => c.muted_fg,
        }
    }
}

/// How wide the page is, as it was last drawn.
#[derive(Clone, Default)]
pub struct Width(Rc<Cell<f32>>);

impl Width {
    fn at(&self) -> f32 {
        match self.0.get() / crate::theme::scale() {
            w if w > 0. => w,
            _ if ui::narrow() => 400.,
            _ => 1000.,
        }
    }
    pub fn narrow(&self) -> bool {
        self.at() < 640.
    }
    pub fn below(&self, w: f32) -> bool {
        self.at() < w
    }
    /// Goes in the box that is measured, which has to be `relative`.
    pub fn measure(&self) -> impl IntoElement + use<> {
        let held = self.0.clone();
        canvas(move |bounds, window, _| {
            let wide = f32::from(bounds.size.width);
            if (held.get() - wide).abs() > 0.5 {
                held.set(wide);
                window.request_animation_frame();
            }
        }, |_, _, _, _| {}).absolute().inset_0()
    }
}

/// A state, said the same way everywhere: a dot, a word, a tone.
pub fn status(label: impl Into<SharedString>, tone: Tone, dot: bool, c: &Colors) -> Div {
    let (bg, fg) = match tone {
        Tone::Neutral => (c.muted, c.foreground),
        t => (t.color(c).opacity(0.1), t.color(c)),
    };
    pill(label, bg, fg).when(dot, |d| d.child(div().flex_shrink_0().size(px(6.)).rounded_full().bg(if tone == Tone::Neutral { c.muted_fg.opacity(0.6) } else { fg })))
}

fn pill(label: impl Into<SharedString>, bg: Hsla, fg: Hsla) -> Div {
    // The dot is added after the words and drawn before them.
    div().flex().flex_row_reverse().items_center().justify_center().flex_shrink_0().gap(px(4.)).h(px(20.)).px(px(8.)).rounded_full().bg(bg).text_color(fg).text_size(px(12.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).child(label.into())
}

pub fn count(n: usize, c: &Colors) -> Div {
    pill(n.to_string(), c.muted, c.foreground)
}

pub fn small(text: impl Into<SharedString>, c: &Colors) -> Div {
    div().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(text.into())
}

/// A name in capitals over what it names.
pub fn eyebrow(text: impl Into<SharedString>, c: &Colors) -> Div {
    let text: SharedString = text.into();
    div().truncate().text_size(px(11.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(text.to_uppercase())
}

/// The page: a column that scrolls, with the pane's width written down as it goes.
pub fn frame(id: impl Into<ElementId>, width: &Width, children: Vec<AnyElement>) -> Stateful<Div> {
    let narrow = width.narrow();
    div().id(id).relative().size_full().overflow_y_scroll().child(
        col().relative().w_full().min_w_0().px(px(if narrow { 16. } else { 32. })).pt(px(24.)).pb(px(96.)).child(width.measure()).children(children),
    )
}

#[derive(Default)]
pub struct Head {
    pub glyph: Option<Glyph>,
    pub title: SharedString,
    pub lead: SharedString,
    pub back: Option<Act>,
    pub facts: Vec<AnyElement>,
    pub actions: Vec<AnyElement>,
    /// Tabs follow, and are the line under it.
    pub open: bool,
}

pub fn header(h: Head, narrow: bool, c: &Colors) -> AnyElement {
    let back = h.back.map(|f| div().flex().mb(px(12.)).ml(px(-8.)).child(button("back", "Back").look(Look::Ghost).glyph(i!("arrow-left")).on_click(move |e, window, cx| f(e, window, cx))));
    let words = col()
        .flex_1()
        .min_w_0()
        .child(div().text_size(px(if narrow { 20. } else { 24. })).line_height(px(if narrow { 28. } else { 32. })).font_weight(FontWeight::SEMIBOLD).child(h.title))
        .when(!h.lead.is_empty(), |d| d.child(div().mt(px(6.)).max_w(px(610.)).text_size(px(14.)).line_height(px(23.)).text_color(c.muted_fg).child(h.lead)))
        .when(!h.facts.is_empty(), |d| d.child(row().mt(px(8.)).flex_wrap().gap_x(px(16.)).gap_y(px(4.)).text_size(px(12.)).line_height(px(20.)).text_color(c.muted_fg).children(h.facts)));
    let mark = h.glyph.filter(|_| !narrow).map(|g| row().flex_shrink_0().justify_center().size(px(40.)).rounded(px(10.)).bg(c.muted).child(icon(g, 20., c.foreground)));
    let actions = (!h.actions.is_empty()).then(|| row().flex_shrink_0().flex_wrap().gap(px(8.)).children(h.actions));
    col()
        .w_full()
        .map(|d| if h.open { d.mb(px(16.)) } else { d.mb(px(32.)).pb(px(24.)).border_b_1().border_color(c.border) })
        .children(back)
        .child(if narrow { col().gap(px(16.)).child(words).children(actions) } else { row().items_start().gap(px(16.)).children(mark).child(words).children(actions) })
        .into_any_element()
}

pub struct Tab {
    pub label: &'static str,
    pub count: Option<usize>,
    pub dot: bool,
}

/// Where a key leads in such a run, round from one end to the other.
fn turned(key: &Keystroke, on: usize, len: usize, cx: &App) -> Option<usize> {
    match cursor::step(key, Some(on), len, cx)? {
        Step::Out => Some((on + len - 1) % len),
        Step::In => Some((on + 1) % len),
        Step::To(to) if matches!(key.key.as_str(), "home" | "end") => Some(to),
        _ => None,
    }
}

/// The one switch inside a page: a run of underlined words. It scrolls sideways where there is no room. The Tab key
/// stops at it once.
pub fn tab_bar(id: &'static str, items: Vec<Tab>, on: usize, c: &Colors, choose: impl Fn(usize, &mut Window, &mut App) + 'static) -> AnyElement {
    let choose = Rc::new(choose);
    let c = *c;
    let (by_key, len) = (choose.clone(), items.len());
    row()
        .id(id)
        .role(Role::TabList)
        .focusable()
        .tab_stop(true)
        .focus_visible(move |s| s.rounded(px(8.)).shadow(ui::ring_in(&c)))
        .on_any_mouse_down(|_, window, _| window.prevent_default())
        .on_key_down(move |e, window, cx| {
            if let Some(to) = turned(&e.keystroke, on, len, cx) {
                cx.stop_propagation();
                by_key(to, window, cx)
            }
        })
        .w_full()
        .mb(px(32.))
        .gap(px(4.))
        .overflow_x_scroll()
        .border_b_1()
        .border_color(c.border)
        .children(items.into_iter().enumerate().map(move |(n, t)| {
            let choose = choose.clone();
            let active = n == on;
            row()
                .id(n)
                .role(Role::Tab)
                .aria_label(t.label)
                .aria_selected(active)
                .relative()
                .flex_shrink_0()
                .h(px(36.))
                .px(px(10.))
                .gap(px(6.))
                .cursor_pointer()
                .text_size(px(14.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(if active { c.foreground } else { c.muted_fg })
                .hover(move |s| s.text_color(c.foreground))
                .child(t.label)
                .when_some(t.count, |d, n| d.child(count(n, &c)))
                .when(t.dot, |d| d.child(div().size(px(6.)).rounded_full().bg(c.destructive)))
                .when(active, |d| d.child(div().absolute().left_0().right_0().bottom_0().h(px(2.)).bg(c.foreground)))
                .on_click(move |_, window, cx| choose(n, window, cx))
        }))
        .into_any_element()
}

pub fn card(c: &Colors) -> Div {
    col().w_full().min_w_0().overflow_hidden().rounded(px(16.)).bg(c.well)
}

/// A box inside a card, or one that is quieter than one.
pub fn inset(c: &Colors) -> Div {
    col().w_full().min_w_0().rounded(px(12.)).bg(c.muted.opacity(0.5))
}

/// Things side by side in equal columns, as many to a line as `cols`.
pub fn tiles(cols: usize, gap: f32, children: Vec<AnyElement>) -> Div {
    div().w_full().grid().grid_cols(cols as u16).gap(px(gap)).children(children)
}

pub struct Stat {
    pub label: &'static str,
    /// Nothing while it is still being read: a nought that turns into four hundred is taken back.
    pub value: Option<String>,
    pub hint: String,
    pub warn: bool,
}

pub fn stats(list: Vec<Stat>, narrow: bool, c: &Colors) -> AnyElement {
    let cols = if narrow { 2 } else { list.len() };
    tiles(cols, 12., list.into_iter().map(|s| {
        col()
            .min_w_0()
            .px(px(16.))
            .py(px(12.))
            .rounded(px(16.))
            .bg(c.well)
            .child(div().truncate().text_size(px(14.)).line_height(px(20.)).text_color(c.muted_fg).child(s.label))
            .child(match s.value {
                Some(v) => div().mt(px(4.)).truncate().text_size(px(24.)).line_height(px(32.)).font_weight(FontWeight::SEMIBOLD).text_color(if s.warn { c.warning } else { c.foreground }).child(v).into_any_element(),
                None => div().mt(px(4.)).child(ui::skeleton(s.label, 64., 32., c)).into_any_element(),
            })
            .child(small(s.hint, c).mt(px(2.)).truncate())
            .into_any_element()
    }).collect()).mb(px(32.)).into_any_element()
}

#[derive(Default)]
pub struct Section {
    pub label: &'static str,
    pub count: Option<usize>,
    pub hint: &'static str,
    pub action: Option<AnyElement>,
}

/// A heading over what it heads.
pub fn section(s: Section, c: &Colors, body: impl IntoElement) -> AnyElement {
    let headed = !s.label.is_empty() || !s.hint.is_empty() || s.action.is_some();
    let words = col()
        .flex_1()
        .min_w(px(220.))
        .when(!s.label.is_empty(), |d| d.child(row().gap(px(8.)).text_size(px(16.)).line_height(px(24.)).font_weight(FontWeight::MEDIUM).child(s.label).when_some(s.count, |d, n| d.child(count(n, c)))))
        .when(!s.hint.is_empty(), |d| d.child(div().mt(px(4.)).max_w(px(610.)).text_size(px(14.)).line_height(px(20.)).text_color(c.muted_fg).child(s.hint)));
    col()
        .w_full()
        .min_w_0()
        .mb(px(32.))
        .when(headed, |d| d.child(row().mb(px(12.)).px(px(4.)).flex_wrap().items_end().gap_x(px(16.)).gap_y(px(8.)).child(words).children(s.action)))
        .child(body)
        .into_any_element()
}

/// Nothing here: a dashed edge is what makes it an absence and not a thing.
pub fn nothing(glyph: Option<Glyph>, says: impl Into<SharedString>, action: Option<AnyElement>, c: &Colors) -> AnyElement {
    col()
        .w_full()
        .items_center()
        .gap(px(12.))
        .p(px(if glyph.is_some() { 48. } else { 16. }))
        .rounded(px(16.))
        .bg(c.well)
        .children(glyph.map(|g| row().justify_center().size(px(40.)).rounded(px(10.)).bg(c.muted).child(icon(g, 20., c.foreground))))
        .child(div().max_w(px(420.)).text_center().text_size(px(14.)).line_height(px(21.)).text_color(c.muted_fg).child(says.into()))
        .children(action)
        .into_any_element()
}

/// Something that went wrong, where it went wrong, with the words of it to take away.
pub fn trouble(title: impl Into<SharedString>, says: impl Into<SharedString>, retry: Option<Act>, c: &Colors) -> AnyElement {
    let (title, says) = (title.into(), says.into());
    let whole = format!("{title}\n{says}");
    col()
        .w_full()
        .gap(px(8.))
        .px(px(16.))
        .py(px(12.))
        .rounded(px(12.))
        .bg(c.destructive.opacity(0.08))
        .text_color(c.destructive)
        .child(row().gap(px(8.)).text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(icon(i!("circle-alert"), 16., c.destructive)).child(title))
        .when(!says.is_empty(), |d| d.child(div().text_size(px(14.)).line_height(px(20.)).child(says)))
        .child(row().gap(px(4.)).children(retry.map(|f| button("retry", "Try again").look(Look::Outline).dim(Dim::Xs).on_click(move |e, window, cx| f(e, window, cx)))).child(button("copy-error", "Copy").look(Look::Outline).dim(Dim::Xs).on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(whole.clone())))))
        .into_any_element()
}

/// The same for a route that would not answer.
pub fn unread(title: &'static str, path: &str, cx: &App) -> Option<AnyElement> {
    let says = crate::pages::failed(path, cx)?;
    let path = path.to_string();
    Some(trouble(title, says, Some(Rc::new(move |_, _, cx| crate::store::store(cx).update(cx, |s, cx| s.invalidate(&[&path], cx)))), &crate::theme::colors(cx)))
}

/// A control that shows what is chosen and opens the rest.
pub fn select(id: impl Into<ElementId>, label: impl Into<SharedString>, chosen: bool, c: &Colors) -> ui::Button {
    ui::Button::new(id).look(Look::Outline).dim(Dim::Md).bg(c.background.blend(c.well)).content(
        row().w_full().gap(px(8.)).font_weight(FontWeight::NORMAL).child(div().flex_1().min_w_0().truncate().text_color(if chosen { c.foreground } else { c.muted_fg }).child(label.into())).child(icon(i!("chevrons-up-down"), 14., c.muted_fg)),
    )
}

/// Words that open what is under them.
pub fn opener(id: impl Into<ElementId>, open: bool, says: impl Into<SharedString>, c: &Colors, turn: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static) -> Stateful<Div> {
    let fg = c.foreground;
    rows::stop(row().id(id), c)
        .role(Role::Button)
        .aria_expanded(open)
        .max_w_full()
        .min_w_0()
        .gap(px(4.))
        .cursor_pointer()
        .text_size(px(12.))
        .line_height(px(16.))
        .text_color(c.muted_fg)
        .hover(move |s| s.text_color(fg))
        .child(icon(if open { i!("chevron-down") } else { i!("chevron-right") }, 12., c.muted_fg))
        .child(div().min_w_0().truncate().child(says.into()))
        .on_click(turn)
}

/// A name over a quiet second line.
pub fn titled(title: impl Into<SharedString>, says: impl Into<SharedString>, mono: bool, c: &Colors) -> AnyElement {
    let says: SharedString = says.into();
    col()
        .min_w_0()
        .child(div().truncate().text_size(px(if mono { 12. } else { 14. })).line_height(px(20.)).font_weight(FontWeight::MEDIUM).when(mono, |d| d.font_family(crate::theme::MONO)).child(title.into()))
        .when(!says.is_empty(), |d| d.child(small(says, c).truncate()))
        .into_any_element()
}

// ---- the table ----

pub struct Column {
    pub head: &'static str,
    /// Nothing for the one that takes what is left.
    pub width: Option<f32>,
    pub end: bool,
    /// Left out where it is tight.
    pub spare: bool,
}

pub const fn wide(head: &'static str) -> Column {
    Column { head, width: None, end: false, spare: false }
}
pub const fn fixed(head: &'static str, width: f32) -> Column {
    Column { head, width: Some(width), end: false, spare: false }
}
pub const fn ending(head: &'static str, width: f32) -> Column {
    Column { head, width: Some(width), end: true, spare: false }
}
pub const fn spare(mut column: Column) -> Column {
    column.spare = true;
    column
}

#[derive(Clone)]
pub struct Action {
    pub label: &'static str,
    pub glyph: Glyph,
    pub danger: bool,
    pub run: Act,
}

pub struct Line {
    pub id: String,
    pub cells: Vec<AnyElement>,
    /// Where pressing it leads.
    pub open: Option<Route>,
    pub actions: Vec<Action>,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Paging {
    pub page: usize,
    pub size: usize,
}

const SIZES: [usize; 4] = [15, 25, 50, 100];

impl Paging {
    /// The rows on show, with a page that has gone brought back to the last there is.
    pub fn slice(&self, total: usize) -> std::ops::Range<usize> {
        let page = self.page.min(self.pages(total) - 1);
        page * self.size..((page + 1) * self.size).min(total)
    }
    pub fn pages(&self, total: usize) -> usize {
        total.div_ceil(self.size).max(1)
    }
}

pub struct Table<'a> {
    pub id: &'static str,
    pub columns: &'a [Column],
    /// Nothing while they are on their way.
    pub lines: Option<Vec<Line>>,
    /// Said in place of rows.
    pub empty: String,
    pub top: Option<AnyElement>,
    pub clear: Option<Act>,
}

fn listed(menu: Menu, actions: &[Action]) -> Menu {
    actions.iter().fold(menu, |menu, a| {
        let run = a.run.clone();
        let menu = if a.danger { menu.separator() } else { menu };
        menu.item(Item::new(a.label).glyph(a.glyph).when(a.danger, Item::danger).on_click(move |e, window, cx| run(e, window, cx)))
    })
}

/// The Tab key goes by it: the menu of its row says the same.
fn more(id: String, actions: Vec<Action>) -> ui::Button {
    key(SharedString::from(id), i!("ellipsis"), "More actions").skip().menu_from(From::TopRight, move |menu, _, _| listed(menu.width(200.), &actions))
}

/// Two within reach and the rest in a menu, with what cannot be undone always last.
pub fn split(actions: Vec<Action>) -> (Vec<Action>, Vec<Action>) {
    if actions.len() <= 2 {
        return (actions, Vec::new());
    }
    let (danger, mut calm): (Vec<_>, Vec<_>) = actions.into_iter().partition(|a| a.danger);
    let rest = calm.split_off(calm.len().min(2));
    (calm, rest.into_iter().chain(danger).collect())
}

pub fn table(t: Table, width: &Width, c: &Colors, window: &mut Window, cx: &mut App) -> AnyElement {
    let narrow = width.narrow();
    let tight = width.below(768.);
    let paging = window.use_keyed_state(SharedString::from(format!("{}-paging", t.id)), cx, |_, _| Paging { page: 0, size: 25 });
    let held = *paging.read(cx);
    let c = *c;
    let Some(mut lines) = t.lines else {
        return card(&c).children(t.top).children((0..4usize).map(|n| div().w_full().px(px(16.)).py(px(14.)).when(n < 3, |d| d.border_b_1().border_color(c.border)).child(ui::skeleton((t.id, n), 320., 28., &c)))).into_any_element();
    };
    let total = lines.len();
    let has_actions = lines.iter().any(|l| !l.actions.is_empty());
    let shown = held.slice(total);
    lines.truncate(shown.end);
    // A phone goes on down one list; a page is a page anywhere else.
    let lines: Vec<Line> = if narrow { lines } else { lines.split_off(shown.start) };
    let last = lines.len().saturating_sub(1);
    let cols: Vec<&Column> = t.columns.iter().collect();
    let slot = |column: &Column| {
        let d = div().min_w_0().px(px(12.));
        let d = match column.width { Some(w) => d.w(px(w)).flex_shrink_0(), None => d.flex_1().min_w(px(192.)) };
        if column.end { d.flex().justify_end().text_right() } else { d }
    };
    // As wide as the busiest row needs and no wider.
    let most = lines.iter().map(|l| if l.actions.len() > 2 { 3 } else { l.actions.len() }).max().unwrap_or(0);
    let keys = 16. + 30. * most as f32;
    let lines = lines.into_iter().enumerate().map(|(n, line)| {
        let Line { id, cells, open, actions } = line;
        // One that leads nowhere and has nothing done to it only shows something, or holds controls of its own.
        let (does, to, own) = (open.is_some() || !actions.is_empty(), open.clone(), id.clone());
        let stop = move |el: Stateful<Div>| match to {
            Some(to) => rows::row(own, el).to(to),
            None if does => rows::row(own, el),
            None => rows::still(el),
        };
        let base = row()
            .id(SharedString::from(format!("{}-{id}", t.id)))
            .group("line")
            .w_full()
            .when(n < last, |d| d.border_b_1().border_color(c.border))
            .when_some(open.clone(), |d, open| d.cursor_pointer().hover(move |s| s.bg(c.hover)).on_click(move |e, window, cx| dock::go(open.clone(), e, window, cx)))
            .when(does, |d| {
                let (open, actions) = (open.clone(), actions.clone());
                d.context(move |menu, _, _| {
                    let menu = match open.clone() {
                        Some(open) => float::opens(menu, open),
                        None => menu,
                    };
                    // One that cannot be undone has a line over it anyway.
                    listed(if open.is_some() && actions.first().is_some_and(|a| !a.danger) { menu.separator() } else { menu }, &actions)
                })
            });
        if narrow {
            let mut cells: Vec<Option<AnyElement>> = cells.into_iter().map(Some).collect();
            let state = cols.iter().position(|column| column.end).and_then(|n| cells[n].take());
            let mut words = cells.into_iter().flatten();
            let title = words.next();
            return stop(base
                .min_h(px(64.))
                .pl(px(16.))
                .pr(px(8.))
                .py(px(12.))
                .gap(px(12.))
                .child(col().flex_1().min_w_0().children(title).children(words.take(2).map(|w| div().min_w_0().text_size(px(12.)).text_color(c.muted_fg).child(w))))
                .children(state.map(|s| div().flex_shrink_0().text_size(px(12.)).child(s)))
                .when(open.is_some(), |d| d.child(icon(i!("chevron-right"), 16., c.muted_fg)))
                .when(!actions.is_empty(), |d| d.child(more(format!("more-{id}"), actions))));
        }
        let (near, rest) = split(actions);
        stop(base.min_h(px(56.))
            .py(px(12.))
            .px(px(4.))
            .children(cols.iter().zip(cells).filter(|(column, _)| !(column.spare && tight)).map(|(column, cell)| slot(column).text_size(px(14.)).child(cell)))
            .when(has_actions, |d| {
                d.child(
                    row()
                        .w(px(keys))
                        .flex_shrink_0()
                        .justify_end()
                        .pr(px(8.))
                        .gap(px(2.))
                        .opacity(ui::resting())
                        .group_hover("line", |s| s.opacity(1.))
                        .children(near.into_iter().map(|a| {
                            let run = a.run.clone();
                            key(SharedString::from(format!("{}-{id}", a.label)), a.glyph, a.label).skip().when(a.danger, |b| b.tint(c.destructive)).on_click(move |e, window, cx| run(e, window, cx))
                        }))
                        .when(!rest.is_empty(), |d| d.child(more(format!("more-{id}"), rest))),
                )
            }))
    }).collect::<Vec<Row>>();
    let nobody = lines.is_empty();
    let heads = (!narrow && !nobody).then(|| {
        row()
            .w_full()
            .h(px(40.))
            .px(px(4.))
            .border_b_1()
            .border_color(c.border)
            .text_size(px(14.))
            .font_weight(FontWeight::MEDIUM)
            .children(cols.iter().filter(|column| !(column.spare && tight)).map(|column| slot(column).child(column.head)))
            .when(has_actions, |d| d.child(div().w(px(keys)).flex_shrink_0()))
    });
    let least = t.columns.iter().filter(|column| !(column.spare && tight)).map(|column| column.width.unwrap_or(192.)).sum::<f32>() + if has_actions { keys } else { 0. } + 8.;
    let body = if nobody {
        col().w_full().items_center().gap(px(12.)).py(px(40.)).px(px(16.)).child(div().text_size(px(14.)).text_color(c.muted_fg).child(t.empty)).children(t.clear.map(|f| button("clear-filters", "Clear filters").look(Look::Outline).on_click(move |e, window, cx| f(e, window, cx)))).into_any_element()
    } else if narrow {
        rows::list(t.id, lines, |lines| col().w_full().children(lines)).into_any_element()
    } else {
        div().id(SharedString::from(format!("{}-across", t.id))).w_full().overflow_x_scroll().child(col().w_full().min_w(px(least)).children(heads).child(rows::list(t.id, lines, |lines| col().w_full().children(lines)))).into_any_element()
    };
    let pages = held.pages(total);
    let turn = move |to: Paging| {
        let paging = paging.clone();
        move |_: &ClickEvent, _: &mut Window, cx: &mut App| paging.update(cx, |p, cx| { *p = to; cx.notify(); })
    };
    let foot = (total > SIZES[0]).then(|| {
        let page = held.page.min(pages - 1);
        let band = row().w_full().border_t_1().border_color(c.border).bg(c.muted.opacity(0.5));
        if narrow {
            return band.flex_col().items_center().gap(px(8.)).p(px(12.)).child(small(format!("Showing {} of {total}", shown.end), &c)).when(shown.end < total, |d| d.child(button("load-more", "Load more").look(Look::Outline).dim(Dim::Md).w_full().on_click(turn(Paging { page: 0, size: held.size + 25 }))));
        }
        let turn = turn.clone();
        let sized = turn.clone();
        band.justify_between().px(px(16.)).py(px(8.)).child(small(format!("{}-{} of {total}", shown.start + 1, shown.end), &c)).child(
            row()
                .gap(px(8.))
                .child(button("page-size", held.size.to_string()).look(Look::Outline).trailing(i!("chevron-down")).tip("Rows per page").menu_from(From::TopRight, move |menu, _, _| SIZES.iter().fold(menu.width(120.), |menu, n| menu.item(Item::new(n.to_string()).checked(*n == held.size).on_click(sized(Paging { page: 0, size: *n }))))))
                .when(pages > 1, |d| {
                    d.child(small(format!("{} / {pages}", page + 1), &c))
                        .child(key("page-back", i!("chevron-left"), "Previous page").look(Look::Outline).disabled(page == 0).on_click(turn(Paging { page: page.saturating_sub(1), ..held })))
                        .child(key("page-on", i!("chevron-right"), "Next page").look(Look::Outline).disabled(page + 1 >= pages).on_click(turn(Paging { page: page + 1, ..held })))
                }),
        )
    });
    card(&c).children(t.top.map(|top| div().w_full().px(px(if narrow { 12. } else { 16. })).py(px(12.)).border_b_1().border_color(c.border).child(top))).child(body).children(foot).into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn action(label: &'static str, danger: bool) -> Action {
        Action { label, glyph: "", danger, run: Rc::new(|_, _, _| {}) }
    }

    #[test]
    fn a_page_that_is_gone_falls_back_to_the_last() {
        let p = Paging { page: 3, size: 25 };
        assert_eq!((p.slice(60), p.pages(60)), (50..60, 3));
        assert_eq!((p.slice(0), p.pages(0)), (0..0, 1));
        assert_eq!(Paging { page: 0, size: 25 }.slice(30), 0..25);
    }

    #[gpui_kit::test]
    fn the_arrows_go_round_a_run_of_tabs(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            let press = |key: &'static str, on| turned(&Keystroke::parse(key).unwrap(), on, 3, cx);
            assert_eq!(["right", "left", "home", "end"].map(|key| press(key, 2)), [Some(0), Some(1), Some(0), Some(2)]);
            assert_eq!(press("left", 0), Some(2));
            // Up and down are the page's, and Enter does nothing here.
            assert_eq!(["down", "up", "enter", "alt-right"].map(|key| press(key, 1)), [None; 4]);
        });
    }

    #[test]
    fn what_cannot_be_undone_is_behind_the_menu() {
        let names = |list: Vec<Action>| list.iter().map(|a| a.label).collect::<Vec<_>>();
        let (near, rest) = split(vec![action("Open", false), action("Delete", true), action("Settings", false)]);
        assert_eq!((names(near), names(rest)), (vec!["Open", "Settings"], vec!["Delete"]));
        let (near, rest) = split(vec![action("Cancel run", true)]);
        assert_eq!((near.len(), rest.len()), (1, 0));
    }
}
