//! `glob` and `grep`.

use super::{Rt, Tool, definition};
use crate::error::Failure;
use crate::util::{Json, clip};
use serde_json::Value;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime};
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

const SKIPPED: [&str; 7] = ["node_modules", ".git", "dist", "build", ".next", "__pycache__", ".venv"];
const MAX_RESULTS: usize = 200;
const MAX_VISITS: usize = 20_000;
const MAX_FILE_BYTES: u64 = 1_000_000;
/* A count of lines is not a size: 200 lines of minified JSON are a legal answer
   worth a hundred megabytes. */
const MAX_LINE: usize = 400;
const MAX_BYTES: usize = 200_000;
const TIMEOUT: Duration = Duration::from_secs(10);

/// `**`, `*`, `?` and `{a,b}` as a regular expression.
fn glob_regex(pattern: &str) -> regex::Regex {
    let mut out = String::from("(?s)^");
    let mut rest = pattern;
    while let Some(c) = rest.chars().next() {
        let (taken, piece) = if rest.starts_with("**/") {
            (3, "(?:.*/)?".into())
        } else if rest.starts_with("**") {
            (2, ".*".into())
        } else if c == '*' {
            (1, "[^/]*".into())
        } else if c == '?' {
            (1, "[^/]".into())
        } else if let (true, Some(end)) = (c == '{', rest.find('}')) {
            let choices: Vec<String> = rest[1..end].split(',').map(|s| regex::escape(s).replace("\\*", "[^/]*")).collect();
            (end + 1, format!("(?:{})", choices.join("|")))
        } else {
            (c.len_utf8(), regex::escape(&rest[..c.len_utf8()]))
        };
        out.push_str(&piece);
        rest = &rest[taken..];
    }
    out.push('$');
    regex::Regex::new(&out).expect("an escaped pattern")
}

/// Every plain file under `root`, nearest first, past the places nobody means.
fn walk(root: &Path, mut each: impl FnMut(PathBuf) -> bool) {
    let mut queue = VecDeque::from([root.to_path_buf()]);
    let mut visits = 0;
    while let Some(dir) = queue.pop_front() {
        let mut entries: Vec<_> = std::fs::read_dir(&dir).into_iter().flatten().flatten().collect();
        entries.sort_by_key(std::fs::DirEntry::file_name);
        for entry in entries {
            visits += 1;
            if visits > MAX_VISITS {
                return;
            }
            let Ok(kind) = entry.file_type() else { continue };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_dir() {
                if !SKIPPED.contains(&name.as_ref()) && !name.starts_with('.') {
                    queue.push_back(entry.path());
                }
            } else if kind.is_file() && !each(entry.path()) {
                return;
            }
        }
    }
}

fn relative<'a>(root: &Path, file: &'a Path) -> std::borrow::Cow<'a, str> {
    file.strip_prefix(root).unwrap_or(file).to_string_lossy()
}

/// Run a scan off the thread everything else shares.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, Failure> {
    tokio::task::spawn_blocking(work).await.map_err(|err| Failure::new(err.to_string()))
}

pub fn glob(rt: &Rt) -> Tool {
    let session = rt.session.clone();
    Tool::new(definition("glob"), move |input, _| {
        let session = session.clone();
        async move {
            let pattern = input.text("pattern").unwrap_or_default().to_string();
            let root = session.path(input.text("path").unwrap_or("."));
            /* An unreadable root would otherwise read as "nothing matched",
               which is an answer a model believes. */
            let about = std::fs::metadata(&root)
                .map_err(|_| Failure::new(format!("No such directory: {}", root.display())))?;
            if !about.is_dir() {
                return Err(Failure::new(format!("{} is a file, not a directory.", root.display())));
            }
            blocking(move || find_files(&root, &pattern)).await.map(Value::String)
        }
    })
}

fn find_files(root: &Path, pattern: &str) -> String {
    let wanted = glob_regex(pattern);
    // `*.ts` means "a .ts file", not "a .ts file in the root".
    let by_name = !pattern.contains('/');
    let mut hits: Vec<(SystemTime, PathBuf)> = Vec::new();
    walk(root, |file| {
        let name = file.file_name().unwrap_or_default().to_string_lossy();
        if wanted.is_match(&relative(root, &file)) || (by_name && wanted.is_match(&name)) {
            let at = std::fs::metadata(&file).and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
            hits.push((at, file));
        }
        hits.len() < MAX_RESULTS * 4
    });
    hits.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
    if hits.is_empty() {
        return format!("No files matched {pattern} under {}. (node_modules, .git, dist, build and hidden directories are skipped; use bash `ls -a` to look inside one.)", root.display());
    }
    let shown: Vec<String> = hits.iter().take(MAX_RESULTS).map(|(_, p)| p.display().to_string()).collect();
    let listing = shown.join("\n");
    match hits.len() - shown.len() {
        0 => listing,
        more => format!("{listing}\n[{more} more not shown]"),
    }
}

pub fn grep(rt: &Rt) -> Tool {
    let session = rt.session.clone();
    Tool::new(definition("grep"), move |input, ctx| {
        let session = session.clone();
        async move {
            let pattern = input.text("pattern").unwrap_or_default().to_string();
            let glob = input.text("glob").filter(|g| !g.is_empty()).map(String::from);
            let ignore_case = input.flag("ignore_case") == Some(true);
            let root = session.path(input.text("path").unwrap_or("."));
            if !root.exists() {
                return Err(Failure::new(format!("No such path: {}", root.display())));
            }
            // Said before it becomes an empty result that is believed.
            let folded = if ignore_case { format!("(?i){pattern}") } else { pattern.clone() };
            let regex = fancy_regex::Regex::new(&folded)
                .map_err(|err| Failure::new(format!("Invalid regular expression `{pattern}`: {err}")))?;
            let found = match ripgrep(&pattern, &root, glob.as_deref(), ignore_case, &ctx.abort).await {
                Some(found) => found,
                None => {
                    let (root, glob, abort) = (root.clone(), glob.clone(), ctx.abort.clone());
                    blocking(move || scan(&regex, &root, glob.as_deref(), &abort)).await?
                }
            };
            Ok(if found.is_empty() {
                let among = glob.map(|g| format!(" in {g} files")).unwrap_or_default();
                format!("No matches for {pattern}{among} under {}.", root.display())
            } else {
                found
            }
            .into())
        }
    })
}

/// Ripgrep's matches, empty for none; `None` when there is no ripgrep, or it
/// could not read the pattern. Cut off, it answers with what it had: handing
/// the rest to the scan would read again what it already covered.
async fn ripgrep(pattern: &str, root: &Path, glob: Option<&str>, fold: bool, abort: &CancellationToken) -> Option<String> {
    let mut command = tokio::process::Command::new("rg");
    command.args(["--no-heading", "--with-filename", "--line-number", "--color", "never", "--max-count", "50"]);
    if let Some(glob) = glob {
        command.args(["--glob", glob]);
    }
    if fold {
        command.arg("--ignore-case");
    }
    command.arg("--").arg(pattern).arg(root);
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let mut out = Vec::new();
    let mut chunk = vec![0; 64 * 1024];
    let deadline = tokio::time::sleep(TIMEOUT);
    tokio::pin!(deadline);
    let cut = loop {
        tokio::select! {
            read = stdout.read(&mut chunk) => match read {
                Ok(n) if n > 0 => out.extend_from_slice(&chunk[..n]),
                _ => break None,
            },
            () = &mut deadline => break Some(timed_out()),
            () = abort.cancelled() => break Some("[search cancelled]".into()),
        }
        if out.len() > MAX_BYTES {
            break Some("[more matches not shown]".into());
        }
    };
    let found = clamp_lines(&String::from_utf8_lossy(&out));
    if let Some(cut) = cut {
        let _ = child.start_kill();
        return Some(if found.is_empty() { cut } else { format!("{found}\n{cut}") });
    }
    match child.wait().await.ok()?.code() {
        Some(0) => Some(found),
        Some(1) => Some(String::new()),
        _ => None,
    }
}

fn timed_out() -> String {
    format!("[search timed out after {}ms; results may be incomplete]", TIMEOUT.as_millis())
}

fn scan(regex: &fancy_regex::Regex, root: &Path, glob: Option<&str>, abort: &CancellationToken) -> String {
    let among = glob.map(|g| glob_regex(&if g.contains('/') { g.into() } else { format!("**/{g}") }));
    let deadline = Instant::now() + TIMEOUT;
    let mut lines: Vec<String> = Vec::new();
    let mut size = 0;
    let mut note = None;
    let mut read = |file: PathBuf| {
        if abort.is_cancelled() {
            note = Some("[search cancelled]".to_string());
            return false;
        }
        if Instant::now() > deadline {
            note = Some(timed_out());
            return false;
        }
        if among.as_ref().is_some_and(|among| !among.is_match(&relative(root, &file)))
            || std::fs::metadata(&file).map_or(true, |m| m.len() > MAX_FILE_BYTES)
        {
            return true;
        }
        let Ok(bytes) = std::fs::read(&file) else { return true };
        let text = String::from_utf8_lossy(&bytes);
        if text.contains('\0') {
            return true;
        }
        for (i, line) in text.split('\n').enumerate() {
            if regex.is_match(line).unwrap_or(false) {
                let hit = format!("{}:{}:{}", file.display(), i + 1, clip(line, MAX_LINE));
                size += hit.len() + 1;
                lines.push(hit);
                if lines.len() >= MAX_RESULTS || size >= MAX_BYTES {
                    note = Some("[more matches not shown]".into());
                    return false;
                }
            }
        }
        true
    };
    if root.is_file() {
        read(root.into());
    } else {
        walk(root, read);
    }
    lines.extend(note);
    lines.join("\n")
}

fn clamp_lines(text: &str) -> String {
    let all: Vec<&str> = text.trim_end().split('\n').collect();
    let mut kept = Vec::new();
    let mut size = 0;
    for line in &all {
        if kept.len() >= MAX_RESULTS || size >= MAX_BYTES {
            break;
        }
        let line = clip(line, MAX_LINE);
        size += line.len() + 1;
        kept.push(line);
    }
    let dropped = all.len() - kept.len();
    let kept = kept.join("\n");
    if dropped > 0 { format!("{kept}\n[{dropped} more lines not shown]") } else { kept }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs_mean_what_a_model_means() {
        let is = |pattern: &str, path: &str| glob_regex(pattern).is_match(path);
        assert!(is("**/*.ts", "a.ts") && is("**/*.ts", "x/y/a.ts") && !is("*.ts", "x/a.ts"));
        assert!(is("src/{a,b}/*.json", "src/b/x.json") && !is("src/{a,b}/*.json", "src/c/x.json"));
        assert!(is("a?c.[x]", "abc.[x]") && !is("a?c", "a/c"));
    }

    #[test]
    fn the_scan_skips_what_nobody_means_and_stops_in_time() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for (path, text) in [("a.rs", "needle one\nother"), ("node_modules/b.rs", "needle"), ("c.txt", "needle"), ("bin", "needle\0")] {
            std::fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
            std::fs::write(root.join(path), text).unwrap();
        }
        let regex = fancy_regex::Regex::new("need(?=le)").unwrap();
        let live = CancellationToken::new();
        assert_eq!(scan(&regex, root, Some("*.rs"), &live), format!("{}:1:needle one", root.join("a.rs").display()));
        assert_eq!(scan(&regex, root, None, &live).lines().count(), 2);
        live.cancel();
        assert_eq!(scan(&regex, root, None, &live), "[search cancelled]");
        assert!(find_files(root, "*.rs").ends_with("a.rs"));
        assert!(find_files(root, "*.go").starts_with("No files matched *.go"));
    }
}
