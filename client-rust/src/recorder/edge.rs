//! The recorder of the Windows app: a page of ours in WebView2, which has a browser's way to pick a screen or a
//! window, its sound and its film. It lies under the window's own picture and works there unseen, and a hole is
//! left over it while a recording is watched.

use super::{answer, asked};
use crate::webview::{Event, News, Pages, Pointer, here};
use futures::{StreamExt as _, channel::oneshot};
use gpui_kit::*;
use serde_json::Value;
use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};

const STOPPED: &str = "The recorder stopped.";
/// How much of a film is handed over at once. It comes as text, a third longer.
const PIECE: u64 = 3 * 1024 * 1024;

/// The page: the script, and what it is asked in, because what it makes stays there and has a number here.
const PAGE: &str = concat!(
    r#"<!doctype html><meta charset="utf-8"><title>Recorder</title>
<style>html, body { margin: 0; height: 100%; background: black; overflow: hidden } video { inset: 0; width: 100% !important; height: 100% !important; visibility: visible !important }</style>
<script type="module">
"#,
    include_str!("screen.js"),
    r#"
const takes = new Map(), shown = new Map()
let made = 0
const kept = (blob) => { takes.set(++made, blob); return { id: made, size: blob.size, mime: blob.type } }
globalThis.recorder = {
  record: screen_record, halt: screen_halt, size: screen_size, part: clip_part, cancel: clip_cancel, can: clip_can,
  async taken() { const [blob, full] = await screen_taken(); return { take: blob && kept(blob), full } },
  async edit(id, ...how) { const blob = await clip_edit(takes.get(id), ...how); return blob && kept(blob) },
  piece: (id, from, to) => new Promise((done, fail) => {
    const reader = new FileReader()
    reader.onload = () => done(reader.result.slice(reader.result.indexOf(",") + 1))
    reader.onerror = () => fail(reader.error)
    reader.readAsDataURL(takes.get(id).slice(from, to))
  }),
  show(clip, id) { shown.set(clip, clip_open(takes.get(id))) },
  hide(clip) { clip_close(shown.get(clip)); shown.delete(clip) },
  long: (clip) => clip_long(shown.get(clip)),
  keep: (clip, from, to) => clip_keep(shown.get(clip), from, to),
  seek: (clip, at) => clip_seek(shown.get(clip), at),
  mute: (clip, on) => clip_mute(shown.get(clip), on),
  pause: (clip) => { clip_pause(shown.get(clip)) },
}
</script>"#
);

thread_local! {
    static OPEN: RefCell<Option<Pages>> = const { RefCell::new(None) };
    static LEASE: RefCell<Weak<Lease>> = const { RefCell::new(Weak::new()) };
    /// The page has loaded.
    static UP: Cell<bool> = const { Cell::new(false) };
    /// What it last said, for what is drawn before it can answer again.
    static SIZE: Cell<u64> = const { Cell::new(0) };
    static PART: Cell<f32> = const { Cell::new(0.) };
    static CAN: Cell<bool> = const { Cell::new(false) };
    static OVER: Cell<bool> = const { Cell::new(false) };
}

/// Held by whatever still needs the page. With the last of them it goes, and its memory with it.
struct Lease;

impl Drop for Lease {
    fn drop(&mut self) {
        UP.set(false);
        let gone = OPEN.take();
        drop(gone);
    }
}

fn with<R>(ask: impl FnOnce(&mut Pages) -> R) -> Option<R> {
    OPEN.with_borrow_mut(|open| open.as_mut().map(ask))
}

/// Ask the page, and have `then` hear the answer. It is not called if the page goes first.
fn tell(words: &str, then: impl FnOnce(Result<Value, String>) + 'static) {
    with(|pages| pages.ask(&asked(&format!("recorder.{words}")), move |said| then(said.and_then(|said| answer(&said)))));
}

fn say(words: &str) {
    tell(words, |said| if let Err(error) = said { log::warn!("the recorder: {error}") });
}

fn ask(words: &str) -> impl Future<Output = Result<Value, String>> + use<> {
    let (done, said) = oneshot::channel();
    tell(words, move |answer| _ = done.send(answer));
    async move { said.await.unwrap_or_else(|_| Err(STOPPED.into())) }
}

type Ready = oneshot::Receiver<Result<(), String>>;

/// The page, started if there is none, and what to wait for before it is asked anything.
fn start(window: &Window, cx: &App) -> Result<(Rc<Lease>, Option<Ready>), String> {
    let held = LEASE.with_borrow(Weak::upgrade);
    let open = OPEN.with_borrow(Option::is_some);
    if open && !UP.get() {
        return Err("The recorder is still starting.".into());
    }
    let lease = held.unwrap_or_else(|| Rc::new(Lease));
    LEASE.set(Rc::downgrade(&lease));
    if open {
        return Ok((lease, None));
    }
    let (pages, mut news) = Pages::own("recorder", PAGE, window)?;
    let serial = pages.serial();
    OPEN.set(Some(pages));
    let (up, ready) = oneshot::channel();
    cx.spawn(async move |cx| {
        let mut up = Some(up);
        while let Some(event) = news.next().await {
            let loaded = matches!(event, Event::Loading(_, false));
            // Another may have been started since.
            let Some(news) = with(|pages| (pages.serial() == serial).then(|| pages.take(event))).flatten() else { return };
            match news {
                News::Ended(why) => {
                    UP.set(false);
                    let gone = OPEN.take();
                    drop(gone);
                    up.take().map(|up| up.send(Err(why)));
                    return;
                }
                News::Trouble(why) => _ = up.take().map(|up| up.send(Err(why))),
                News::Looks => _ = cx.update(|cx| cx.refresh_windows()),
                _ => {}
            }
            if loaded && let Some(up) = up.take() {
                UP.set(true);
                let _ = up.send(Ok(()));
            }
        }
    })
    .detach();
    Ok((lease, Some(ready)))
}

/// Whether this computer can record: it has the engine.
pub fn can_share() -> bool {
    here()
}

pub fn by_phone() -> bool {
    false
}

/// Start to record what the reader picks. Nothing when they pick nothing.
pub fn record(bits: u32, fps: u32, audio: bool, most: u32, window: &mut Window, cx: &mut App) -> impl Future<Output = Result<Option<Running>, String>> + use<> {
    let started = start(window, cx);
    async move {
        let (lease, ready) = started?;
        if let Some(ready) = ready {
            ready.await.unwrap_or_else(|_| Err(STOPPED.into()))?;
        }
        // One that is out of sight is not let look at the screen, and its clocks go slow.
        with(Pages::cover);
        SIZE.set(0);
        tell("can()", |said| CAN.set(said == Ok(Value::Bool(true))));
        let on = ask(&format!("record({bits}, {fps}, {audio}, {most})")).await?;
        Ok((on == true).then_some(Running(lease)))
    }
}

/// A recording that goes on.
#[derive(Clone)]
pub struct Running(Rc<Lease>);

impl Running {
    /// End it. Whoever waits for what was `taken` has it then.
    pub fn halt(&self) {
        say("halt()");
    }

    pub fn size(&self) -> u64 {
        tell("size()", |said| if let Some(size) = said.ok().and_then(|v| v.as_u64()) { SIZE.set(size) });
        SIZE.get()
    }

    /// What was recorded, once it has ended however it did, and whether that was because it was full.
    pub async fn taken(self) -> Result<(Option<Take>, bool), String> {
        let said = ask("taken()").await?;
        Ok((Take::of(&said["take"], &self.0), said["full"] == true))
    }
}

/// A recording. The page keeps it, and it is copied out only to be sent.
#[derive(Clone)]
pub struct Take {
    id: u64,
    size: u64,
    mime: String,
    lease: Rc<Lease>,
}

impl Take {
    fn of(said: &Value, lease: &Rc<Lease>) -> Option<Self> {
        Some(Self { id: said["id"].as_u64()?, size: said["size"].as_u64()?, mime: said["mime"].as_str()?.into(), lease: lease.clone() })
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    pub fn mime(&self) -> String {
        self.mime.clone()
    }

    pub async fn bytes(&self) -> Result<Vec<u8>, String> {
        use base64::Engine as _;
        let mut bytes = Vec::with_capacity(self.size as usize);
        while (bytes.len() as u64) < self.size {
            let from = bytes.len() as u64;
            let piece = ask(&format!("piece({}, {from}, {})", self.id, (from + PIECE).min(self.size))).await?;
            let piece = base64::engine::general_purpose::STANDARD.decode(piece.as_str().unwrap_or_default()).map_err(|e| e.to_string())?;
            if piece.is_empty() {
                return Err("The recorder handed over only a part of it.".into());
            }
            bytes.extend(piece);
        }
        Ok(bytes)
    }
}

/// Whether the engine can cut a recording.
pub fn can_edit() -> bool {
    CAN.get()
}

/// Make a recording again from a part of it. Nothing when that was cancelled.
pub fn edit(take: &Take, (from, to): (f32, f32), mute: bool, bits: u32) -> impl Future<Output = Result<Option<Take>, String>> + use<> {
    PART.set(0.);
    let lease = take.lease.clone();
    let made = ask(&format!("edit({}, {from}, {to}, {mute}, {bits})", take.id));
    async move { made.await.map(|made| Take::of(&made, &lease)) }
}

/// How far that has come, from 0 to 1.
pub fn edited_part() -> f32 {
    tell("part()", |said| if let Some(part) = said.ok().and_then(|v| v.as_f64()) { PART.set(part as f32) });
    PART.get()
}

pub fn edit_cancel() {
    say("cancel()");
}

/// A recording with the keys to play it. It goes when it is let go of.
pub struct Clip {
    id: usize,
    _lease: Rc<Lease>,
}

impl Clip {
    pub fn open(take: &Take) -> Rc<Self> {
        thread_local! {
            static LAST: Cell<usize> = const { Cell::new(0) };
        }
        LAST.set(LAST.get() + 1);
        let id = LAST.get();
        say(&format!("show({id}, {})", take.id));
        Rc::new(Self { id, _lease: take.lease.clone() })
    }

    /// How many seconds it is, and it plays from then on. Nothing when that cannot be found out.
    pub fn long(&self) -> impl Future<Output = Option<f32>> + use<> {
        let long = ask(&format!("long({})", self.id));
        async move { long.await.ok()?.as_f64().map(|n| n as f32) }
    }

    /// The part that is played.
    pub fn keep(&self, from: f32, to: f32) {
        say(&format!("keep({}, {from}, {to})", self.id));
    }

    pub fn seek(&self, at: f32) {
        say(&format!("seek({}, {at})", self.id));
    }

    pub fn mute(&self, on: bool) {
        say(&format!("mute({}, {on})", self.id));
    }

    pub fn pause(&self) {
        say(&format!("pause({})", self.id));
    }

    /// It stands where this is drawn, while `shown` says so, and the pointer over it is the page's.
    pub fn draw(self: &Rc<Self>, shown: fn() -> bool) -> impl IntoElement + use<> {
        canvas(
            |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal),
            move |bounds, hitbox, window, cx| {
                if !shown() {
                    with(Pages::cover);
                    return;
                }
                let (scale, ground) = (window.scale_factor(), crate::theme::colors(cx).background);
                let Some((Some(hole), looks)) = with(|pages| (pages.place(bounds, scale, ground).0, pages.looks())) else { return };
                window.paint_native_hole(hole as u64, &hitbox);
                window.set_cursor_style(looks, &hitbox);
                let over = hitbox.clone();
                window.on_mouse_event(move |e: &MouseDownEvent, phase, window, _| {
                    if phase == DispatchPhase::Bubble && over.is_hovered(window) {
                        with(|pages| pages.point(Pointer::Press(e.button, e.click_count), e.position, &e.modifiers));
                    }
                });
                window.on_mouse_event(move |e: &MouseMoveEvent, phase, window, _| {
                    if phase != DispatchPhase::Bubble {
                        return;
                    }
                    // A drag belongs to where it began.
                    let down = e.pressed_button.is_some();
                    let over = if down { with(|pages| pages.held()) == Some(true) } else { hitbox.is_hovered(window) };
                    let left = OVER.replace(over) && !over;
                    if over || left {
                        with(|pages| pages.point(if left { Pointer::Leave } else { Pointer::Move(down) }, e.position, &e.modifiers));
                    }
                });
                window.on_mouse_event(move |e: &MouseUpEvent, phase, _, _| {
                    if phase == DispatchPhase::Capture {
                        with(|pages| pages.point(Pointer::Lift(e.button), e.position, &e.modifiers));
                    }
                });
            },
        )
        .size_full()
    }
}

impl Drop for Clip {
    fn drop(&mut self) {
        say(&format!("hide({})", self.id));
    }
}
