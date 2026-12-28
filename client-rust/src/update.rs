//! The installed apps keep themselves up to date. On Windows this reads a small file beside the published installer,
//! brings a newer one in, and runs it when the reader says so. In the Android app all of that is Java's
//! (`Updates.java`), and this only draws it. The address may be plain http and the host somebody else's, so nothing is
//! believed that is not signed with the key whose public half is in `update.pub`.

#[cfg(any(windows, test))]
mod release {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use ed25519_dalek::{Signature, VerifyingKey};
    use sha2::{Digest, Sha256};

    /// What `scripts/release-windows.mjs` writes.
    #[derive(Debug, serde::Deserialize)]
    pub struct Release {
        pub version: String,
        pub file: String,
        pub size: usize,
        pub sha256: String,
        signature: String,
    }

    impl Release {
        pub fn read(bytes: &[u8], key: &str) -> Result<Self, &'static str> {
            // A host that has no such file may well answer with its front page.
            let release: Self = serde_json::from_slice(bytes).map_err(|_| "There is no release at the update address.")?;
            let signed = format!("daedalus-client-rust windows-x64\n{}\n{}\n{}\n{}", release.version, release.file, release.size, release.sha256);
            verified(signed.as_bytes(), &release.signature, key).ok_or("The release at the update address is not signed by who made this app.")?;
            // It becomes a name on this disk.
            let plain = release.file.ends_with(".exe") && !release.file.starts_with('.') && release.file.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
            if plain { Ok(release) } else { Err("The release at the update address has a name that cannot be used.") }
        }

        pub fn is_newer_than(&self, version: &str) -> bool {
            matches!((numbers(&self.version), numbers(version)), (Some(theirs), Some(ours)) if theirs > ours)
        }

        /// Whether this is the installer that was signed.
        pub fn is(&self, bytes: &[u8]) -> bool {
            let hash: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
            bytes.len() == self.size && hash == self.sha256
        }
    }

    fn verified(message: &[u8], signature: &str, key: &str) -> Option<()> {
        let key: [u8; 32] = STANDARD.decode(key.trim()).ok()?.try_into().ok()?;
        let signature = Signature::from_slice(&STANDARD.decode(signature).ok()?).ok()?;
        VerifyingKey::from_bytes(&key).ok()?.verify_strict(message, &signature).ok()
    }

    fn numbers(version: &str) -> Option<[u64; 3]> {
        let parts: Vec<u64> = version.split('.').map(|n| n.parse().ok()).collect::<Option<_>>()?;
        parts.try_into().ok()
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use core::prelude::v1::test;
        use ed25519_dalek::{Signer, SigningKey};
        use serde_json::json;

        fn signer() -> (SigningKey, String) {
            let key = SigningKey::from_bytes(&[7; 32]);
            let public = STANDARD.encode(key.verifying_key().as_bytes());
            (key, public)
        }

        fn published(version: &str, file: &str, bytes: &[u8]) -> serde_json::Value {
            let hash: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
            let signed = format!("daedalus-client-rust windows-x64\n{version}\n{file}\n{}\n{hash}", bytes.len());
            json!({"version": version, "file": file, "size": bytes.len(), "sha256": hash, "signature": STANDARD.encode(signer().0.sign(signed.as_bytes()).to_bytes())})
        }

        fn read(value: &serde_json::Value) -> Result<Release, &'static str> {
            Release::read(value.to_string().as_bytes(), &signer().1)
        }

        #[test]
        fn a_signed_release_is_taken_and_only_its_own_file() {
            let release = read(&published("0.2.0", "Setup-0.2.0.exe", b"the installer")).unwrap();
            assert!(release.is(b"the installer"));
            assert!(!release.is(b"the 1nstaller") && !release.is(b"the installer and more"));
        }

        #[test]
        fn nothing_in_it_can_be_changed() {
            let whole = published("0.2.0", "Setup-0.2.0.exe", b"the installer");
            for (name, value) in [("version", json!("9.0.0")), ("file", json!("Other.exe")), ("size", json!(1)), ("sha256", json!("00")), ("signature", json!("")), ("signature", json!("AAAA"))] {
                let mut changed = whole.clone();
                changed[name] = value;
                assert!(read(&changed).is_err(), "{name}");
            }
            let other = STANDARD.encode(SigningKey::from_bytes(&[8; 32]).verifying_key().as_bytes());
            assert!(Release::read(whole.to_string().as_bytes(), &other).is_err());
            assert!(Release::read(b"<!doctype html>", &signer().1).is_err());
        }

        #[test]
        fn a_name_stays_in_its_folder() {
            for file in ["../Setup.exe", "a\\Setup.exe", "C:Setup.exe", ".exe", "Setup.bat"] {
                assert!(read(&published("0.2.0", file, b"x")).is_err(), "{file}");
            }
        }

        #[test]
        fn only_a_higher_version_is_newer() {
            let release = read(&published("0.10.0", "Setup.exe", b"x")).unwrap();
            assert!(release.is_newer_than("0.9.9"));
            assert!(!release.is_newer_than("0.10.0") && !release.is_newer_than("1.0.0") && !release.is_newer_than("nonsense"));
        }

        #[test]
        fn the_key_in_the_app_is_one() {
            let key: [u8; 32] = STANDARD.decode(include_str!("../update.pub").trim()).unwrap().try_into().unwrap();
            assert!(VerifyingKey::from_bytes(&key).is_ok());
        }
    }
}

#[cfg(any(windows, target_family = "wasm", target_os = "android"))]
mod news {
    use crate::{
        coming, float, platform, server_settings,
        store::store,
        theme::{colors, px},
        ui::{self, Look, button, col, row},
    };
    use gpui_kit::*;
    use std::cell::Cell;

    const META: &str = "/api/meta";

    thread_local! {
        static WAITING: Cell<bool> = const { Cell::new(false) };
    }

    /// Says a newer version can be taken, over what the server says has changed. It waits for whatever is open
    /// over the page to be closed first, and Enter does not take it: the reader may be typing.
    pub fn offer(title: String, detail: &'static str, verb: &'static str, take: fn(&mut App), cx: &mut App) {
        if WAITING.replace(true) {
            return;
        }
        cx.spawn(async move |cx| {
            while float::open() {
                platform::sleep(1_000, cx).await;
            }
            WAITING.set(false);
            cx.update(|cx| {
                // What was read before the release does not have it.
                store(cx).update(cx, |s, cx| s.invalidate(&[META], cx));
                let Some(window) = cx.windows().first().copied() else { return };
                let shown = window.update(cx, |_, window, cx| {
                    float::dialog(520., None, move |_, cx| draw(title.clone(), detail, verb, take, cx), window, cx)
                });
                if let Err(why) = shown {
                    log::warn!("update: {why}");
                }
            });
        })
        .detach();
    }

    fn draw(title: String, detail: &'static str, verb: &'static str, take: fn(&mut App), cx: &mut App) -> AnyElement {
        let c = colors(cx);
        let meta = crate::pages::fetch(META, cx);
        let notes = meta.as_ref().and_then(|m| m["changelog"].as_array());
        let changed = match notes {
            Some(notes) => server_settings::releases(notes, 3, &c, cx).into_any_element(),
            None if store(cx).read(cx).server().is_none() || crate::pages::failed(META, cx).is_some() => div().text_size(px(13.)).text_color(c.muted_fg).child("Couldn't read what changed.").into_any_element(),
            None => coming::prose("update-coming", &c).into_any_element(),
        };
        col()
            .gap(px(14.))
            .child(ui::heading(crate::i!("download"), c.tint, title, &c))
            .children((!detail.is_empty()).then(|| div().text_size(px(13.5)).line_height(px(20.)).text_color(c.muted_fg).child(detail)))
            // It scrolls by itself, so the buttons stay in reach.
            .child(div().id("update-notes").max_h(px(360.)).overflow_y_scroll().child(changed))
            .child(
                row()
                    .w_full()
                    .justify_end()
                    .gap(px(8.))
                    .child(button("later", "Later").look(Look::Ghost).on_click(|_, window, cx| float::close(window, cx)))
                    .child(button("take", verb).look(Look::Primary).on_click(move |_, window, cx| {
                        float::close(window, cx);
                        take(cx);
                    })),
            )
            .into_any_element()
    }
}

#[cfg(any(target_family = "wasm", target_os = "android"))]
pub use news::offer;

#[cfg(windows)]
mod imp {
    use super::{news, release::Release};
    use crate::{net, platform, ui::{self, Look, button}};
    use gpui_kit::*;
    use std::{os::windows::process::CommandExt, path::PathBuf};

    const KEY: &str = include_str!("../update.pub");
    const FEED: Option<&str> = option_env!("DAEDALUS_UPDATE_URL");
    const OURS: &str = env!("CARGO_PKG_VERSION");
    const FIRST: u64 = 5_000;
    const AGAIN: u64 = 6 * 60 * 60 * 1_000;
    const MOST: usize = 300_000_000;

    enum Stage {
        /// This copy cannot be updated, and why.
        Never(&'static str),
        Idle,
        Newest,
        Looking,
        Fetching(String),
        Ready(String, PathBuf),
        Failed(String),
    }
    impl Global for Stage {}

    fn put(stage: Stage, cx: &mut App) {
        cx.set_global(stage);
        cx.refresh_windows();
    }

    /// Where the running program is, if the installer put it there.
    fn home() -> Option<PathBuf> {
        let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
        dir.join("Uninstall.exe").exists().then_some(dir)
    }

    fn downloads() -> Option<PathBuf> {
        dirs::cache_dir().map(|d| d.join("daedalus-client-rust").join("updates"))
    }

    pub fn init(cx: &mut App) {
        let stage = match (FEED.filter(|f| !f.is_empty()), home()) {
            (None, _) => Stage::Never("This build has no address to update from."),
            (_, None) => Stage::Never("This copy was not installed, so it does not update itself."),
            _ => Stage::Idle,
        };
        let never = matches!(stage, Stage::Never(_));
        cx.set_global(stage);
        if never {
            return;
        }
        // The installer that brought this version may still be closing. The next start takes it then.
        if let Some(dir) = downloads() {
            let _ = std::fs::remove_dir_all(dir);
        }
        cx.spawn(async move |cx| {
            platform::sleep(FIRST, cx).await;
            loop {
                cx.update(look);
                platform::sleep(AGAIN, cx).await;
            }
        })
        .detach();
    }

    fn look(cx: &mut App) {
        if matches!(cx.global::<Stage>(), Stage::Never(_) | Stage::Looking | Stage::Fetching(_) | Stage::Ready(..)) {
            return;
        }
        put(Stage::Looking, cx);
        cx.spawn(async move |cx| {
            let found = fetch(cx).await;
            cx.update(|cx| match found {
                Ok(None) => put(Stage::Newest, cx),
                Ok(Some((version, file))) => {
                    let title = format!("Version {version} is ready");
                    put(Stage::Ready(version, file), cx);
                    news::offer(title, "", "Restart", install, cx);
                }
                Err(why) => {
                    log::warn!("update: {why}");
                    put(Stage::Failed(why), cx);
                }
            });
        })
        .detach();
    }

    /// The newer installer, on this disk and checked.
    async fn fetch(cx: &AsyncApp) -> Result<Option<(String, PathBuf)>, String> {
        let base = FEED.unwrap_or_default().trim_end_matches('/');
        let release = Release::read(&net::download(format!("{base}/client-rust-windows.json"), 100_000).await?, KEY)?;
        if !release.is_newer_than(OURS) {
            return Ok(None);
        }
        let version = release.version.clone();
        cx.update(|cx| put(Stage::Fetching(version), cx));
        let bytes = net::download(format!("{base}/{}", release.file), release.size.min(MOST)).await?;
        cx.background_executor()
            .spawn(async move {
                if !release.is(&bytes) {
                    return Err("The download is not the file that was signed.".to_string());
                }
                let dir = downloads().ok_or("There is no folder to download into.")?;
                let file = dir.join(&release.file);
                std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&file, &bytes)).map_err(|e| e.to_string())?;
                Ok(Some((release.version, file)))
            })
            .await
    }

    /// The installer starts the new version once it is in place.
    fn install(cx: &mut App) {
        let (Stage::Ready(_, file), Some(home)) = (cx.global::<Stage>(), home()) else { return };
        // NSIS wants the folder last and without quotes, whatever is in its name.
        let started = std::process::Command::new(file).args(["/S", "/UPDATE"]).raw_arg(format!("/D={}", home.display())).spawn();
        match started {
            Ok(_) => cx.quit(),
            Err(why) => put(Stage::Failed(format!("The installer did not start: {why}")), cx),
        }
    }

    pub fn says(cx: &App) -> Option<String> {
        Some(match cx.global::<Stage>() {
            Stage::Never(why) => why.to_string(),
            Stage::Idle => return None,
            Stage::Newest => "This is the newest version.".into(),
            Stage::Looking => "Looking for a newer version.".into(),
            Stage::Fetching(version) => format!("Downloading version {version}."),
            Stage::Ready(version, _) => format!("Version {version} is ready. It is there after a restart."),
            Stage::Failed(why) => format!("Couldn't update. {why}"),
        })
    }

    pub fn control(cx: &App) -> Option<ui::Button> {
        Some(match cx.global::<Stage>() {
            Stage::Never(_) => return None,
            Stage::Ready(..) => button("update", "Restart").look(Look::Primary).on_click(|_, _, cx| install(cx)),
            stage => button("update", "Check for updates").look(Look::Outline).busy(matches!(stage, Stage::Looking | Stage::Fetching(_))).on_click(|_, _, cx| look(cx)),
        })
    }
}

/// In the Android app. A page in a browser is brought up to date by its service worker, and has none of this.
#[cfg(target_os = "android")]
mod imp {
    use crate::{platform, store::Tone, toast, ui::{self, Look, button}, web};
    use futures::StreamExt;
    use gpui_kit::*;

    const TOLD: &str = "daedalus.updateReverted";

    #[derive(Clone, Copy, PartialEq, serde::Deserialize)]
    #[serde(rename_all = "lowercase")]
    enum Stage {
        /// This copy cannot be updated, and why.
        Never,
        Idle,
        Newest,
        Looking,
        Fetching,
        /// A new library, which only has to be opened.
        Ready,
        /// A new APK, which Android asks about.
        Install,
        /// The newer version did not start, and the one before it is back.
        Reverted,
        Failed,
    }

    /// What `Updates.java` says.
    #[derive(Clone, serde::Deserialize)]
    struct Said {
        stage: Stage,
        version: String,
        why: String,
    }

    struct Phone(Said);
    impl Global for Phone {}

    fn read(said: &str) -> Option<Said> {
        serde_json::from_str(said).inspect_err(|e| log::warn!("update: {e}")).ok()
    }

    pub fn init(cx: &mut App) {
        let mut news = web::phone_updates();
        let Some(said) = web::phone_update().and_then(|s| read(&s)) else { return };
        cx.set_global(Phone(said));
        cx.spawn(async move |cx| {
            // There is nowhere to say it before the first frame.
            platform::sleep(2_000, cx).await;
            cx.update(tell);
            while let Some(said) = news.next().await {
                let Some(said) = read(&said) else { continue };
                cx.update(|cx| {
                    let was = &cx.global::<Phone>().0;
                    let changed = was.stage != said.stage || was.version != said.version;
                    cx.set_global(Phone(said));
                    cx.refresh_windows();
                    if changed {
                        tell(cx);
                    }
                });
            }
        })
        .detach();
    }

    fn tell(cx: &mut App) {
        let Said { stage, version, .. } = cx.global::<Phone>().0.clone();
        match stage {
            Stage::Ready => super::offer(format!("Version {version} is ready"), "", "Restart", |_| web::phone_take(), cx),
            Stage::Install => super::offer(format!("Version {version} is ready"), "Android asks before it installs this one.", "Install", |_| web::phone_take(), cx),
            // Once for each, not at every start until the next release.
            Stage::Reverted if platform::storage_get(TOLD).as_deref() != Some(&version) => {
                platform::storage_set(TOLD, Some(&version));
                toast::hold(Tone::Error, format!("Version {version} did not start"), "The version before it is back.", "Try again", |_, _| web::phone_look(), cx);
            }
            _ => {}
        }
    }

    pub fn says(cx: &App) -> Option<String> {
        let Said { stage, version, why } = &cx.try_global::<Phone>()?.0;
        Some(match stage {
            Stage::Never => why.clone(),
            Stage::Idle => "In the Android app".into(),
            Stage::Newest => "This is the newest version.".into(),
            Stage::Looking => "Looking for a newer version.".into(),
            Stage::Fetching => format!("Downloading version {version}."),
            Stage::Ready => format!("Version {version} is ready. It is there after a restart."),
            Stage::Install => format!("Version {version} is ready. Android asks before it installs this one."),
            Stage::Reverted => format!("Version {version} did not start, so the version before it is back."),
            Stage::Failed => format!("Couldn't update. {why}"),
        })
    }

    pub fn control(cx: &App) -> Option<ui::Button> {
        let stage = cx.try_global::<Phone>()?.0.stage;
        Some(match stage {
            Stage::Never => return None,
            Stage::Ready | Stage::Install => button("update", if stage == Stage::Ready { "Restart" } else { "Install" }).look(Look::Primary).on_click(|_, _, _| web::phone_take()),
            _ => button("update", "Check for updates").look(Look::Outline).busy(matches!(stage, Stage::Looking | Stage::Fetching)).on_click(|_, _, _| web::phone_look()),
        })
    }
}

/// Elsewhere the program is replaced by hand.
#[cfg(not(any(windows, target_os = "android")))]
mod imp {
    use gpui_kit::App;

    pub fn init(_: &mut App) {}

    pub fn says(_: &App) -> Option<String> {
        None
    }

    pub fn control(_: &App) -> Option<crate::ui::Button> {
        None
    }
}

pub use imp::*;
