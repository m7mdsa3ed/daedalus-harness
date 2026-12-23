//! The standing instructions a workspace already has: `AGENTS.md` and its
//! kin, read afresh every turn.
//!
//! The nearest file has the last word, so the walk is emitted outermost first;
//! and the repository is the ceiling, because above a checkout is somebody's
//! home directory. The user's own `~/.claude/CLAUDE.md` comes first of all.

use crate::util::{chars, head};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// Weakest first within a directory.
const NAMES: [&str; 4] = ["AGENT.md", "AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"];
/// The backstop for a directory that is in no checkout.
const MAX_LEVELS: usize = 24;
const FILE_LIMIT: usize = 48_000;
const TOTAL_LIMIT: usize = 80_000;

pub fn find(cwd: &Path, home: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    for dir in cwd.ancestors().take(MAX_LEVELS) {
        dirs.push(dir);
        if dir.join(".git").exists() {
            break;
        }
    }
    let named = dirs.iter().rev().flat_map(|dir| NAMES.iter().map(|name| dir.join(name)));
    /* By real path: `AGENTS.md -> CLAUDE.md` is a link half the repositories
       in the wild ship. */
    let mut seen = HashSet::new();
    std::iter::once(home.join(".claude").join("CLAUDE.md"))
        .chain(named)
        .filter(|path| path.is_file())
        .filter(|path| seen.insert(path.canonicalize().unwrap_or_else(|_| path.clone())))
        .collect()
}

/// One block per file, labelled with its path: a rule can be traced to the
/// file that set it. A clip says what is missing and where the rest is.
pub fn read(paths: &[PathBuf]) -> Vec<(String, String)> {
    let mut blocks = Vec::new();
    let mut bodies = HashSet::new();
    let mut budget = TOTAL_LIMIT;
    for path in paths {
        if budget == 0 {
            break;
        }
        let Ok(raw) = std::fs::read(path) else { continue };
        let text = String::from_utf8_lossy(&raw);
        let text = text.trim();
        // Copies rather than links: the same content under two names.
        if text.is_empty() || !bodies.insert(text.to_string()) {
            continue;
        }
        let limit = FILE_LIMIT.min(budget);
        let length = chars(text);
        let body = if length > limit {
            format!(
                "{}\n\n[…truncated: {} more characters in {}. Read the file if you need the rest.]",
                head(text, limit), length - limit, path.display()
            )
        } else {
            text.to_string()
        };
        budget = budget.saturating_sub(chars(&body));
        blocks.push((path.display().to_string(), format!("Instructions from {}:\n\n{body}", path.display())));
    }
    blocks
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{create_dir_all, write};

    #[test]
    fn the_repository_is_the_ceiling_and_the_nearest_file_is_last() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let package = root.join("repo/pkg");
        create_dir_all(&package).unwrap();
        create_dir_all(root.join("repo/.git")).unwrap();
        create_dir_all(root.join("home/.claude")).unwrap();
        write(root.join("AGENTS.md"), "outside").unwrap();
        write(root.join("home/.claude/CLAUDE.md"), "mine").unwrap();
        write(root.join("repo/AGENTS.md"), "root rules").unwrap();
        std::os::unix::fs::symlink(root.join("repo/AGENTS.md"), root.join("repo/CLAUDE.md")).unwrap();
        write(package.join("CLAUDE.md"), "x".repeat(FILE_LIMIT + 7)).unwrap();
        write(package.join("AGENTS.md"), "root rules").unwrap();
        let blocks = read(&find(&package, &root.join("home")));
        let paths: Vec<_> = blocks.iter().map(|(p, _)| p.strip_prefix(root.to_str().unwrap()).unwrap()).collect();
        assert_eq!(paths, ["/home/.claude/CLAUDE.md", "/repo/AGENTS.md", "/repo/pkg/CLAUDE.md"]);
        assert!(blocks[2].1.contains("truncated: 7 more characters"));
    }
}
