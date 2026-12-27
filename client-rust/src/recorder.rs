//! What records the screen, and plays and cuts what was recorded. All of it is a browser's work (`screen.js`):
//! the page this app runs in on the web, and on Windows a page of its own in the engine that comes with the system.
//! On Android it is the app's own (`droid`). All have the same names, and `composer/screen` is drawn over any.

#[cfg(target_os = "android")]
mod droid;
#[cfg(windows)]
mod edge;
#[cfg(target_family = "wasm")]
mod page;
#[cfg(target_os = "android")]
pub use droid::*;
#[cfg(windows)]
pub use edge::*;
#[cfg(target_family = "wasm")]
pub use page::*;

/// What a browser asked through its tools answered: what the words came to, or what they threw.
#[cfg(any(windows, target_os = "android", test))]
fn answer(said: &str) -> Result<serde_json::Value, String> {
    let said: serde_json::Value = serde_json::from_str(said).map_err(|e| e.to_string())?;
    let value = &said["result"]["value"];
    match (value.get("ok"), value["error"].as_str()) {
        (Some(ok), _) => Ok(ok.clone()),
        (None, Some(error)) => Err(error.into()),
        (None, None) => Err(said["exceptionDetails"]["text"].as_str().unwrap_or("The recorder gave no answer.").into()),
    }
}

/// These words so that they answer in that shape, whatever they do.
#[cfg(any(windows, target_os = "android", test))]
fn asked(words: &str) -> String {
    format!("(async () => {{ try {{ return {{ ok: (await ({words})) ?? null }} }} catch (e) {{ return {{ error: String(e?.message ?? e) }} }} }})()")
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use serde_json::json;

    #[test]
    fn an_answer_is_what_it_came_to_or_why_it_did_not() {
        assert_eq!(answer(r#"{"result":{"type":"object","value":{"ok":true}}}"#), Ok(json!(true)));
        assert_eq!(answer(r#"{"result":{"type":"object","value":{"ok":null}}}"#), Ok(json!(null)));
        assert_eq!(answer(r#"{"result":{"type":"object","value":{"error":"No picture."}}}"#), Err("No picture.".into()));
        assert_eq!(answer(r#"{"result":{"type":"object"},"exceptionDetails":{"text":"Uncaught"}}"#), Err("Uncaught".into()));
        assert!(answer("").is_err());
    }

    #[test]
    fn what_is_asked_is_awaited() {
        assert!(asked("size()").contains("await (size())"));
    }
}
