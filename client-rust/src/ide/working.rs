//! What `git status` said, as the rows the panel draws: what goes into the commit and what does not.
//! A file that was staged and edited again is a row in each group, because each opens its own half.

use super::nav::join;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Group {
    Merge,
    Staged,
    Changes,
}

impl Group {
    pub fn title(self) -> &'static str {
        match self {
            Group::Merge => "Merge Changes",
            Group::Staged => "Staged Changes",
            Group::Changes => "Changes",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct File {
    pub path: String,
    pub from: Option<String>,
    /// One letter, as git spells it.
    pub mark: &'static str,
    pub untracked: bool,
    pub added: Option<i64>,
    pub removed: Option<i64>,
}

fn mark(state: &str) -> &'static str {
    match state {
        "added" => "A",
        "deleted" => "D",
        "renamed" => "R",
        "copied" => "C",
        "conflicted" => "U",
        "untracked" => "?",
        _ => "M",
    }
}

fn list<'a>(status: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> + use<'a> {
    status[key].as_array().into_iter().flatten()
}

fn path(file: &Value) -> &str {
    file["path"].as_str().unwrap_or_default()
}

/// The groups that have something in them, conflicts first: nothing can go past those.
pub fn groups(status: &Value) -> Vec<(Group, Vec<File>)> {
    let conflicted: BTreeSet<&str> = list(status, "conflicted").map(path).collect();
    let file = |f: &Value, mark: &'static str| File { path: path(f).into(), from: f["from"].as_str().map(Into::into), mark, untracked: mark == "?", added: f["insertions"].as_i64(), removed: f["deletions"].as_i64() };
    let settled = |f: &&Value| !conflicted.contains(path(f));
    let state = |f: &Value, side: &str| mark(f[side].as_str().unwrap_or_default());
    let mut out = [
        (Group::Merge, list(status, "conflicted").map(|f| file(f, "U")).collect::<Vec<_>>()),
        (Group::Staged, list(status, "staged").filter(settled).map(|f| file(f, state(f, "index"))).collect()),
        (Group::Changes, list(status, "unstaged").filter(settled).map(|f| file(f, state(f, "worktree"))).chain(list(status, "untracked").map(|f| file(f, "?"))).collect()),
    ];
    // Lower case first, as a person sorts names.
    out.iter_mut().for_each(|(_, files)| files.sort_by_cached_key(|f| (f.path.to_lowercase(), f.path.clone())));
    out.into_iter().filter(|(_, files)| !files.is_empty()).collect()
}

/// A line of files that stand in their folders.
#[derive(Clone, Debug, PartialEq)]
pub enum Twig {
    /// Folders that hold nothing but one more are one line, named with all of them. `files` are the
    /// places of everything under it.
    Folder { path: String, name: String, depth: usize, files: Vec<usize>, shut: bool },
    /// The place of a file in what was given.
    File { at: usize, depth: usize },
}

#[derive(Default)]
struct Branch<'a> {
    /// By the name in lower case first, as a person sorts them.
    folders: BTreeMap<(String, &'a str), Branch<'a>>,
    files: Vec<usize>,
}

impl Branch<'_> {
    fn all(&self, out: &mut Vec<usize>) {
        self.folders.values().for_each(|f| f.all(out));
        out.extend(&self.files);
    }

    fn lay(&self, above: &str, depth: usize, shut: &dyn Fn(&str) -> bool, out: &mut Vec<Twig>) {
        for ((_, name), mut branch) in &self.folders {
            let mut name = name.to_string();
            while let (true, 1, Some(((_, next), only))) = (branch.files.is_empty(), branch.folders.len(), branch.folders.first_key_value()) {
                name = join(&name, next);
                branch = only;
            }
            let (path, mut files) = (join(above, &name), Vec::new());
            branch.all(&mut files);
            let closed = shut(&path);
            out.push(Twig::Folder { path: path.clone(), name, depth, files, shut: closed });
            if !closed {
                branch.lay(&path, depth + 1, shut, out);
            }
        }
        out.extend(self.files.iter().map(|at| Twig::File { at: *at, depth }));
    }
}

/// These paths in their folders, folders first. What is in a folder that is `shut` is left out.
pub fn twigs<'a>(paths: impl IntoIterator<Item = &'a str>, shut: &dyn Fn(&str) -> bool) -> Vec<Twig> {
    let mut root = Branch::default();
    for (at, path) in paths.into_iter().enumerate() {
        let dirs = path.trim_end_matches('/').rsplit_once('/').map_or("", |(dirs, _)| dirs);
        dirs.split('/').filter(|d| !d.is_empty()).fold(&mut root, |branch, dir| branch.folders.entry((dir.to_lowercase(), dir)).or_default()).files.push(at);
    }
    let mut out = Vec::new();
    root.lay("", 0, shut, &mut out);
    out
}

/// How many paths there are, each counted once however many rows it has.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Counts {
    pub total: usize,
    /// What a commit would take, whole or in part.
    pub staged: usize,
    /// What has work that is not staged yet.
    pub unstaged: usize,
    /// What "stage everything" would name: a conflict has to be settled by hand.
    pub to_stage: Vec<String>,
    pub to_unstage: Vec<String>,
}

pub fn counts(status: &Value) -> Counts {
    // In the index, on disk, in conflict.
    let mut paths: BTreeMap<&str, [bool; 3]> = BTreeMap::new();
    for (key, n) in [("staged", 0), ("unstaged", 1), ("untracked", 1), ("conflicted", 2)] {
        list(status, key).for_each(|f| paths.entry(path(f)).or_default()[n] = true);
    }
    let mut out = Counts { total: paths.len(), ..Default::default() };
    for (path, [index, disk, conflict]) in paths {
        if index && !conflict {
            out.staged += 1;
            out.to_unstage.push(path.into());
        }
        if disk || conflict {
            out.unstaged += 1;
            if !conflict {
                out.to_stage.push(path.into());
            }
        }
    }
    out
}

pub fn lines(files: &[File]) -> (i64, i64) {
    files.iter().fold((0, 0), |(a, r), f| (a + f.added.unwrap_or(0), r + f.removed.unwrap_or(0)))
}

/// Where the branch stands with its remote, in words.
pub fn standing(status: &Value) -> String {
    let (ahead, behind) = (status["ahead"].as_i64().unwrap_or(0), status["behind"].as_i64().unwrap_or(0));
    if status["unborn"] == true {
        return "No commits yet".into();
    }
    if status["branch"].is_null() {
        return "Detached HEAD".into();
    }
    let Some(upstream) = status["upstream"].as_str() else { return "Not published".into() };
    let parts: Vec<String> = [(ahead, "to push"), (behind, "to pull")].iter().filter(|(n, _)| *n > 0).map(|(n, what)| format!("{n} {what}")).collect();
    if parts.is_empty() { format!("Up to date with {upstream}") } else { format!("{} \u{b7} {upstream}", parts.join(" \u{b7} ")) }
}

/// What a checkout is called where its own name is not enough: a nested one is named by the folder
/// that holds it too.
pub fn repo_label(repo: &Value) -> String {
    let path = repo["path"].as_str().unwrap_or_default();
    match path.rsplit('/').take(2).collect::<Vec<_>>()[..] {
        [name, holder] => format!("{holder}/{name}"),
        _ => repo["name"].as_str().unwrap_or("Project").into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn status() -> Value {
        json!({
            "branch": "main", "upstream": "origin/main", "ahead": 2, "behind": 1,
            "staged": [{"path": "b.rs", "index": "modified", "insertions": 1, "deletions": 0}, {"path": "Gone.rs", "index": "deleted", "insertions": 0, "deletions": 3}, {"path": "fight.rs", "index": "modified"}],
            "unstaged": [{"path": "b.rs", "worktree": "modified", "insertions": 4, "deletions": 2}, {"path": "fight.rs", "worktree": "modified"}],
            "untracked": [{"path": "a.txt"}],
            "conflicted": [{"path": "fight.rs"}],
        })
    }

    #[test]
    fn a_file_staged_and_edited_again_is_a_row_in_each_group_and_counted_once() {
        let groups = groups(&status());
        let shape: Vec<String> = groups.iter().map(|(g, files)| format!("{}: {}", g.title(), files.iter().map(|f| format!("{}{}", f.mark, f.path)).collect::<Vec<_>>().join(" "))).collect();
        assert_eq!(shape, ["Merge Changes: Ufight.rs", "Staged Changes: Mb.rs DGone.rs", "Changes: ?a.txt Mb.rs"]);
        assert_eq!(lines(&groups[1].1), (1, 3));
        let c = counts(&status());
        assert_eq!((c.total, c.staged, c.unstaged), (4, 2, 3));
        assert_eq!((c.to_stage.join(" "), c.to_unstage.join(" ")), ("a.txt b.rs".into(), "Gone.rs b.rs".into()));
    }

    fn drawn(paths: &[&str], shut: &[&str]) -> Vec<String> {
        let line = |t: Twig| match t {
            Twig::Folder { name, depth, files, shut, path } => format!("{}{}{name} {} {path}", "  ".repeat(depth), if shut { '>' } else { 'v' }, files.len()),
            Twig::File { at, depth } => format!("{}{}", "  ".repeat(depth), paths[at]),
        };
        twigs(paths.iter().copied(), &|p| shut.contains(&p)).into_iter().map(line).collect()
    }

    #[test]
    fn changes_stand_in_their_folders_and_a_lone_folder_joins_the_one_over_it() {
        let paths = ["a.txt", "src/ide/deep/x.rs", "src/ide/deep/y.rs", "web/app/z.ts", "web/b.ts"];
        assert_eq!(drawn(&paths, &[]), ["vsrc/ide/deep 2 src/ide/deep", "  src/ide/deep/x.rs", "  src/ide/deep/y.rs", "vweb 2 web", "  vapp 1 web/app", "    web/app/z.ts", "  web/b.ts", "a.txt"]);
        assert_eq!(drawn(&paths, &["src/ide/deep", "web"]), [">src/ide/deep 2 src/ide/deep", ">web 2 web", "a.txt"]);
        assert_eq!(drawn(&["B/x", "a/x", "a-b/x"], &[]).iter().filter(|l| l.starts_with('v')).cloned().collect::<Vec<_>>(), ["va 1 a", "va-b 1 a-b", "vB 1 B"]);
        assert!(drawn(&[], &[]).is_empty());
    }

    #[test]
    fn a_branch_says_where_it_stands() {
        assert_eq!(standing(&status()), "2 to push \u{b7} 1 to pull \u{b7} origin/main");
        assert_eq!(standing(&json!({"branch": "x", "upstream": "o/x"})), "Up to date with o/x");
        assert_eq!(standing(&json!({"branch": "x"})), "Not published");
        assert_eq!(standing(&json!({"branch": null})), "Detached HEAD");
    }

    #[test]
    fn a_nested_checkout_is_named_with_the_folder_that_holds_it() {
        assert_eq!(repo_label(&json!({"path": "", "name": "Project"})), "Project");
        assert_eq!(repo_label(&json!({"path": "web", "name": "web"})), "web");
        assert_eq!(repo_label(&json!({"path": "a/worktrees/t1/web", "name": "web"})), "t1/web");
    }
}
