//! What only a browser page has to be asked for.

use crate::voice::{Clip, Heard};
use futures::channel::oneshot;
use wasm_bindgen::{JsCast, closure::Closure};
use wasm_bindgen_futures::JsFuture;

/// The browser's file picker. Empty when it is dismissed.
pub fn pick_files() -> impl Future<Output = Vec<(String, String, Vec<u8>)>> {
    let picked = pick("multiple");
    async move { picked.await.into_iter().map(|(_, name, mime, bytes)| (name, mime, bytes)).collect() }
}

/// The same for a folder and everything in it, each file with the way to it from that folder's name.
pub fn pick_from(folder: bool) -> impl Future<Output = Vec<(String, String, String, Vec<u8>)>> {
    pick(if folder { "webkitdirectory" } else { "multiple" })
}

/// A picture from the camera, without going through the gallery.
pub fn take_photo() -> impl Future<Output = Vec<(String, String, Vec<u8>)>> {
    let picked = pick("capture");
    async move { picked.await.into_iter().map(|(_, name, mime, bytes)| (name, mime, bytes)).collect() }
}

fn pick(how: &'static str) -> impl Future<Output = Vec<(String, String, String, Vec<u8>)>> {
    let (tx, rx) = oneshot::channel::<web_sys::FileList>();
    let input = web_sys::window().and_then(|w| w.document()).and_then(|d| d.create_element("input").ok()).and_then(|e| e.dyn_into::<web_sys::HtmlInputElement>().ok());
    if let Some(input) = &input {
        input.set_type("file");
        if how == "capture" {
            input.set_accept("image/*");
            let _ = input.set_attribute("capture", "environment");
        } else {
            input.set_multiple(true);
            let _ = input.set_attribute(how, "");
        }
        let (target, mut tx) = (input.clone(), Some(tx));
        let picked = Closure::<dyn FnMut()>::new(move || {
            if let (Some(files), Some(tx)) = (target.files(), tx.take()) {
                let _ = tx.send(files);
            }
        });
        input.set_onchange(Some(picked.as_ref().unchecked_ref()));
        picked.forget();
        input.click();
    }
    async move {
        let mut out = Vec::new();
        let Ok(files) = rx.await else { return out };
        for n in 0..files.length() {
            let Some(file) = files.get(n) else { continue };
            if let Ok(buffer) = JsFuture::from(file.array_buffer()).await {
                let way = js_sys::Reflect::get(&file, &"webkitRelativePath".into()).ok().and_then(|v| v.as_string()).unwrap_or_default();
                out.push((way, file.name(), file.type_(), js_sys::Uint8Array::new(&buffer).to_vec()));
            }
        }
        out
    }
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
export function paste_watch(wants, take) {
  let on = true
  const hear = async (e) => {
    const data = e.clipboardData
    let files = [...(data?.files ?? [])]
    // Some clipboards carry a picture only as an item.
    if (!files.length) files = [...(data?.items ?? [])].filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter(Boolean)
    if (!files.length || !wants()) return
    // A copied picture often brings words with it, and they are not what was meant.
    e.preventDefault()
    e.stopImmediatePropagation()
    for (const file of files) {
      const bytes = await file.arrayBuffer().then((b) => new Uint8Array(b), () => undefined)
      if (on) take(file.name, file.type, bytes)
    }
  }
  document.addEventListener("paste", hear, true)
  return () => { on = false; document.removeEventListener("paste", hear, true) }
}
"#)]
extern "C" {
    fn paste_watch(wants: &Closure<dyn Fn() -> bool>, take: &Closure<dyn FnMut(String, String, Option<Vec<u8>>)>) -> js_sys::Function;
}

/// Files pasted into the page, for as long as this is kept.
pub struct Pasting {
    stop: js_sys::Function,
    _wants: Closure<dyn Fn() -> bool>,
    _take: Closure<dyn FnMut(String, String, Option<Vec<u8>>)>,
}

impl Drop for Pasting {
    fn drop(&mut self) {
        let _ = self.stop.call0(&wasm_bindgen::JsValue::NULL);
    }
}

/// A pasted file: its name, its type, and its bytes unless they could not be read.
pub type Pasted = (String, String, Option<Vec<u8>>);

/// Listen for pasted files. `wants` is asked while the paste is happening, and one that is not wanted
/// goes on to whoever has the keys.
pub fn pasting(wants: impl Fn() -> bool + 'static) -> (Pasting, futures::channel::mpsc::UnboundedReceiver<Pasted>) {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    let wants = Closure::<dyn Fn() -> bool>::new(wants);
    let take = Closure::<dyn FnMut(String, String, Option<Vec<u8>>)>::new(move |name, mime, bytes| {
        let _ = tx.unbounded_send((name, mime, bytes));
    });
    (Pasting { stop: paste_watch(&wants, &take), _wants: wants, _take: take }, rx)
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
const MINUTE = 60_000
export function update_watch(ready) {
  const workers = navigator.serviceWorker
  if (!workers) return
  const own = [...document.querySelectorAll("link[integrity]")].map((l) => l.integrity)
  let last = Date.now(), told
  const ask = async () => {
    // Asked every time: the reader may have turned it on since.
    if (navigator.connection?.saveData || !navigator.onLine) return
    last = Date.now()
    const worker = (await workers.getRegistration())?.active
    if (!worker) return
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = ({ data }) => {
      port1.close()
      if (!data || data === told) return
      told = data
      ready()
    }
    worker.postMessage({ type: "update", own }, [port2])
  }
  setTimeout(ask, MINUTE)
  setInterval(ask, 15 * MINUTE)
  // Timers sleep with the page, so one that comes back after a while asks at once.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - last > 5 * MINUTE) ask()
  })
}
"#)]
extern "C" {
    fn update_watch(ready: &Closure<dyn FnMut()>);
}

/// Says so each time a newer build of the app has been brought in and a reload would open it. The
/// service worker does the work (`web/sw.js`), and nothing is asked for while the reader saves data.
pub fn updates() -> futures::channel::mpsc::UnboundedReceiver<()> {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    let ready = Closure::<dyn FnMut()>::new(move || {
        let _ = tx.unbounded_send(());
    });
    update_watch(&ready);
    // It listens for as long as there is a page.
    ready.forget();
    rx
}

fn css(color: gpui_kit::Hsla) -> String {
    let color = gpui_kit::Rgba::from(color);
    let [r, g, b] = [color.r, color.g, color.b].map(|v| (v * 255.).round() as u8);
    format!("rgb({r}, {g}, {b})")
}

/// The colours the loading page wears the next time (`index.html`), which is before there is anything
/// here to work them out. Both, because the system may have turned by then.
pub fn keep_look(light: &crate::theme::Colors, dark: &crate::theme::Colors) {
    let look = |c: &crate::theme::Colors| {
        let solid = |color| css(c.background.blend(color));
        serde_json::json!({
            "background": css(c.background), "chrome": solid(c.chrome), "foreground": solid(c.foreground), "muted": solid(c.muted_fg),
            "border": solid(c.border), "tint": solid(c.tint), "composer": solid(c.composer),
        })
    };
    crate::platform::save_json("daedalus.look", &serde_json::json!({ "light": look(light), "dark": look(dark) }));
}

/// Takes the loading page away once the app's first frame is on the screen. Said each time the shell
/// draws; the canvas is made long before, and shows nothing until then.
pub fn drawn(window: &gpui_kit::Window) {
    static SAID: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    // Drawn once before the page has said how large it is, which nobody sees.
    if window.viewport_size().width <= gpui_kit::px(0.) || SAID.swap(true, std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    // This frame may be shown at the end of the next one's turn, so it is the one after that which is sure.
    window.on_next_frame(|window, _| window.on_next_frame(|_, _| say_drawn()));
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
export function say_drawn() {
  dispatchEvent(new Event("daedalus:drawn"))
  // The Android app keeps a new build only once it has gone on for a while after its first frame.
  setTimeout(() => globalThis.DaedalusPhone?.started?.(), 5000)
}
"#)]
extern "C" {
    fn say_drawn();
}

/// The page behind the canvas, in the app's own colour: whenever the canvas has nothing in it yet,
/// right after it was given another size, this is what is seen. The Android app's status bar lies on it too.
pub fn ground(color: gpui_kit::Hsla) {
    let shade = gpui_kit::Rgba::from(color);
    phone_bars(shade.r * 0.299 + shade.g * 0.587 + shade.b * 0.114 < 0.5);
    let color = css(color);
    let Some(page) = web_sys::window().and_then(|w| w.document()) else { return };
    if let Some(body) = page.body() {
        let _ = body.style().set_property("background", &color);
    }
    if let Ok(bars) = page.query_selector_all("meta[name=theme-color]") {
        for n in 0..bars.length() {
            if let Some(bar) = bars.get(n).and_then(|b| wasm_bindgen::JsCast::dyn_into::<web_sys::Element>(b).ok()) {
                let _ = bar.set_attribute("content", &color);
            }
        }
    }
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = "export const phone_bars = (dark) => globalThis.daedalusBars?.(dark)")]
extern "C" {
    fn phone_bars(dark: bool);
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = "export const phone_rates = () => globalThis.DaedalusPhone?.rates()")]
extern "C" {
    fn phone_rates() -> Option<String>;
}

/// In the Android app: how often Android lets it draw, and what the screen is set to.
pub fn phone() -> Option<(f32, f32)> {
    let said = phone_rates()?;
    let (app, screen) = said.split_once(',')?;
    Some((app.parse().ok()?, screen.parse().ok()?))
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
export const phone_update = () => globalThis.DaedalusPhone?.update?.()
export const phone_look = () => globalThis.DaedalusPhone?.lookForUpdate?.()
export const phone_take = () => globalThis.DaedalusPhone?.takeUpdate?.()
export const phone_update_watch = (moved) => { globalThis.daedalusUpdate = moved }
"#)]
extern "C" {
    /// In the Android app: how its update stands, as the JSON of `update::Said`. The rest is `Updates.java`.
    pub fn phone_update() -> Option<String>;
    pub fn phone_look();
    pub fn phone_take();
    fn phone_update_watch(moved: &Closure<dyn FnMut(String)>);
}

/// Each time that has changed.
pub fn phone_updates() -> futures::channel::mpsc::UnboundedReceiver<String> {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    let moved = Closure::<dyn FnMut(String)>::new(move |said| {
        let _ = tx.unbounded_send(said);
    });
    phone_update_watch(&moved);
    moved.forget();
    rx
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
export const phone_notices = () => globalThis.DaedalusPhone?.notices?.()
export const phone_ask_notices = () => globalThis.DaedalusPhone?.askNotices?.()
export const phone_fills_screen = () => globalThis.DaedalusPhone?.fillsScreen?.()
export const phone_ask_fills_screen = () => globalThis.DaedalusPhone?.askFillsScreen?.()
export const phone_covers_screen = () => globalThis.DaedalusPhone?.coversScreen?.()
export const phone_ask_covers_screen = () => globalThis.DaedalusPhone?.askCoversScreen?.()
export const phone_want_notices = (kinds) => globalThis.DaedalusPhone?.wantNotices?.(kinds)
export const phone_try_notice = (title, body) => globalThis.DaedalusPhone?.tryNotice?.(title, body)
export const phone_opened = () => globalThis.DaedalusPhone?.opened?.()
export const phone_answer = () => globalThis.DaedalusPhone?.answer?.()
export const phone_live = () => globalThis.DaedalusPhone?.live?.() === true
export const page_hidden = () => document.visibilityState === "hidden"
export function phone_news_watch(moved) {
  globalThis.daedalusNews = () => moved()
  document.addEventListener("visibilitychange", () => moved())
}
const asked = new Map()
let last = 0
export const phone_token = (config) => new Promise((done, fail) => {
  const id = String(++last)
  asked.set(id, { done, fail })
  globalThis.daedalusToken = (id, token, why) => {
    const one = asked.get(id)
    asked.delete(id)
    if (token) one?.done(token)
    else one?.fail(new Error(why))
  }
  globalThis.DaedalusPhone.pushToken(id, config)
})
"#)]
extern "C" {
    /// In the Android app: whether it may show notifications, as `Notices.java` says it: "on", "ask" or "off".
    pub fn phone_notices() -> Option<String>;
    /// Has Android ask the reader, or opens its settings when it no longer would.
    pub fn phone_ask_notices();
    /// Whether Android lets an urgent one fill the screen. Nothing where the wrapper has no such screen (`Urgent.java`).
    pub fn phone_fills_screen() -> Option<bool>;
    /// Opens Android's setting for that.
    pub fn phone_ask_fills_screen();
    /// Whether it may also come up while the phone is in use. Nothing where the wrapper is older.
    pub fn phone_covers_screen() -> Option<bool>;
    pub fn phone_ask_covers_screen();
    pub fn phone_want_notices(kinds: &str);
    pub fn phone_try_notice(title: &str, body: &str);
    /// Where the notification that was tapped leads. It is said once.
    pub fn phone_opened() -> Option<String>;
    /// What the reader said to a request on the full screen, as `Notices.answer` writes it. It is said once.
    pub fn phone_answer() -> Option<String>;
    /// Whether this wrapper draws the live card a server sends (`Notices.bar`).
    pub fn phone_live() -> bool;
    pub fn page_hidden() -> bool;
    fn phone_news_watch(moved: &Closure<dyn FnMut()>);
    #[wasm_bindgen::prelude::wasm_bindgen(catch)]
    async fn phone_token(config: String) -> Result<wasm_bindgen::JsValue, wasm_bindgen::JsValue>;
}

/// Each time one of those may have another answer.
pub fn phone_news() -> futures::channel::mpsc::UnboundedReceiver<()> {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    let moved = Closure::<dyn FnMut()>::new(move || {
        let _ = tx.unbounded_send(());
    });
    phone_news_watch(&moved);
    moved.forget();
    rx
}

/// This phone's address at the Firebase project a server named.
pub async fn push_token(config: String) -> Result<String, String> {
    let said = phone_token(config).await.map_err(|e| e.dyn_ref::<js_sys::Error>().map_or_else(|| "Firebase did not answer.".into(), |e| String::from(e.message())))?;
    said.as_string().ok_or_else(|| "Firebase did not answer.".into())
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
export function keyboard_watch(moved) {
  if (!globalThis.DaedalusPhone?.followsKeyboard?.()) return false
  // The page keeps its size under this keyboard, and GPUI reads here that its size says nothing about one.
  const meta = document.querySelector("meta[name=viewport]")
  if (meta) meta.content = meta.content.replace("resizes-content", "overlays-content")
  globalThis.daedalusKeyboard = moved
  return true
}
"#)]
extern "C" {
    fn keyboard_watch(moved: &Closure<dyn FnMut(f32, bool)>) -> bool;
}

thread_local! {
    static KEYBOARD: std::cell::Cell<Option<f32>> = const { std::cell::Cell::new(None) };
}

/// In the Android app: how much of the page the keyboard covers now, wherever it is on its way.
/// A browser only says where it is going.
pub fn keyboard() -> Option<f32> {
    KEYBOARD.get()
}

/// Each time it has moved, and whether it has gone for good.
pub fn keyboard_moves() -> futures::channel::mpsc::UnboundedReceiver<bool> {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    let moved = Closure::<dyn FnMut(f32, bool)>::new(move |height, closed| {
        KEYBOARD.set(Some(height));
        let _ = tx.unbounded_send(closed);
    });
    if keyboard_watch(&moved) {
        KEYBOARD.set(Some(0.));
        moved.forget();
    }
    rx
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
const GUARD = "daedalus:back"
// One entry over the page's own, for Back to take instead of the page.
const guard = () => { if (history.state !== GUARD) history.pushState(GUARD, "") }
export function back_watch(press) {
  // The Android app asks first, and leaves by itself when nobody answers (`MainActivity.java`).
  globalThis.daedalusBack = () => { press(); return true }
  if (globalThis.DaedalusPhone) return
  // A browser's Back passes over an entry that was made before anybody touched the page.
  addEventListener("pointerup", guard, true)
  addEventListener("keydown", guard, true)
  addEventListener("popstate", () => { if (history.state !== GUARD) press() })
}
export const back_stay = () => { if (!globalThis.DaedalusPhone) guard() }
export function back_leave() {
  if (globalThis.DaedalusPhone) globalThis.DaedalusPhone.leave?.()
  else history.back()
}
"#)]
extern "C" {
    fn back_watch(press: &Closure<dyn FnMut()>);
    /// The press was used, and there may be another.
    pub fn back_stay();
    /// There was nothing to go back from: out of the app, or to the page before this one.
    pub fn back_leave();
}

/// Each press of the phone's Back or the browser's. Every one is answered with `back_stay` or `back_leave`.
pub fn backs() -> futures::channel::mpsc::UnboundedReceiver<()> {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    let press = Closure::<dyn FnMut()>::new(move || {
        let _ = tx.unbounded_send(());
    });
    back_watch(&press);
    press.forget();
    rx
}

pub fn reload() {
    if let Some(window) = web_sys::window() {
        let _ = window.location().reload();
    }
}

/// Save bytes as a file, the way a download link does.
pub fn download(name: &str, bytes: &[u8]) -> Option<()> {
    let parts = js_sys::Array::of1(&js_sys::Uint8Array::from(bytes));
    let blob = web_sys::Blob::new_with_u8_array_sequence(&parts).ok()?;
    let url = web_sys::Url::create_object_url_with_blob(&blob).ok()?;
    let link = web_sys::window()?.document()?.create_element("a").ok()?.dyn_into::<web_sys::HtmlElement>().ok()?;
    link.set_attribute("href", &url).ok()?;
    link.set_attribute("download", name).ok()?;
    link.click();
    let _ = web_sys::Url::revoke_object_url(&url);
    Some(())
}

/// Open bytes in a tab of their own.
pub fn show(bytes: &[u8], mime: &str) -> Option<()> {
    let options = web_sys::BlobPropertyBag::new();
    options.set_type(mime);
    let parts = js_sys::Array::of1(&js_sys::Uint8Array::from(bytes));
    let blob = web_sys::Blob::new_with_u8_array_sequence_and_options(&parts, &options).ok()?;
    let url = web_sys::Url::create_object_url_with_blob(&blob).ok()?;
    web_sys::window()?.open_with_url_and_target(&url, "_blank").ok()?.map(|_| ())
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
// The server takes 25 MB, and the piece that crosses the line still has to fit.
const MOST = 25 * 1024 * 1024 - 256 * 1024
let note
const speech = () => globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition
const records = () => !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined"
// What the recogniser's own names for a failure come to.
const TROUBLE = {
  "not-allowed": "Microphone access was refused.",
  "service-not-allowed": "This browser does not allow speech recognition here. Pick a voice model in Settings, AI helpers.",
  "audio-capture": "The browser could not record from the microphone.",
  "network": "The browser could not reach its speech service.",
}
async function explain(error) {
  // Chrome says "not-allowed" as well when there is no microphone to allow.
  const all = ["not-allowed", "audio-capture"].includes(error) && (await navigator.mediaDevices?.enumerateDevices().catch(() => undefined))
  if (all && !all.some((d) => d.kind === "audioinput")) return "No microphone was found."
  return TROUBLE[error] ?? `The browser's speech recognition failed (${error}).`
}
// Off a secure page a browser gives nobody the microphone.
export const voice_can = () => isSecureContext && (records() || !!speech())
export async function voice_start(record) {
  voice_drop()
  const mine = (note = { over: false, at: 0, words: "", pieces: [] })
  if (!(record && records())) {
    const Speech = speech()
    if (!Speech) {
      note = undefined
      throw new Error("This browser has no speech recognition. Pick a voice model in Settings, AI helpers.")
    }
    const own = (mine.speech = new Speech())
    own.continuous = true
    own.lang = navigator.language
    own.onresult = (e) => {
      mine.words = [...e.results].map((r) => r[0].transcript).join(" ")
      mine.at = performance.now()
    }
    // "no-speech" is no failure: nobody spoke, and that is said already.
    own.onerror = ({ error }) => { if (error !== "no-speech") mine.trouble = error }
    mine.ended = new Promise((done) => { own.onend = () => { mine.over = true; done() } })
    own.start()
    return
  }
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  } catch (e) {
    if (note === mine) note = undefined
    throw new Error(e.name === "NotAllowedError" ? "Microphone access was refused." : e.message)
  }
  // Ended while the microphone was still opening: nothing was said.
  if (note !== mine) return stream.getTracks().forEach((t) => t.stop())
  mine.stream = stream
  try {
    mine.sound = new AudioContext()
    mine.ear = mine.sound.createAnalyser()
    mine.ear.fftSize = 1024
    mine.sound.createMediaStreamSource(stream).connect(mine.ear)
  } catch { mine.ear = undefined }
  const own = (mine.recorder = new MediaRecorder(stream))
  let size = 0
  own.ondataavailable = (e) => {
    if (!e.data.size) return
    mine.pieces.push(e.data)
    size += e.data.size
    if (size >= MOST && own.state === "recording") own.stop()
  }
  mine.ended = new Promise((done) => { own.onstop = () => { mine.over = true; quiet(mine); done() } })
  own.start(250)
}
function quiet(mine) {
  mine.stream?.getTracks().forEach((t) => t.stop())
  mine.sound?.close().catch(() => {})
  mine.sound = mine.ear = undefined
}
export async function voice_stop() {
  const mine = note
  note = undefined
  if (mine?.speech) {
    if (!mine.over) {
      mine.speech.stop()
      await Promise.race([mine.ended, new Promise((done) => setTimeout(done, 1500))])
    }
    // What was heard before it failed is still what was said.
    if (mine.trouble && !mine.words.trim()) throw new Error(await explain(mine.trouble))
    return mine.words
  }
  if (!mine?.recorder) return ""
  if (mine.recorder.state !== "inactive") mine.recorder.stop()
  await mine.ended
  if (!mine.pieces.length) return ""
  const mime = (mine.recorder.mimeType || "audio/webm").split(";")[0]
  return [new Uint8Array(await new Blob(mine.pieces).arrayBuffer()), mime]
}
export function voice_drop() {
  const mine = note
  note = undefined
  if (!mine) return
  if (mine.speech) mine.speech.abort()
  if (mine.recorder && mine.recorder.state !== "inactive") mine.recorder.stop()
  quiet(mine)
}
const WAVE = new Float32Array(1024)
function loudness(ear) {
  ear.getFloatTimeDomainData(WAVE)
  let sum = 0
  for (const v of WAVE) sum += v * v
  return Math.min(1, Math.sqrt(sum / WAVE.length) * 4)
}
export const voice_level = () => (note?.ear ? loudness(note.ear) : undefined)

// ---- a conversation: the microphone as it is spoken into, and a voice that is played as it comes ----

// Runs where the sound is. It makes what the device gives into as many samples a second as are asked for, each the
// mean of those it stands for, and hands them over 40 ms at a time.
const EAR = `registerProcessor("line-ear", class extends AudioWorkletProcessor {
  constructor() {
    super()
    this.port.onmessage = ({ data }) => { this.rate = data; this.piece = new Int16Array(data / 25); this.full = this.at = this.sum = this.count = 0 }
  }
  process([[sound]]) {
    if (!this.rate || !sound) return true
    const step = sampleRate / this.rate
    for (const v of sound) {
      this.sum += v
      this.count++
      for (this.at++; this.at >= step; this.at -= step) {
        if (this.count) { this.mean = this.sum / this.count; this.sum = this.count = 0 }
        this.piece[this.full++] = Math.max(-1, Math.min(1, this.mean)) * 32767
        if (this.full === this.piece.length) { this.port.postMessage(this.piece.slice().buffer); this.full = 0 }
      }
    }
    return true
  }
})`
let line, ears
export const line_can = () => isSecureContext && !!navigator.mediaDevices?.getUserMedia && typeof AudioWorkletNode !== "undefined"
export async function line_open(take) {
  line_close()
  const mine = (line = { said: new Set(), until: 0, rate: 24000 })
  try {
    const sound = (mine.sound = new AudioContext({ latencyHint: "interactive" }))
    void sound.resume()
    // The voice comes out of the same device, and must not be taken for the person's.
    mine.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
    await sound.audioWorklet.addModule((ears ??= URL.createObjectURL(new Blob([EAR], { type: "text/javascript" }))))
    if (line !== mine) throw new Error("It was closed again.")
    const meter = () => { const m = sound.createAnalyser(); m.fftSize = 1024; return m }
    const from = sound.createMediaStreamSource(mine.stream)
    mine.worklet = new AudioWorkletNode(sound, "line-ear", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" })
    mine.worklet.port.onmessage = ({ data }) => line === mine && take(new Uint8Array(data))
    from.connect((mine.ear = meter()))
    from.connect(mine.worklet)
    ;(mine.mouth = meter()).connect(sound.destination)
    for (const t of mine.stream.getAudioTracks()) t.onended = () => line === mine && take("The microphone went away.")
  } catch (e) {
    shut(mine)
    if (line === mine) line = undefined
    if (e.name === "NotFoundError") throw new Error("No microphone was found.")
    throw e.name === "NotAllowedError" ? new Error("Microphone access was refused.") : e
  }
}
function shut(mine) {
  for (const t of mine.stream?.getTracks() ?? []) { t.onended = null; t.stop() }
  mine.sound?.close().catch(() => {})
}
export function line_close() {
  if (line) shut(line)
  line = undefined
}
export function line_start(input, output) {
  if (!line) return
  line.rate = output
  line.worklet.port.postMessage(input)
}
export function line_play(bytes) {
  const mine = line, pcm = new Int16Array(bytes.slice(0, bytes.length & ~1).buffer)
  if (!mine || !pcm.length) return
  const clip = mine.sound.createBuffer(1, pcm.length, mine.rate), to = clip.getChannelData(0)
  for (let n = 0; n < pcm.length; n++) to[n] = pcm[n] / 32768
  const piece = mine.sound.createBufferSource()
  piece.buffer = clip
  piece.connect(mine.mouth)
  // One right after the other. The first waits a moment, so that a late second one leaves no gap.
  const at = Math.max(mine.until, mine.sound.currentTime + (mine.said.size ? 0 : 0.08))
  piece.start(at)
  mine.until = at + clip.duration
  mine.said.add(piece)
  piece.onended = () => mine.said.delete(piece)
}
export function line_silence() {
  if (!line) return
  for (const piece of line.said) { piece.onended = null; piece.stop() }
  line.said.clear()
  line.until = 0
}
// A track that is off gives silence, which the model needs to hear that somebody has finished.
export function line_mute(on) { for (const t of line?.stream?.getAudioTracks() ?? []) t.enabled = !on }
export const line_ear = () => (line?.ear ? loudness(line.ear) : 0)
export const line_mouth = () => (line?.mouth && line.said.size ? loudness(line.mouth) : 0)
export const line_left = () => (line?.said.size ? Math.max(0, line.until - line.sound.currentTime) * 1000 : 0)
export const voice_silent = () => (note?.speech && note.at ? performance.now() - note.at : undefined)
export const voice_over = () => !!note?.over
export const voice_hold = () => new Promise((done) => {
  // From the press itself: what it started may have kept the page busy since.
  const from = globalThis.event?.type === "keydown" ? globalThis.event.timeStamp : performance.now()
  const up = (e) => {
    removeEventListener("keyup", up, true)
    removeEventListener("blur", up)
    done(e.timeStamp - from)
  }
  addEventListener("keyup", up, true)
  addEventListener("blur", up)
})
export const voice_buzz = (pattern) => void navigator.vibrate?.([...pattern])
// A page nobody has touched yet is not allowed a sound, and what it asked for then would come later.
export function voice_cue(notes) {
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return
  try {
    const sound = new AudioContext(), from = sound.currentTime + 0.02, all = [...notes]
    all.forEach((note, n) => {
      const tone = sound.createOscillator(), loud = sound.createGain(), at = from + n * 0.12
      tone.frequency.value = note
      loud.gain.setValueAtTime(0.0001, at)
      loud.gain.exponentialRampToValueAtTime(0.12, at + 0.01)
      loud.gain.exponentialRampToValueAtTime(0.0001, at + 0.18)
      tone.connect(loud).connect(sound.destination)
      tone.start(at)
      tone.stop(at + 0.2)
      if (n === all.length - 1) tone.onended = () => void sound.close()
    })
  } catch {}
}
export function voice_chirp() {
  try {
    const sound = new AudioContext(), tone = sound.createOscillator(), loud = sound.createGain(), now = sound.currentTime
    tone.frequency.value = 880
    loud.gain.setValueAtTime(0.0001, now)
    loud.gain.exponentialRampToValueAtTime(0.12, now + 0.01)
    loud.gain.exponentialRampToValueAtTime(0.0001, now + 0.06)
    tone.connect(loud).connect(sound.destination)
    tone.start()
    tone.stop(now + 0.07)
    tone.onended = () => void sound.close()
  } catch {}
}
"#)]
extern "C" {
    fn voice_can() -> bool;
    #[wasm_bindgen::prelude::wasm_bindgen(catch)]
    async fn voice_start(record: bool) -> Result<wasm_bindgen::JsValue, wasm_bindgen::JsValue>;
    #[wasm_bindgen::prelude::wasm_bindgen(catch)]
    async fn voice_stop() -> Result<wasm_bindgen::JsValue, wasm_bindgen::JsValue>;
    fn voice_drop();
    fn voice_level() -> Option<f64>;
    fn voice_silent() -> Option<f64>;
    fn voice_over() -> bool;
    fn voice_hold() -> js_sys::Promise;
    fn voice_buzz(pattern: &[u32]);
    fn voice_chirp();
    fn voice_cue(notes: &[f32]);

    fn line_can() -> bool;
    #[wasm_bindgen::prelude::wasm_bindgen(catch)]
    async fn line_open(take: &wasm_bindgen::JsValue) -> Result<wasm_bindgen::JsValue, wasm_bindgen::JsValue>;
    fn line_close();
    fn line_start(input: u32, output: u32);
    fn line_play(bytes: &[u8]);
    fn line_silence();
    fn line_mute(on: bool);
    fn line_ear() -> f64;
    fn line_mouth() -> f64;
    fn line_left() -> f64;
}

/// Whether this page can be spoken with, and not only listen.
pub fn talks() -> bool {
    line_can()
}

/// The microphone and the voice of a conversation (`voice::Line`). A page has one at a time.
pub struct Wire {
    _take: Closure<dyn FnMut(wasm_bindgen::JsValue)>,
}

impl Wire {
    pub async fn open(tell: futures::channel::mpsc::UnboundedSender<Result<Vec<u8>, String>>) -> Result<Self, String> {
        let take = Closure::<dyn FnMut(wasm_bindgen::JsValue)>::new(move |piece: wasm_bindgen::JsValue| {
            let _ = tell.unbounded_send(match piece.as_string() {
                Some(why) => Err(why),
                None => Ok(js_sys::Uint8Array::new(&piece).to_vec()),
            });
        });
        line_open(take.as_ref()).await.map_err(why)?;
        Ok(Self { _take: take })
    }
    pub fn start(&self, input: u32, output: u32) {
        line_start(input, output);
    }
    pub fn play(&self, sound: &[u8]) {
        line_play(sound);
    }
    pub fn silence(&self) {
        line_silence();
    }
    pub fn mute(&self, on: bool) {
        line_mute(on);
    }
    pub fn ear(&self) -> f32 {
        line_ear() as f32
    }
    pub fn mouth(&self) -> f32 {
        line_mouth() as f32
    }
    pub fn left(&self) -> f32 {
        line_left() as f32
    }
}

impl Drop for Wire {
    fn drop(&mut self) {
        line_close();
    }
}

fn why(error: wasm_bindgen::JsValue) -> String {
    error.dyn_ref::<js_sys::Error>().map_or("The microphone would not start.".into(), |e| String::from(e.message()))
}

/// Whether this page can listen at all.
pub fn can() -> bool {
    thread_local! {
        static CAN: bool = voice_can();
    }
    CAN.with(|can| *can)
}

/// Start to listen: a recording for the server, or the browser's own recognition.
pub async fn listen(record: bool) -> Result<(), String> {
    voice_start(record).await.map(|_| ()).map_err(why)
}

/// End it, and what was said.
pub async fn heard() -> Result<Heard, String> {
    let value = voice_stop().await.map_err(why)?;
    Ok(match value.as_string() {
        Some(words) => Heard::Words(words),
        None => {
            let pair = js_sys::Array::from(&value);
            Heard::Audio(std::rc::Rc::new(Clip { bytes: js_sys::Uint8Array::new(&pair.get(0)).to_vec(), mime: pair.get(1).as_string().unwrap_or_default() }))
        }
    })
}

/// End it, and forget what was said.
pub fn hush() {
    voice_drop();
}

/// How loud it is now, from 0 to 1. The browser's own recognition does not say.
pub fn level() -> Option<f32> {
    voice_level().map(|v| v as f32)
}

/// How long ago the browser's own recognition last heard a phrase.
pub fn silent() -> Option<i64> {
    voice_silent().map(|v| v as i64)
}

/// It ended by itself: the browser gave up, or the recording is as long as it may be.
pub fn over() -> bool {
    voice_over()
}

/// Once a key that is down now comes up, or the page loses the keyboard: how long it was down. It is
/// listened for from the call on, not from when the answer is first waited for.
pub fn let_go() -> impl Future<Output = i64> {
    let up = JsFuture::from(voice_hold());
    async move { up.await.ok().and_then(|ms| ms.as_f64()).unwrap_or_default() as i64 }
}

pub fn buzz(pattern: &[u32]) {
    voice_buzz(pattern);
}

/// A few short tones, one after another, each by its pitch.
pub fn cue(notes: &[f32]) {
    voice_cue(notes);
}

/// A short tone, for somebody who is not looking.
pub fn chirp() {
    voice_chirp();
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
let moved, wanted = false, on = false
const pull = { x: 0, y: 0, z: 0 }
function feel(e) {
  let { x, y, z } = e.acceleration ?? {}
  if (x == null || y == null || z == null) {
    // Only with gravity in it, which is what stays the same.
    const g = e.accelerationIncludingGravity
    if (g?.x == null || g.y == null || g.z == null) return
    for (const side of ["x", "y", "z"]) pull[side] = 0.9 * pull[side] + 0.1 * g[side]
    ;[x, y, z] = [g.x - pull.x, g.y - pull.y, g.z - pull.z]
  }
  moved(e.timeStamp, x, y, z, e.rotationRate?.gamma ?? 0)
}
function settle() {
  const should = !!moved && wanted && document.visibilityState === "visible"
  if (should === on) return
  on = should
  if (on) addEventListener("devicemotion", feel)
  else removeEventListener("devicemotion", feel)
}
export function motion_watch(tell) {
  moved = tell
  document.addEventListener("visibilitychange", settle)
  settle()
}
export function motion_want(yes) {
  wanted = yes
  settle()
}
export const motion_there = () => typeof DeviceMotionEvent !== "undefined"
export async function motion_leave() {
  if (typeof DeviceMotionEvent === "undefined") return false
  if (!DeviceMotionEvent.requestPermission) return true
  try { return (await DeviceMotionEvent.requestPermission()) === "granted" } catch { return false }
}
"#)]
extern "C" {
    fn motion_watch(tell: &Closure<dyn FnMut(f64, f32, f32, f32, f32)>);
    fn motion_want(yes: bool);
    fn motion_there() -> bool;
    async fn motion_leave() -> wasm_bindgen::JsValue;
}

/// How the phone is moved, while that is wanted and the page is on screen.
pub fn motions() -> futures::channel::mpsc::UnboundedReceiver<crate::gesture::Sample> {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    let tell = Closure::<dyn FnMut(f64, f32, f32, f32, f32)>::new(move |t, x, y, z, turn| {
        let _ = tx.unbounded_send(crate::gesture::Sample { t, push: [x, y, z], turn });
    });
    motion_watch(&tell);
    tell.forget();
    rx
}

pub fn motion_on(yes: bool) {
    motion_want(yes);
}

pub fn motion_can() -> bool {
    motion_there()
}

/// Ask for leave to read it, which an iPhone wants inside a tap.
pub async fn motion_ask() -> bool {
    motion_leave().await.as_bool().unwrap_or(false)
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
const frames = new Map()
let next = 0
export function frame_open(kind, bytes, mime) {
  let node, url
  if (kind === "html") {
    node = document.createElement("iframe")
    // Scripts yes, the app's origin no.
    node.sandbox = "allow-scripts allow-forms allow-popups"
    node.referrerPolicy = "no-referrer"
    node.srcdoc = new TextDecoder().decode(bytes)
    node.style.background = "white"
  } else {
    url = URL.createObjectURL(new Blob([bytes], { type: mime }))
    node = document.createElement(kind === "video" ? "video" : kind === "audio" ? "audio" : kind === "image" ? "img" : "iframe")
    if (kind === "video") { node.controls = true; node.style.background = "black" }
    if (kind === "audio") node.controls = true
    if (kind === "image") node.style.objectFit = "scale-down"
    node.src = url
  }
  // A hair short of solid: under a solid frame Chrome leaves out the canvas, and more of it than the frame covers.
  Object.assign(node.style, { opacity: "0.999", position: "fixed", border: "0", margin: "0", visibility: "hidden", zIndex: "1" })
  document.body.append(node)
  frames.set(++next, { node, url })
  return next
}
export function frame_place(id, x, y, w, h, shown) {
  const node = frames.get(id)?.node
  if (!node) return
  Object.assign(node.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px", visibility: shown ? "visible" : "hidden" })
}
export function frame_close(id) {
  const held = frames.get(id)
  if (!held) return
  held.node.remove()
  if (held.url) URL.revokeObjectURL(held.url)
  frames.delete(id)
}
"#)]
extern "C" {
    fn frame_open(kind: &str, bytes: &[u8], mime: &str) -> u32;
    fn frame_place(id: u32, x: f32, y: f32, w: f32, h: f32, shown: bool);
    fn frame_close(id: u32);
}

/// Something the browser draws better than this app can: it lies over the canvas where it is put,
/// and goes when it is let go of.
pub struct Frame(u32);

impl Frame {
    /// `kind` is "pdf", "video", "audio", "html" or "image".
    pub fn open(kind: &str, bytes: &[u8], mime: &str) -> Self {
        Self(frame_open(kind, bytes, mime))
    }
    pub fn place(&self, at: gpui_kit::Bounds<gpui_kit::Pixels>, shown: bool) {
        let n = |p: gpui_kit::Pixels| f32::from(p);
        frame_place(self.0, n(at.origin.x), n(at.origin.y), n(at.size.width), n(at.size.height), shown);
    }
}

impl Drop for Frame {
    fn drop(&mut self) {
        frame_close(self.0);
    }
}

#[wasm_bindgen::prelude::wasm_bindgen(inline_js = r#"
let room, pen
export async function picture_decode(bytes) {
  const picture = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }))
  const { width, height } = picture
  if (!room || room.width !== width || room.height !== height) {
    room = new OffscreenCanvas(width, height)
    pen = room.getContext("2d", { willReadFrequently: true })
  }
  pen.drawImage(picture, 0, 0)
  picture.close()
  const { data } = pen.getImageData(0, 0, width, height)
  return { width, height, data: new Uint8Array(data.buffer) }
}
const work = async ({ data: { id, bytes, most } }) => {
  try {
    let picture = await createImageBitmap(new Blob([bytes]))
    const part = Math.min(1, most / Math.max(picture.width, picture.height))
    const width = Math.round(picture.width * part), height = Math.round(picture.height * part)
    const pen = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })
    pen.imageSmoothingQuality = "medium"
    pen.drawImage(picture, 0, 0, width, height)
    picture.close()
    const { buffer } = pen.getImageData(0, 0, width, height).data
    postMessage({ id, width, height, buffer }, [buffer])
  } catch (e) {
    postMessage({ id, failed: String(e) })
  }
}
// The browser takes a picture smaller and reads it back on the thread that asks, so that is one of its own.
let hand, last = 0
const asked = new Map()
export function picture_within(bytes, most) {
  if (!hand) {
    hand = new Worker(URL.createObjectURL(new Blob([`onmessage = ${work}`], { type: "text/javascript" })))
    hand.onmessage = ({ data: { id, failed, width, height, buffer } }) => {
      const { done, fail } = asked.get(id)
      asked.delete(id)
      if (failed) fail(failed)
      else done({ width, height, data: new Uint8Array(buffer) })
    }
    hand.onerror = (e) => {
      asked.forEach(({ fail }) => fail(e.message))
      asked.clear()
    }
  }
  const own = bytes.slice()
  return new Promise((done, fail) => {
    asked.set(++last, { done, fail })
    hand.postMessage({ id: last, bytes: own, most }, [own.buffer])
  })
}
export function finger() { return matchMedia("(pointer: coarse)").matches }
"#)]
extern "C" {
    #[wasm_bindgen::prelude::wasm_bindgen(catch)]
    async fn picture_decode(bytes: Vec<u8>) -> Result<wasm_bindgen::JsValue, wasm_bindgen::JsValue>;
    #[wasm_bindgen::prelude::wasm_bindgen(catch)]
    async fn picture_within(bytes: &[u8], most: u32) -> Result<wasm_bindgen::JsValue, wasm_bindgen::JsValue>;
    pub fn finger() -> bool;
}

/// A JPEG as its pixels. The browser's own decoder does it off the page's thread, and much faster
/// than one compiled into the page would.
pub async fn decode(bytes: Vec<u8>) -> Option<(u32, u32, Vec<u8>)> {
    pixels(picture_decode(bytes).await.ok()?)
}

/// Any still picture the browser knows, no longer than `most` on its longer side.
pub async fn decode_within(bytes: &[u8], most: u32) -> Option<(u32, u32, Vec<u8>)> {
    pixels(picture_within(bytes, most).await.ok()?)
}

fn pixels(made: wasm_bindgen::JsValue) -> Option<(u32, u32, Vec<u8>)> {
    let read = |key: &str| js_sys::Reflect::get(&made, &key.into()).ok();
    let side = |key: &str| read(key)?.as_f64().map(|n| n as u32);
    Some((side("width")?, side("height")?, js_sys::Uint8Array::new(&read("data")?).to_vec()))
}
