//! Files in and out: the pickers, the camera, what is pasted, and what is saved or handed to another app.
//! The Java half is `Files.java`. The names and types are `src/web.rs`'s.

use super::bridge;
use futures::{Stream, StreamExt, channel::oneshot};
use std::sync::atomic::{AtomicU32, Ordering};

/// The way to a file from the folder that was picked, its name, its type and its bytes.
type Chosen = (String, String, String, Vec<u8>);

/// One file of what was asked under `id`, or `None` at its end. `None` altogether is of another asking.
fn part(id: &str, said: &bridge::Said) -> Option<Option<Chosen>> {
    let mut fields = said.text.split('\u{1f}');
    (fields.next() == Some(id)).then(|| Some((fields.next()?.into(), fields.next()?.into(), fields.next()?.into(), said.bytes.clone())))
}

/// Ask one of `Files.java`'s pickers, and gather what it gives until it says there is no more.
fn pick(how: &str) -> impl Future<Output = Vec<Chosen>> + use<> {
    static ASKED: AtomicU32 = AtomicU32::new(0);
    let id = ASKED.fetch_add(1, Ordering::Relaxed).to_string();
    let mine = id.clone();
    let mut said = bridge::listen(&["files"], move |said| part(&mine, said));
    let asked = bridge::call("Files", how, &id, &[]).is_some();
    async move {
        let mut out = Vec::new();
        while asked && let Some(part) = said.next().await {
            match part {
                Some(Some(file)) => out.push(file),
                Some(None) => break,
                None => {}
            }
        }
        out
    }
}

fn unfiled(picked: impl Future<Output = Vec<Chosen>>) -> impl Future<Output = Vec<(String, String, Vec<u8>)>> {
    async move { picked.await.into_iter().map(|(_, name, mime, bytes)| (name, mime, bytes)).collect() }
}

/// Files the reader picks: name, type and bytes. Empty when the picker is dismissed.
pub fn pick_files() -> impl Future<Output = Vec<(String, String, Vec<u8>)>> {
    unfiled(pick("pick"))
}

/// The same for a folder and everything in it, each file with the way to it from that folder's name.
pub fn pick_from(folder: bool) -> impl Future<Output = Vec<Chosen>> {
    pick(if folder { "folder" } else { "pick" })
}

/// A picture from the camera, without going through the gallery.
pub fn take_photo() -> impl Future<Output = Vec<(String, String, Vec<u8>)>> {
    unfiled(pick("photo"))
}

/// Files being listened for, for as long as this is kept.
pub struct Pasting {
    _kept: oneshot::Sender<()>,
}

/// A pasted file: its name, its type, and its bytes unless they could not be read.
pub type Pasted = (String, String, Option<Vec<u8>>);

/// Listen for files pasted from the clipboard or put in by the keyboard. `wants` is asked as each one comes.
pub fn pasting(wants: impl Fn() -> bool + 'static) -> (Pasting, impl Stream<Item = Pasted> + Unpin) {
    let (kept, dropped) = oneshot::channel();
    let said = bridge::listen(&["pasted"], |said| {
        let mut fields = said.text.split('\u{1f}');
        let (name, mime) = (fields.next().unwrap_or_default(), fields.next().unwrap_or_default());
        (name.to_string(), mime.to_string(), fields.next().is_none().then(|| said.bytes.clone()))
    });
    (Pasting { _kept: kept }, said.filter(move |_| std::future::ready(wants())).take_until(dropped))
}

/// Ask for the files on the clipboard, which come to whoever is `pasting`. False when it holds none.
/// GPUI's own clipboard has only words on a phone.
pub fn paste() -> bool {
    bridge::call("Files", "paste", "", &[]).is_some()
}

/// Save bytes among the phone's downloads.
pub fn download(name: &str, bytes: &[u8]) -> Option<()> {
    bridge::call("Files", "download", name, bytes).map(drop)
}

/// Open bytes in the app the phone has for them. `mime` may be empty.
pub fn open(name: &str, mime: &str, bytes: &[u8]) -> Option<()> {
    bridge::call("Files", "open", &format!("{name}\u{1f}{mime}"), bytes).map(drop)
}

/// A still picture as its pixels, standing the way its camera says it was held, and no longer than `most` on its
/// longer side. Made away from the thread that draws.
pub async fn decode_within(bytes: &[u8], most: u32) -> Option<(u32, u32, Vec<u8>)> {
    let (made, told) = oneshot::channel();
    let bytes = bytes.to_vec();
    std::thread::spawn(move || made.send(within(bytes, most)));
    told.await.ok()?
}

fn within(bytes: Vec<u8>, most: u32) -> Option<(u32, u32, Vec<u8>)> {
    use image::ImageDecoder as _;
    let mut decoder = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format().ok()?.into_decoder().ok()?;
    let stands = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut image = image::DynamicImage::from_decoder(decoder).ok()?;
    if image.width().max(image.height()) > most {
        image = image.thumbnail(most, most);
    }
    image.apply_orientation(stands);
    let pixels = image.into_rgba8();
    Some((pixels.width(), pixels.height(), pixels.into_raw()))
}
