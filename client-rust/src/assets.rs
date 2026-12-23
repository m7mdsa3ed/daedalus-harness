//! Icons and fonts, in the binary. Kit's own web asset source fetches icons from a CDN, which an
//! installed app that opens offline cannot do.

use gpui_kit::{App, AssetSource, Result, SharedString};
use rust_embed::RustEmbed;
use std::borrow::Cow;

#[derive(RustEmbed)]
#[folder = "assets"]
#[include = "icons/*.svg"]
#[include = "fonts/*.ttf"]
pub struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        Ok(Self::get(path).map(|file| file.data))
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        Ok(Self::iter().filter(|p| p.starts_with(path)).map(|p| SharedString::from(p.to_string())).collect())
    }
}

pub fn load_fonts(cx: &App) {
    let fonts = Assets::iter().filter(|p| p.starts_with("fonts/")).filter_map(|p| Assets::get(&p)).map(|f| f.data).collect();
    if let Err(error) = cx.text_system().add_fonts(fonts) {
        log::error!("the bundled fonts did not load: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A name with no file draws nothing, silently, so every name in the source is checked here.
    #[test]
    fn every_icon_the_source_names_is_bundled() {
        let mut missing = Vec::new();
        let mut stack = vec![std::path::PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/src"))];
        while let Some(path) = stack.pop() {
            if path.is_dir() {
                stack.extend(std::fs::read_dir(path).unwrap().map(|e| e.unwrap().path()));
                continue;
            }
            let source = std::fs::read_to_string(&path).unwrap();
            for rest in source.split("i!(\"").skip(1) {
                let name = rest.split('"').next().unwrap();
                if Assets::get(&format!("icons/{name}.svg")).is_none() {
                    missing.push(format!("{name} ({})", path.display()));
                }
            }
        }
        assert!(missing.is_empty(), "run scripts/icons.mjs: {missing:?}");
    }
}
