//! `read_file`, `write_file` and `edit_file`.
//!
//! Every failure answers with what *is* there. A bare "not found" teaches a
//! model nothing: it retries the same wrong path, or invents another.

use super::{CallCtx, Rt, Tool, definition};
use crate::error::Failure;
use crate::permissions::{Ask, Group};
use crate::session::Session;
use crate::util::{Json, chars, head};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::{ImageFormat, ImageReader};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{Cursor, ErrorKind, Read as _};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::SystemTime;
use tokio::sync::Mutex;

const READ_CHARS: usize = 60_000;
const READ_LINES: usize = 2_000;
/// A provider refuses an image past 5 MB, and base64 makes it a third larger.
/// One that is refused stays in the history, and every later request with it.
const READ_IMAGE: u64 = 3_750_000;

thread_local! {
    static WRITING: RefCell<HashMap<PathBuf, Rc<Mutex<()>>>> = RefCell::default();
}

/// Writes to one file go one at a time. An edit reads, waits for a permission,
/// then writes what it made of that read: two of them in flight together each
/// wrote over the other, and both reported success.
fn writer(path: &Path) -> Rc<Mutex<()>> {
    WRITING.with(|w| {
        let mut writing = w.borrow_mut();
        writing.retain(|_, lock| Rc::strong_count(lock) > 1);
        writing.entry(path.into()).or_default().clone()
    })
}

fn short(session: &Session, path: &Path) -> String {
    path.strip_prefix(&session.cwd).unwrap_or(path).display().to_string()
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

fn failure(err: &std::io::Error, path: &Path, session: &Session, verb: &str) -> Failure {
    let at = path.display();
    Failure::new(match err.kind() {
        ErrorKind::NotFound => format!("No such file: {at}{}", suggestions(path, session)),
        ErrorKind::IsADirectory => format!("{at} is a directory, not a file. Use glob to list what is inside it."),
        ErrorKind::PermissionDenied => format!("Permission denied {verb} {at}."),
        _ => format!("Could not {verb} {at}: {err}"),
    })
}

/// Near misses in the parent directory: the wrong extension, the wrong case.
fn suggestions(path: &Path, session: &Session) -> String {
    let Some(parent) = path.parent() else { return String::new() };
    let Ok(entries) = std::fs::read_dir(parent) else {
        let above = parent.parent().is_some_and(Path::exists);
        return if above { format!("\n({} does not exist either.)", parent.display()) } else { String::new() };
    };
    let mut names: Vec<String> =
        entries.flatten().take(500).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    let stem = |name: &str| name.rsplit_once('.').map_or(name, |(stem, _)| stem).to_string();
    let want = path.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
    let near: Vec<&String> = names
        .iter()
        .filter(|name| {
            let low = name.to_lowercase();
            low == want || low.starts_with(&stem(&want)) || (!stem(&low).is_empty() && stem(&want).starts_with(&stem(&low)))
        })
        .take(8)
        .collect();
    let parent = match short(session, parent) {
        here if here.is_empty() => parent.display().to_string(),
        there => there,
    };
    if names.is_empty() {
        return format!("\n({parent} is empty.)");
    }
    let join = |names: Vec<&String>| names.into_iter().cloned().collect::<Vec<_>>().join(", ");
    if !near.is_empty() {
        return format!("\nDid you mean: {}", join(near));
    }
    let more = if names.len() > 8 { ", …" } else { "" };
    format!("\nIn {parent}: {}{more}", join(names.iter().take(8).collect()))
}

fn read_text(path: &Path) -> std::io::Result<String> {
    std::fs::read(path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

fn note_read(session: &Session, path: &Path) {
    session.read_files.borrow_mut().insert(path.into(), modified(path));
}

pub fn read_file(rt: &Rt) -> Tool {
    let rt = rt.clone();
    Tool::new(definition("read_file"), move |input, ctx| {
        let rt = rt.clone();
        async move {
            let path = rt.session.path(input.text("path").unwrap_or_default());
            match picture(&path) {
                Some(found) => {
                    note_read(&rt.session, &path);
                    Ok(look(&rt, &ctx.id, &path, found).into())
                }
                None => read(&rt.session, &input).map(Value::String),
            }
        }
    })
}

struct Picture {
    data: String,
    media_type: &'static str,
    /// Its type, size on the screen and size on the disk.
    label: String,
}

/// The file as an image, or why it cannot be shown. Nothing when it is not one:
/// what it is decides, and not what it is called.
fn picture(path: &Path) -> Option<Result<Picture, String>> {
    let mut start = Vec::new();
    std::fs::File::open(path).ok()?.take(16).read_to_end(&mut start).ok()?;
    let format = image::guess_format(&start).ok()?;
    if !matches!(format, ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::Gif | ImageFormat::WebP) {
        return None;
    }
    let media_type = format.to_mime_type();
    let size = std::fs::metadata(path).ok()?.len();
    if size > READ_IMAGE {
        return Some(Err(format!("{media_type}, {size} bytes. Too large to show: the most is {READ_IMAGE}. Make a smaller copy and read that")));
    }
    let bytes = std::fs::read(path).ok()?;
    Some(match ImageReader::with_format(Cursor::new(&bytes), format).into_dimensions() {
        Ok((width, height)) => Ok(Picture { data: STANDARD.encode(&bytes), media_type, label: format!("{media_type}, {width}x{height}, {size} bytes") }),
        Err(err) => Err(format!("{media_type}, {size} bytes. It cannot be read: {err}")),
    })
}

/// Shows an image to whoever can see it, and says who that is.
fn look(rt: &Rt, call: &str, path: &Path, found: Result<Picture, String>) -> String {
    let at = path.display();
    let Picture { data, media_type, label } = match found {
        Ok(picture) => picture,
        Err(why) => return format!("[{at} is an image — {why}.]"),
    };
    let returned = &rt.session.returned;
    // What is kept for the model joins the thread's next step, not a subagent's.
    let seen = if rt.subagent {
        "Shown to the user only: a subagent is not sent images"
    } else if !rt.takes(media_type) {
        "Shown to the user only: this model takes no images"
    } else {
        returned.keep(call, "read_file", vec![(data, media_type.into())]);
        return format!("[{at} is an image — {label}. Attached for you to see.]");
    };
    returned.show(call, &data, media_type);
    format!("[{at} is an image — {label}. {seen}.]")
}

fn read(session: &Session, input: &Value) -> Result<String, Failure> {
    let path = session.path(input.text("path").unwrap_or_default());
    let at = path.display();
    let text = read_text(&path).map_err(|err| failure(&err, &path, session, "read"))?;
    // Reading is what licenses a later edit, whatever is answered here.
    note_read(session, &path);
    if head(&text, 8_000).contains('\0') {
        let size = std::fs::metadata(&path).map_or("unknown size".into(), |m| format!("{} bytes", m.len()));
        return Ok(format!("[{at} is a binary file — {size}. Not shown.]"));
    }
    if text.is_empty() {
        return Ok(format!("[{at} exists but is empty.]"));
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let total = lines.len();
    let number = |key: &str| input.number(key).map(|n| n as usize);
    let start = number("offset").unwrap_or(1);
    if start > total {
        return Err(Failure::new(format!("offset {start} is past the end of {at}, which has {total} lines.")));
    }
    let shown: Vec<String> = lines
        .iter()
        .enumerate()
        .skip(start - 1)
        .take(number("limit").unwrap_or(READ_LINES))
        .map(|(i, line)| format!("{:>6}\t{line}", i + 1))
        .collect();
    let end = start + shown.len() - 1;
    let whole = shown.join("\n");
    let out = head(&whole, READ_CHARS);
    let clipped = out.len() < whole.len();
    if shown.len() == total && !clipped {
        return Ok(whole);
    }
    let more = if end < total { format!(" Continue with offset {}.", end + 1) } else { String::new() };
    let cut = if clipped { ", truncated on length" } else { "" };
    Ok(format!("{out}\n\n[lines {start}-{end} of {total}{cut}.{more}]"))
}

async fn permit(rt: &Rt, ctx: &CallCtx, tool: &str, verb: &str, given: &str, path: &Path) -> Result<(), Failure> {
    let title = format!("{verb} {}", short(&rt.session, path));
    let ask = Ask { call: &ctx.id, tool, title, kind: "edit", input: json!({ "path": given }) };
    rt.ask(Group::Edit, ask).await
}

fn say_diff(rt: &Rt, ctx: &CallCtx, path: &Path, old: Option<&str>, new: &str) {
    rt.emit.update(json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": ctx.id,
        "content": [{ "type": "diff", "path": path.display().to_string(), "oldText": old, "newText": new }],
    }));
}

pub fn write_file(rt: &Rt) -> Tool {
    let rt = rt.clone();
    Tool::new(definition("write_file"), move |input, ctx| {
        let rt = rt.clone();
        async move {
            let given = input.text("path").unwrap_or_default();
            let content = input.text("content").unwrap_or_default();
            let path = rt.session.path(given);
            let at = path.display();
            let lock = writer(&path);
            let _one = lock.lock().await;
            let mut old = None;
            if path.exists() {
                if path.is_dir() {
                    return Err(Failure::new(format!("{at} is a directory, not a file.")));
                }
                let text = read_text(&path).map_err(|err| failure(&err, &path, &rt.session, "read"))?;
                /* Overwriting a file nobody looked at is how a whole file of
                   work disappears. */
                if !text.is_empty() && !rt.session.read_files.borrow().contains_key(&path) {
                    return Err(Failure::new(format!("{at} already exists and has not been read in this session. Read it first, then write it — or use edit_file to change part of it.")));
                }
                old = Some(text);
            }
            permit(&rt, &ctx, "write_file", "Write", given, &path).await?;
            path.parent()
                .map_or(Ok(()), std::fs::create_dir_all)
                .and_then(|()| std::fs::write(&path, content))
                .map_err(|err| failure(&err, &path, &rt.session, "write"))?;
            note_read(&rt.session, &path);
            say_diff(&rt, &ctx, &path, old.as_deref(), content);
            let lines = if content.is_empty() { 0 } else { content.split('\n').count() };
            Ok(format!("Wrote {at} ({lines} lines, {} bytes).", content.len()).into())
        }
    })
}

#[derive(Debug, PartialEq, Clone, Copy)]
enum Via {
    Exact,
    LineNumbers,
    TrailingSpace,
    Indentation,
}

impl Via {
    fn note(self) -> &'static str {
        match self {
            Self::Exact => "",
            Self::LineNumbers => " (read_file's line-number prefixes were stripped from old_string)",
            Self::TrailingSpace => " (matched ignoring trailing whitespace)",
            Self::Indentation => " (matched at the file's own indentation)",
        }
    }
}

struct Match {
    /// What the file holds, which may differ from what was asked for by the
    /// tolerance that found it.
    found: String,
    at: usize,
    via: Via,
    count: usize,
}

fn unnumbered(line: &str) -> Option<&str> {
    let (number, rest) = line.split_once('\t')?;
    let number = number.trim_start();
    (!number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())).then_some(rest)
}

/// `text` without `read_file`'s numbering, when every line carries it.
fn strip_numbers(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.split('\n').collect();
    let stripped: Option<Vec<&str>> = lines.iter().map(|l| if l.is_empty() { Some(*l) } else { unnumbered(l) }).collect();
    stripped.filter(|_| lines.iter().any(|l| !l.is_empty())).map(|l| l.join("\n"))
}

/// Find the text, forgiving the whitespace a model cannot see: the spaces that
/// end a line, and an indentation retyped at another depth. Each is taken only
/// when it finds exactly one place.
fn find(text: &str, needle: &str) -> Option<Match> {
    let exactly = |needle: &str, via| {
        let at = text.find(needle).filter(|_| !needle.is_empty())?;
        Some(Match { found: needle.into(), at, via, count: text.matches(needle).count() })
    };
    if let Some(found) = exactly(needle, Via::Exact) {
        return Some(found);
    }
    let bare = strip_numbers(needle);
    if let Some(found) = bare.as_deref().and_then(|bare| exactly(bare, Via::LineNumbers)) {
        return Some(found);
    }
    let needle = bare.as_deref().unwrap_or(needle);
    if needle.trim().is_empty() {
        return None;
    }
    let wanted: Vec<&str> = needle.split('\n').collect();
    let lines: Vec<&str> = text.split('\n').collect();
    let trimmed = |line: &str| line.trim_end_matches([' ', '\t']).to_string();
    let mut hits = Vec::new();
    for (i, window) in lines.windows(wanted.len()).enumerate() {
        let pairs = || window.iter().zip(&wanted);
        if pairs().all(|(have, want)| trimmed(have) == trimmed(want)) {
            hits.push((i, Via::TrailingSpace));
            continue;
        }
        /* One shift shared by every line is the same block at another depth. A
           different shift per line is a different block. */
        let shifts: Option<Vec<Option<isize>>> = pairs().map(|(have, want)| shift(have, want)).collect();
        let mut shifts = shifts.unwrap_or_default().into_iter().flatten();
        if let Some(first) = shifts.next()
            && shifts.all(|s| s == first)
        {
            hits.push((i, Via::Indentation));
        }
    }
    let [(at, via)] = hits[..] else { return None };
    let found = lines[at..at + wanted.len()].join("\n");
    let at = lines[..at].iter().map(|l| l.len() + 1).sum();
    Some(Match { found, at, via, count: 1 })
}

/// How much deeper `have` is than `want`: `None` when they differ in more than
/// that, `Some(None)` for a blank line, which sits at any depth.
fn shift(have: &str, want: &str) -> Option<Option<isize>> {
    if have.trim().is_empty() && want.trim().is_empty() {
        return Some(None);
    }
    let (a, b) = (have.trim_start_matches([' ', '\t']), want.trim_start_matches([' ', '\t']));
    (a == b).then(|| Some((have.len() - a.len()) as isize - (want.len() - b.len()) as isize))
}

fn line_of(text: &str, at: usize) -> usize {
    text[..at].matches('\n').count() + 1
}

/// The lines most like the first telling line of what was asked for: a place
/// to look, instead of "not found".
fn nearest(text: &str, needle: &str, name: &str) -> String {
    let bare = strip_numbers(needle);
    let Some(first) = bare.as_deref().unwrap_or(needle).lines().map(str::trim).find(|l| chars(l) > 3) else {
        return String::new();
    };
    let key = head(first, 60);
    let start = head(key, 12);
    let hits: Vec<String> = text
        .split('\n')
        .enumerate()
        .filter(|(_, line)| line.contains(key) || (chars(key) > 12 && line.trim().starts_with(start)))
        .take(5)
        .map(|(i, line)| format!("{:>6}\t{line}", i + 1))
        .collect();
    if hits.is_empty() {
        return format!("\nNothing in {name} looks like its first line either.");
    }
    format!("\nThe closest lines in the file are:\n{}\nRead the file around them and copy the text exactly.", hits.join("\n"))
}

pub fn edit_file(rt: &Rt) -> Tool {
    let rt = rt.clone();
    Tool::new(definition("edit_file"), move |input, ctx| {
        let rt = rt.clone();
        async move {
            let text = |key: &str| input.text(key).unwrap_or_default();
            let (given, old, new) = (text("path"), text("old_string"), text("new_string"));
            let all = input.flag("replace_all") == Some(true);
            let path = rt.session.path(given);
            let lock = writer(&path);
            let _one = lock.lock().await;
            let before = read_text(&path).map_err(|err| match err.kind() {
                ErrorKind::NotFound => Failure::new(format!(
                    "No such file: {}. Use write_file to create it.{}", path.display(), suggestions(&path, &rt.session)
                )),
                _ => failure(&err, &path, &rt.session, "read"),
            })?;
            let (after, said) = apply(&rt.session, &path, &before, old, new, all)?;
            permit(&rt, &ctx, "edit_file", "Edit", given, &path).await?;
            std::fs::write(&path, &after).map_err(|err| failure(&err, &path, &rt.session, "write"))?;
            note_read(&rt.session, &path);
            say_diff(&rt, &ctx, &path, Some(&before), &after);
            Ok(said.into())
        }
    })
}

/// The file after an edit, and what to say of it.
fn apply(session: &Session, path: &Path, before: &str, old: &str, new: &str, all: bool) -> Result<(String, String), Failure> {
    if old == new {
        return Err(Failure::new("old_string and new_string are identical — this edit would change nothing."));
    }
    let name = short(session, path);
    let Some(m) = find(before, old) else {
        let why = match session.read_files.borrow().get(path) {
            None => format!("{name} has not been read in this session, so old_string was written from memory."),
            Some(seen) if *seen != modified(path) => format!("{name} has changed since it was read — read it again."),
            Some(_) => format!("old_string does not appear in {name}."),
        };
        return Err(Failure::new(format!("{why}{}", nearest(before, old, &name))));
    };
    if m.count > 1 && !all {
        let lines: Vec<String> = before.match_indices(&m.found).take(5).map(|(at, _)| line_of(before, at).to_string()).collect();
        return Err(Failure::new(format!(
            "old_string appears {0} times in {name} (lines {1}). Add surrounding context to name one of them, or set replace_all to change all {0}.",
            m.count, lines.join(", ")
        )));
    }
    let (at, note) = (path.display(), m.via.note());
    if all {
        let s = if m.count == 1 { "" } else { "s" };
        return Ok((before.replace(&m.found, new), format!("Edited {at}: {} replacement{s}{note}.", m.count)));
    }
    let after = format!("{}{new}{}", &before[..m.at], &before[m.at + m.found.len()..]);
    Ok((after, format!("Edited {at} at line {}{note}.", line_of(before, m.at))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::AgentEnv;

    fn session(dir: &Path) -> Session {
        Session::new("s", dir.to_str().unwrap(), &AgentEnv::read(&HashMap::new()))
    }

    #[test]
    fn whitespace_is_forgiven_only_where_it_names_one_place() {
        let text = "fn a() {\n    let x = 1;  \n    x\n}\n";
        let got = |needle: &str| find(text, needle).map(|m| (m.via, line_of(text, m.at)));
        assert_eq!(got("    x\n}"), Some((Via::Exact, 3)));
        assert_eq!(got("     2\t    let x = 1;"), Some((Via::LineNumbers, 2)));
        assert_eq!(got("    let x = 1;\n    x"), Some((Via::TrailingSpace, 2)));
        assert_eq!(got("  x\n  }"), None);
        assert_eq!(got("  let y"), None);
        let deep = "a\n    b\n    c\n";
        assert_eq!(find(deep, "\tb\n\tc").map(|m| m.via), Some(Via::Indentation));
        assert!(find("x \ny\nx  \ny", "x\ny").is_none());
    }

    #[test]
    fn an_edit_that_misses_says_why() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.txt");
        std::fs::write(&path, "alpha beta gamma\ntwo\ntwo\n").unwrap();
        let s = session(dir.path());
        let edit = |old: &str, all| apply(&s, &path, &read_text(&path).unwrap(), old, "new", all).map_err(|e| e.message);
        assert!(edit("nope nope", false).unwrap_err().contains("written from memory"));
        note_read(&s, &path);
        let said = edit("alpha beta gamma delta", false).unwrap_err();
        assert!(said.contains("does not appear in a.txt") && said.contains("     1\talpha beta gamma"), "{said}");
        assert!(edit("two", false).unwrap_err().contains("2 times in a.txt (lines 2, 3)"));
        assert_eq!(edit("two", true).unwrap().0, "alpha beta gamma\nnew\nnew\n");
        assert!(edit("new", false).unwrap_err().contains("identical"));
    }

    #[test]
    fn an_image_is_known_by_what_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let put = |name: &str, bytes: &[u8]| {
            let path = dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            path
        };
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(4, 3).write_to(&mut png, ImageFormat::Png).unwrap();
        let png = png.into_inner();
        let found = picture(&put("shot.txt", &png)).unwrap().unwrap();
        assert_eq!((found.media_type, STANDARD.decode(&found.data).unwrap()), ("image/png", png.clone()));
        assert_eq!(found.label, format!("image/png, 4x3, {} bytes", png.len()));
        assert!(picture(&put("words.png", b"not a picture")).is_none());
        assert!(picture(&dir.path().join("gone.png")).is_none() && picture(dir.path()).is_none());
        assert!(picture(&put("cut.png", &png[..12])).unwrap().is_err_and(|why| why.contains("cannot be read")));
        let large = [png, vec![0; READ_IMAGE as usize]].concat();
        assert!(picture(&put("large.png", &large)).unwrap().is_err_and(|why| why.contains("Too large to show")));
    }

    #[test]
    fn reading_pages_and_points_at_near_misses() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("list.txt"), "a\nb\nc").unwrap();
        std::fs::write(dir.path().join("raw.bin"), b"a\0b").unwrap();
        let s = session(dir.path());
        let got = |input: Value| read(&s, &input).unwrap_or_else(|e| e.message);
        assert_eq!(got(json!({ "path": "list.txt" })), "     1\ta\n     2\tb\n     3\tc");
        assert_eq!(got(json!({ "path": "list.txt", "offset": 2, "limit": 1 })), "     2\tb\n\n[lines 2-2 of 3. Continue with offset 3.]");
        assert!(got(json!({ "path": "list.txt", "offset": 9 })).contains("which has 3 lines"));
        assert!(got(json!({ "path": "list.md" })).contains("Did you mean: list.txt"));
        assert!(got(json!({ "path": "raw.bin" })).contains("binary file — 3 bytes"));
        assert!(got(json!({ "path": "." })).contains("is a directory"));
    }
}
