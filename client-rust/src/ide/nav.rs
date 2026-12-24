//! Where the files panel has been and what it holds open. The tabs are kept with the panel; the
//! history is its own and is not saved, because a way back that outlives a reload leads somewhere
//! nobody remembers.

/// A path's last part.
pub fn name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The folder a path is in; empty at the top.
pub fn folder(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(dir, _)| dir)
}

pub fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.into() } else { format!("{dir}/{name}") }
}

/// Every folder above a path, the outermost first.
pub fn above(path: &str) -> impl Iterator<Item = String> + '_ {
    path.match_indices('/').map(|(at, _)| path[..at].to_string())
}

/// `path` is `dir` or lies under it.
pub fn within(path: &str, dir: &str) -> bool {
    path.strip_prefix(dir).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// A path as somebody working in `root` would say it.
pub fn inside<'a>(path: &'a str, root: &str) -> &'a str {
    if root.is_empty() || !within(path, root) { path } else { path[root.len()..].trim_start_matches('/') }
}

/// Where a path of one checkout is in another. One that is not in the first stays where it is.
pub fn moved(path: &str, from: &str, to: &str) -> String {
    if outside(path) || within(path, to) || !(from.is_empty() || within(path, from)) { path.into() } else { join(to, inside(path, from)) }
}

/// What a path becomes when `from` is renamed to `to`: itself, if it was not under it.
pub fn remap(path: &str, from: &str, to: &str) -> String {
    if within(path, from) { format!("{to}{}", &path[from.len()..]) } else { path.into() }
}

/// A path the project's own routes cannot take. It is read through the ones that only read.
pub fn outside(path: &str) -> bool {
    let drive = path.as_bytes();
    path.starts_with(['/', '~']) || (drive.len() > 2 && drive[0].is_ascii_alphabetic() && drive[1] == b':' && matches!(drive[2], b'/' | b'\\'))
}

/// Why a typed name cannot be a path in the project.
pub fn bad_name(name: &str) -> bool {
    name.contains('\\') || name.starts_with('/') || name.split('/').any(|part| part == "." || part == "..")
}

#[derive(Clone, Debug, PartialEq)]
pub struct History<T> {
    stack: Vec<T>,
    at: usize,
}

impl<T> Default for History<T> {
    fn default() -> Self {
        Self { stack: Vec::new(), at: 0 }
    }
}

const CAP: usize = 50;

impl<T: Clone + PartialEq> History<T> {
    pub fn here(&self) -> Option<&T> {
        self.stack.get(self.at)
    }
    pub fn can_back(&self) -> bool {
        self.at > 0
    }
    pub fn can_forward(&self) -> bool {
        self.at + 1 < self.stack.len()
    }
    /// A place was reached by any way but back and forward: what was ahead is gone.
    pub fn visit(&mut self, place: &T) {
        if self.here() == Some(place) {
            return;
        }
        self.stack.truncate(self.at + 1);
        self.stack.push(place.clone());
        if self.stack.len() > CAP {
            self.stack.remove(0);
        }
        self.at = self.stack.len() - 1;
    }
    pub fn step(&mut self, forward: bool) -> Option<T> {
        if forward && self.can_forward() {
            self.at += 1;
        } else if !forward && self.can_back() {
            self.at -= 1;
        } else {
            return None;
        }
        self.here().cloned()
    }
    pub fn remap(&mut self, to: impl Fn(&T) -> T) {
        self.stack.iter_mut().for_each(|p| *p = to(p));
    }
    /// Places that are gone leave it, and the reader stays on the nearest that is left.
    pub fn forget(&mut self, gone: impl Fn(&T) -> bool) {
        let (mut stack, mut at) = (Vec::<T>::new(), 0);
        for (n, place) in std::mem::take(&mut self.stack).into_iter().enumerate() {
            // Two neighbours that came together are one stop.
            if !gone(&place) && stack.last() != Some(&place) {
                stack.push(place);
            }
            if n <= self.at {
                at = stack.len().saturating_sub(1);
            }
        }
        (self.stack, self.at) = (stack, at);
    }
}

/// Close one tab. When it was in front, its right neighbour takes its place, else its left.
pub fn close<T: Clone + PartialEq>(tabs: &mut Vec<T>, front: &mut Option<T>, closing: &T) {
    let at = tabs.iter().position(|t| t == closing);
    if let Some(at) = at {
        tabs.remove(at);
    }
    if front.as_ref() == Some(closing) {
        *front = at.and_then(|at| tabs.get(at).or_else(|| at.checked_sub(1).and_then(|n| tabs.get(n)))).cloned();
    }
}

/// A tab's name, with its folder beside it only where another open tab has the same one.
pub fn labels(tabs: &[String]) -> Vec<(String, Option<String>)> {
    tabs.iter()
        .map(|path| {
            // A file and its own diff are not two of a name.
            let twice = tabs.iter().any(|t| t != path && name(t) == name(path));
            (name(path).to_string(), Some(name(folder(path)).to_string()).filter(|hint| twice && !hint.is_empty()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn walked(paths: &[&str]) -> History<String> {
        let mut h = History::default();
        paths.iter().for_each(|p| h.visit(&p.to_string()));
        h
    }

    #[test]
    fn a_visit_drops_what_was_ahead() {
        let mut h = walked(&["a", "b", "c"]);
        assert_eq!(h.step(false).as_deref(), Some("b"));
        h.visit(&"b".into());
        assert!(h.can_forward(), "looking at where you are is not a visit");
        h.visit(&"d".into());
        assert!(!h.can_forward());
        assert_eq!(h.step(false).as_deref(), Some("b"));
        assert_eq!(walked(&[]).step(false), None);
    }

    #[test]
    fn a_deleted_place_leaves_the_history_and_its_neighbours_meet() {
        let mut h = walked(&["a", "b", "a", "c"]);
        h.forget(|p| p == "b");
        assert_eq!((h.stack.join(","), h.at), ("a,c".into(), 1));
        h.forget(|_| true);
        assert_eq!(h.here(), None);
        h.visit(&"z".into());
        assert_eq!(h.here().map(String::as_str), Some("z"));
    }

    #[test]
    fn the_right_neighbour_takes_a_closed_tabs_place() {
        let start = || vec!["a".to_string(), "b".into(), "c".into()];
        for (front, closing, left) in [("b", "b", "c"), ("c", "c", "b"), ("a", "b", "a")] {
            let (mut tabs, mut now) = (start(), Some(front.to_string()));
            close(&mut tabs, &mut now, &closing.to_string());
            assert_eq!((tabs.len(), now.as_deref()), (2, Some(left)));
        }
    }

    #[test]
    fn a_rename_moves_what_is_under_it_and_nothing_beside_it() {
        assert_eq!(remap("src/a.rs", "src", "lib"), "lib/a.rs");
        assert_eq!(remap("srcs/a.rs", "src", "lib"), "srcs/a.rs");
        assert_eq!(above("a/b/c.rs").collect::<Vec<_>>(), ["a", "a/b"]);
        assert!(bad_name("../x") && bad_name("/x") && bad_name("a\\b") && !bad_name("a/b..c"));
        assert!(outside("/etc/hosts") && outside("~/x") && outside("C:\\x") && !outside("src/x"));
    }

    #[test]
    fn a_path_follows_the_thread_into_its_checkout() {
        let tree = ".daedalus/worktrees/t1";
        assert_eq!(inside(".daedalus/worktrees/t1/src/a.rs", tree), "src/a.rs");
        assert_eq!((inside("src/a.rs", tree), inside("src/a.rs", "")), ("src/a.rs", "src/a.rs"));
        assert_eq!(moved("src/a.rs", "", tree), ".daedalus/worktrees/t1/src/a.rs");
        assert_eq!(moved(".daedalus/worktrees/t1/src/a.rs", tree, ""), "src/a.rs");
        assert_eq!(moved(".daedalus/worktrees/t1/a", "", tree), ".daedalus/worktrees/t1/a", "it is there already");
        assert_eq!(moved("/etc/hosts", "", tree), "/etc/hosts");
    }

    #[test]
    fn a_tab_says_its_folder_only_beside_its_namesake() {
        let tabs = ["src/mod.rs", "src/parser/mod.rs", "README.md"].map(String::from);
        let hints: Vec<_> = labels(&tabs).into_iter().map(|(_, hint)| hint.unwrap_or_default()).collect();
        assert_eq!(hints, ["src", "parser", ""]);
    }
}
