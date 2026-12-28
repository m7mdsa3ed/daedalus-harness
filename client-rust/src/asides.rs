//! Asides: a passage of a conversation asked about in a thread of its own, in a small window over the
//! one it was read in. The passage stays marked where it stands, and a click on the mark brings the
//! aside back. Selecting words also offers to quote them in the message being written.

use crate::{
    chips::{self, Scope},
    float::{Item, Menu},
    i, keys,
    motion::{self, MORPH},
    route::Route,
    store::store,
    theme::{colors, px},
    thread::ThreadView,
    transcript::{dressed, prose},
    ui::{self, Dim, Look, button, icon, key, row},
};
use gpui_kit::{
    base::TextSelection,
    component::text::{RangeHighlight, TextView, TextViewState},
    *,
};
use std::{cell::RefCell, ops::Range, rc::Rc};

const WIDE: f32 = 440.;
const TALL: f32 = 540.;
const EDGE: f32 = 8.;
/// How far a key moves its window, or an edge of it.
const PUSH: f32 = 32.;

/// Words that were selected in the conversation, and where they stand in the window.
pub struct Quoted {
    text: String,
    x: Pixels,
    top: Pixels,
    bottom: Pixels,
    /// How far the conversation was scrolled then: the offer goes with the words.
    scrolled: Pixels,
}

enum Hold {
    Move(Point<Pixels>),
    Size(Point<Pixels>),
}

/// The window an aside is read in.
pub struct Aside {
    id: String,
    view: Entity<ThreadView>,
    at: Bounds<Pixels>,
    hold: Option<Hold>,
}

/// A marked passage: the aside it belongs to, and its words.
pub type Mark = (String, String);
/// The marks of a conversation, and what a click on one does.
pub type Marks = (Vec<Mark>, Rc<dyn Fn(&str, &ClickEvent, &mut Window, &mut App)>);

/// Where a passage stands in a text. Between blocks a selection has line breaks that the text may
/// spell differently, so only what is not blank is compared. Said twice, the first is meant.
fn find(text: &str, passage: &str) -> Option<Range<usize>> {
    let needle: Vec<char> = passage.chars().filter(|c| !c.is_whitespace()).collect();
    let hay: Vec<(usize, char)> = text.char_indices().filter(|(_, c)| !c.is_whitespace()).collect();
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    let start = (0..=hay.len() - needle.len()).find(|at| needle.iter().zip(&hay[*at..]).all(|(a, (_, b))| a == b))?;
    let (last, c) = hay[start + needle.len() - 1];
    Some(hay[start].0..last + c.len_utf8())
}

/// Prose with the passages of its asides marked, each of which opens its aside.
/// `written` is whose words they are, when somebody wrote them: then they have every kind of chip.
pub fn marked(id: String, text: impl Into<SharedString>, live: bool, marks: &Marks, written: Option<Scope>, cx: &App) -> AnyElement {
    if marks.0.is_empty() {
        let view = prose(SharedString::from(id), text, live, cx);
        return match written {
            Some(scope) => view.markdown_extensions(chips::all(scope)),
            None => view,
        }
        .into_any_element();
    }
    Marked { id: id.into(), text: text.into(), live, marks: marks.clone(), written }.into_any_element()
}

#[derive(IntoElement)]
struct Marked {
    id: SharedString,
    text: SharedString,
    live: bool,
    marks: Marks,
    written: Option<Scope>,
}

/// What a text was last marked with, and where.
#[derive(Default)]
struct Found {
    marks: Vec<Mark>,
    size: usize,
    places: Vec<(String, Range<usize>)>,
}

impl RenderOnce for Marked {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let words = self.text.clone();
        let state = window.use_keyed_state((ElementId::from(self.id.clone()), "text"), cx, move |_, cx| {
            let mut state = TextViewState::markdown(&words, cx);
            state.set_hit_testable(true, cx);
            state
        });
        let found = window.use_keyed_state((ElementId::from(self.id.clone()), "marks"), cx, |_, _| Rc::new(RefCell::new(Found::default()))).read(cx).clone();
        let told = window.use_keyed_state((ElementId::from(self.id.clone()), "told"), cx, |_, _| Rc::new(RefCell::new(self.text.clone()))).read(cx).clone();
        if *told.borrow() != self.text {
            *told.borrow_mut() = self.text.clone();
            state.update(cx, |s, cx| s.set_text(&self.text, cx));
        }
        let (marks, open) = self.marks;
        let text = state.read(cx).rendered_text();
        if found.borrow().size != text.len() || found.borrow().marks != marks {
            let tint = colors(cx).warning.opacity(0.26);
            let places: Vec<(String, Range<usize>)> = marks.iter().filter_map(|(id, words)| Some((id.clone(), find(text.as_str(), words)?))).collect();
            let ranges: Vec<RangeHighlight> = places.iter().map(|(_, r)| RangeHighlight::new(r.clone(), tint)).collect();
            *found.borrow_mut() = Found { marks, size: text.len(), places };
            state.update(cx, |s, cx| {
                let _ = s.set_range_highlights(ranges, cx);
            });
        }
        let own = state.clone();
        let view = dressed(TextView::new(&state), self.live, cx);
        let view = match self.written {
            Some(scope) => view.markdown_extensions(chips::all(scope)),
            None => view,
        };
        div().id(self.id).w_full().child(view).on_click(move |e, window, cx| {
            if !TextSelection::selected_text(window, cx).trim().is_empty() {
                return;
            }
            let hit = {
                let state = own.read(cx);
                let text = state.rendered_text();
                state.source_offset_for_point(e.position()).and_then(|h| text.range_for_source(h.offset()..(h.offset() + 1).min(text.source().len())))
            };
            let Some(at) = hit else { return };
            let aside = found.borrow().places.iter().find(|(_, r)| r.start <= at.start && at.start < r.end).map(|f| f.0.clone());
            if let Some(aside) = aside {
                open(&aside, e, window, cx);
            }
        })
    }
}

/// The passage as a quote, with room under it for the question.
fn quote(text: &str) -> String {
    format!("{}\n\n", text.trim().lines().map(|l| if l.trim().is_empty() { ">".to_string() } else { format!("> {l}") }).collect::<Vec<_>>().join("\n"))
}

/// The letters and figures of a text. A passage has none of the marks its source is written with.
fn bare(text: &str) -> String {
    text.chars().filter(|c| c.is_alphanumeric()).collect()
}

/// What can be asked about a message as a whole, and the asides that were started on a passage of it: in its
/// menu, for whoever has no pointer to select or press the words with.
pub fn lines(menu: Menu, view: &WeakEntity<ThreadView>, text: &str, marks: &[Mark]) -> Menu {
    let whole = if marks.is_empty() { String::new() } else { bare(text) };
    let here = marks.iter().filter(|(_, words)| whole.contains(&bare(words)));
    let menu = here.fold(menu, |menu, (id, words)| {
        let (view, id) = (view.clone(), id.clone());
        let short: String = words.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(32).collect();
        menu.item(Item::new(format!("Aside on \u{201c}{short}\u{201d}")).glyph(i!("message-square-text")).on_click(move |e, window, cx| {
            let (view, id, tab) = (view.clone(), id.clone(), e.modifiers().secondary(cx));
            // The menu gives the caret back as it goes, and the aside takes it after that.
            window.defer(cx, move |window, cx| {
                let _ = view.update(cx, |t, cx| t.open_aside(id, None, t.middle(), tab, window, cx));
            });
        }))
    });
    let (asks, starts) = (view.clone(), view.clone());
    let (quoted, about) = (text.trim().to_string(), text.trim().to_string());
    menu.item(Item::new("Ask about this").glyph(i!("text-quote")).on_click(move |_, window, cx| {
        let (view, text) = (asks.clone(), quoted.clone());
        window.defer(cx, move |window, cx| {
            let _ = view.update(cx, |t, cx| t.quote_in(&text, window, cx));
        });
    }))
    .item(Item::new("Start an aside").glyph(i!("message-square-text")).on_click(move |e, window, cx| {
        let (view, text, tab) = (starts.clone(), about.clone(), e.modifiers().secondary(cx));
        window.defer(cx, move |window, cx| {
            let _ = view.update(cx, |t, cx| t.start_aside(&text, t.middle(), tab, window, cx));
        });
    }))
}

/// Where the window goes: under the passage where there is room, and never over the edge.
fn place(x: Pixels, y: Pixels, window: &Window) -> Bounds<Pixels> {
    let view = window.viewport_size();
    let (top, foot) = crate::platform::covered(window);
    let (top, foot) = (px(top), px(foot));
    let edge = px(EDGE);
    let (w, h) = (px(WIDE).min(view.width - edge * 2.), px(TALL).min(view.height - top - foot - edge * 2.));
    let left = (x - w / 2.).clamp(edge, (view.width - w - edge).max(edge));
    let under = y + edge;
    let high = if under + h + edge + foot <= view.height { under } else { (view.height - foot - h - edge).max(top + edge) };
    Bounds::new(point(left, high), size(w, h))
}

impl ThreadView {
    /// The passages asides were started on here, each with the aside it opened.
    pub fn marks(&self, cx: &mut Context<Self>) -> Marks {
        let this = cx.entity().downgrade();
        let open = Rc::new(move |id: &str, e: &ClickEvent, window: &mut Window, cx: &mut App| {
            let (id, at, tab) = (id.to_string(), e.position(), e.modifiers().secondary(cx));
            let _ = this.update(cx, |t, cx| t.open_aside(id, None, at, tab, window, cx));
        });
        let marks = store(cx).read(cx).sessions.iter().filter(|s| s.deleted_at.is_none() && s.forked_from_session_id.as_deref() == Some(&self.id)).filter_map(|s| Some((s.id.clone(), s.aside_quote.clone().filter(|q| !q.trim().is_empty())?))).collect();
        (marks, open)
    }

    /// The button came up over the conversation: perhaps something is selected now.
    pub fn selected(&mut self, from: Point<Pixels>, to: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let scrolled = self.scrolled();
        // The selection itself is settled only once everyone has heard of the button.
        cx.defer_in(window, move |this, window, cx| {
            let text = TextSelection::selected_text(window, cx).trim().to_string();
            this.quoted = (!text.is_empty()).then(|| Quoted { text, x: (from.x + to.x) / 2., top: from.y.min(to.y) - px(14.), bottom: from.y.max(to.y) + px(14.), scrolled });
            cx.notify();
        });
    }

    pub fn quote_offer(&self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let c = colors(cx);
        let q = self.quoted.as_ref()?;
        let room = self.place.get();
        let by = self.scrolled() - q.scrolled;
        let finger = ui::narrow();
        let y = if finger { q.bottom - by + px(8.) } else { q.top - by - px(42.) };
        if y < room.top() + px(4.) || y > room.bottom() - px(60.) {
            return None;
        }
        let half = px(if finger { 118. } else { 112. });
        let x = q.x.clamp(room.left() + half + px(6.), (room.right() - half - px(6.)).max(room.left() + half + px(6.)));
        let _ = window;
        Some(
            div()
                .absolute()
                .left(x - half - room.left())
                .top(y - room.top())
                .w(half * 2.)
                .flex()
                .justify_center()
                .child(ui::enter(
                    "quote-offer",
                    200,
                    row()
                        .relative()
                        .occlude()
                        .p(px(3.))
                        .gap(px(2.))
                        .rounded(px(17.))
                        .bg(c.popover)
                        .shadow(ui::shadow_float(&c))
                        // Pressed, it would let go of the very words it is about.
                        .on_mouse_down(MouseButton::Left, |_, window, cx| {
                            window.prevent_default();
                            cx.stop_propagation();
                        })
                        .child(button("quote-it", "Ask about this").look(Look::Ghost).dim(Dim::Sm).glyph(i!("text-quote")).on_click(cx.listener(|this, _, window, cx| {
                            let Some(q) = this.quoted.take() else { return };
                            this.quote_in(&q.text, window, cx);
                            TextSelection::clear(window, cx);
                            cx.notify();
                        })))
                        .child(button("aside-it", "Aside").look(Look::Ghost).dim(Dim::Sm).glyph(i!("message-square-text")).tip("Ask in a new thread linked to this one. With Ctrl or Cmd it opens as a tab").on_click(cx.listener(|this, e: &ClickEvent, window, cx| {
                            let Some(q) = this.quoted.take() else { return };
                            let tab = e.modifiers().secondary(cx);
                            let by = this.scrolled() - q.scrolled;
                            TextSelection::clear(window, cx);
                            this.start_aside(&q.text, point(q.x, q.bottom - by), tab, window, cx);
                            cx.notify();
                        }))),
                ))
                .into_any_element(),
        )
    }

    /// Under what is being written, as a quote.
    fn quote_in(&mut self, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.composer.update(cx, |composer, cx| {
            let before = composer.text(cx);
            let gap = if before.trim().is_empty() { "" } else { "\n\n" };
            composer.set_text(&format!("{}{gap}{}", before.trim_end(), quote(text)), window, cx);
        });
    }

    /// Ask about these words in a thread of its own.
    fn start_aside(&mut self, text: &str, at: Point<Pixels>, tab: bool, window: &mut Window, cx: &mut Context<Self>) {
        let parent = self.id.clone();
        if let Some(id) = store(cx).update(cx, |s, cx| s.new_aside(&parent, text, cx)) {
            self.open_aside(id, Some(quote(text)), at, tab, window, cx);
        }
    }

    /// Where an aside comes up that no words on the page lead to.
    fn middle(&self) -> Point<Pixels> {
        let room = self.place.get();
        point(room.center().x, room.top() + px(72.))
    }

    pub fn open_aside(&mut self, id: String, text: Option<String>, at: Point<Pixels>, tab: bool, window: &mut Window, cx: &mut Context<Self>) {
        if tab {
            if let Some(text) = &text {
                crate::composer::keep_draft(&id, text);
            }
            return crate::dock::pick(Route::Thread(id), true, window, cx);
        }
        if self.aside.as_ref().is_some_and(|a| a.id == id) {
            return;
        }
        if let Some(text) = &text {
            crate::composer::keep_draft(&id, text);
        }
        let view = cx.new(|cx| ThreadView::new(id.clone(), window, cx));
        view.update(cx, |v, cx| v.composer.update(cx, |c, cx| c.focus(window, cx)));
        self.aside = Some(Aside { id, view, at: place(at.x, at.y, window), hold: None });
        cx.notify();
    }

    fn hold(&mut self, at: Point<Pixels>, window: &Window, cx: &mut Context<Self>) {
        let view = window.viewport_size();
        let Some(a) = &mut self.aside else { return };
        match a.hold {
            Some(Hold::Move(grab)) => {
                // Its bar stays within reach.
                a.at.origin = point((at.x - grab.x).clamp(px(80.) - a.at.size.width, view.width - px(80.)), (at.y - grab.y).clamp(px(EDGE), view.height - px(44.)));
            }
            Some(Hold::Size(grab)) => {
                let corner = at + grab;
                a.at.size = size((corner.x - a.at.left()).clamp(px(288.), (view.width - px(EDGE) - a.at.left()).max(px(288.))), (corner.y - a.at.top()).clamp(px(240.), (view.height - px(EDGE) - a.at.top()).max(px(240.))));
            }
            None => return,
        }
        cx.notify();
    }

    /// What the pointer does with its bar and its corner, by a key.
    fn push(&mut self, by: Point<Pixels>, sizes: bool, window: &Window, cx: &mut Context<Self>) {
        let Some(a) = &mut self.aside else { return };
        let from = if sizes { a.at.bottom_right() } else { a.at.origin };
        a.hold = Some(if sizes { Hold::Size(Point::default()) } else { Hold::Move(Point::default()) });
        self.hold(from + by, window, cx);
        if let Some(a) = &mut self.aside {
            a.hold = None;
        }
    }

    pub fn aside_window(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let c = colors(cx);
        let a = self.aside.as_ref()?;
        let row_ = store(cx).read(cx).session(&a.id).cloned();
        let Some(row_) = row_.filter(|s| s.deleted_at.is_none()) else {
            self.aside = None;
            return None;
        };
        let title: SharedString = if row_.draft { "Aside".into() } else { row_.title.clone().into() };
        let (id, at, view) = (a.id.clone(), a.at, a.view.clone());
        let come = motion::arrive(SharedString::from(format!("aside-{id}")), 0., 1., MORPH, window, cx);
        let this = cx.entity();
        let listen = canvas(|_, _, _| {}, move |_, _, window, _| {
            let on = this.clone();
            window.on_mouse_event(move |e: &MouseMoveEvent, phase, window, cx| {
                if phase == DispatchPhase::Capture && on.read(cx).aside.as_ref().is_some_and(|a| a.hold.is_some()) {
                    on.update(cx, |t, cx| {
                        if e.pressed_button.is_some() { t.hold(e.position, window, cx) } else if let Some(a) = &mut t.aside { a.hold = None }
                    });
                }
            });
            window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                if phase == DispatchPhase::Capture {
                    this.update(cx, |t, _| if let Some(a) = &mut t.aside { a.hold = None });
                }
            });
        })
        .absolute()
        .size_0();
        let away = cx.listener(|t, e: &ClickEvent, window, cx| {
            t.aside = None;
            if matches!(e, ClickEvent::Keyboard(_)) {
                t.composer.update(cx, |c, cx| c.focus(window, cx));
            }
            cx.notify();
        });
        let tab = id.clone();
        let part = 0.94 + 0.06 * come;
        let grown = size(at.size.width * part, at.size.height * part);
        let from = at.origin + point((at.size.width - grown.width) / 2., (at.size.height - grown.height) * 0.2 + px(14. * (1. - come)));
        let base = self.place.get().origin;
        Some(
            deferred(
                div()
                    .id("aside")
                    .role(Role::Dialog)
                    .aria_label(format!("Aside: {title}"))
                    .absolute()
                    .left(from.x - base.x)
                    .top(from.y - base.y)
                    .w(grown.width)
                    .h(grown.height)
                    .opacity(come.clamp(0., 1.))
                    .occlude()
                    .flex()
                    .flex_col()
                    .rounded(px(18.))
                    .overflow_hidden()
                    .bg(c.background)
                    .shadow(ui::shadow_float(&c))
                    .capture_key_down(cx.listener(|t, e: &KeyDownEvent, window, cx| {
                        if e.keystroke.key == "escape" && !crate::float::open() {
                            cx.stop_propagation();
                            t.aside = None;
                            t.composer.update(cx, |c, cx| c.focus(window, cx));
                            cx.notify();
                        }
                    }))
                    // As in a floating window: the keys that send a tab move it, and those of a divider size it.
                    .on_action(cx.listener(|t, _: &keys::SendLeft, window, cx| t.push(point(-px(PUSH), Pixels::ZERO), false, window, cx)))
                    .on_action(cx.listener(|t, _: &keys::SendRight, window, cx| t.push(point(px(PUSH), Pixels::ZERO), false, window, cx)))
                    .on_action(cx.listener(|t, _: &keys::SendUp, window, cx| t.push(point(Pixels::ZERO, -px(PUSH)), false, window, cx)))
                    .on_action(cx.listener(|t, _: &keys::SendDown, window, cx| t.push(point(Pixels::ZERO, px(PUSH)), false, window, cx)))
                    .on_action(cx.listener(|t, _: &keys::PushLeft, window, cx| t.push(point(-px(PUSH), Pixels::ZERO), true, window, cx)))
                    .on_action(cx.listener(|t, _: &keys::PushRight, window, cx| t.push(point(px(PUSH), Pixels::ZERO), true, window, cx)))
                    .on_action(cx.listener(|t, _: &keys::PushUp, window, cx| t.push(point(Pixels::ZERO, -px(PUSH)), true, window, cx)))
                    .on_action(cx.listener(|t, _: &keys::PushDown, window, cx| t.push(point(Pixels::ZERO, px(PUSH)), true, window, cx)))
                    .child(listen)
                    .child(
                        row()
                            .id("aside-bar")
                            .h(px(40.))
                            .flex_shrink_0()
                            .pl(px(14.))
                            .pr(px(7.))
                            .gap(px(8.))
                            .cursor_grab()
                            .bg(ui::blend(c.background, c.foreground, 0.03))
                            .on_mouse_down(MouseButton::Left, cx.listener(|t, e: &MouseDownEvent, window, cx| {
                                window.prevent_default();
                                if let Some(a) = &mut t.aside {
                                    a.hold = Some(Hold::Move(e.position - a.at.origin));
                                }
                                cx.stop_propagation();
                            }))
                            .child(icon(i!("message-square-text"), 14., c.muted_fg))
                            .child(div().flex_1().min_w_0().truncate().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(title))
                            .child(key("aside-tab", i!("external-link"), "Open as tab").dim(Dim::Xs).on_click(cx.listener(move |t, _, window, cx| {
                                t.aside = None;
                                crate::dock::pick(Route::Thread(tab.clone()), true, window, cx);
                                cx.notify();
                            })))
                            .child(key("aside-close", i!("x"), "Close").dim(Dim::Xs).on_click(away)),
                    )
                    .child(div().flex_1().min_h_0().w_full().child(view))
                    .child(div().absolute().inset_0().rounded(px(18.)).border_1().border_color(c.foreground.opacity(0.1)))
                    .child(div().id("aside-size").absolute().right_0().bottom_0().size(px(16.)).cursor_nwse_resize().on_mouse_down(MouseButton::Left, cx.listener(|t, e: &MouseDownEvent, window, cx| {
                        window.prevent_default();
                        if let Some(a) = &mut t.aside {
                            a.hold = Some(Hold::Size(a.at.bottom_right() - e.position));
                        }
                        cx.stop_propagation();
                    }))),
            )
            .with_priority(1)
            .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_passage_is_found_whatever_its_blanks() {
        assert_eq!(find("One two\n\nthree four", "two three"), Some(4..14));
        assert_eq!(find("aXb aXb", "aXb"), Some(0..3));
        assert_eq!(find("caf\u{e9} noir", "\u{e9} n"), Some(3..7));
        assert_eq!(find("short", "much longer than it"), None);
        assert_eq!(find("anything", "  "), None);
    }

    #[test]
    fn a_passage_is_known_in_its_source() {
        assert!(bare("Use `cargo **test**` here.\n\n- Then stop").contains(&bare("cargo test here. Then")));
        assert!(!bare("One two").contains(&bare("two one")));
    }

    #[test]
    fn a_quote_leaves_room_for_the_question() {
        assert_eq!(quote(" a\n\nb "), "> a\n>\n> b\n\n");
    }
}
