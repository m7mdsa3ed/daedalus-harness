//! The sentence an agent did not write about its command. A port of client/src/lib/tools/describe.ts: a
//! program nobody knows has no sentence, because a wrong one is worse than the command by itself.

use regex::Regex;
use std::sync::LazyLock;

macro_rules! patterns {
    ($($name:ident $pattern:literal)*) => { $(static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($pattern).expect("a pattern"));)*
        pub(super) const PATTERNS: &[fn()] = &[$(|| { LazyLock::force(&$name); }),*];
    };
}
patterns! {
    HEREDOC r#"<<-?\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))"#
    REDIRECT r"^(?:[0-9]*[<>]|&?>|[0-9]*>&)"
    ASSIGNS r"^[A-Za-z_]\w*="
    URL r"(?i)^https?://([^/?#]+)"
    HOST r"^([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*(?::\d+)?)(?:[/?#]|$)"
    VERB r"^(\S+(?: (?:for|into|to|from|of))?)(?: (.+))?$"
}

/// The shell of a script, without what its heredocs feed to other programs.
fn shell_of(command: &str) -> String {
    let lines: Vec<&str> = command.lines().collect();
    let (mut out, mut at) = (Vec::new(), 0);
    while at < lines.len() {
        let line = lines[at];
        out.push(line);
        for found in HEREDOC.captures_iter(line) {
            let word = found.iter().skip(1).flatten().next().map_or("", |m| m.as_str());
            // One that never ends is only a word that looks like one.
            if let Some(end) = lines.iter().skip(at + 1).position(|l| l.trim() == word) {
                at += end + 1;
            }
        }
        at += 1;
    }
    out.join("\n")
}

/// Cuts a script where `cut` says, but never inside quotes or a substitution. Quotes go when `bare`.
fn cut(text: &str, bare: bool, cut: impl Fn(&[char], usize) -> bool) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let (mut out, mut now) = (Vec::new(), String::new());
    let (mut quote, mut depth) = (None::<char>, 0usize);
    let mut at = 0;
    while at < chars.len() {
        let ch = chars[at];
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            }
            if ch != q || !bare || depth > 0 {
                now.push(ch);
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
            if !bare || depth > 0 {
                now.push(ch);
            }
        } else if ch == '$' && chars.get(at + 1) == Some(&'(') {
            depth += 1;
            now.push_str("$(");
            at += 1;
        } else if depth > 0 {
            match ch {
                '(' => depth += 1,
                ')' => depth -= 1,
                _ => {}
            }
            now.push(ch);
        } else if cut(&chars, at) {
            out.push(std::mem::take(&mut now));
        } else {
            now.push(ch);
        }
        at += 1;
    }
    out.push(now);
    out.into_iter().map(|p| p.trim().to_string()).filter(|p| !p.is_empty()).collect()
}

fn segments(script: &str) -> Vec<String> {
    cut(script, false, |chars, at| match chars[at] {
        ';' | '|' | '\n' => true,
        // A redirection has an ampersand too.
        '&' => ![at.checked_sub(1).and_then(|n| chars.get(n)), chars.get(at + 1)].into_iter().flatten().any(|c| matches!(c, '<' | '>') || c.is_ascii_digit()),
        _ => false,
    })
}

/// The program a piece of a script runs, past what only wraps it.
fn program(segment: &str) -> Option<(String, Vec<String>)> {
    let mut words = cut(segment, true, |chars, at| chars[at].is_whitespace());
    words.retain(|w| !REDIRECT.is_match(w));
    let wraps = |w: &str| ASSIGNS.is_match(w) || matches!(w, "sudo" | "env" | "time" | "nohup" | "command" | "exec" | "nice" | "xargs" | "doas");
    let from = words.iter().position(|w| !wraps(w))?;
    let args = words.split_off(from + 1);
    Some((leaf(&words[from]), args))
}

fn leaf(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_lowercase()
}

/// The options of a program that take the word after them.
fn takes(name: &str, flag: &str) -> bool {
    let (short, long): (&str, &[&str]) = match name {
        "git" => ("Cc", &["git-dir", "work-tree"]),
        "docker" | "podman" => ("Hl", &["host"]),
        "docker exec" => ("euw", &["env", "env-file", "user", "workdir", "detach-keys"]),
        "curl" => ("oXHdmuAebcwTFxKErYyz", &["output", "request", "header", "data", "data-raw", "data-binary", "data-urlencode", "max-time", "connect-timeout", "retry", "retry-delay", "user", "user-agent", "referer", "cookie", "cookie-jar", "write-out", "upload-file", "form", "proxy", "config", "cert", "range", "resolve", "url", "cacert", "key", "limit-rate", "unix-socket"]),
        "wget" => ("OoaPUTte", &["output-document", "output-file", "user-agent", "header", "timeout", "tries", "directory-prefix", "post-data"]),
        _ => return false,
    };
    match flag.strip_prefix("--") {
        Some(word) => long.contains(&word),
        // Only the last of a cluster leaves its value to the next word.
        None => flag[1..].chars().position(|c| short.contains(c)).is_some_and(|n| n + 2 == flag.len()),
    }
}

/// Where the first word is that is neither an option nor the value of one.
fn first_at(name: &str, args: &[String]) -> Option<usize> {
    let mut at = 0;
    while at < args.len() {
        if !args[at].starts_with('-') {
            return Some(at);
        }
        at += if takes(name, &args[at]) { 2 } else { 1 };
    }
    None
}

fn has(args: &[String], flag: &str) -> bool {
    let letter = &flag[1..];
    args.iter().any(|a| a == flag || (a.len() > 1 && a.starts_with('-') && a[1..].chars().all(|c| c.is_ascii_alphabetic()) && a.contains(letter)))
}

fn cut_to(text: &str, max: usize) -> String {
    if text.chars().count() > max { text.chars().take(max - 1).chain(['\u{2026}']).collect() } else { text.into() }
}

/// A path as its last part.
fn short(path: Option<&String>, max: usize) -> Option<String> {
    let path = path?;
    let base = if path.ends_with('/') { path.as_str() } else { path.rsplit('/').next().filter(|b| !b.is_empty()).unwrap_or(path) };
    let text = base.split_whitespace().collect::<Vec<_>>().join(" ");
    (!text.is_empty()).then(|| cut_to(&text, max))
}

/// A folder as its last two parts: one alone could be any of several.
fn folder(path: &str) -> String {
    let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    let tail = parts[parts.len().saturating_sub(2)..].join("/");
    let tail = if tail.is_empty() { path.to_string() } else { tail };
    let long = tail.chars().count();
    if long > 30 { std::iter::once('\u{2026}').chain(tail.chars().skip(long - 29)).collect() } else { tail }
}

fn host(address: &str) -> Option<String> {
    if let Some(found) = URL.captures(address) {
        return Some(found[1].into());
    }
    let host = HOST.captures(address)?[1].to_string();
    (host.contains(['.', ':']) || host == "localhost").then_some(host)
}

fn to(verb: &str, target: Option<String>) -> Option<String> {
    Some(target.map_or_else(|| verb.into(), |t| format!("{verb} {t}")))
}

/// The archive a `tar` names, wherever its flag stands and with or without a dash.
fn archive(args: &[String]) -> Option<&String> {
    args.iter().enumerate().find_map(|(n, word)| {
        let cluster = word.strip_prefix('-').unwrap_or(if n == 0 { word } else { "" });
        (word == "--file" || (cluster.contains('f') && cluster.chars().all(|c| c.is_ascii_alphabetic()))).then(|| args.get(n + 1)).flatten()
    })
}

fn package(name: &str, args: &[String]) -> Option<String> {
    let at = first_at("", args)?;
    let sub = args[at].as_str();
    let said = match sub {
        "remove" | "rm" | "uninstall" => "remove a dependency",
        "install" | "i" | "add" | "ci" | "update" | "up" | "upgrade" => "install dependencies",
        "test" => "run the tests",
        "build" => "build the project",
        "lint" => "lint the project",
        "dev" | "start" => "start the dev server",
        _ => {
            // It only runs a tool, and the tool is what is done.
            let runs = matches!(sub, "exec" | "dlx" | "run");
            let rest = &args[at + usize::from(runs)..];
            let tool = rest.first()?;
            let known = phrase(&leaf(tool), &rest[1..]);
            let named = if runs || matches!(name, "npx" | "pnpx" | "bunx") { format!("run {tool}") } else { format!("run {name} {sub}") };
            return Some(known.unwrap_or(named));
        }
    };
    Some(said.into())
}

fn docker(name: &str, args: &[String]) -> Option<String> {
    let at = first_at(name, args)?;
    let (sub, rest) = (args[at].as_str(), &args[at + 1..]);
    let said = match sub {
        "exec" => {
            let c = first_at("docker exec", rest)?;
            let tool = leaf(rest.get(c + 1)?);
            return Some(phrase(&tool, &rest[c + 2..]).unwrap_or_else(|| format!("run {tool} in {}", rest[c])));
        }
        "logs" => return to("read logs of", rest.iter().find(|a| !a.starts_with('-')).cloned()),
        "ps" => "check running containers",
        "images" => "list images",
        "build" => "build an image",
        "pull" => "pull an image",
        "run" => "run a container",
        "start" | "restart" => "start a container",
        "stop" | "kill" | "rm" => "stop a container",
        "inspect" => "inspect a container",
        "compose" => match rest.get(first_at("", rest)?)?.as_str() {
            "up" | "start" | "restart" => "start the services",
            "down" | "stop" => "stop the services",
            "logs" => "read the service logs",
            "ps" => "check running containers",
            "build" => "build the services",
            other => return Some(format!("run docker compose {other}")),
        },
        other => return Some(format!("run {name} {other}")),
    };
    Some(said.into())
}

fn git(sub: &str) -> String {
    match sub {
        "status" => "check git status",
        "log" => "read the git history",
        "diff" => "read the git diff",
        "show" => "read a commit",
        "add" => "stage changes",
        "commit" => "commit changes",
        "push" => "push to the remote",
        "pull" => "pull from the remote",
        "fetch" => "fetch from the remote",
        "clone" => "clone a repository",
        "checkout" | "switch" => "switch branches",
        "branch" => "list branches",
        "merge" => "merge a branch",
        "rebase" => "rebase",
        "stash" => "stash changes",
        "reset" => "reset the working tree",
        "restore" => "discard changes",
        "blame" => "read a file's history",
        "remote" => "check the remotes",
        "tag" => "work with tags",
        "worktree" => "manage worktrees",
        "init" => "initialise a repository",
        other => return format!("run git {other}"),
    }
    .into()
}

/// What one command does, as words that can be joined to another's.
fn phrase(name: &str, args: &[String]) -> Option<String> {
    let first = first_at("", args).map(|n| &args[n]);
    let plain = || args.iter().filter(|a| !a.starts_with('-'));
    let said = match name {
        "git" => return first_at("git", args).map(|n| git(&args[n])),
        "npm" | "pnpm" | "yarn" | "bun" | "npx" | "pnpx" | "bunx" => return package(name, args),
        "docker" | "podman" => return docker(name, args),
        "ls" | "dir" => {
            let folders: Vec<&String> = plain().collect();
            return to("list", Some(if let [one] = folders[..] { folder(one) } else { "the files".into() }));
        }
        "cat" | "bat" | "nl" => return to("read", Some(short(first, 28)?)),
        "sed" => return to(if has(args, "-i") { "edit" } else { "read" }, short(plain().last(), 28)),
        "file" | "stat" => return to("inspect", short(first, 28)),
        "grep" | "rg" | "ag" | "ack" => return to("search for", short(first, 32).map(|p| format!("\u{201c}{p}\u{201d}"))),
        "which" | "whereis" | "type" => return to("locate", short(first, 28)),
        "mkdir" => return to("create", Some(short(first, 28).map_or_else(|| "a directory".into(), |d| format!("{}/", d.trim_end_matches('/'))))),
        "rm" => return to("delete", short(first, 28)),
        "touch" => return to("create", short(first, 28)),
        "tar" => return to(if has(args, "-c") { "archive into" } else if has(args, "-x") { "extract" } else { "inspect" }, short(archive(args), 28)),
        "zip" | "gzip" | "bzip2" | "xz" => return to("compress into", short(first, 28)),
        "unzip" | "gunzip" | "bunzip2" | "unxz" => return to("extract", short(first, 28)),
        "ssh" => return Some(format!("connect to {}", first?)),
        "scp" => return to("copy to", short(plain().find(|a| a.contains(':')), 28)),
        "rsync" => match args.iter().find(|a| a.contains(':')) {
            Some(far) => return to("sync to", short(Some(far), 28)),
            None => "sync files",
        },
        "curl" | "wget" | "http" => {
            let address = args.iter().find(|a| URL.is_match(a)).or_else(|| first_at(name, args).map(|n| &args[n]));
            return to("fetch", address.and_then(|a| host(a)).or_else(|| short(address, 40)));
        }
        "getent" if first.is_some_and(|db| db == "hosts" || db == "ahosts") => return to("resolve", plain().nth(1).cloned()),
        "getent" => "read a system database",
        "dig" | "nslookup" | "host" => return to("resolve", plain().find(|a| !a.starts_with('@')).cloned()),
        "tree" => "read the directory tree",
        "wc" => "count the lines",
        "diff" => "compare two files",
        "find" | "fd" => "find files",
        "cp" => "copy files",
        "mv" => "move files",
        "chmod" | "chown" => "change permissions",
        "ln" => "make a symlink",
        "ps" | "pgrep" | "top" => "check running processes",
        "kill" | "pkill" => "stop a process",
        "lsof" | "netstat" | "ss" => "check open ports",
        "df" | "du" => "check disk usage",
        "jq" => "read some JSON",
        "sqlite3" | "psql" | "mysql" => "query the database",
        "tsc" | "vue-tsc" => "typecheck the project",
        "vite" | "webpack" | "esbuild" | "rollup" | "next" => if first.is_some_and(|s| matches!(s.as_str(), "dev" | "serve" | "preview")) { "start the dev server" } else { "build the project" },
        "vitest" | "jest" | "mocha" | "playwright" | "cypress" => "run the tests",
        "eslint" | "biome" | "prettier" | "stylelint" | "oxlint" => "lint the project",
        _ => return None,
    };
    Some(said.into())
}

/// Several of one verb are one phrase: "fetch a, b +2".
fn merged(phrases: Vec<String>) -> Vec<String> {
    let mut groups: Vec<(String, Vec<String>)> = Vec::new();
    for said in phrases {
        let (verb, target) = VERB.captures(&said).map_or((said.clone(), None), |f| (f[1].to_string(), f.get(2).map(|t| t.as_str().to_string())));
        match (target, groups.iter_mut().find(|(v, targets)| *v == verb && !targets.is_empty())) {
            (Some(target), Some((_, targets))) => targets.push(target),
            (target, _) => groups.push((verb, target.into_iter().collect())),
        }
    }
    let one = |(verb, targets): (String, Vec<String>)| match targets.len() {
        0 => verb,
        1 | 2 => format!("{verb} {}", targets.join(", ")),
        n => format!("{verb} {} +{}", targets[..2].join(", "), n - 2),
    };
    groups.into_iter().map(one).collect()
}

/// What only holds a script together is not what it does.
fn is_glue(name: &str) -> bool {
    matches!(name, "cd" | "echo" | "printf" | "true" | "false" | ":" | "export" | "set" | "source" | "." | "head" | "tail" | "sort" | "uniq" | "cut" | "tr" | "tee" | "column" | "less" | "more")
}

/// A short title for any command: what it does, else the program it runs.
pub fn command_title(command: &str) -> String {
    describe(command).unwrap_or_else(|| {
        let programs: Vec<String> = segments(&shell_of(command)).iter().filter_map(|s| program(s)).map(|(name, _)| name).collect();
        programs.iter().find(|name| !is_glue(name)).or(programs.first()).map_or_else(|| "Run a command".into(), |name| format!("Run {name}"))
    })
}

pub fn describe(command: &str) -> Option<String> {
    let mut phrases: Vec<String> = Vec::new();
    let mut unknown = false;
    for (name, args) in segments(&shell_of(command)).iter().filter_map(|s| program(s)) {
        if is_glue(&name) {
            continue;
        }
        match phrase(&name, &args) {
            Some(said) => if !phrases.contains(&said) { phrases.push(said) },
            None => unknown = true,
        }
    }
    // With a part nobody knows, one phrase may be the smaller half of the work.
    if phrases.is_empty() || (unknown && phrases.len() < 2) {
        return None;
    }
    let said = merged(phrases).into_iter().take(2).collect::<Vec<_>>().join(" and ");
    let mut chars = said.chars();
    chars.next().map(|c| c.to_uppercase().chain(chars).collect())
}

/// Whether what was said of a command is only the command again, whole or cut short.
pub fn echoes(said: &str, command: &str) -> bool {
    let (said, ran) = (super::first_line(said), super::first_line(command));
    let bare = |line: &str| line.trim_end_matches(['\u{2026}', '.', ' ']).to_string();
    let stem = bare(&said);
    stem == bare(&ran) || (stem.len() >= 12 && ran.starts_with(&stem))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_command_is_said_in_words() {
        for (command, said) in [
            ("git status --short && ls server/src client/src", "Check git status and list the files"),
            ("cd client && pnpm exec tsc -b 2>&1 | tail -5", "Typecheck the project"),
            ("git -C server log --oneline", "Read the git history"),
            ("curl -s --max-time 5 ifconfig.me", "Fetch ifconfig.me"),
            ("curl http://a.io/x; curl http://b.io; curl http://c.io", "Fetch a.io, b.io +1"),
            ("docker exec -u root db psql -c 'select 1; drop'", "Query the database"),
            ("grep -rn \"foo bar\" src", "Search for \u{201c}foo bar\u{201d}"),
            ("cd /tmp; FOO=1 sudo rm -rf /tmp/old", "Delete old"),
            ("tar -czf out.tgz dir", "Archive into out.tgz"),
        ] {
            assert_eq!(describe(command).as_deref(), Some(said), "{command}");
        }
        for command in ["./deploy.sh --prod", "git status && ./deploy.sh", "python3 - <<'PY'\nimport os; ls\nPY", ""] {
            assert_eq!(describe(command), None, "{command}");
        }
    }

    #[test]
    fn a_title_that_is_the_command_says_nothing() {
        assert!(echoes("git log --oneline ...", "git log --oneline --all") && echoes("ls", "ls") && echoes("cd /a", "cd /a\nls"));
        assert!(!echoes("List the files", "ls"));
    }
}
