//! Files coming in from this device and going out to it, the same call on a desktop and in a page.

use gpui_kit::*;

pub struct Picked {
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

#[cfg(not(any(target_family = "wasm", target_os = "android")))]
pub fn pick(many: bool, cx: &mut App) -> Task<Vec<Picked>> {
    let picked = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: many, prompt: None });
    cx.background_executor().spawn(async move {
        let Ok(Ok(Some(paths))) = picked.await else { return Vec::new() };
        paths
            .into_iter()
            .filter_map(|path| {
                let name = path.file_name()?.to_string_lossy().into_owned();
                Some(Picked { mime: mime_of(&name).into(), bytes: std::fs::read(&path).ok()?, name })
            })
            .collect()
    })
}

#[cfg(any(target_family = "wasm", target_os = "android"))]
pub fn pick(_: bool, cx: &mut App) -> Task<Vec<Picked>> {
    let picked = crate::web::pick_files();
    cx.spawn(async move |_| picked.await.into_iter().map(|(name, mime, bytes)| Picked { name, mime, bytes }).collect())
}

/// Hand a file to the reader. The answer is why it did not work, when it did not.
#[cfg(not(any(target_family = "wasm", target_os = "android")))]
pub fn save(name: &str, bytes: Vec<u8>, cx: &mut App) -> Task<Result<(), String>> {
    let folder = dirs::download_dir().or_else(dirs::home_dir).unwrap_or_default();
    let place = cx.prompt_for_new_path(&folder, Some(name));
    cx.background_executor().spawn(async move {
        match place.await {
            Ok(Ok(Some(path))) => std::fs::write(path, bytes).map_err(|e| e.to_string()),
            Ok(Err(error)) => Err(error.to_string()),
            _ => Ok(()),
        }
    })
}

#[cfg(any(target_family = "wasm", target_os = "android"))]
pub fn save(name: &str, bytes: Vec<u8>, _: &mut App) -> Task<Result<(), String>> {
    Task::ready(crate::web::download(name, &bytes).ok_or_else(|| if cfg!(target_os = "android") { "The phone would not save it." } else { "The browser would not save it." }.to_string()))
}

/// What a file is, by its ending: a desktop is not told the way a browser is.
#[cfg(not(target_family = "wasm"))]
fn mime_of(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or_default().to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "json" => "application/json",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "md" | "markdown" => "text/markdown",
        "txt" | "log" => "text/plain",
        _ => "application/octet-stream",
    }
}

/// Files with the folders they were in, from the one that was picked or dropped.
pub type Filed = (Vec<String>, Picked);

/// Every file under these, whatever each of them is.
#[cfg(not(target_family = "wasm"))]
pub fn gather(roots: &[std::path::PathBuf]) -> Vec<Filed> {
    let mut out = Vec::new();
    let mut left: Vec<(Vec<String>, std::path::PathBuf)> = roots.iter().rev().map(|p| (Vec::new(), p.clone())).collect();
    while let Some((way, path)) = left.pop() {
        let Some(name) = path.file_name().map(|n| n.to_string_lossy().into_owned()) else { continue };
        // A link is not followed: it may lead back up.
        if path.is_dir() && !path.is_symlink() {
            let inside = [way, vec![name]].concat();
            left.extend(std::fs::read_dir(&path).into_iter().flatten().flatten().map(|e| (inside.clone(), e.path())));
        } else if let Ok(bytes) = std::fs::read(&path) {
            out.push((way, Picked { mime: mime_of(&name).into(), name, bytes }));
        }
    }
    out
}

/// A folder and what is in it.
#[cfg(not(any(target_family = "wasm", target_os = "android")))]
pub fn pick_folder(cx: &mut App) -> Task<Vec<Filed>> {
    let picked = cx.prompt_for_paths(PathPromptOptions { files: false, directories: true, multiple: false, prompt: None });
    cx.background_executor().spawn(async move { if let Ok(Ok(Some(paths))) = picked.await { gather(&paths) } else { Vec::new() } })
}

#[cfg(any(target_family = "wasm", target_os = "android"))]
pub fn pick_folder(cx: &mut App) -> Task<Vec<Filed>> {
    let picked = crate::web::pick_from(true);
    cx.spawn(async move |_| {
        let split = |way: String| {
            let mut steps: Vec<String> = way.split('/').map(String::from).collect();
            steps.pop();
            steps
        };
        picked.await.into_iter().map(|(way, name, mime, bytes)| (split(way), Picked { name, mime, bytes })).collect()
    })
}

/// Look at a file outside the app: in the program this computer opens it with, or in a tab.
#[cfg(not(any(target_family = "wasm", target_os = "android")))]
pub fn show(name: &str, _: &str, bytes: &[u8], cx: &mut App) {
    let place = std::env::temp_dir().join(format!("daedalus-{}", std::process::id()));
    let path = place.join(name.replace(['/', '\\'], "_"));
    match std::fs::create_dir_all(&place).and_then(|_| std::fs::write(&path, bytes)) {
        Ok(()) => cx.open_with_system(&path),
        Err(error) => crate::store::store(cx).update(cx, |s, cx| s.toast(crate::store::Tone::Error, "Couldn't open it", &error.to_string(), cx)),
    }
}

/// A page of the app's own origin could read its token, so only what runs nothing opens as itself.
#[cfg(target_family = "wasm")]
pub fn show(_: &str, mime: &str, bytes: &[u8], cx: &mut App) {
    let inert = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "application/pdf"].contains(&mime) || ["video/", "audio/"].iter().any(|f| mime.starts_with(f));
    if crate::web::show(bytes, if inert { mime } else { "text/plain;charset=utf-8" }).is_none() {
        crate::store::store(cx).update(cx, |s, cx| s.toast(crate::store::Tone::Error, "Couldn't open it", "The browser would not open a tab.", cx));
    }
}

/// Look at it in whatever the phone opens such a file with.
#[cfg(target_os = "android")]
pub fn show(name: &str, mime: &str, bytes: &[u8], cx: &mut App) {
    if crate::droid::files::open(name, mime, bytes).is_none() {
        crate::store::store(cx).update(cx, |s, cx| s.toast(crate::store::Tone::Error, "Couldn't open it", "The phone would not open it.", cx));
    }
}
