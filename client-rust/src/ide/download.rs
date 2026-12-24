//! Files going from the project to this device: as they are on disk, a folder as a zip, or a file as a
//! commit had it.

use super::nav::name;
use crate::{disk, float::Item, i, net::encode, store::{Tone, store}};
use gpui_kit::*;

/// A server that has no such route is not asked.
pub fn offered(cx: &App) -> bool {
    store(cx).read(cx).has("fileDownload")
}

pub fn get(project: &str, path: &str, rev: Option<&str>, folder: bool, cx: &mut App) {
    let Some(server) = store(cx).read(cx).server().cloned() else { return };
    let at = rev.map_or(String::new(), |rev| format!("&rev={}", encode(rev)));
    let route = format!("/api/projects/{project}/file-download?path={}{at}", encode(path));
    let called = if folder { format!("{}.zip", name(path)) } else { name(path).to_string() };
    cx.spawn(async move |cx| {
        let failed = match crate::net::raw(&server, &route).await {
            Ok(bytes) => cx.update(|cx| disk::save(&called, bytes, cx)).await.err(),
            Err(error) => Some(error.to_string()),
        };
        if let Some(why) = failed {
            cx.update(|cx| store(cx).update(cx, |s, cx| s.toast(Tone::Error, &format!("Couldn't download {called}"), &why, cx)));
        }
    })
    .detach();
}

/// The line of a menu that does it.
pub fn item(label: &'static str, project: String, path: String, rev: Option<String>, folder: bool) -> Item {
    Item::new(label).glyph(i!("download")).on_click(move |_, _, cx| get(&project, &path, rev.as_deref(), folder, cx))
}
