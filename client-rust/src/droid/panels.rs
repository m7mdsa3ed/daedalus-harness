//! What Android draws better than this app can, laid over it: a page, a film, a sound. The Java half is
//! `Panels.java`, which puts a WebView over the window for each. The screen recorder is `recorder/droid.rs`.

use super::bridge;
use gpui_kit::{Bounds, Pixels};
use std::{
    cell::Cell,
    path::PathBuf,
    sync::{
        Once,
        atomic::{AtomicU32, Ordering},
    },
};

/// What of the app can lie over the page.
#[derive(Clone, Copy)]
pub enum Over {
    Drawer = 1,
    Assistant = 2,
    Tabs = 4,
    Sheet = 8,
}

/// Android's views are over everything GPUI draws, so those of the page are put away while anything lies over it.
pub fn cover(by: Over, on: bool) {
    static OVER: AtomicU32 = AtomicU32::new(0);
    let bit = by as u32;
    let before = if on { OVER.fetch_or(bit, Ordering::Relaxed) } else { OVER.fetch_and(!bit, Ordering::Relaxed) };
    let after = if on { before | bit } else { before & !bit };
    if (before == 0) != (after == 0) {
        bridge::call("Panels", "cover", if after == 0 { "0" } else { "1" }, &[]);
    }
}

/// Something that lies over the app where it is put, and goes when it is let go of.
pub struct Frame {
    id: u32,
    /// What it shows. It is handed over as a file, so that a large film is not copied into Java's memory.
    file: PathBuf,
    at: Cell<Option<(Bounds<Pixels>, bool)>>,
}

impl Frame {
    /// `kind` is "pdf", "video", "audio", "html" or "image", and "recorder" for the recorder's own page.
    pub fn open(kind: &str, bytes: &[u8], mime: &str) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(1);
        static EMPTIED: Once = Once::new();
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let room = PathBuf::from(std::env::var_os("DAEDALUS_CLIENT_DIR").unwrap_or_default()).join("frames");
        // What a process that was ended left behind.
        EMPTIED.call_once(|| _ = std::fs::remove_dir_all(&room));
        let file = room.join(id.to_string());
        match std::fs::create_dir_all(&room).and_then(|()| std::fs::write(&file, bytes)) {
            Ok(()) => _ = bridge::call("Panels", "open", &format!("{id}\n{kind}\n{mime}\n{}", file.display()), &[]),
            Err(error) => log::error!("nothing to show: {error}"),
        }
        Self { id, file, at: Cell::new(None) }
    }

    pub fn place(&self, at: Bounds<Pixels>, shown: bool) {
        // Said each time it is drawn, and Android need only hear what changed.
        if self.at.replace(Some((at, shown))) == Some((at, shown)) {
            return;
        }
        let n = |p: Pixels| f32::from(p);
        let said = format!("{},{},{},{},{},{shown}", self.id, n(at.origin.x), n(at.origin.y), n(at.size.width), n(at.size.height));
        bridge::call("Panels", "place", &said, &[]);
    }

    /// It is in something that lies over the page itself, a sheet, and stays in sight there.
    pub fn lift(&self) {
        bridge::call("Panels", "lift", &self.id.to_string(), &[]);
    }

    /// Run a script in it, once it has loaded.
    pub fn run(&self, script: &str) {
        bridge::call("Panels", "run", &format!("{}\n{script}", self.id), &[]);
    }
}

impl Drop for Frame {
    fn drop(&mut self) {
        bridge::call("Panels", "close", &self.id.to_string(), &[]);
        let _ = std::fs::remove_file(&self.file);
    }
}
