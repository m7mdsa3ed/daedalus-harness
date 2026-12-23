//! Slash commands and skills, read from the workspace's `.claude` directory.

use crate::error::Failure;
use crate::goal;
use futures::future::LocalBoxFuture;
use serde_json::{Value, json};
use std::path::Path;
use std::rc::Rc;

type Fetch = Rc<dyn Fn(String) -> LocalBoxFuture<'static, Result<String, Failure>>>;

#[derive(Clone)]
pub struct Command {
    pub name: String,
    pub description: String,
    pub body: String,
    /// An MCP prompt has no body on disk: asking for it is how it is read, and
    /// `body` is what stands in when that fails.
    pub fetch: Option<Fetch>,
}

pub struct Skill {
    pub name: String,
    pub description: String,
    pub path: String,
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

pub fn scan_commands(cwd: &str) -> Vec<Command> {
    let dir = Path::new(cwd).join(".claude").join("commands");
    let read = |file: String| {
        let name = file.strip_suffix(".md")?;
        let raw = std::fs::read_to_string(dir.join(&file)).ok()?;
        let (description, body) = split_frontmatter(&raw);
        let first = || body.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with("<!--")).unwrap_or_default();
        Some(Command {
            name: name.into(),
            description: description.unwrap_or_else(|| first().into()),
            body: body.into(),
            fetch: None,
        })
    };
    names(&dir).into_iter().filter_map(read).collect()
}

pub fn scan_skills(cwd: &str) -> Vec<Skill> {
    let dir = Path::new(cwd).join(".claude").join("skills");
    let read = |name: String| {
        let path = dir.join(&name).join("SKILL.md");
        let raw = std::fs::read_to_string(&path).ok()?;
        let description = split_frontmatter(&raw).0.unwrap_or_default();
        Some(Skill { name, description, path: path.display().to_string() })
    };
    names(&dir).into_iter().filter_map(read).collect()
}

/// The `description` of a file's frontmatter, and what follows it.
fn split_frontmatter(raw: &str) -> (Option<String>, &str) {
    let Some(rest) = raw.strip_prefix("---\n") else { return (None, raw) };
    /* Searched from the newline that opens the block, so an empty one closes. */
    let Some(end) = raw[3..].find("\n---").map(|at| at + 3).filter(|at| *at >= 4) else { return (None, raw) };
    let block = &rest[..end - 4];
    let description = block.lines().filter_map(|line| line.split_once(':')).rfind(|(k, _)| k.trim() == "description");
    let body = &raw[end + 4..];
    let unquoted = |v: &str| {
        let v = v.trim();
        let v = v.strip_prefix(['"', '\'']).unwrap_or(v);
        v.strip_suffix(['"', '\'']).unwrap_or(v).to_string()
    };
    (description.map(|(_, v)| unquoted(v)), body.strip_prefix('\n').unwrap_or(body))
}

/// `/goal` is the runtime's own and read before any other, so a command of the
/// same name is never reached and is not advertised.
pub fn available(commands: &[Command]) -> Value {
    let mut out: Vec<Value> = commands
        .iter()
        .filter(|c| c.name != goal::COMMAND)
        .map(|c| json!({ "name": c.name, "description": c.description, "input": { "hint": "arguments" } }))
        .collect();
    out.push(json!({
        "name": goal::COMMAND,
        "description": "Set a goal the agent keeps working toward until it is complete, or pause, resume or clear it",
        "input": { "hint": goal::COMMAND_HINT },
    }));
    out.into()
}

/// `/name args` as the command's text; `None` when it names no command.
pub async fn expand(commands: &[Command], text: &str) -> Option<String> {
    let line = text.trim().strip_prefix('/')?;
    let (name, args) = match line.find(char::is_whitespace) {
        Some(at) => (&line[..at], line[at..].trim()),
        None => (line, ""),
    };
    let command = commands.iter().find(|c| c.name == name)?;
    if let Some(fetch) = &command.fetch {
        /* A prompt its server refused is still a message the user sent. */
        return Some(match fetch(args.into()).await {
            Ok(text) => text,
            Err(err) => format!("{}\n\n(could not be fetched: {err})", command.body),
        });
    }
    Some(if command.body.contains("$ARGUMENTS") {
        command.body.replace("$ARGUMENTS", args)
    } else if args.is_empty() {
        command.body.clone()
    } else {
        format!("{}\n\nArguments: {args}", command.body)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn commands_are_scanned_and_expanded() {
        let dir = tempfile::tempdir().unwrap();
        let commands = dir.path().join(".claude/commands");
        std::fs::create_dir_all(&commands).unwrap();
        std::fs::write(commands.join("fix.md"), "---\ndescription: \"Fix it\"\n---\nFix $ARGUMENTS now").unwrap();
        std::fs::write(commands.join("ask.md"), "<!-- x -->\nAsk about it").unwrap();
        std::fs::write(commands.join("goal.md"), "shadowed").unwrap();
        let found = scan_commands(dir.path().to_str().unwrap());
        assert_eq!(found.iter().map(|c| c.description.as_str()).collect::<Vec<_>>(), ["Ask about it", "Fix it", "shadowed"]);
        assert_eq!(expand(&found, "/fix the bug").await.as_deref(), Some("Fix the bug now"));
        assert_eq!(expand(&found, "/ask why").await.as_deref(), Some("<!-- x -->\nAsk about it\n\nArguments: why"));
        assert_eq!(expand(&found, "/nope").await, None);
        assert_eq!(available(&found).as_array().unwrap().len(), 3);
    }
}
