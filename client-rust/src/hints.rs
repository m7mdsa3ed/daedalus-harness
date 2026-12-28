//! Letters over everything that can be clicked. Typing them clicks it, so a hand on the keyboard gets to
//! what no shortcut leads to.
//!
//! The window says what there is (`Window::click_targets`, a change of ours in `vendor/gpui`), and what is
//! taken is pressed with an ordinary press in its middle, so nothing has to know about any of this. The
//! focus never moves for the letters themselves: keys are caught before anything else hears them.

use crate::{
    theme::{Colors, MONO, colors, px},
    ui::{self, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};

/// The home row first, the strongest fingers before the others. The rest only serve a crowded window.
const LETTERS: &str = "fjdkslaghrueiwoqptyvncmxbz";
const HOME: usize = 9;

struct Mark {
    letters: String,
    target: ClickTarget,
}

struct Open {
    window: AnyWindowHandle,
    /// How large the window was. In another one nothing is where it was.
    room: Size<Pixels>,
    marks: Vec<Mark>,
    typed: String,
}

#[derive(Default)]
struct Hints(Option<Open>);
impl Global for Hints {}

pub fn init(cx: &mut App) {
    cx.set_global(Hints::default());
    cx.intercept_keystrokes(press).detach();
}

pub fn showing(cx: &App) -> bool {
    cx.try_global::<Hints>().is_some_and(|h| h.0.is_some())
}

/// Bring the letters out, or put them away.
pub fn toggle(window: &mut Window, cx: &mut App) {
    if showing(cx) {
        return close(window, cx);
    }
    if ui::narrow() || cx.has_active_drag() {
        return;
    }
    let targets = ordered(window.click_targets());
    if targets.is_empty() {
        return;
    }
    let marks = labels(targets.len()).into_iter().zip(targets).map(|(letters, target)| Mark { letters, target }).collect();
    cx.set_global(Hints(Some(Open { window: window.window_handle(), room: window.viewport_size(), marks, typed: String::new() })));
    window.refresh();
}

fn close(window: &mut Window, cx: &mut App) {
    if showing(cx) {
        cx.set_global(Hints(None));
        window.refresh();
    }
}

/// Every key while the letters are out. None gets any further.
fn press(event: &KeystrokeEvent, window: &mut Window, cx: &mut App) {
    let Some(open) = cx.try_global::<Hints>().and_then(|h| h.0.as_ref()).filter(|o| o.window == window.window_handle()) else { return };
    let (key, held) = (event.keystroke.key.as_str(), event.keystroke.modifiers);
    let mut typed = open.typed.clone();
    cx.stop_propagation();
    match key {
        "escape" => return close(window, cx),
        "backspace" => _ = typed.pop(),
        // A modifier by itself is only on its way to something.
        "shift" | "control" | "alt" | "platform" | "function" | "capslock" => return,
        // The chord that brought them out is one of these.
        _ if held.control || held.alt || held.platform => return close(window, cx),
        _ if key.chars().count() == 1 => typed += &key.to_lowercase(),
        _ => return,
    }
    let open = cx.global_mut::<Hints>().0.as_mut();
    let Some(open) = open.filter(|o| o.marks.iter().any(|m| m.letters.starts_with(&typed))) else { return };
    let taken = open.marks.iter().find(|m| m.letters == typed).map(|m| m.target);
    open.typed = typed;
    let Some(taken) = taken else { return window.refresh() };
    // Where it is now, which a reply that is being written may have changed.
    let now = found(&taken, &window.click_targets());
    close(window, cx);
    if let Some(target) = now {
        let button = if held.shift { MouseButton::Right } else { MouseButton::Left };
        // This key is still being handed out.
        window.defer(cx, move |window, cx| click(target.bounds.center(), button, window, cx));
    }
}

fn click(position: Point<Pixels>, button: MouseButton, window: &mut Window, cx: &mut App) {
    let pointer = window.mouse_position();
    // Shift was for the letter, not for the click.
    let modifiers = Modifiers::default();
    window.dispatch_event(PlatformInput::MouseDown(MouseDownEvent { button, position, modifiers, click_count: 1, first_mouse: false }), cx);
    window.dispatch_event(PlatformInput::MouseUp(MouseUpEvent { button, position, modifiers, click_count: 1 }), cx);
    // The pointer has not been there, so nothing is to stay lit under it.
    window.dispatch_event(PlatformInput::MouseMove(MouseMoveEvent { position: pointer, pressed_button: None, modifiers }), cx);
}

/// The letters, over everything else in the window. They follow what they are on.
pub fn layer(window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    if !showing(cx) {
        return None;
    }
    let mut open = cx.global_mut::<Hints>().0.take()?;
    if open.window != window.window_handle() {
        cx.global_mut::<Hints>().0 = Some(open);
        return None;
    }
    let room = window.viewport_size();
    if ui::narrow() || room != open.room {
        return None;
    }
    let c = colors(cx);
    let live = window.click_targets();
    let (mut taken, mut tags, mut moved) = (Vec::new(), Vec::new(), false);
    for mark in &mut open.marks {
        let Some(now) = found(&mark.target, &live) else { continue };
        moved |= now.bounds != mark.target.bounds;
        mark.target = now;
        let Some(rest) = mark.letters.strip_prefix(open.typed.as_str()) else { continue };
        let at = place(now.bounds, size(px(8. + 7. * mark.letters.len() as f32), px(16.)), room, &taken);
        taken.push(at);
        tags.push(tag(&open.typed, rest, at, &c));
    }
    // Without a letter in sight nobody would know why the keys do nothing.
    if tags.is_empty() {
        return None;
    }
    if moved {
        // These places are the last frame's, so the last of a movement is seen one frame later.
        window.request_animation_frame();
    }
    cx.global_mut::<Hints>().0 = Some(open);
    // It takes up no room for the pointer, or everything would be covered by it.
    let leave = canvas(
        |_, _, _| {},
        |_, _, window, _| {
            window.on_mouse_event(|_: &MouseDownEvent, phase, window, cx| {
                if phase == DispatchPhase::Capture {
                    close(window, cx);
                }
            });
            window.on_mouse_event(|_: &ScrollEvent, phase, window, cx| {
                if phase == DispatchPhase::Capture {
                    close(window, cx);
                }
            });
        },
    );
    let whole = div().relative().w(room.width).h(room.height).child(leave.absolute().size_0()).children(tags);
    Some(deferred(anchored().position(point(gpui_kit::px(0.), gpui_kit::px(0.))).child(whole)).with_priority(10_000).into_any_element())
}

/// The page's ink and paper the other way round, which can be read on both and on every theme.
fn tag(typed: &str, rest: &str, at: Bounds<Pixels>, c: &Colors) -> AnyElement {
    row()
        .absolute()
        .left(at.left())
        .top(at.top())
        .w(at.size.width)
        .h(at.size.height)
        .justify_center()
        .rounded(px(4.))
        .border_1()
        .border_color(c.background.opacity(0.4))
        .bg(c.foreground)
        .shadow(ui::shadow_float(c))
        .text_color(c.background)
        .font_family(MONO)
        .font_weight(FontWeight::SEMIBOLD)
        .text_size(px(11.))
        .line_height(px(14.))
        .when(!typed.is_empty(), |d| d.child(div().opacity(0.45).child(typed.to_uppercase())))
        .child(rest.to_uppercase())
        .into_any_element()
}

/// As many labels as asked for, the shortest first. None is the start of another, so the last letter of one
/// is all it takes.
fn labels(count: usize) -> Vec<String> {
    let all: Vec<char> = LETTERS.chars().collect();
    let used = (HOME..=all.len()).find(|n| n * n >= count).unwrap_or(all.len());
    let letters = &all[..used];
    // Each letter that stands alone is one that no pair may start with.
    let alone = if count <= used { count } else { (used * used).saturating_sub(count) / (used - 1) };
    let pairs = letters[alone..].iter().flat_map(|a| letters.iter().map(move |b| format!("{a}{b}")));
    letters[..alone].iter().map(|a| a.to_string()).chain(pairs).take(count).collect()
}

/// Top to bottom and along each line, with one for each place: two things with the same middle are
/// pressed together anyway, and the smaller of them says better what it is.
fn ordered(targets: Vec<ClickTarget>) -> Vec<ClickTarget> {
    let middle = |t: &ClickTarget| {
        let at = t.bounds.center();
        (f32::from(at.x) as i32, f32::from(at.y) as i32)
    };
    let area = |t: &ClickTarget| f32::from(t.bounds.size.width) * f32::from(t.bounds.size.height);
    let mut kept: Vec<ClickTarget> = Vec::new();
    for target in targets {
        match kept.iter_mut().find(|k| middle(k) == middle(&target)) {
            Some(other) if area(&target) < area(other) => *other = target,
            Some(_) => {}
            None => kept.push(target),
        }
    }
    kept.sort_by_key(|t| (middle(t).1 / 12, f32::from(t.bounds.left()) as i32));
    kept
}

/// The same thing in this frame. Where several go by one name it is the nearest.
fn found(was: &ClickTarget, live: &[ClickTarget]) -> Option<ClickTarget> {
    let from = was.bounds.center();
    let way = |t: &ClickTarget| {
        let at = t.bounds.center();
        f32::from(at.x - from.x).hypot(f32::from(at.y - from.y))
    };
    live.iter().filter(|t| t.element == was.element).min_by(|a, b| way(a).total_cmp(&way(b))).copied()
}

/// Where a label goes: at the start of its line, or in the corner of something tall. It is inside the window,
/// and beside the ones that are there already as far as there is room.
fn place(target: Bounds<Pixels>, label: Size<Pixels>, room: Size<Pixels>, taken: &[Bounds<Pixels>]) -> Bounds<Pixels> {
    let edge = gpui_kit::px(2.);
    let top = if target.size.height < label.height * 3. { target.center().y - label.height / 2. } else { target.top() + edge * 2. };
    let at = |step: usize| {
        let left = target.left() + (label.width + edge) * step as f32;
        let corner = point(left.min(room.width - label.width - edge).max(edge), top.min(room.height - label.height - edge).max(edge));
        Bounds::new(corner, label)
    };
    (0..5).map(at).find(|own| !taken.iter().any(|t| t.intersects(own))).unwrap_or_else(|| at(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use gpui_kit::{component::input::{Input, InputState}, px};
    use std::{
        cell::{Cell, RefCell},
        rc::Rc,
    };

    fn target(element: u64, x: f32, y: f32, w: f32, h: f32) -> ClickTarget {
        ClickTarget { element, bounds: Bounds::new(point(px(x), px(y)), size(px(w), px(h))) }
    }

    #[test]
    fn labels_are_short_and_none_is_the_start_of_another() {
        for count in [0, 1, 9, 10, 40, 81, 82, 300, 676] {
            let all = labels(count);
            assert_eq!(all.len(), count);
            for (n, a) in all.iter().enumerate() {
                assert!(all.iter().enumerate().all(|(m, b)| n == m || !b.starts_with(a.as_str())), "{a} of {count}");
            }
        }
        assert_eq!(labels(3), ["f", "j", "d"]);
        // One more than the home row has costs one letter and no more.
        assert_eq!(labels(10).iter().filter(|l| l.len() == 1).count(), 8);
        assert!(labels(81).iter().all(|l| l.chars().all(|c| LETTERS[..HOME].contains(c))));
        assert_eq!(labels(5_000).len(), 676);
    }

    #[test]
    fn they_go_down_the_window_and_along_each_line() {
        let row = target(1, 0., 40., 200., 30.);
        let key = target(2, 170., 44., 22., 22.);
        let head = target(3, 90., 0., 40., 30.);
        // The same middle as the row, and smaller.
        let name = target(4, 50., 45., 100., 20.);
        let order: Vec<u64> = ordered(vec![key, row, name, head]).iter().map(|t| t.element).collect();
        assert_eq!(order, [3, 4, 2]);
    }

    #[test]
    fn a_label_stays_in_the_window_and_off_the_others() {
        let (label, room) = (size(px(15.), px(16.)), size(px(300.), px(200.)));
        let first = place(target(1, 0., 40., 200., 30.).bounds, label, room, &[]);
        assert_eq!(first.origin, point(px(2.), px(47.)));
        let second = place(target(2, 0., 40., 24., 30.).bounds, label, room, &[first]);
        assert!(!second.intersects(&first) && second.top() == first.top());
        let last = place(target(3, 295., 195., 5., 5.).bounds, label, room, &[]);
        assert!(last.right() <= room.width && last.bottom() <= room.height);
    }

    #[test]
    fn a_target_is_known_again_where_it_has_gone_to() {
        let was = target(7, 0., 100., 50., 20.);
        assert_eq!(found(&was, &[target(8, 0., 100., 50., 20.), target(7, 0., 60., 50., 20.)]).map(|t| t.bounds.top()), Some(px(60.)));
        assert_eq!(found(&was, &[target(8, 0., 100., 50., 20.)]), None);
    }

    type Said = Rc<RefCell<Vec<&'static str>>>;

    /// Drawn from cache, as the sidebar is.
    struct Side(Said, Rc<Cell<usize>>);
    impl Render for Side {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            self.1.set(self.1.get() + 1);
            let line = |name: &'static str, said: Said| {
                let menu = said.clone();
                div().id(name).h(px(40.)).w_full().on_click(move |_, _, _| said.borrow_mut().push(name)).on_mouse_down(MouseButton::Right, move |_, _, _| menu.borrow_mut().push("menu"))
            };
            div().size_full().child(line("one", self.0.clone())).child(line("two", self.0.clone()))
        }
    }

    struct Page {
        side: Entity<Side>,
        said: Said,
        field: Entity<InputState>,
        focus: FocusHandle,
        heard: Rc<Cell<usize>>,
    }
    impl Render for Page {
        fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let (open, under, heard) = (self.said.clone(), self.said.clone(), self.heard.clone());
            let at = |y: f32| div().absolute().left_0().top(px(y)).w(px(200.)).h(px(40.));
            div()
                .size_full()
                .relative()
                .track_focus(&self.focus)
                .on_key_down(move |_, _, _| heard.set(heard.get() + 1))
                .child(at(0.).h(px(80.)).child(self.side.clone().cached(StyleRefinement::default().size_full())))
                .child(at(140.).id("open").on_click(move |_, _, _| open.borrow_mut().push("open")))
                .child(at(200.).id("under").on_click(move |_, _, _| under.borrow_mut().push("under")))
                .child(at(200.).occlude())
                .child(at(300.).child(Input::new(&self.field)))
                .children(layer(window, cx))
        }
    }

    #[gpui_kit::test]
    fn typing_the_letters_clicks_what_they_are_on(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::init(cx);
            crate::theme::apply(None, cx);
            init(cx);
        });
        let (said, renders, heard) = (Said::default(), Rc::new(Cell::new(0)), Rc::new(Cell::new(0)));
        let (page, cx) = {
            let (said, renders, heard) = (said.clone(), renders.clone(), heard.clone());
            cx.add_window_view(move |window, cx| Page {
                side: cx.new(|_| Side(said.clone(), renders)),
                said,
                field: cx.new(|cx| InputState::new(window, cx)),
                focus: cx.focus_handle(),
                heard,
            })
        };
        let field = page.read_with(cx, |p, _| p.field.clone());
        cx.update(|window, cx| page.read(cx).focus.clone().focus(window, cx));
        cx.run_until_parked();

        // What is drawn from cache is still there, and what lies under something is not.
        let before = renders.get();
        page.update(cx, |_, cx| cx.notify());
        cx.run_until_parked();
        assert_eq!(renders.get(), before);
        let tops: Vec<Pixels> = cx.update(|window, _| ordered(window.click_targets()).iter().map(|t| t.bounds.top()).collect());
        assert_eq!(tops[..3], [px(0.), px(40.), px(140.)]);
        assert!(!tops.contains(&px(200.)));

        let pressed = |cx: &mut gpui_kit::VisualTestContext, keys: &str| {
            cx.update(toggle);
            cx.run_until_parked();
            assert!(cx.update(|_, cx| showing(cx)));
            cx.simulate_keystrokes(keys);
            assert!(!cx.update(|_, cx| showing(cx)));
            std::mem::take(&mut *said.borrow_mut())
        };
        assert_eq!(pressed(cx, "j"), ["two"]);
        assert_eq!(pressed(cx, "d"), ["open"]);
        assert_eq!(pressed(cx, "shift-f"), ["menu"]);
        // A letter that is on nothing changes nothing.
        assert_eq!(pressed(cx, "z f"), ["one"]);
        assert!(pressed(cx, "escape").is_empty());
        assert!(pressed(cx, "ctrl-j").is_empty());
        assert_eq!(heard.get(), 0);

        // A press anywhere puts them away.
        cx.update(toggle);
        cx.simulate_click(point(px(600.), px(600.)), Modifiers::default());
        assert!(!cx.update(|_, cx| showing(cx)));

        // The box to write in is the last of them.
        cx.update(toggle);
        cx.run_until_parked();
        let last = cx.update(|_, cx| cx.global::<Hints>().0.as_ref().unwrap().marks.last().unwrap().letters.clone());
        cx.simulate_keystrokes(&last);
        assert!(cx.update(|window, cx| field.focus_handle(cx).is_focused(window)));
        assert_eq!(field.read_with(cx, |f, _| f.value().to_string()), "");
    }
}
