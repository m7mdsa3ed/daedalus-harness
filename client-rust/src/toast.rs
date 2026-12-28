//! Short news at the top of the window. Each one starts as its own mark, opens into a line, and
//! folds back into the mark when it has been read. One with a lot to say shows its beginning, and
//! opens into a box that scrolls when it is asked for the rest. Several lie behind the newest with
//! only their lower edges showing, and are dealt out under it when the pointer or a finger comes. On a
//! phone they lie over the keys of the header, as wide as the page, and a finger pushes them away.

use crate::{
    chips::press,
    i,
    motion::{self, Feel, GLIDE, MORPH},
    store::Tone,
    theme::{MONO, colors, mix, px},
    ui::{self, Dim, Glyph, Look, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use std::{cell::RefCell, collections::HashMap, rc::Rc};

pub type Act = Rc<dyn Fn(&mut Window, &mut App)>;

/// Something that can be done about a note, on a key of its own.
pub struct Answer {
    pub label: SharedString,
    pub look: Look,
    pub act: Act,
}

/// All that a note can be asked to say.
pub struct Notice {
    pub tone: Tone,
    /// Its mark, where the one of its tone does not say enough.
    pub glyph: Option<Glyph>,
    pub title: SharedString,
    pub detail: SharedString,
    /// What pressing it does.
    pub act: Option<Act>,
    pub answers: Vec<Answer>,
    /// What it is about, to be taken back by (`Toasts::withdraw`). Two that say the same about two things are two.
    pub tag: Option<SharedString>,
    /// The least it stays, in milliseconds, however few its words are.
    pub stays: u64,
}

struct Note {
    id: u64,
    tone: Tone,
    glyph: Option<Glyph>,
    title: SharedString,
    /// What it says under its title, as it was written.
    detail: SharedString,
    /// The beginning of that on one line, for while it is closed.
    gist: SharedString,
    /// All of it, for the clipboard.
    whole: SharedString,
    /// How many lines it was written in.
    lines: usize,
    act: Option<Act>,
    /// What pressing it does, on a key of its own. Without one the whole note is the key.
    verb: Option<SharedString>,
    /// Keys beside that, while the note itself is one too.
    answers: Vec<Answer>,
    tag: Option<SharedString>,
    /// How many times it has been said.
    times: usize,
    /// How much longer it stays, in milliseconds.
    left: u64,
    /// It stays until it is answered or put away.
    kept: bool,
    /// It says what just happened to the page, so it is not counted when it happens again.
    passing: bool,
    open: bool,
    copied: bool,
    leaving: bool,
    /// Which way a finger sent it off, and how far.
    flung: Option<(f32, f32)>,
}

/// A finger that takes one of them along.
#[derive(Clone, Copy, Debug)]
struct Swipe {
    id: u64,
    gone: (f32, f32),
    /// Sideways or up, once it has gone far enough to tell.
    across: Option<bool>,
    /// It was let go of. What is still to come is only the speed it had, and is not for the page under it.
    spent: bool,
}

impl Swipe {
    const LOCK: f32 = 6.;
    const ASIDE: f32 = 72.;
    const UP: f32 = 24.;
    const DOWN: f32 = 16.;

    fn new(id: u64) -> Self {
        Self { id, gone: (0., 0.), across: None, spent: false }
    }

    fn go(&mut self, x: f32, y: f32) {
        self.gone = (self.gone.0 + x, self.gone.1 + y);
        let (aside, along) = (self.gone.0.abs(), self.gone.1.abs());
        if self.across.is_none() && aside.max(along) >= Self::LOCK {
            self.across = Some(aside > along);
        }
    }

    /// Where the note is because of it. Down there is nowhere to go.
    fn at(&self) -> (f32, f32) {
        match self.across {
            Some(true) => (self.gone.0, 0.),
            Some(false) => (0., self.gone.1.min(0.)),
            None => (0., 0.),
        }
    }

    /// Pulled down, the ones behind it come out.
    fn deals(&self) -> bool {
        self.across == Some(false) && self.gone.1 >= Self::DOWN
    }

    /// Let go of here, whether the note goes.
    fn away(&self) -> bool {
        let (x, y) = self.at();
        x.abs() >= Self::ASIDE || y <= -Self::UP
    }
}

thread_local! {
    static HERE: std::cell::RefCell<Option<WeakEntity<Toasts>>> = const { std::cell::RefCell::new(None) };
}

/// Say something that can be answered, from anywhere in the app.
pub fn offer(tone: Tone, title: impl Into<SharedString>, detail: impl Into<SharedString>, verb: impl Into<SharedString>, act: impl Fn(&mut Window, &mut App) + 'static, cx: &mut App) {
    put(tone, title, detail, verb, act, false, cx);
}

/// The same, for something that waits until the reader has decided.
#[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
pub fn hold(tone: Tone, title: impl Into<SharedString>, detail: impl Into<SharedString>, verb: impl Into<SharedString>, act: impl Fn(&mut Window, &mut App) + 'static, cx: &mut App) {
    put(tone, title, detail, verb, act, true, cx);
}

/// One line about something the reader has just seen happen. It goes as soon as it is read, even
/// with an answer on it.
pub fn passing(title: impl Into<SharedString>, answer: Option<(SharedString, Act)>, cx: &mut App) {
    let Some(toasts) = HERE.with_borrow(|h| h.as_ref().and_then(WeakEntity::upgrade)) else { return };
    let title = title.into();
    toasts.update(cx, |t, cx| t.pass(title, answer, cx));
}

fn put(tone: Tone, title: impl Into<SharedString>, detail: impl Into<SharedString>, verb: impl Into<SharedString>, act: impl Fn(&mut Window, &mut App) + 'static, kept: bool, cx: &mut App) {
    let Some(toasts) = HERE.with_borrow(|h| h.as_ref().and_then(WeakEntity::upgrade)) else { return };
    let (title, detail, verb) = (title.into(), detail.into(), verb.into());
    toasts.update(cx, |t, cx| {
        t.say(tone, title, detail, Some(Rc::new(act)), cx);
        if let Some(note) = t.notes.first_mut() {
            note.verb = Some(verb);
            note.kept = kept;
            // There is something to decide, not only something to read.
            note.left = note.left.max(7_000);
        }
    });
}

pub struct Toasts {
    notes: Vec<Note>,
    next: u64,
    /// The pointer is on them, or a finger was last. They are dealt out, and none of them goes.
    near: bool,
    /// The Tab key has come to one of them, which does the same. They never take the keyboard by themselves.
    keyed: bool,
    /// Who had the keyboard before that, and has it again after.
    back: Option<WeakFocusHandle>,
    swipe: Option<Swipe>,
    /// Where each was last drawn, for a finger that lands on it.
    seats: Rc<RefCell<HashMap<u64, Bounds<Pixels>>>>,
}

/// What the keyboard is in while it is on one of them.
const CONTEXT: &str = "Toasts";

/// As tall as a note of one line.
const MARK: f32 = 48.;
/// Where the words start, after the mark.
const INDENT: f32 = 52.;
/// Over and under the words.
const PAD: f32 = 14.;
const TITLE: f32 = 20.;
const LINE: f32 = 18.;
/// How often the time they have left is looked at.
const BEAT: u64 = 250;
/// The most of one that is ever drawn. Copying takes the rest.
const MOST: usize = 12_000;
const HEAD: usize = 100;
/// Between two that are dealt out.
const GAP: f32 = 8.;
/// How much of one shows under the one it lies behind.
const PEEK: f32 = 10.;
/// How many show behind the newest.
const BEHIND: usize = 2;

/// Where the first of them is. A phone's header is keys and no words, so there they lie over it, below the bar
/// of the phone itself.
fn begins(window: &Window) -> Pixels {
    let bar = gpui_kit::px(crate::platform::covered(window).0);
    bar + if ui::narrow() { px(4.) } else { crate::theme::header_h() + px(10.) }
}

/// The outline of a note: how wide, how tall, how round.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Shape {
    wide: f32,
    tall: f32,
    round: f32,
}

/// Where a note is, in what shape, and whether it is seen at all.
fn seat(depth: usize, dealt: bool, below: f32, own: Shape, front: Shape) -> (f32, Shape, bool) {
    if dealt {
        return (below, own, true);
    }
    let step = depth.min(BEHIND) as f32;
    (PEEK * step, Shape { wide: front.wide * (1. - 0.07 * step), ..front }, depth <= BEHIND)
}

/// A title too long for one is said in full under its own beginning.
fn split(title: &str, detail: &str) -> (String, String) {
    let (title, detail) = (title.trim(), detail.trim().replace("\r\n", "\n"));
    let first = title.lines().next().unwrap_or_default().trim_end();
    if first.chars().count() > HEAD {
        let cut: String = first.chars().take(HEAD - 10).collect();
        let cut = cut.rsplit_once(' ').map_or(cut.as_str(), |(head, _)| head);
        let rest = if detail.is_empty() { title.to_string() } else { format!("{title}\n\n{detail}") };
        return (format!("{cut}\u{2026}"), rest);
    }
    let rest = title[first.len()..].trim();
    let detail = match (rest.is_empty(), detail.is_empty()) {
        (true, _) => detail,
        (_, true) => rest.to_string(),
        _ => format!("{rest}\n\n{detail}"),
    };
    (first.to_string(), detail)
}

/// As much of it as is drawn, and a word about what is not.
fn within(text: &str) -> String {
    match text.char_indices().nth(MOST) {
        Some((at, _)) => format!("{}\u{2026}\n\n{} more characters. Copy takes all of it.", &text[..at], text[at..].chars().count()),
        None => text.to_string(),
    }
}

/// How long it takes to read: something that went wrong, or waits, takes longer.
fn stay(tone: Tone, words: usize) -> u64 {
    let least = if matches!(tone, Tone::Error | Tone::Warning) { 9_000 } else { 4_200 };
    (least + 180 * words.saturating_sub(8) as u64).min(16_000)
}

/// How many lines these words take in this width, and how wide the widest is.
fn measure(text: &SharedString, size: f32, style: &TextStyle, wrap: Option<f32>, window: &Window) -> (usize, f32) {
    let lines = window.text_system().shape_text(text.clone(), px(size), &[style.to_run(text.len())], wrap.map(px), None).unwrap_or_default();
    let wide = lines.iter().map(|l| f32::from(l.width())).fold(0., f32::max);
    (lines.iter().map(|l| l.wrap_boundaries().len() + 1).sum::<usize>().max(1), (wide / crate::theme::scale()).ceil())
}

impl Toasts {
    pub fn new() -> Self {
        Self { notes: Vec::new(), next: 0, near: false, keyed: false, back: None, swipe: None, seats: Default::default() }
    }

    pub fn say(&mut self, tone: Tone, title: impl Into<SharedString>, detail: impl Into<SharedString>, act: Option<Act>, cx: &mut Context<Self>) {
        self.post(Notice { tone, glyph: None, title: title.into(), detail: detail.into(), act, answers: Vec::new(), tag: None, stays: 0 }, cx);
    }

    pub fn post(&mut self, notice: Notice, cx: &mut Context<Self>) {
        let Notice { tone, glyph, title, detail, act, answers, tag, stays } = notice;
        let (title, detail) = split(&title, &detail);
        let whole: SharedString = if detail.is_empty() { title.clone() } else { format!("{title}\n{detail}") }.into();
        let gist = detail.split_whitespace().take(120).collect::<Vec<_>>().join(" ").chars().take(500).collect::<String>();
        let left = stay(tone, title.split_whitespace().count() + gist.split_whitespace().count().min(60)).max(stays);
        // The same thing said twice is said once, and counted.
        if let Some(at) = self.notes.iter().position(|n| !n.leaving && n.whole == whole && n.tag == tag) {
            let mut note = self.notes.remove(at);
            // One that is still waiting has not been said again: it is the same question.
            note.times += usize::from(!note.kept && !note.passing);
            (note.tone, note.glyph, note.act, note.verb, note.answers, note.left) = (tone, glyph, act, None, answers, left);
            self.notes.insert(0, note);
            return cx.notify();
        }
        self.next += 1;
        let id = self.next;
        let lines = detail.lines().count();
        let detail = within(&detail).into();
        self.notes.insert(0, Note { id, tone, glyph, title: title.into(), detail, gist: gist.into(), whole, lines, act, verb: None, answers, tag, times: 1, left, kept: false, passing: false, open: false, copied: false, leaving: false, flung: None });
        // While they are being read they all stay.
        let most = if self.near || self.keyed { usize::MAX } else if ui::narrow() { 3 } else { 4 };
        for old in self.notes.iter_mut().filter(|n| !n.leaving).skip(most).filter(|n| !n.open && !n.kept) {
            old.leaving = true;
        }
        cx.spawn(async move |this, cx| {
            loop {
                crate::platform::sleep(BEAT, cx).await;
                if !this.update(cx, |this, cx| this.wait(id, cx)).unwrap_or(false) {
                    return;
                }
            }
        })
        .detach();
        cx.notify();
    }

    fn pass(&mut self, title: SharedString, answer: Option<(SharedString, Act)>, cx: &mut Context<Self>) {
        let (verb, act) = answer.unzip();
        self.say(Tone::Info, title, "", act, cx);
        if let Some(note) = self.notes.first_mut() {
            (note.verb, note.passing) = (verb, true);
        }
    }

    /// A beat of a note's time has gone by. Whether there is another to wait for.
    fn wait(&mut self, id: u64, cx: &mut Context<Self>) -> bool {
        // A finger leaves no pointer behind that could be said to rest on one.
        let held = self.near && !ui::narrow() || self.keyed;
        let Some(note) = self.notes.iter_mut().find(|n| n.id == id && !n.leaving && !n.kept) else { return false };
        if held || note.open {
            // Let go of, it does not vanish from under the eye.
            note.left = note.left.max(2_000);
            return true;
        }
        note.left = note.left.saturating_sub(BEAT);
        if note.left == 0 {
            self.leave(id, cx);
            return false;
        }
        true
    }

    fn leave(&mut self, id: u64, cx: &mut Context<Self>) {
        if let Some(note) = self.notes.iter_mut().find(|n| n.id == id) {
            note.leaving = true;
            cx.notify();
        }
    }

    /// What it was about is settled, here or on another device.
    pub fn withdraw(&mut self, tag: &str, cx: &mut Context<Self>) {
        for note in self.notes.iter_mut().filter(|n| n.tag.as_deref() == Some(tag)) {
            note.leaving = true;
        }
        cx.notify();
    }

    /// All of them put away by hand.
    fn clear(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        for note in &mut self.notes {
            note.leaving = true;
        }
        self.near = false;
        self.give_back(window, cx);
        cx.notify();
    }

    /// A finger on one of them takes it along, and sends it off when it is let go of far enough out. Whether it
    /// was for them and not for what lies under them.
    fn swiped(&mut self, e: &ScrollEvent, cx: &mut Context<Self>) -> bool {
        if e.source != ScrollSource::Touch {
            return false;
        }
        if e.touch_phase == TouchPhase::Started {
            // A finger whose end was never heard leaves no note halfway.
            if self.swipe.take().is_some() {
                cx.notify();
            }
            let seats = self.seats.borrow();
            self.swipe = self.notes.iter().filter(|n| !n.leaving).find(|n| seats.get(&n.id).is_some_and(|b| b.contains(&e.position))).map(|n| Swipe::new(n.id));
        }
        let Some(swipe) = &mut self.swipe else { return false };
        if swipe.spent {
            return true;
        }
        let (by, scale) = (crate::wheel::whole(e), crate::theme::scale());
        if matches!(e.touch_phase, TouchPhase::Started | TouchPhase::Moved) {
            swipe.go(f32::from(by.x) / scale, f32::from(by.y) / scale);
        }
        let (swipe, Some(across)) = (*swipe, swipe.across) else {
            if matches!(e.touch_phase, TouchPhase::Ended | TouchPhase::Cancelled) {
                self.swipe = None;
            }
            return false;
        };
        // One that is open is read by moving what is in it.
        if !across && self.notes.iter().any(|n| n.id == swipe.id && n.open) {
            self.swipe = None;
            return false;
        }
        if swipe.deals() {
            self.approach(true, cx);
        }
        match e.touch_phase {
            TouchPhase::Ended => {
                self.swipe = Some(Swipe { spent: true, ..swipe });
                if swipe.away() && let Some(note) = self.notes.iter_mut().find(|n| n.id == swipe.id) {
                    note.flung = Some(if across { (swipe.gone.0.signum() * 480., 0.) } else { (0., -80.) });
                    note.leaving = true;
                }
            }
            TouchPhase::Cancelled => self.swipe = None,
            _ => {}
        }
        cx.notify();
        true
    }

    /// The pointer came to them or left, or a finger touched them or something else.
    fn approach(&mut self, near: bool, cx: &mut Context<Self>) {
        if self.near == near {
            return;
        }
        self.near = near;
        if near {
            // A finger does not hold them, so what it dealt out has time to be read.
            for note in &mut self.notes {
                note.left = note.left.max(4_000);
            }
        }
        cx.notify();
    }

    /// The ground they lie on, which knows whether the pointer is over it. Asking each of them would
    /// lose it in the gaps, and when one goes from under it.
    fn ground(&self, wide: f32, tall: f32, room: f32, cx: &mut Context<Self>) -> Div {
        let (this, near) = (cx.entity().downgrade(), self.near);
        let ear = this.clone();
        let tell = move |near: bool, cx: &mut App| {
            let _ = this.update(cx, |this, cx| this.approach(near, cx));
        };
        div().absolute().top_0().left(px((room - wide) / 2.)).w(px(wide)).h(px(tall)).when(near, |d| d.occlude()).child(
            canvas(|_, _, _| {}, move |bounds, _, window, _| {
                // A finger points nowhere once it is lifted: there they fold when something else is pressed.
                let finger = ui::finger(window);
                if near && !finger && !bounds.contains(&window.mouse_position()) {
                    let tell = tell.clone();
                    window.on_next_frame(move |_, cx| tell(false, cx));
                }
                window.on_mouse_event(move |e: &ScrollEvent, phase, _, cx| {
                    if phase.capture() && ear.update(cx, |this, cx| this.swiped(e, cx)).unwrap_or(false) {
                        cx.stop_propagation();
                    }
                });
                let (moved, pressed, left) = (tell.clone(), tell.clone(), tell);
                window.on_mouse_event(move |e: &MouseMoveEvent, phase, _, cx| {
                    if phase.capture() && !finger {
                        moved(bounds.contains(&e.position), cx);
                    }
                });
                window.on_mouse_event(move |e: &MouseDownEvent, phase, _, cx| {
                    if phase.capture() {
                        pressed(bounds.contains(&e.position), cx);
                    }
                });
                window.on_mouse_event(move |_: &MouseExitEvent, phase, _, cx| {
                    if phase.capture() && !finger {
                        left(false, cx);
                    }
                });
            })
            .absolute()
            .inset_0(),
        )
    }

    /// One is open at a time: two would be the whole page.
    fn unfold(&mut self, id: u64, cx: &mut Context<Self>) {
        for note in &mut self.notes {
            note.open = note.id == id && !note.open;
        }
        cx.notify();
    }

    fn copy(&mut self, id: u64, cx: &mut Context<Self>) {
        let Some(note) = self.notes.iter_mut().find(|n| n.id == id) else { return };
        note.copied = true;
        cx.write_to_clipboard(ClipboardItem::new_string(note.whole.to_string()));
        cx.spawn(async move |this, cx| {
            crate::platform::sleep(1_600, cx).await;
            let _ = this.update(cx, |this, cx| {
                if let Some(note) = this.notes.iter_mut().find(|n| n.id == id) {
                    note.copied = false;
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    /// Put away by hand. The keyboard does not stay on something that is going.
    fn dismiss(&mut self, id: u64, window: &mut Window, cx: &mut Context<Self>) {
        self.leave(id, cx);
        self.give_back(window, cx);
    }

    fn give_back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.keyed {
            return;
        }
        self.keyed = false;
        match self.back.take().and_then(|back| back.upgrade()).filter(|back| back.is_rendered(window)) {
            Some(back) => window.focus(&back, cx),
            None => window.blur(cx),
        }
    }

    fn act(&mut self, id: u64, act: &Act, window: &mut Window, cx: &mut Context<Self>) {
        self.dismiss(id, window, cx);
        // The others do not lie open over the page this leads to.
        if ui::narrow() {
            self.near = false;
        }
        let act = act.clone();
        window.defer(cx, move |window, cx| act(window, cx));
    }
}

impl Render for Toasts {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        HERE.with_borrow_mut(|h| *h = Some(cx.entity().downgrade()));
        // Every move of the keyboard draws the window again, so this is known as soon as it is so.
        let inside = window.context_stack().iter().any(|c| c.contains(CONTEXT));
        self.keyed = inside && window.last_input_was_keyboard();
        if !inside {
            self.back = window.focused(cx).map(|f| f.downgrade());
        }
        let view = window.viewport_size();
        let room = f32::from(view.width) / crate::theme::scale() - 24.;
        // Opened, it leaves the page at least half of the window.
        let reach = (f32::from(view.height) / crate::theme::scale() * 0.5).clamp(120., 380.);
        let mut top = 0.;
        let mut nth = 0;
        let mut gone = Vec::new();
        let mut prose = window.text_style();
        prose.font_family = crate::theme::FONT.into();
        prose.font_fallbacks = crate::theme::face().fallbacks;
        let mut strong = prose.clone();
        strong.font_weight = FontWeight::MEDIUM;
        let mut mono = prose.clone();
        mono.font_family = MONO.into();
        // One opened by hand is being read, wherever the pointer has gone.
        let dealt = self.near || self.keyed || self.notes.iter().any(|n| n.open && !n.leaving);
        // On a phone each is as wide as the page, so that none leaves half of a key showing beside it.
        let narrow = ui::narrow();
        let (press, tap) = if narrow { (Dim::Md, 32.) } else { (Dim::Xs, 24.) };
        let (swipe, seats) = (self.swipe, self.seats.clone());
        let mut front: Option<Shape> = None;
        let mut widest = 0f32;
        let mut notes: Vec<AnyElement> = self
            .notes
            .iter()
            .map(|n| {
                let to = if n.leaving { 0. } else { 1. };
                let id = n.id;
                let open = motion::arrive(("toast-open", id), 0., to, if n.leaving { Feel(0.26, 1.) } else { MORPH }, window, cx).max(0.);
                if n.leaving && open < 0.02 {
                    gone.push(id);
                }
                let (glyph, tone) = match n.tone {
                    Tone::Info => (i!("info"), c.tint),
                    Tone::Success => (i!("circle-check"), c.success),
                    Tone::Warning => (i!("triangle-alert"), c.warning),
                    Tone::Error => (i!("circle-alert"), c.destructive),
                };
                let glyph = n.glyph.unwrap_or(glyph);
                let bare = n.detail.is_empty();
                let whole = n.act.clone().filter(|_| n.verb.is_none());
                let answers: Vec<(SharedString, Look, Act)> = match n.verb.clone().zip(n.act.clone()) {
                    Some((verb, act)) => vec![(verb, Look::Primary, act)],
                    None => n.answers.iter().map(|a| (a.label.clone(), a.look, a.act.clone())).collect(),
                };
                let offers = !answers.is_empty();

                // What stands at the end of the first line.
                let copies = !bare && (n.open || n.lines > 3 || n.gist.chars().count() > 160 || matches!(n.tone, Tone::Error));
                let count = (n.times > 1).then(|| format!("{}\u{d7}", n.times));
                let aside = 44. + if copies { 26. } else { 0. } + count.as_ref().map_or(0., |t| t.chars().count() as f32 * 8. + 20.);
                let (_, words) = measure(&n.title, 13.5, &strong, None, window);
                let pressed: f32 = answers.iter().map(|(label, ..)| measure(label, 12., &strong, None, window).1 + 34.).sum();
                let most = if narrow { room } else { room.min(420.) };
                // With nothing under it and room to spare, the answer stands on the same line.
                let single = bare && INDENT + words + pressed + aside <= most;

                // Behind the newest they say less.
                let shown = if nth == 0 { 3 } else { 1 };
                let depth = nth;
                if !n.leaving {
                    nth += 1;
                }
                let natural = if n.detail.len() > 600 { f32::MAX } else { measure(&n.detail, 12.5, &prose, None, window).1 };
                let wide = if narrow {
                    room
                } else if single {
                    INDENT + words + pressed + aside
                } else if n.open {
                    room.min(560.)
                } else {
                    (INDENT + words + aside).max(natural + INDENT + 16.).max(300.).min(most)
                };
                let titled = if single { 1 } else { measure(&n.title, 13.5, &strong, Some(wide - INDENT - aside), window).0.min(3) };
                let within = wide - INDENT - 14.;
                let natural = if bare { 0 } else if n.detail.len() > 600 { usize::MAX } else { measure(&n.detail, 12.5, &prose, Some(within), window).0 };
                let more = natural > shown;
                // Written by a machine, in lines that mean something.
                let log = n.lines > 3 || n.detail.starts_with(['{', '[', '<']);
                let (size, face) = if log { (12., &mono) } else { (12.5, &prose) };
                let well = if n.open { (measure(&n.detail, size, face, Some(wide - 42.), window).0 as f32 * LINE + 22.).min(reach) } else { 0. };
                let body = if bare { 0. } else if n.open { 8. + well } else { 2. + LINE * natural.min(shown) as f32 };
                let foot = if n.open || more || (offers && !single) { tap + 8. } else { 0. };
                let tall = if single { MARK } else { PAD + TITLE * titled as f32 + body + foot + if foot > 0. { PAD - 2. } else { PAD } };

                let full = Shape { wide, tall, round: if single { MARK / 2. } else { 20. } };
                let (at, shape, seen) = seat(depth, dealt, top, full, front.unwrap_or(full));
                if !n.leaving {
                    front.get_or_insert(full);
                    widest = widest.max(wide);
                    top += tall + GAP;
                }
                // Behind another it is only an edge: nothing to read, nothing to press.
                let behind = depth > 0 && !dealt;
                let at = motion::follow(("toast-at", id), at, GLIDE, window, cx);
                let wider = motion::follow(("toast-wide", id), shape.wide, GLIDE, window, cx);
                let taller = motion::follow(("toast-tall", id), shape.tall, GLIDE, window, cx);
                let round = motion::follow(("toast-round", id), shape.round, GLIDE, window, cx);
                let seen = motion::follow(("toast-seen", id), f32::from(u8::from(seen)), GLIDE, window, cx).clamp(0., 1.);
                let said = motion::follow(("toast-said", id), f32::from(u8::from(!behind)), GLIDE, window, cx).clamp(0., 1.);
                let ink = ((open - 0.45) / 0.55).clamp(0., 1.) * said;
                let width = MARK + (wider - MARK) * open;
                let held = swipe.filter(|s| s.id == id && !s.spent).map(|s| s.at());
                let (feel, (aside_to, up_to)) = (if held.is_some() { motion::AT_ONCE } else { GLIDE }, held.or(n.flung).unwrap_or_default());
                let gone_aside = motion::follow(("toast-aside", id), aside_to, feel, window, cx);
                let gone_up = motion::follow(("toast-up", id), up_to, feel, window, cx);
                let seen = seen * (1. - 0.6 * (gone_aside.abs() / room.max(1.)).min(1.));
                let ground = if matches!(n.tone, Tone::Error | Tone::Warning) { mix(c.popover, 96., tone) } else { c.popover };
                let over = mix(ground, 96., c.foreground);

                                let answers: Vec<ui::Button> = answers
                    .into_iter()
                    .enumerate()
                    .map(|(k, (label, look, act))| ui::button(SharedString::from(format!("toast-act-{id}-{k}")), label).look(look).dim(press).rounded_full().on_click(cx.listener(move |this, _, window, cx| this.act(id, &act, window, cx))))
                    .collect();
                let (beside, below) = if single { (answers, Vec::new()) } else { (Vec::new(), answers) };
                let seat = seats.clone();
                let says = match (n.open, n.lines) {
                    (true, _) => "Show less".into(),
                    (_, 0..=3) => "Show more".into(),
                    (_, lines) => format!("Show all {lines} lines"),
                };
                let counted = count.map(|t| row().h(px(20.)).px(px(6.)).rounded(px(7.)).bg(tone.opacity(0.12)).text_color(tone).text_size(px(11.5)).font_weight(FontWeight::MEDIUM).child(motion::rolling(("toast-times", id), &t, 20., window, cx)));

                row()
                    .absolute()
                    .top(px(at + gone_up - 26. * (1. - open.min(1.))))
                    .left(px((room - width) / 2. + gone_aside))
                    .child(
                        div()
                            .id(("toast", id))
                            .role(if matches!(n.tone, Tone::Error | Tone::Warning) { Role::Alert } else { Role::Status })
                            .aria_label(if bare { n.title.clone() } else { format!("{}. {}", n.title, n.gist).into() })
                            .relative()
                            .w(px(width))
                            .h(px(MARK + (taller - MARK) * open.min(1.)))
                            .overflow_hidden()
                            .occlude()
                            .rounded(px(MARK / 2. - (MARK / 2. - round) * open.min(1.)))
                            .border_1()
                            .border_color(c.rim)
                            .bg(ground)
                            .shadow(ui::shadow_float(&c))
                            .opacity((open * 2.5).min(1.) * seen)
                            .when_some(whole.filter(|_| !behind), |d, act| press::stop(d, &c).cursor_pointer().hover(move |s| s.bg(over)).on_click(cx.listener(move |this, _, window, cx| this.act(id, &act, window, cx))))
                            .child(canvas(move |bounds, _, _| { seat.borrow_mut().insert(id, bounds); }, |_, _, _, _| {}).absolute().inset_0())
                            .child(row().absolute().left(px(7.)).top(px(7.)).size(px(32.)).opacity(said).justify_center().rounded_full().bg(tone.opacity(0.14)).child(icon(glyph, 17., tone)))
                            .when(!behind || said > 0.01, |d| {
                                d.child(
                                    col()
                                        .absolute()
                                        .left_0()
                                        .top(px(PAD - 1.))
                                        .w(px(wide - 2.))
                                        .opacity(ink)
                                        .child(div().ml(px(INDENT - 1.)).w(px(wide - INDENT - aside + 2.)).h(px(TITLE * titled as f32)).overflow_hidden().text_size(px(13.5)).line_height(px(TITLE)).font_weight(FontWeight::MEDIUM).map(|d| if titled == 1 { d.truncate() } else { d.line_clamp(3).text_ellipsis() }).child(n.title.clone()))
                                        .when(!bare && !n.open, |d| {
                                            let text = if more { n.gist.clone() } else { n.detail.clone() };
                                            d.child(div().mt(px(2.)).ml(px(INDENT - 1.)).w(px(within + 1.)).h(px(body - 2.)).overflow_hidden().text_size(px(12.5)).line_height(px(LINE)).text_color(c.muted_fg).when(more, |d| if shown == 1 { d.truncate() } else { d.line_clamp(shown).text_ellipsis() }).child(text))
                                        })
                                        .when(n.open, |d| {
                                            let text = div().w_full().px(px(10.)).py(px(10.)).text_size(px(size)).line_height(px(LINE)).text_color(mix(c.foreground, 84., ground)).when(log, |d| d.font_family(MONO)).child(n.detail.clone());
                                            d.child(div().mt(px(8.)).mx(px(9.)).h(px(well)).overflow_hidden().rounded(px(10.)).border_1().border_color(c.border).bg(c.well).child(ui::scroller(("toast-body", id), text).tall(well - 2.).wraps(true)))
                                        })
                                        .when(foot > 0., |d| {
                                            d.child(
                                                row().mt(px(8.)).ml(px(INDENT - 1.)).h(px(tap)).gap(px(4.)).children(below).when(more || n.open, |d| {
                                                    let (glyph, pull) = (if n.open { i!("chevron-up") } else { i!("chevron-down") }, if offers { 0. } else { -8. });
                                                    d.child(ui::button(("toast-more", id), says).look(Look::Ghost).dim(press).trailing(glyph).ml(px(pull)).on_click(cx.listener(move |this, _, _, cx| this.unfold(id, cx))))
                                                }),
                                            )
                                        }),
                                )
                                .child(
                                    row()
                                        .absolute()
                                        .right(px(7.))
                                        // Centred on the first line, whatever stands in it.
                                        .top_0()
                                        .h(px(MARK - 2.))
                                        .gap(px(2.))
                                        .opacity(ink)
                                        .children(counted.map(|d| d.mr(px(4.))))
                                        .children(beside.into_iter().map(|b| b.mr(px(2.))))
                                        .when(copies, |d| {
                                            let (glyph, tip) = if n.copied { (i!("check"), "Copied") } else { (i!("copy"), "Copy") };
                                            d.child(key(("toast-copy", id), glyph, tip).dim(Dim::Xs).when(n.copied, |k| k.tint(c.success)).on_click(cx.listener(move |this, _, _, cx| this.copy(id, cx))))
                                        })
                                        .child(key(("toast-close", id), i!("x"), "Dismiss").dim(Dim::Xs).on_click(cx.listener(move |this, _, window, cx| this.dismiss(id, window, cx)))),
                                )
                            }),
                    )
                    .into_any_element()
            })
            .collect();
        if !gone.is_empty() {
            self.notes.retain(|n| !gone.contains(&n.id));
            self.seats.borrow_mut().retain(|id, _| !gone.contains(id));
            if self.notes.is_empty() && ui::finger(window) {
                self.near = false;
            }
        }
        // Dealt out, there is one key under them for all of them.
        let clears = dealt && nth > 1;
        let clear = clears.then(|| {
            let at = motion::follow("toast-clear-at", top, GLIDE, window, cx);
            let shown = motion::arrive("toast-clear-shown", 0., 1., GLIDE, window, cx).clamp(0., 1.);
            let key = ui::button("toast-clear", "Clear all").look(Look::Ghost).tint(c.foreground).dim(press).on_click(cx.listener(|this, _, window, cx| this.clear(window, cx)));
            row().absolute().top(px(at)).left_0().w(px(room)).justify_center().opacity(shown).child(div().occlude().rounded_full().border_1().border_color(c.rim).bg(c.popover).shadow(ui::shadow_float(&c)).child(key))
        });
        // The newest lies on top.
        notes.reverse();
        let tall = match front {
            Some(_) if clears => top + tap + 2.,
            Some(_) if dealt => top - GAP,
            Some(front) => front.tall + PEEK * (nth - 1).min(BEHIND) as f32,
            None => 0.,
        };
        let ground = (self.near || !notes.is_empty()).then(|| self.ground(widest, tall, room, cx));
        div().absolute().top(begins(window)).left(px(12.)).w(px(room)).h(px(0.)).key_context(press::named(CONTEXT)).on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
            // They stay as long as they would have, and the page has the keys again.
            if e.keystroke.key == "escape" && this.keyed {
                cx.stop_propagation();
                this.give_back(window, cx);
                cx.notify();
            }
        })).children(ground).children(clear).children(notes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_title_that_is_one_is_left_alone() {
        assert_eq!(split("Link copied", ""), ("Link copied".into(), String::new()));
        assert_eq!(split(" Couldn't import ", "line one\r\nline two\n"), ("Couldn't import".into(), "line one\nline two".into()));
        assert_eq!(split("", ""), (String::new(), String::new()));
    }

    #[test]
    fn a_title_that_is_too_much_loses_nothing() {
        assert_eq!(split("It failed\nat line 4", "exit 1"), ("It failed".into(), "at line 4\n\nexit 1".into()));
        let long = "word ".repeat(60);
        let (head, rest) = split(&long, "why");
        assert!(head.ends_with("word\u{2026}") && head.chars().count() <= HEAD);
        assert_eq!(rest, format!("{}\n\nwhy", long.trim()));
        // Nowhere to break it, and not one byte to a character.
        let (head, rest) = split(&"\u{e9}".repeat(300), "");
        assert!(head.chars().count() <= HEAD && rest.chars().count() == 300);
    }

    #[test]
    fn a_very_long_one_is_cut_and_says_so() {
        assert_eq!(within("short"), "short");
        let cut = within(&"\u{e9}".repeat(MOST + 7));
        assert!(cut.ends_with("7 more characters. Copy takes all of it."));
    }

    #[test]
    fn those_behind_take_the_shape_of_the_newest() {
        let (front, own) = (Shape { wide: 300., tall: 60., round: 16. }, Shape { wide: 420., tall: 90., round: 16. });
        assert_eq!(seat(0, false, 0., front, front), (0., front, true));
        let (first, near, _) = seat(1, false, 68., own, front);
        let (second, far, seen) = seat(2, false, 166., own, front);
        assert!(first < second && front.wide > near.wide && near.wide > far.wide && near.tall == front.tall && seen);
        // One more is there, and not seen.
        assert_eq!(seat(3, false, 264., own, front), (second, far, false));
        assert_eq!(seat(3, true, 264., own, front), (264., own, true));
    }

    #[gpui_kit::test]
    fn they_are_dealt_out_while_the_pointer_is_on_them(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::init(cx);
            crate::theme::apply(None, cx);
        });
        let (toasts, cx) = cx.add_window_view(|_, _| Toasts::new());
        let settle = |cx: &mut gpui_kit::VisualTestContext| {
            cx.update(|window, _| window.refresh());
            cx.run_until_parked();
        };
        toasts.update(cx, |t, cx| {
            for title in ["One", "Two", "Three"] {
                t.say(Tone::Info, title, "", None, cx);
            }
        });
        settle(cx);
        let middle = cx.update(|window, _| window.viewport_size().width / 2.);
        let top = cx.update(|window, _| begins(window));
        let at = |y: f32| point(middle, top + px(y));
        // Under the pile there is nothing, until it is dealt out.
        cx.simulate_mouse_move(at(100.), None, Modifiers::default());
        assert!(!toasts.read_with(cx, |t, _| t.near));
        cx.simulate_mouse_move(at(20.), None, Modifiers::default());
        settle(cx);
        assert!(toasts.read_with(cx, |t, _| t.near));
        // The gap between two, and the last of them.
        for y in [MARK + GAP / 2., 100.] {
            cx.simulate_mouse_move(at(y), None, Modifiers::default());
            settle(cx);
            assert!(toasts.read_with(cx, |t, _| t.near), "lost at {y}");
        }
        cx.simulate_mouse_move(at(300.), None, Modifiers::default());
        settle(cx);
        assert!(!toasts.read_with(cx, |t, _| t.near));
    }

    /// A page with a key of its own under them.
    struct Under(Entity<Toasts>, FocusHandle);
    impl Render for Under {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().size_full().child(div().track_focus(&self.1).size(px(20.))).child(self.0.clone())
        }
    }

    #[gpui_kit::test]
    fn they_wait_for_the_keyboard_and_hand_it_back(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::init(cx);
            crate::theme::apply(None, cx);
        });
        let toasts = cx.new(|_| Toasts::new());
        let own = toasts.clone();
        let (page, cx) = cx.add_window_view(move |_, cx| Under(own, cx.focus_handle().tab_stop(true)));
        let first = page.read_with(cx, |page, _| page.1.clone());
        cx.update(|window, cx| first.focus(window, cx));
        cx.run_until_parked();
        toasts.update(cx, |t, cx| t.say(Tone::Info, "One", "", None, cx));
        cx.run_until_parked();
        assert!(cx.update(|window, _| first.is_focused(window)), "news never takes the keyboard");
        cx.simulate_keystrokes("f9");
        cx.update(|window, cx| window.focus_next(cx));
        cx.run_until_parked();
        assert!(toasts.read_with(cx, |t, _| t.keyed));
        toasts.update(cx, |t, cx| {
            let id = t.notes[0].id;
            assert!((0..200).all(|_| t.wait(id, cx)), "it waits while the keyboard is on it");
        });
        cx.simulate_keystrokes("escape");
        cx.run_until_parked();
        assert!(cx.update(|window, _| first.is_focused(window)) && !toasts.read_with(cx, |t, _| t.keyed));
    }

    #[gpui_kit::test]
    fn a_passing_one_is_not_counted_and_does_not_linger(cx: &mut gpui_kit::TestAppContext) {
        let toasts = cx.new(|_| Toasts::new());
        toasts.update(cx, |t, cx| {
            t.pass("Already open in a tab".into(), Some(("Open here too".into(), Rc::new(|_, _| {}))), cx);
            t.pass("Already open in a tab".into(), None, cx);
            assert_eq!(t.notes.len(), 1);
            let note = &t.notes[0];
            assert!(note.times == 1 && note.left == stay(Tone::Info, 5));
            // What it offered was about the last one.
            assert!(note.verb.is_none() && note.act.is_none());
        });
    }

    #[test]
    fn a_finger_sends_one_off_sideways_or_up_and_not_down() {
        let pushed = |x: f32, y: f32| {
            let mut s = Swipe::new(1);
            s.go(x / 2., y / 2.);
            s.go(x / 2., y / 2.);
            (s.at(), s.away())
        };
        assert_eq!(pushed(2., 2.), ((0., 0.), false), "a tap that slips is a tap");
        assert_eq!((pushed(80., 10.), pushed(-80., 10.)), (((80., 0.), true), ((-80., 0.), true)));
        assert_eq!((pushed(40., 0.), pushed(4., -40.)), (((40., 0.), false), ((0., -40.), true)));
        assert_eq!(pushed(0., 90.), ((0., 0.), false));
        let deals = |x: f32, y: f32| { let mut s = Swipe::new(1); s.go(x, y); s.deals() };
        assert!(deals(2., 20.) && !deals(2., 10.) && !deals(40., 20.) && !deals(0., -40.));
    }

    #[gpui_kit::test]
    fn one_that_was_settled_elsewhere_is_taken_back(cx: &mut gpui_kit::TestAppContext) {
        let toasts = cx.new(|_| Toasts::new());
        toasts.update(cx, |t, cx| {
            let ask = |tag: &'static str| Notice { tone: Tone::Warning, glyph: None, title: "Needs you".into(), detail: "Run it".into(), act: None, answers: Vec::new(), tag: Some(tag.into()), stays: 12_000 };
            t.post(ask("a/1"), cx);
            t.post(ask("a/2"), cx);
            // They say the same, and an answer to one is no answer to the other.
            assert!(t.notes.len() == 2 && t.notes.iter().all(|n| n.times == 1 && n.left == 12_000));
            t.withdraw("a/1", cx);
            assert_eq!(t.notes.iter().map(|n| (n.tag.as_deref(), n.leaving)).collect::<Vec<_>>(), [(Some("a/2"), false), (Some("a/1"), true)]);
        });
    }

    #[test]
    fn it_stays_as_long_as_it_takes_to_read() {
        assert_eq!(stay(Tone::Info, 2), 4_200);
        assert!(stay(Tone::Info, 40) > stay(Tone::Info, 10));
        assert!(stay(Tone::Error, 2) > stay(Tone::Info, 2));
        assert_eq!(stay(Tone::Error, 5_000), 16_000);
    }
}
