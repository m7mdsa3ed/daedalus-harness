//! Conversations this device has read, kept so opening one again asks only for what is new. Each is
//! a list of the server's own answers, oldest first; the last one says where the next begins.
//! It is a copy and nothing more: anything wrong with it is an empty one.

/// How many are kept, the ones used longest ago going first.
const MOST: usize = 60;
/// One answer larger than this is not worth its place.
const LARGEST: usize = 12_000_000;

pub async fn load(server: &str, id: &str) -> Vec<String> {
    imp::load(server, id).await
}

/// Add an answer, or start again with it.
pub async fn keep(server: &str, id: &str, answer: String, first: bool) -> bool {
    answer.len() <= LARGEST && imp::keep(server, id, answer, first).await
}

/// One conversation, or every one of a server's.
pub async fn forget(server: &str, id: Option<&str>) {
    imp::forget(server, id).await
}

#[cfg(not(target_family = "wasm"))]
mod imp {
    use std::path::{Path, PathBuf};

    fn root() -> Option<PathBuf> {
        #[cfg(test)]
        return Some(std::env::temp_dir().join(format!("daedalus-client-test-{}", std::process::id())));
        #[cfg(not(test))]
        std::env::var_os("DAEDALUS_CLIENT_DIR").map(|d| PathBuf::from(d).join("threads")).or_else(|| Some(dirs::cache_dir()?.join("daedalus-client-rust").join("threads")))
    }

    /// Ids are the server's, so nothing in one is let near a path.
    fn plain(text: &str) -> String {
        text.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect()
    }

    fn place(server: &str, id: &str) -> Option<PathBuf> {
        Some(root()?.join(plain(server)).join(format!("{}.jsonl", plain(id))))
    }

    pub async fn load(server: &str, id: &str) -> Vec<String> {
        let Some(text) = place(server, id).and_then(|p| std::fs::read_to_string(p).ok()) else { return Vec::new() };
        text.lines().map(str::to_string).collect()
    }

    pub async fn keep(server: &str, id: &str, answer: String, first: bool) -> bool {
        let Some(path) = place(server, id) else { return false };
        match write(&path, &answer, first) {
            Ok(()) => {
                path.parent().map(prune);
                true
            }
            Err(error) => {
                log::warn!("could not keep a conversation in {}: {error}", path.display());
                let _ = std::fs::remove_file(path);
                false
            }
        }
    }

    /// What people said to their agents is theirs alone to read.
    fn write(path: &Path, answer: &str, first: bool) -> std::io::Result<()> {
        use std::io::Write;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut options = std::fs::OpenOptions::new();
        options.create(true).write(true).append(!first).truncate(first);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(path)?;
        file.write_all(answer.as_bytes())?;
        file.write_all(b"\n")
    }

    fn prune(dir: &Path) {
        let Ok(files) = std::fs::read_dir(dir) else { return };
        let mut files: Vec<_> = files.flatten().filter_map(|f| Some((f.metadata().ok()?.modified().ok()?, f.path()))).collect();
        files.sort();
        for (_, path) in files.iter().rev().skip(super::MOST) {
            let _ = std::fs::remove_file(path);
        }
    }

    pub async fn forget(server: &str, id: Option<&str>) {
        let _ = match id {
            Some(id) => place(server, id).map(std::fs::remove_file),
            None => root().map(|r| std::fs::remove_dir_all(r.join(plain(server)))),
        };
    }
}

#[cfg(target_family = "wasm")]
mod imp {
    use wasm_bindgen::{JsValue, prelude::wasm_bindgen};

    #[wasm_bindgen(inline_js = r#"
let opening
const db = () => (opening ??= new Promise((ok, no) => {
  const ask = indexedDB.open("daedalus-threads", 1)
  ask.onupgradeneeded = () => ask.result.createObjectStore("threads", { keyPath: "key" }).createIndex("at", "at")
  ask.onsuccess = () => ok(ask.result)
  ask.onerror = () => { opening = undefined; no(ask.error) }
}))
const run = async (mode, work) => {
  const store = (await db()).transaction("threads", mode).objectStore("threads")
  return new Promise((ok, no) => {
    const ask = work(store)
    ask.onsuccess = () => ok(ask.result)
    ask.onerror = () => no(ask.error)
  })
}
export async function kept_load(key) {
  return (await run("readonly", (s) => s.get(key)))?.lines ?? []
}
export async function kept_put(key, line, first, most) {
  const held = first ? [] : await kept_load(key)
  await run("readwrite", (s) => s.put({ key, at: Date.now(), lines: [...held, line] }))
  const keys = await run("readonly", (s) => s.index("at").getAllKeys())
  for (const old of keys.slice(0, Math.max(0, keys.length - most))) await run("readwrite", (s) => s.delete(old))
}
export async function kept_drop(from, to) {
  await run("readwrite", (s) => s.delete(IDBKeyRange.bound(from, to)))
}
"#)]
    extern "C" {
        #[wasm_bindgen(catch)]
        async fn kept_load(key: String) -> Result<JsValue, JsValue>;
        #[wasm_bindgen(catch)]
        async fn kept_put(key: String, line: String, first: bool, most: u32) -> Result<JsValue, JsValue>;
        #[wasm_bindgen(catch)]
        async fn kept_drop(from: String, to: String) -> Result<JsValue, JsValue>;
    }

    pub async fn load(server: &str, id: &str) -> Vec<String> {
        // A private window may have no database at all.
        kept_load(format!("{server}/{id}")).await.map(|v| js_sys::Array::from(&v).iter().filter_map(|l| l.as_string()).collect()).unwrap_or_default()
    }

    pub async fn keep(server: &str, id: &str, answer: String, first: bool) -> bool {
        kept_put(format!("{server}/{id}"), answer, first, super::MOST as u32).await.is_ok()
    }

    pub async fn forget(server: &str, id: Option<&str>) {
        let from = format!("{server}/{}", id.unwrap_or_default());
        let to = if id.is_some() { from.clone() } else { format!("{from}\u{ffff}") };
        let _ = kept_drop(from, to).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;
    use futures::executor::block_on;

    #[test]
    fn answers_are_kept_in_order_and_a_first_one_starts_again() {
        block_on(async {
            assert!(load("s", "../t").await.is_empty());
            assert!(keep("s", "../t", "one".into(), true).await && keep("s", "../t", "two".into(), false).await);
            assert_eq!(load("s", "../t").await, ["one", "two"]);
            assert!(keep("s", "../t", "three".into(), true).await);
            assert_eq!(load("s", "../t").await, ["three"]);
            forget("s", None).await;
            assert!(load("s", "../t").await.is_empty());
        });
    }
}
