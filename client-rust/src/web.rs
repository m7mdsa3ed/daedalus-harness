//! What only a browser page has to be asked for.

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

/// The page behind the canvas, in the app's own colour: whenever the canvas has nothing in it yet,
/// right after it was given another size, this is what is seen.
pub fn ground(color: gpui_kit::Hsla) {
    let color = gpui_kit::Rgba::from(color);
    let [r, g, b] = [color.r, color.g, color.b].map(|v| (v * 255.).round() as u8);
    let color = format!("rgb({r}, {g}, {b})");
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
let recorder, chunks, stream, heard, listening
export async function voice_start(record) {
  if (!record) {
    const Speech = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition
    if (!Speech) throw new Error("This browser has no speech recognition. Pick a voice model in Settings, AI helpers.")
    heard = ""
    listening = new Speech()
    listening.continuous = true
    listening.lang = navigator.language
    listening.onresult = (e) => { heard = [...e.results].map((r) => r[0].transcript).join(" ") }
    listening.start()
    return
  }
  stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  chunks = []
  recorder = new MediaRecorder(stream)
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data) }
  recorder.start(250)
}
export async function voice_stop() {
  if (listening) {
    const own = listening
    listening = undefined
    await new Promise((done) => { own.onend = done; own.stop(); setTimeout(done, 1500) })
    return heard
  }
  if (!recorder) return ""
  const own = recorder
  recorder = undefined
  await new Promise((done) => { own.onstop = done; own.stop() })
  stream.getTracks().forEach((t) => t.stop())
  return new Uint8Array(await new Blob(chunks, { type: own.mimeType }).arrayBuffer())
}
"#)]
extern "C" {
    #[wasm_bindgen::prelude::wasm_bindgen(catch)]
    async fn voice_start(record: bool) -> Result<wasm_bindgen::JsValue, wasm_bindgen::JsValue>;
    #[wasm_bindgen::prelude::wasm_bindgen(catch)]
    async fn voice_stop() -> Result<wasm_bindgen::JsValue, wasm_bindgen::JsValue>;
}

fn why(error: wasm_bindgen::JsValue) -> String {
    error.dyn_ref::<js_sys::Error>().map_or("The microphone would not start.".into(), |e| String::from(e.message()))
}

/// What a voice note came to: a recording for the server to read, or the browser's own words.
pub enum Heard {
    Audio(Vec<u8>),
    Words(String),
}

pub async fn listen(record: bool) -> Result<(), String> {
    voice_start(record).await.map(|_| ()).map_err(why)
}

pub async fn heard() -> Result<Heard, String> {
    let value = voice_stop().await.map_err(why)?;
    Ok(match value.as_string() {
        Some(words) => Heard::Words(words),
        None => Heard::Audio(js_sys::Uint8Array::new(&value).to_vec()),
    })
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
export function finger() { return matchMedia("(pointer: coarse)").matches }
"#)]
extern "C" {
    #[wasm_bindgen::prelude::wasm_bindgen(catch)]
    async fn picture_decode(bytes: Vec<u8>) -> Result<wasm_bindgen::JsValue, wasm_bindgen::JsValue>;
    pub fn finger() -> bool;
}

/// A JPEG as its pixels. The browser's own decoder does it off the page's thread, and much faster
/// than one compiled into the page would.
pub async fn decode(bytes: Vec<u8>) -> Option<(u32, u32, Vec<u8>)> {
    let made = picture_decode(bytes).await.ok()?;
    let read = |key: &str| js_sys::Reflect::get(&made, &key.into()).ok();
    let side = |key: &str| read(key)?.as_f64().map(|n| n as u32);
    Some((side("width")?, side("height")?, js_sys::Uint8Array::new(&read("data")?).to_vec()))
}
