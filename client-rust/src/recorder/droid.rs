//! The recorder of the Android app. `Screen.java` records to a file, and `screen.js` plays and cuts it in a page of
//! its own that lies over the app (`droid/panels`) and fetches the film from there. The names are `page`'s.

use super::{answer, asked};
use crate::droid::{bridge, panels::Frame};
use futures::{StreamExt as _, channel::mpsc::UnboundedReceiver};
use gpui_kit::*;
use serde_json::Value;
use std::{
    cell::RefCell,
    path::PathBuf,
    rc::{Rc, Weak},
    sync::atomic::{AtomicBool, AtomicU32, Ordering},
};

const STOPPED: &str = "The recorder stopped.";

/// The page: the script, and what it is asked in.
const PAGE: &str = concat!(
    r#"<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Recorder</title>
<style>html, body { margin: 0; height: 100%; background: black; overflow: hidden } video { inset: 0; width: 100% !important; height: 100% !important; visibility: visible !important }</style>
<script type="module">
"#,
    include_str!("screen.js"),
    r#"
const PIECE = 768 * 1024
const films = new Map(), shown = new Map()
const film = (name) => {
  if (!films.has(name)) films.set(name, fetch("/film/" + name).then(async (answer) => {
    if (!answer.ok) throw new Error(`The recording could not be read (${answer.status}).`)
    return new Blob([await answer.blob()], { type: name.endsWith(".webm") ? "video/webm" : "video/mp4" })
  }))
  return films.get(name)
}
const base64 = (blob) => new Promise((done, fail) => {
  const reader = new FileReader()
  reader.onload = () => done(reader.result.slice(reader.result.indexOf(",") + 1))
  reader.onerror = () => fail(reader.error)
  reader.readAsDataURL(blob)
})
const then = (id, work) => void shown.get(id)?.then(work).catch((e) => console.warn(e))
globalThis.recorder = {
  show(id, name) { shown.set(id, film(name).then(clip_open)) },
  hide(id) { then(id, clip_close); shown.delete(id) },
  long: async (id) => [await clip_long(await shown.get(id)), clip_can()],
  keep: (id, from, to) => then(id, (clip) => clip_keep(clip, from, to)),
  seek: (id, at) => then(id, (clip) => clip_seek(clip, at)),
  mute: (id, on) => then(id, (clip) => clip_mute(clip, on)),
  pause: (id) => then(id, clip_pause),
  cancel: clip_cancel,
  // What is made is written beside what it was made of, a piece at a time.
  async edit(name, from, to, mute, bits, into) {
    const beat = setInterval(() => app.said("~" + clip_part()), 200)
    try {
      const made = await clip_edit(await film(name), from, to, mute, bits)
      if (!made) return
      const file = into + (made.type === "video/mp4" ? ".mp4" : ".webm")
      for (let at = 0; at < made.size; at += PIECE) {
        if (!app.piece(file, await base64(made.slice(at, at + PIECE)))) throw new Error("The new recording could not be saved.")
      }
      return file
    } finally {
      clearInterval(beat)
    }
  },
}
</script>"#
);

thread_local! {
    static OPEN: RefCell<Weak<Page>> = const { RefCell::new(Weak::new()) };
}
/// What the page last said, for what is drawn before it can answer again.
static PART: AtomicU32 = AtomicU32::new(0);
static CAN: AtomicBool = AtomicBool::new(false);

/// Held by whatever still needs the page. With the last of them it goes.
struct Page(Frame);

impl Page {
    fn held() -> Rc<Self> {
        OPEN.with_borrow_mut(|open| {
            open.upgrade().unwrap_or_else(|| {
                let page = Rc::new(Self(Frame::open("recorder", PAGE.as_bytes(), "text/html")));
                *open = Rc::downgrade(&page);
                page
            })
        })
    }

    fn say(&self, words: &str) {
        self.0.run(&format!("recorder.{words}"));
    }

    fn ask(&self, words: &str) -> impl Future<Output = Result<Value, String>> + use<> {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let mut told = bridge::listen(&["page"], move |said| {
            if let Some(part) = said.text.strip_prefix('~') {
                PART.store(part.parse::<f32>().unwrap_or_default().to_bits(), Ordering::Relaxed);
            }
            if said.text == "!" {
                return Some(Err(STOPPED.to_string()));
            }
            said.text.split_once('\n').filter(|(of, _)| of.parse() == Ok(n)).map(|(_, said)| answer(said))
        });
        let words = asked(&format!("recorder.{words}"));
        self.0.run(&format!(r#"{words}.then((said) => app.said("{n}\n" + JSON.stringify({{ result: {{ value: said }} }})))"#));
        async move {
            while let Some(said) = told.next().await {
                if let Some(said) = said {
                    return said;
                }
            }
            Err(STOPPED.into())
        }
    }
}

pub fn can_share() -> bool {
    false
}

/// Whether the Android app records, which has the microphone for a sound and picks its own frames.
pub fn by_phone() -> bool {
    true
}

/// A picture of the screen, which a phone has keys of its own for.
pub fn shot() -> impl Future<Output = Result<Option<Vec<u8>>, String>> {
    std::future::ready(Ok(None))
}

/// What `Screen.java` says of a recording: what happened, whether it is full, and a path or why not.
fn news(said: &str) -> (&str, bool, &str) {
    let mut part = said.splitn(3, ',');
    (part.next().unwrap_or_default(), part.next() == Some("true"), part.next().unwrap_or_default())
}

/// Start to record. Nothing when the reader says no.
pub fn record(bits: u32, _fps: u32, audio: bool, most: u32, _: &mut Window, _: &mut App) -> impl Future<Output = Result<Option<Running>, String>> + use<> {
    let mut told = bridge::listen(&["film"], |said| said.text.clone());
    let refused = bridge::call("Screen", "record", &format!("{bits},{audio},{most}"), &[]);
    async move {
        if let Some(why) = refused {
            return Err(why);
        }
        let said = told.next().await.ok_or(STOPPED)?;
        match news(&said) {
            ("began", _, film) => Ok(Some(Running { film: film.into(), told: Rc::new(RefCell::new(Some(told))) })),
            ("failed", _, why) => Err(why.into()),
            _ => Ok(None),
        }
    }
}

/// A recording that goes on.
#[derive(Clone)]
pub struct Running {
    film: PathBuf,
    told: Rc<RefCell<Option<UnboundedReceiver<String>>>>,
}

impl Running {
    /// End it. Whoever waits for what was `taken` has it then.
    pub fn halt(&self) {
        bridge::call("Screen", "end", "", &[]);
    }

    pub fn size(&self) -> u64 {
        std::fs::metadata(&self.film).map_or(0, |file| file.len())
    }

    /// What was recorded, once it has ended however it did, and whether that was because it was full.
    pub async fn taken(self) -> Result<(Option<Take>, bool), String> {
        let told = self.told.borrow_mut().take();
        let Some(mut told) = told else { return Ok((None, false)) };
        let said = told.next().await.ok_or(STOPPED)?;
        match news(&said) {
            ("failed", _, why) => Err(why.into()),
            (_, full, film) => Ok(((!film.is_empty()).then(|| Take::at(film.into())), full)),
        }
    }
}

/// The file of a recording, which goes with the last who holds it.
struct Film(PathBuf);

impl Drop for Film {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// A recording.
#[derive(Clone)]
pub struct Take(Rc<Film>);

impl Take {
    fn at(film: PathBuf) -> Self {
        Self(Rc::new(Film(film)))
    }

    /// Its file's name as a script writes it.
    fn name(&self) -> String {
        Value::from(self.0.0.file_name().unwrap_or_default().to_string_lossy()).to_string()
    }

    pub fn size(&self) -> u64 {
        std::fs::metadata(&self.0.0).map_or(0, |file| file.len())
    }

    pub fn mime(&self) -> String {
        if self.0.0.extension().is_some_and(|e| e == "webm") { "video/webm".into() } else { "video/mp4".into() }
    }

    pub async fn bytes(&self) -> Result<Vec<u8>, String> {
        std::fs::read(&self.0.0).map_err(|error| format!("The recording could not be read: {error}"))
    }
}

/// Whether the engine can cut a recording. Known once a clip has said how long it is.
pub fn can_edit() -> bool {
    CAN.load(Ordering::Relaxed)
}

/// Make a recording again from a part of it. Nothing when that was cancelled.
pub fn edit(take: &Take, (from, to): (f32, f32), mute: bool, bits: u32) -> impl Future<Output = Result<Option<Take>, String>> + use<> {
    PART.store(0, Ordering::Relaxed);
    let (page, of) = (Page::held(), take.0.clone());
    let made = page.ask(&format!(r#"edit({}, {from}, {to}, {mute}, {bits}, "edit-{}")"#, take.name(), crate::platform::now_ms()));
    async move {
        let made = made.await;
        drop(page);
        Ok(made?.as_str().map(|name| Take::at(of.0.with_file_name(name))))
    }
}

/// How far that has come, from 0 to 1.
pub fn edited_part() -> f32 {
    f32::from_bits(PART.load(Ordering::Relaxed))
}

pub fn edit_cancel() {
    if let Some(page) = OPEN.with_borrow(Weak::upgrade) {
        page.say("cancel()");
    }
}

/// A recording with the keys to play it, laid over the app. It goes when it is let go of.
pub struct Clip {
    id: u32,
    page: Rc<Page>,
}

impl Clip {
    pub fn open(take: &Take) -> Rc<Self> {
        static LAST: AtomicU32 = AtomicU32::new(0);
        let (id, page) = (LAST.fetch_add(1, Ordering::Relaxed), Page::held());
        page.say(&format!("show({id}, {})", take.name()));
        Rc::new(Self { id, page })
    }

    /// How many seconds it is, and it plays from then on. Nothing when that cannot be found out.
    pub fn long(&self) -> impl Future<Output = Option<f32>> + use<> {
        let asked = self.page.ask(&format!("long({})", self.id));
        async move {
            let said = asked.await.ok()?;
            CAN.store(said[1] == true, Ordering::Relaxed);
            said[0].as_f64().map(|n| n as f32)
        }
    }

    /// The part that is played.
    pub fn keep(&self, from: f32, to: f32) {
        self.page.say(&format!("keep({}, {from}, {to})", self.id));
    }

    pub fn seek(&self, at: f32) {
        self.page.say(&format!("seek({}, {at})", self.id));
    }

    pub fn mute(&self, on: bool) {
        self.page.say(&format!("mute({}, {on})", self.id));
    }

    pub fn pause(&self) {
        self.page.say(&format!("pause({})", self.id));
    }

    /// It stands where this is drawn, while `shown` says so.
    pub fn draw(self: &Rc<Self>, shown: fn() -> bool) -> impl IntoElement + use<> {
        let clip = self.clone();
        canvas(move |at, _, _| clip.page.0.place(at, shown()), |_, _, _, _| {}).size_full()
    }
}

impl Drop for Clip {
    fn drop(&mut self) {
        self.page.say(&format!("hide({})", self.id));
        // A cut that is still being given up may keep the page a little, and it must not be left over the app.
        self.page.0.place(Bounds::default(), false);
    }
}
