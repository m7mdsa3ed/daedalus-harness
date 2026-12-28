//! Every place in the app is a path, the same ones the web client has, so a link opens in either.

use crate::{fold, store::Store, ui::Glyph};
use crate::i;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Route {
    NewTab,
    Thread(String),
    Settings(String),
    Project(String),
    Board(Option<String>),
    Signals(Option<String>),
    Inbox,
    /// What one signal sent, without the run around it.
    Notice(String),
    Graph,
    Report(String),
    /// A project's files, with the one that is open.
    Files(String, Option<String>),
    Changes(String),
    Terminal(String),
    /// One shell of a project's, by its id.
    Shell(String, String),
    /// The project's browser, which runs on the server.
    Browser(String),
    /// What a thread asked its model for, call by call.
    Calls(String),
    /// What one turn of a thread changed.
    Turn(String, String),
    Missing(String),
}

impl Route {
    pub fn parse(path: &str) -> Self {
        let (path, query) = path.split('#').next().and_then(|p| p.split_once('?')).unwrap_or((path.split('#').next().unwrap_or("/"), ""));
        let task = query.split('&').find_map(|p| p.strip_prefix("task=")).filter(|t| !t.is_empty());
        let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
        let own = |s: &str| s.to_string();
        match parts.as_slice() {
            [] => Self::NewTab,
            ["t", id] => Self::Thread(own(id)),
            ["t", id, "calls"] => Self::Calls(own(id)),
            ["t", id, "turns", turn] => Self::Turn(own(id), own(turn)),
            ["settings"] => Self::Settings("general".into()),
            ["settings", rest @ ..] => Self::Settings(rest.join("/")),
            ["projects", id] => Self::Project(own(id)),
            ["board"] => Self::Board(None),
            // The task that is open on it stays a part of the address, as the web client writes it.
            ["board", id] => Self::Board(Some(task.map_or(own(id), |task| format!("{id}?task={task}")))),
            ["signals"] if query.is_empty() => Self::Signals(None),
            // Which list, or which run, is on show there: part of the place.
            ["signals", rest @ ..] => Self::Signals(Some(if query.is_empty() { rest.join("/") } else { format!("{}?{query}", rest.join("/")) })),
            // The second is what the server's own notifications say.
            ["notifications"] | ["inbox"] => Self::Inbox,
            ["notifications", id] => Self::Notice(own(id)),
            ["graph"] => Self::Graph,
            ["reports", key] => Self::Report(own(key)),
            ["files", id] => Self::Files(own(id), None),
            ["files", id, rest @ ..] => Self::Files(own(id), Some(rest.join("/"))),
            ["changes", id] => Self::Changes(own(id)),
            ["terminal", id] => Self::Terminal(own(id)),
            ["terminal", id, shell] => Self::Shell(own(id), own(shell)),
            ["browser", id] => Self::Browser(own(id)),
            _ => Self::Missing(own(path)),
        }
    }

    pub fn path(&self) -> String {
        match self {
            Self::NewTab => "/".into(),
            Self::Thread(id) => format!("/t/{id}"),
            Self::Settings(section) => format!("/settings/{section}"),
            Self::Project(id) => format!("/projects/{id}"),
            Self::Board(None) => "/board".into(),
            Self::Board(Some(id)) => format!("/board/{id}"),
            Self::Signals(None) => "/signals".into(),
            Self::Signals(Some(tab)) if tab.starts_with('?') => format!("/signals{tab}"),
            Self::Signals(Some(id)) => format!("/signals/{id}"),
            Self::Inbox => "/notifications".into(),
            Self::Notice(id) => format!("/notifications/{id}"),
            Self::Graph => "/graph".into(),
            Self::Report(key) => format!("/reports/{key}"),
            Self::Files(id, None) => format!("/files/{id}"),
            Self::Files(id, Some(file)) => format!("/files/{id}/{file}"),
            Self::Changes(id) => format!("/changes/{id}"),
            Self::Terminal(id) => format!("/terminal/{id}"),
            Self::Shell(id, shell) => format!("/terminal/{id}/{shell}"),
            Self::Browser(id) => format!("/browser/{id}"),
            Self::Calls(id) => format!("/t/{id}/calls"),
            Self::Turn(id, turn) => format!("/t/{id}/turns/{turn}"),
            Self::Missing(path) => path.clone(),
        }
    }

    pub fn glyph(&self) -> Glyph {
        match self {
            Self::NewTab => i!("square-pen"),
            Self::Thread(_) => i!("daedalus"),
            Self::Settings(_) => i!("settings"),
            Self::Project(_) => i!("folder"),
            Self::Board(_) => i!("square-kanban"),
            Self::Signals(_) => i!("radio-tower"),
            Self::Inbox | Self::Notice(_) => i!("bell"),
            Self::Graph => i!("network"),
            Self::Report(_) => i!("file-text"),
            Self::Files(..) => i!("folder-tree"),
            Self::Changes(_) => i!("git-compare"),
            Self::Terminal(_) | Self::Shell(..) => i!("square-terminal"),
            Self::Browser(_) => i!("globe"),
            Self::Calls(_) => i!("gauge"),
            Self::Turn(..) => i!("git-compare"),
            Self::Missing(_) => i!("circle-question-mark"),
        }
    }

    /// A tab's two lines.
    pub fn label(&self, store: &Store) -> (String, String) {
        let project = |id: &str| store.project(id).map_or_else(|| "Project".to_string(), |p| p.name.clone());
        let two = |a: &str, b: &str| (a.to_string(), b.to_string());
        match self {
            Self::NewTab => two("New tab", "Quick actions"),
            Self::Thread(id) => match store.session(id) {
                Some(s) => (s.title.clone(), format!("{} \u{b7} {}", project(&s.project_id), if s.model.is_empty() { "default" } else { &s.model })),
                None => two("Thread", ""),
            },
            Self::Settings(section) => ("Settings".into(), crate::settings::sections().find(|(id, _, _)| Some(*id) == section.split('/').next()).map_or(String::new(), |(_, name, _)| name.into())),
            Self::Project(id) => (project(id), "Project".into()),
            Self::Board(_) => two("Tasks", "Workspace"),
            Self::Signals(place) => crate::signals::label(place.as_deref(), store),
            Self::Inbox => two("Inbox", "Notifications"),
            Self::Notice(_) => two("Notification", "Inbox"),
            Self::Graph => two("Thread graph", "Running threads"),
            Self::Report(_) => two("Report", ""),
            Self::Files(id, file) => (file.as_deref().and_then(|f| f.rsplit('/').next()).unwrap_or("Files").into(), project(id)),
            Self::Changes(id) => ("Changes".into(), store.session(id).map_or_else(|| project(id), |s| s.title.clone())),
            Self::Terminal(id) | Self::Shell(id, _) => ("Terminal".into(), project(id)),
            Self::Browser(id) => ("Browser".into(), project(id)),
            Self::Calls(id) => ("Model calls".into(), store.session(id).map_or(String::new(), |s| s.title.clone())),
            Self::Turn(id, _) => ("Turn changes".into(), store.session(id).map_or(String::new(), |s| s.title.clone())),
            Self::Missing(path) => ("Not found".into(), path.clone()),
        }
    }

    /// Two paths that are one place, so moving between them keeps the page and its state.
    pub fn same_place(&self, other: &Self) -> bool {
        use Route::*;
        match (self, other) {
            (Settings(_), Settings(_)) | (Board(_), Board(_)) | (Signals(_), Signals(_)) => true,
            (Files(a, _), Files(b, _)) => a == b,
            _ => self == other,
        }
    }

    /// The href a server notification carries, or nothing when it names no place here.
    #[allow(dead_code)]
    pub fn from_value(value: &serde_json::Value) -> Option<Self> {
        fold::text(value).map(|p| Self::parse(&p)).filter(|r| !matches!(r, Self::Missing(_)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_round_trip() {
        for path in ["/", "/t/abc", "/settings/agents", "/settings/mcp/x/tools", "/projects/p", "/board", "/board/b", "/board/b?task=t", "/signals", "/signals?tab=runs", "/signals/s?run=r", "/signals/s?ask=a%20b", "/signals/s/settings", "/signals/s/runs/r", "/notifications", "/notifications/n", "/graph", "/files/p/src/a.rs", "/terminal/p", "/terminal/p/s", "/browser/p", "/t/abc/calls", "/t/abc/turns/x"] {
            assert_eq!(Route::parse(path).path(), path);
        }
        assert_eq!(Route::parse("/settings").path(), "/settings/general");
        assert_eq!(Route::parse("/signals/s?x=1#y").path(), "/signals/s?x=1");
        assert_eq!(Route::parse("/graph?x=1#y").path(), "/graph");
        assert_eq!(Route::parse("/inbox"), Route::Inbox);
        assert!(matches!(Route::parse("/nope/x"), Route::Missing(_)));
    }
}
