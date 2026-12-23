//! A diff cut into things that can be acted on. Git's own hunks go back to `git apply` as the
//! patches they already are, whole or only the lines that were picked; and a change between two
//! texts can be staged or put back by itself.

use similar::{DiffTag, TextDiff};
use std::collections::BTreeSet;

#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    /// ' ', '+' or '-'.
    pub kind: char,
    pub text: String,
    /// Its file ends here without a line break.
    pub open: bool,
}

impl Line {
    pub fn changed(&self) -> bool {
        self.kind != ' '
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Hunk {
    /// The `@@` line as git wrote it.
    pub header: String,
    pub old: usize,
    pub new: usize,
    heading: String,
    pub lines: Vec<Line>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FilePatch {
    /// Everything before the first hunk.
    pub head: Vec<String>,
    pub hunks: Vec<Hunk>,
    pub binary: bool,
}

/// `@@ -a,b +c,d @@ heading`
fn hunk(line: &str) -> Option<Hunk> {
    let (old, rest) = line.strip_prefix("@@ -")?.split_once(" +")?;
    let (new, heading) = rest.split_once(" @@")?;
    let first = |s: &str| s.split(',').next().and_then(|n| n.parse().ok());
    Some(Hunk { header: line.into(), old: first(old)?, new: first(new)?, heading: heading.trim_start().into(), lines: Vec::new() })
}

pub fn parse(text: &str) -> FilePatch {
    let mut out = FilePatch::default();
    // Not `lines()`: a carriage return is part of what the line says.
    for line in text.split('\n') {
        if let Some(next) = hunk(line) {
            out.hunks.push(next);
            continue;
        }
        let Some(hunk) = out.hunks.last_mut() else {
            out.binary |= line.starts_with("GIT binary patch") || (line.starts_with("Binary files ") && line.ends_with(" differ"));
            if !line.is_empty() {
                out.head.push(line.into());
            }
            continue;
        };
        match line.chars().next() {
            Some('\\') => {
                if let Some(last) = hunk.lines.last_mut() {
                    last.open = true;
                }
            }
            Some(kind @ ('+' | '-' | ' ')) => hunk.lines.push(Line { kind, text: line[1..].into(), open: false }),
            _ => {}
        }
    }
    out
}

const NO_BREAK: &str = "\\ No newline at end of file";

/// A patch for one hunk, or for only the picked lines of it. Applied forward, a '+' that was not
/// picked is left out and a '-' stays as context; applied in reverse it is the other way round.
/// Nothing when no picked line is a change.
pub fn patch_for(file: &FilePatch, hunk: &Hunk, picked: Option<&BTreeSet<usize>>, reverse: bool) -> Option<String> {
    let (mut body, mut old, mut new, mut changed) = (Vec::new(), 0, 0, false);
    for (n, line) in hunk.lines.iter().enumerate() {
        let mut kind = line.kind;
        if line.changed() {
            if picked.is_some_and(|p| !p.contains(&n)) {
                if kind == if reverse { '-' } else { '+' } {
                    continue;
                }
                kind = ' ';
            } else {
                changed = true;
            }
        }
        body.push(format!("{kind}{}", line.text));
        if line.open {
            body.push(NO_BREAK.into());
        }
        old += (kind != '+') as usize;
        new += (kind != '-') as usize;
    }
    if !changed {
        return None;
    }
    let start = if old == 0 { hunk.old } else { hunk.old.max(1) };
    let heading = if hunk.heading.is_empty() { String::new() } else { format!(" {}", hunk.heading) };
    let mut out = file.head.clone();
    out.push(format!("@@ -{start},{old} +{start},{new} @@{heading}"));
    out.extend(body);
    out.push(String::new());
    Some(out.join("\n"))
}

/// One run of lines that differ between two texts, as places in each, counted from nothing.
#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    pub old: std::ops::Range<usize>,
    pub new: std::ops::Range<usize>,
}

pub fn changes(original: &str, modified: &str) -> Vec<Change> {
    TextDiff::from_lines(original, modified).ops().iter().filter(|op| op.tag() != DiffTag::Equal).map(|op| Change { old: op.old_range(), new: op.new_range() }).collect()
}

/// Two whole texts as one patch, with this much of what did not change around each change.
pub fn whole(path: &str, original: &str, modified: &str, context: usize) -> String {
    let diff = TextDiff::from_lines(original, modified);
    let body = diff.unified_diff().context_radius(context).to_string();
    if body.is_empty() { body } else { format!("diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n{body}") }
}

fn cut(text: &str) -> (Vec<&str>, bool) {
    if text.is_empty() {
        return (Vec::new(), true);
    }
    (text.strip_suffix('\n').unwrap_or(text).split('\n').collect(), text.ends_with('\n'))
}

/// A patch that makes this one change to `original`.
pub fn change_patch(path: &str, original: &str, modified: &str, change: &Change) -> String {
    const AROUND: usize = 3;
    let ((o, o_ends), (m, m_ends)) = (cut(original), cut(modified));
    let (at, till) = (change.old.start.min(o.len()), change.old.end.min(o.len()));
    let from = at.saturating_sub(AROUND);
    let (before, removed, after) = (&o[from..at], &o[at..till], &o[till..(till + AROUND).min(o.len())]);
    let added = &m[change.new.start.min(m.len())..change.new.end.min(m.len())];
    let counts = [removed.len(), added.len()].map(|n| before.len() + n + after.len());
    let [old, new] = counts.map(|n| format!("{},{n}", if n == 0 { from } else { from + 1 }));
    let mut out = vec![format!("--- a/{path}"), format!("+++ b/{path}"), format!("@@ -{old} +{new} @@")];
    let mut say = |kind: char, text: &str, open: bool| {
        out.push(format!("{kind}{text}"));
        if open {
            out.push(NO_BREAK.into());
        }
    };
    before.iter().for_each(|line| say(' ', line, false));
    removed.iter().enumerate().for_each(|(n, line)| say('-', line, !o_ends && at + n + 1 == o.len()));
    added.iter().enumerate().for_each(|(n, line)| say('+', line, !m_ends && change.new.start + n + 1 == m.len()));
    // A line both files have only lacks its break when it lacks it in both.
    after.iter().enumerate().for_each(|(n, line)| say(' ', line, !o_ends && !m_ends && till + n + 1 == o.len()));
    out.join("\n") + "\n"
}

/// `modified` with this change's lines as `original` has them.
pub fn put_back(original: &str, modified: &str, change: &Change) -> String {
    let ((o, o_ends), (m, m_ends)) = (cut(original), cut(modified));
    let (from, till) = (change.new.start.min(m.len()), change.new.end.min(m.len()));
    let lines: Vec<&str> = m[..from].iter().chain(&o[change.old.start.min(o.len())..change.old.end.min(o.len())]).chain(&m[till..]).copied().collect();
    let ends = if till >= m.len() { o_ends } else { m_ends };
    if lines.is_empty() { String::new() } else { lines.join("\n") + if ends { "\n" } else { "" } }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &str = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,4 +1,4 @@ fn main() {\n a\n-b\n-c\n+B\n+C\n d\n\\ No newline at end of file\n";

    #[test]
    fn a_patch_reads_back_as_it_was_written() {
        let file = parse(TEXT);
        let hunk = &file.hunks[0];
        assert_eq!((hunk.old, hunk.new, hunk.lines.len(), hunk.lines[5].open), (1, 1, 6, true));
        assert_eq!(patch_for(&file, hunk, None, false).unwrap(), TEXT);
        assert!(parse("diff --git a/i b/i\nBinary files a/i and b/i differ\n").binary);
    }

    #[test]
    fn picked_lines_leave_the_rest_as_the_target_has_it() {
        let file = parse(TEXT);
        let body = |picked: &[usize], reverse| {
            let picked = picked.iter().copied().collect();
            patch_for(&file, &file.hunks[0], Some(&picked), reverse).map(|p| p.lines().skip(3).collect::<Vec<_>>().join("|"))
        };
        // Lines 1 and 3 are "-b" and "+B".
        assert_eq!(body(&[1, 3], false).unwrap(), "@@ -1,4 +1,4 @@ fn main() {| a|-b| c|+B| d|\\ No newline at end of file");
        assert_eq!(body(&[1, 3], true).unwrap(), "@@ -1,4 +1,4 @@ fn main() {| a|-b|+B| C| d|\\ No newline at end of file");
        assert_eq!(body(&[], false), None);
    }

    #[test]
    fn one_change_is_staged_or_put_back_by_itself() {
        let (old, new) = ("1\n2\n3\n4\n5\n6\n7\n8\n9\n", "1\ntwo\n3\n4\n5\n6\n7\n8\n9\nten");
        let cut = changes(old, new);
        assert_eq!(cut.len(), 2);
        assert_eq!(change_patch("x", old, new, &cut[0]), "--- a/x\n+++ b/x\n@@ -1,5 +1,5 @@\n 1\n-2\n+two\n 3\n 4\n 5\n");
        assert_eq!(change_patch("x", old, new, &cut[1]), "--- a/x\n+++ b/x\n@@ -7,3 +7,4 @@\n 7\n 8\n 9\n+ten\n\\ No newline at end of file\n");
        assert_eq!(put_back(old, new, &cut[0]), "1\n2\n3\n4\n5\n6\n7\n8\n9\nten");
        assert_eq!(put_back(old, new, &cut[1]), "1\ntwo\n3\n4\n5\n6\n7\n8\n9\n");
    }

    #[test]
    fn a_new_file_and_an_emptied_one_count_from_nothing() {
        let cut = changes("", "a\n");
        assert_eq!(change_patch("x", "", "a\n", &cut[0]), "--- a/x\n+++ b/x\n@@ -0,0 +1,1 @@\n+a\n");
        assert_eq!(put_back("", "a\n", &cut[0]), "");
        let cut = changes("a\n", "");
        assert_eq!(change_patch("x", "a\n", "", &cut[0]), "--- a/x\n+++ b/x\n@@ -1,1 +0,0 @@\n-a\n");
        assert_eq!(put_back("a\n", "", &cut[0]), "a\n");
    }

    /// The patches are only as good as git thinks they are.
    #[test]
    fn git_takes_every_patch_cut_here() {
        let dir = std::env::temp_dir().join(format!("daedalus-patch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| std::process::Command::new("git").current_dir(&dir).args(args).output().map(|o| (o.status.success(), String::from_utf8_lossy(&o.stdout).into_owned(), String::from_utf8_lossy(&o.stderr).into_owned()));
        if git(&["init", "-q"]).is_err() {
            return;
        }
        let (old, new) = ("a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n", "a\nB\nB2\nc\nd\ne\nf\ng\nh\ni");
        std::fs::write(dir.join("x"), old).unwrap();
        git(&["add", "x"]).unwrap();
        std::fs::write(dir.join("x"), new).unwrap();
        let put = |patch: &str, args: &[&str]| {
            std::fs::write(dir.join("p"), patch).unwrap();
            let (ok, _, why) = git(&[&["apply"], args, &["p"]].concat()).unwrap();
            assert!(ok, "{why}\n{patch}");
        };
        let index = || git(&["show", ":x"]).unwrap().1;
        for change in changes(old, new).iter().rev() {
            put(&change_patch("x", old, new, change), &["--cached"]);
        }
        assert_eq!(index(), new);
        // And git's own hunks, a line at a time, back out of the index again.
        git(&["reset", "-q"]).unwrap();
        git(&["add", "x"]).unwrap();
        std::fs::write(dir.join("x"), old).unwrap();
        let file = parse(&git(&["diff", "x"]).unwrap().1);
        let first: BTreeSet<usize> = file.hunks[0].lines.iter().position(Line::changed).into_iter().collect();
        put(&patch_for(&file, &file.hunks[0], Some(&first), false).unwrap(), &["--cached"]);
        assert_ne!(index(), new);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
