//! What the whole app shares: servers, the thread list, live statuses, and a cache of the server's
//! GET routes. Routes own their data here and writes invalidate; nothing is mirrored.

use crate::{
    compat::{Compat, compat_of},
    live::{LiveHandle, LiveThread, Phase},
    net::{self, ApiError, Server, WsEvent},
    platform::{self, load_json, new_id, now_ms, save_json, sleep},
    wire::*,
};
use futures::StreamExt;
use gpui_kit::{App, AppContext, Context, Entity, EventEmitter, Global, Task};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::{BTreeMap, HashMap, HashSet}, rc::Rc};

const PAGE: usize = 60;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Tone {
    Info,
    Success,
    Error,
}

pub enum StoreEvent {
    Toast { tone: Tone, title: String, detail: String },
    /// Something a person who is not looking at the thread should hear.
    Announce { session: String, title: String, detail: String },
    Connected,
    /// What is held of this route is another answer now, or is to be asked for again.
    Route(String),
    /// The projects, profiles, agents and what the server can do were read again.
    Catalog,
    /// The server asks this device to play these performance tests.
    Perf { run: String, tests: Vec<String> },
}

#[derive(Clone, Debug, PartialEq)]
pub enum Connection {
    /// No server chosen yet.
    None,
    Connecting,
    Online,
    Offline(String),
    Refused(String),
    Incompatible(Compat),
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Servers {
    servers: Vec<Server>,
    active_id: Option<String>,
}

const SERVERS: &str = "daedalus.servers";
const SEEN: &str = "ui.threadSeen";
const DRAFTS: &str = "daedalus.draftSessions";

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Seen {
    since: i64,
    seen: BTreeMap<String, i64>,
}

#[derive(Default)]
pub struct Query {
    pub value: Option<Rc<Value>>,
    pub error: Option<String>,
    pub loading: bool,
    stale: bool,
    task: Option<Task<()>>,
}

impl Query {
    pub fn wants(&self) -> bool {
        !self.loading && (self.stale || (self.value.is_none() && self.error.is_none()))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Activity {
    Idle,
    Running,
    Waiting,
    Failed,
    Opening,
}

pub struct Store {
    pub servers: Vec<Server>,
    active_id: Option<String>,
    pub connection: Connection,
    pub version: String,
    pub features: HashSet<String>,
    pub sessions: Vec<Session>,
    pub total: usize,
    loaded: usize,
    pub loading_more: bool,
    pub statuses: Option<HashMap<String, LiveStatus>>,
    pub projects: Vec<Project>,
    pub profiles: Vec<Profile>,
    pub agents: Vec<Agent>,
    threads: HashMap<String, LiveHandle>,
    /// Threads nobody has open, the last one closed last. What was read of them is still here.
    resting: Vec<(String, LiveHandle)>,
    queries: HashMap<String, Query>,
    seen: Seen,
    /// The thread in front of the reader, which is never unread.
    pub looking_at: Option<String>,
    connect: Option<Task<()>>,
    events: Option<Task<()>>,
    refresh: Option<Task<()>>,
    /// How many changes have been staged, so an answer knows whether it is still the newest.
    stagings: u64,
}

impl EventEmitter<StoreEvent> for Store {}

struct Shared(Entity<Store>);
impl Global for Shared {}

pub fn init(cx: &mut App) -> Entity<Store> {
    let store = cx.new(Store::new);
    cx.set_global(Shared(store.clone()));
    store.update(cx, |store, cx| {
        store.connect(cx);
        // The server learns which devices may be tested as they connect.
        let mut tested = crate::prefs::get(cx).perf_tests;
        cx.observe_global::<crate::prefs::Held>(move |this, cx| {
            let now = crate::prefs::get(cx).perf_tests;
            if std::mem::replace(&mut tested, now) != now && this.events.is_some() {
                this.follow_events(cx);
            }
        })
        .detach();
    });
    store
}

pub fn store(cx: &App) -> Entity<Store> {
    cx.global::<Shared>().0.clone()
}

impl Store {
    fn new(_: &mut Context<Self>) -> Self {
        let mut saved: Servers = load_json(SERVERS).unwrap_or_default();
        if let Some(link) = platform::connect_link() {
            let id = saved.servers.iter().find(|s| s.url == link.url).map_or_else(new_id, |s| s.id.clone());
            saved.servers.retain(|s| s.id != id);
            saved.servers.push(Server { name: net::host_of(&link.url), id: id.clone(), url: link.url, token: link.token });
            saved.active_id = Some(id);
            save_json(SERVERS, &saved);
        }
        let seen = load_json(SEEN).unwrap_or_else(|| Seen { since: now_ms(), seen: BTreeMap::new() });
        Self {
            servers: saved.servers,
            active_id: saved.active_id,
            connection: Connection::None,
            version: String::new(),
            features: HashSet::new(),
            sessions: Vec::new(),
            total: 0,
            loaded: 0,
            loading_more: false,
            statuses: None,
            projects: Vec::new(),
            profiles: Vec::new(),
            agents: Vec::new(),
            threads: HashMap::new(),
            resting: Vec::new(),
            queries: HashMap::new(),
            seen,
            looking_at: None,
            connect: None,
            events: None,
            refresh: None,
            stagings: 0,
        }
    }

    pub fn server(&self) -> Option<&Server> {
        self.servers.iter().find(|s| Some(&s.id) == self.active_id.as_ref()).or(self.servers.first())
    }

    fn save_servers(&self) {
        save_json(SERVERS, &json!({"servers": self.servers, "activeId": self.active_id}));
    }

    /// Try a server, and keep it only once it has answered.
    pub fn add_server(&mut self, url: String, token: String, cx: &mut Context<Self>) -> Task<Result<(), String>> {
        let mut url = url.trim().trim_end_matches('/').to_string();
        if !url.contains("://") {
            url = format!("http://{url}");
        }
        let id = self.servers.iter().find(|s| s.url == url).map_or_else(new_id, |s| s.id.clone());
        let server = Server { id, name: net::host_of(&url), url, token: token.trim().to_string() };
        cx.spawn(async move |this, cx| {
            let health = net::api(&server, "GET", "/api/health", None).await.map_err(|e| e.to_string())?;
            if health["authorized"] != true {
                return Err("The server rejected this token.".to_string());
            }
            this.update(cx, |this, cx| {
                let id = server.id.clone();
                match this.servers.iter_mut().find(|s| s.id == id) {
                    Some(held) => *held = server,
                    None => this.servers.push(server),
                }
                this.switch_server(&id, cx);
            })
            .map_err(|e| e.to_string())
        })
    }

    pub fn switch_server(&mut self, id: &str, cx: &mut Context<Self>) {
        self.active_id = Some(id.into());
        self.save_servers();
        self.forget();
        self.connect(cx);
    }

    pub fn remove_server(&mut self, id: &str, cx: &mut Context<Self>) {
        let active = self.server().is_some_and(|s| s.id == id);
        let gone = id.to_string();
        cx.spawn(async move |_, _| crate::cache::forget(&gone, None).await).detach();
        if let Some(server) = self.servers.iter().find(|s| s.id == id).cloned() {
            crate::push::forget(server, cx);
        }
        self.servers.retain(|s| s.id != id);
        if active {
            self.active_id = self.servers.first().map(|s| s.id.clone());
            self.forget();
            self.connect(cx);
        }
        self.save_servers();
        cx.notify();
    }

    pub fn rename_server(&mut self, id: &str, name: String, cx: &mut Context<Self>) {
        if let Some(server) = self.servers.iter_mut().find(|s| s.id == id) {
            server.name = name;
        }
        self.save_servers();
        cx.notify();
    }

    fn forget(&mut self) {
        self.sessions.clear();
        self.threads.clear();
        self.resting.clear();
        self.queries.clear();
        self.projects.clear();
        self.profiles.clear();
        self.agents.clear();
        self.features.clear();
        self.statuses = None;
        self.total = 0;
        self.loaded = 0;
        self.events = None;
    }

    pub fn connect(&mut self, cx: &mut Context<Self>) {
        let Some(server) = self.server().cloned() else {
            self.connection = Connection::None;
            cx.notify();
            return;
        };
        if self.connection != Connection::Online {
            self.connection = Connection::Connecting;
        }
        cx.notify();
        self.connect = Some(cx.spawn(async move |this, cx| {
            let mut wait = 1_000;
            loop {
                match net::api(&server, "GET", "/api/health", None).await {
                    Ok(health) => {
                        let api = |key: &str| health[key].as_u64().map(|n| n as u32);
                        let compat = compat_of(api("api"), api("minClientApi"));
                        let verdict = if compat != Compat::Ok {
                            Some(Connection::Incompatible(compat))
                        } else if health["authorized"] != true {
                            Some(Connection::Refused("The server rejected this token.".into()))
                        } else {
                            None
                        };
                        let _ = this.update(cx, |this, cx| match verdict {
                            Some(verdict) => {
                                this.connection = verdict;
                                cx.notify();
                            }
                            None => this.online(cx),
                        });
                        return;
                    }
                    Err(error) => {
                        let _ = this.update(cx, |this, cx| {
                            this.connection = Connection::Offline(error.to_string());
                            cx.notify();
                        });
                        sleep(wait, cx).await;
                        wait = (wait * 2).min(30_000);
                    }
                }
            }
        }));
    }

    fn online(&mut self, cx: &mut Context<Self>) {
        self.connection = Connection::Online;
        cx.emit(StoreEvent::Connected);
        self.load_catalog(cx);
        self.refresh_sessions(cx);
        self.follow_events(cx);
        cx.notify();
    }

    pub fn load_catalog(&mut self, cx: &mut Context<Self>) {
        let Some(server) = self.server().cloned() else { return };
        cx.spawn(async move |this, cx| {
            let get = |path: &'static str| net::api(&server, "GET", path, None);
            let (meta, projects, profiles, agents) =
                futures::join!(get("/api/meta"), get("/api/projects"), get("/api/profiles"), get("/api/agents"));
            let _ = this.update(cx, |this, cx| {
                if let Ok(meta) = meta {
                    this.version = meta["version"].as_str().unwrap_or_default().into();
                    this.features = read_list::<String>(&meta["features"]).into_iter().collect();
                }
                match projects {
                    Ok(rows) => this.projects = read_list(&rows),
                    Err(error) => this.failed("Couldn't load the projects", &error, cx),
                }
                match profiles {
                    Ok(rows) => this.profiles = read_list(&rows),
                    Err(error) => this.failed("Couldn't load the profiles", &error, cx),
                }
                if let Ok(rows) = agents {
                    this.agents = read_list(&rows);
                }
                this.remint_drafts(cx);
                cx.emit(StoreEvent::Catalog);
                cx.notify();
            });
        })
        .detach();
    }

    pub fn has(&self, feature: &str) -> bool {
        self.features.contains(feature)
    }

    // ---- the thread list ----

    pub fn refresh_sessions(&mut self, cx: &mut Context<Self>) {
        self.load_page(0, self.loaded.max(PAGE), cx);
    }

    pub fn load_more(&mut self, cx: &mut Context<Self>) {
        if self.loading_more || self.loaded >= self.total {
            return;
        }
        self.loading_more = true;
        self.load_page(self.loaded, PAGE, cx);
        cx.notify();
    }

    fn load_page(&mut self, offset: usize, limit: usize, cx: &mut Context<Self>) {
        let Some(server) = self.server().cloned() else { return };
        self.refresh = Some(cx.spawn(async move |this, cx| {
            let path = format!("/api/sessions/page?limit={limit}&offset={offset}");
            let result = net::api(&server, "GET", &path, None).await;
            let _ = this.update(cx, |this, cx| {
                this.loading_more = false;
                match result {
                    Ok(value) => this.take_page(offset, read(&value)),
                    Err(error) => log::warn!("the thread list did not load: {error}"),
                }
                cx.notify();
            });
        }));
    }

    fn take_page(&mut self, offset: usize, page: SessionPage) {
        self.total = page.total;
        self.loaded = offset + page.sessions.len();
        let mut rows = page.sessions;
        for extra in [page.pinned, page.hidden, page.closed, page.trashed, page.children] {
            rows.extend(extra);
        }
        // The server's list is not the whole of it: a draft has no row there, and a thread that
        // is open stays known when it falls off the first page.
        let fresh: HashSet<String> = rows.iter().map(|s| s.id.clone()).collect();
        let keep = |s: &Session| !fresh.contains(&s.id) && (offset > 0 || s.draft || self.threads.contains_key(&s.id));
        let mut next: Vec<Session> = self.sessions.iter().filter(|s| keep(s)).cloned().collect();
        let mut seen = HashSet::new();
        next.extend(rows.into_iter().filter(|s| seen.insert(s.id.clone())).map(Session::tidy));
        self.sessions = next;
    }

    pub fn session(&self, id: &str) -> Option<&Session> {
        self.sessions.iter().find(|s| s.id == id)
    }

    pub fn edit_session(&mut self, id: &str, edit: impl FnOnce(&mut Session), cx: &mut Context<Self>) {
        if let Some(session) = self.sessions.iter_mut().find(|s| s.id == id) {
            edit(session);
            session.title = crate::wire::one_line(&session.title);
            if session.draft {
                self.save_drafts();
            }
            cx.notify();
        }
    }

    /// A row the list has not paged to, asked for by id.
    pub fn locate(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.session(id).is_some() {
            return;
        }
        let Some(server) = self.server().cloned() else { return };
        let path = format!("/api/sessions?ids={}", net::encode(id));
        cx.spawn(async move |this, cx| {
            let Ok(rows) = net::api(&server, "GET", &path, None).await else { return };
            let _ = this.update(cx, |this, cx| {
                for row in read_list::<Session>(&rows) {
                    if this.session(&row.id).is_none() {
                        this.sessions.push(row.tidy());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn project(&self, id: &str) -> Option<&Project> {
        self.projects.iter().find(|p| p.id == id)
    }
    pub fn profile(&self, id: &str) -> Option<&Profile> {
        self.profiles.iter().find(|p| p.id == id)
    }
    pub fn agent(&self, id: &str) -> Option<&Agent> {
        self.agents.iter().find(|a| a.id == id)
    }

    pub fn model_label(&self, session: &Session) -> String {
        self.profile(&session.profile_id)
            .and_then(|p| p.models.iter().find(|m| m.id == session.model))
            .map(|m| m.label.clone())
            .filter(|l| !l.is_empty())
            .unwrap_or_else(|| if session.model.is_empty() { "Default".into() } else { session.model.clone() })
    }

    /// What a thread is doing: the socket's word for one that is open, `/events` for the rest,
    /// the row until either has spoken.
    pub fn activity(&self, session: &Session, cx: &App) -> Activity {
        if let Some(thread) = self.threads.get(&session.id).map(|t| t.read(cx)) {
            if thread.phase == Phase::Live || thread.data.turn_active {
                if !thread.data.permissions.is_empty() || !thread.data.elicitations.is_empty() {
                    return Activity::Waiting;
                }
                if thread.data.paused_by_error {
                    return Activity::Failed;
                }
                if thread.data.turn_active || thread.data.background {
                    return Activity::Running;
                }
            }
            if matches!(thread.phase, Phase::Starting | Phase::Reviving) {
                return Activity::Opening;
            }
        }
        let live = self.statuses.as_ref().and_then(|s| s.get(&session.id));
        let (active, waiting, background, held) = match live {
            Some(l) => (l.prompt_active, l.waiting, l.background_active, l.held),
            // A hello is the whole of it, so a thread it leaves out has no process.
            None if self.statuses.is_some() => (false, false, false, false),
            None => (session.prompt_active, session.waiting, session.background_active, session.held),
        };
        if waiting {
            Activity::Waiting
        } else if held || (!active && session.last_turn_error.is_some()) {
            Activity::Failed
        } else if active || background {
            Activity::Running
        } else {
            Activity::Idle
        }
    }

    pub fn unread(&self, session: &Session, cx: &App) -> bool {
        self.looking_at.as_ref() != Some(&session.id)
            && self.activity(session, cx) == Activity::Idle
            && session.activity_at() > self.seen.seen.get(&session.id).copied().unwrap_or(0).max(self.seen.since)
    }

    pub fn mark_seen(&mut self, id: &str, cx: &mut Context<Self>) {
        self.looking_at = Some(id.into());
        let Some(at) = self.session(id).map(Session::activity_at) else { return };
        if self.seen.seen.get(id).copied().unwrap_or(0) < at {
            self.seen.seen.insert(id.into(), at);
            save_json(SEEN, &self.seen);
            cx.notify();
        }
    }

    // ---- threads ----

    pub fn thread(&mut self, id: &str, cx: &mut Context<Self>) -> Option<LiveHandle> {
        if let Some(thread) = self.threads.get(id) {
            return Some(thread.clone());
        }
        if let Some(at) = self.resting.iter().position(|(own, _)| own == id) {
            let (_, thread) = self.resting.remove(at);
            self.threads.insert(id.into(), thread.clone());
            return Some(thread);
        }
        let server = self.server()?.clone();
        let weak = cx.weak_entity();
        let thread = cx.new(|_| LiveThread::new(id.into(), server, weak));
        // The list draws a thread's status, not its tokens, so it hears only a change of status.
        let mut last = None;
        cx.observe(&thread, move |this, thread, cx| {
            let id = thread.read(cx).id.clone();
            let now = this.session(&id).map(|s| this.activity(s, cx));
            if now != last {
                last = now;
                cx.notify();
            }
        })
        .detach();
        self.threads.insert(id.into(), thread.clone());
        Some(thread)
    }

    pub fn open_thread(&self, id: &str) -> Option<&LiveHandle> {
        self.threads.get(id)
    }

    /// Nobody shows this thread any more.
    pub fn release(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.session(id).is_some_and(|s| s.draft) {
            return;
        }
        if let Some(thread) = self.threads.remove(id) {
            thread.update(cx, |thread, _| thread.rest());
            self.resting.push((id.into(), thread));
            if self.resting.len() > 24 {
                self.resting.remove(0);
            }
        }
    }

    /// Mint a draft. No row and no agent exist until its first message.
    pub fn new_draft(&mut self, project_id: Option<&str>, cx: &mut Context<Self>) -> Option<String> {
        let project = match project_id {
            Some(id) => self.project(id),
            None => platform::storage_get("daedalus.lastProject").and_then(|id| self.project(&id)).or(self.projects.first()),
        }?
        .clone();
        platform::storage_set("daedalus.lastProject", Some(&project.id));
        let id = new_id();
        let mut session = Session { id: id.clone(), title: "New thread".into(), created_at: now_ms(), draft: true, ..Default::default() };
        self.scope_draft(&mut session, &project);
        self.sessions.insert(0, session);
        self.save_drafts();
        cx.notify();
        Some(id)
    }

    /// A new thread about a passage of another, on the same agent, model and settings.
    pub fn new_aside(&mut self, parent: &str, passage: &str, cx: &mut Context<Self>) -> Option<String> {
        let from = self.session(parent)?.clone();
        let id = new_id();
        let session = Session {
            id: id.clone(),
            title: "New thread".into(),
            created_at: now_ms(),
            draft: true,
            project_id: from.project_id,
            profile_id: from.profile_id,
            agent_id: from.agent_id,
            model: from.model,
            effort: from.effort,
            mode_id: from.mode_id,
            config_choices: from.config_choices,
            persona_id: from.persona_id,
            mcp_server_ids: from.mcp_server_ids,
            skill_ids: from.skill_ids,
            command_ids: from.command_ids,
            suggest_kinds: from.suggest_kinds,
            ui_groups: from.ui_groups,
            ask_profiles: from.ask_profiles,
            helper_models: from.helper_models,
            forked_from_session_id: Some(parent.to_string()),
            aside_quote: Some(passage.to_string()),
            ..Default::default()
        };
        self.sessions.insert(0, session);
        self.save_drafts();
        cx.notify();
        Some(id)
    }

    /// Point a draft at a project, opening on the settings that project carries.
    pub fn scope_draft(&self, session: &mut Session, project: &Project) {
        let d = &project.defaults;
        session.project_id = project.id.clone();
        let pair = self.profile(&d.profile_id).filter(|p| p.agents.contains_key(&d.agent_id)).map(|p| (p.id.clone(), d.agent_id.clone()));
        let named = pair.is_some();
        let (profile, agent) = pair.or_else(|| self.first_pair()).unwrap_or_default();
        let fallback = self.profile(&profile).map(|p| p.default_model.clone()).unwrap_or_default();
        session.model = if named && !d.model.is_empty() { d.model.clone() } else { fallback };
        session.effort = if named { d.effort.clone() } else { String::new() };
        session.mode_id = Some(d.mode_id.clone()).filter(|m| named && !m.is_empty());
        session.config_choices = if named { d.config_choices.clone() } else { BTreeMap::new() };
        session.profile_id = profile;
        session.agent_id = agent;
        session.mcp_server_ids = d.mcp_server_ids.clone();
        session.skill_ids = d.skill_ids.clone();
        session.command_ids = d.command_ids.clone();
        session.persona_id = Some(d.persona_id.clone()).filter(|p| !p.is_empty());
        session.suggest_kinds = d.suggest_kinds.clone();
        session.ui_groups = d.ui_groups.clone();
        session.ask_profiles = d.ask_profiles.clone();
        session.helper_models = if named { d.helper_models.clone() } else { Vec::new() };
        session.hand_picked = Vec::new();
    }

    fn first_pair(&self) -> Option<(String, String)> {
        let usable = |p: &&Profile| !p.hidden && !p.disabled && !p.agents.is_empty();
        let own = self.profiles.iter().filter(usable).find(|p| !p.is_virtual);
        let profile = own.or_else(|| self.profiles.iter().find(usable))?;
        Some((profile.id.clone(), profile.agents.keys().next()?.clone()))
    }

    fn save_drafts(&self) {
        let Some(server) = self.server() else { return };
        let drafts: Vec<&Session> = self.sessions.iter().filter(|s| s.draft).collect();
        save_json(&format!("{DRAFTS}.{}", server.id), &drafts);
    }

    fn remint_drafts(&mut self, cx: &mut Context<Self>) {
        let Some(server) = self.server() else { return };
        let saved: Vec<Session> = load_json(&format!("{DRAFTS}.{}", server.id)).unwrap_or_default();
        for draft in saved {
            if draft.draft && self.session(&draft.id).is_none() && self.project(&draft.project_id).is_some() {
                self.sessions.insert(0, draft.tidy());
            }
        }
        cx.notify();
    }

    pub fn drop_draft(&mut self, id: &str, cx: &mut Context<Self>) {
        self.sessions.retain(|s| !(s.id == id && s.draft));
        self.threads.remove(id);
        self.save_drafts();
        cx.notify();
    }

    /// The composer's send, for a draft and a started thread alike.
    pub fn send(&mut self, id: &str, text: String, attachments: Vec<AttachmentRef>, steer: bool, cx: &mut Context<Self>) -> Task<Result<(), ApiError>> {
        let Some(thread) = self.thread(id, cx) else { return Task::ready(Err(ApiError::local("Not connected to a server."))) };
        let draft = self.session(id).filter(|s| s.draft).cloned();
        let Some(draft) = draft else {
            return thread.update(cx, |thread, cx| thread.send(text, attachments, steer, crate::prefs::get(cx).steer_undo_ms, cx));
        };
        let Some(server) = self.server().cloned() else { return Task::ready(Err(ApiError::local("Not connected to a server."))) };
        let title = Session::title_from(&crate::chips::sent::typed(&text));
        let ids: Vec<&String> = attachments.iter().map(|a| &a.id).collect();
        let some = |v: &String| (!v.is_empty()).then(|| v.clone());
        let body = json!({
            "id": draft.id, "profileId": draft.profile_id, "agentId": draft.agent_id, "projectId": draft.project_id,
            "model": some(&draft.model), "effort": some(&draft.effort), "modeId": draft.mode_id,
            "configChoices": draft.config_choices, "personaId": draft.persona_id, "title": title,
            "mcpServerIds": draft.mcp_server_ids, "skillIds": draft.skill_ids, "commandIds": draft.command_ids,
            "worktree": draft.isolate, "taskId": draft.task_id, "suggestKinds": draft.suggest_kinds, "uiGroups": draft.ui_groups,
            "askProfiles": draft.ask_profiles, "helperModels": draft.helper_models, "handPicked": draft.hand_picked, "aside": draft.aside_quote.as_ref().zip(draft.forked_from_session_id.as_ref()).map(|(quote, of)| json!({"of": of, "quote": quote})), "prompt": {"text": text, "attachmentIds": ids},
        });
        thread.update(cx, |thread, cx| {
            thread.data.push_user(&text, now_ms(), None, true, attachments.clone());
            thread.data.turn_active = true;
            thread.set_phase(Phase::Starting, cx);
            cx.notify();
        });
        self.edit_session(id, |s| s.title = title, cx);
        let id = id.to_string();
        cx.spawn(async move |this, cx| {
            let answer = net::api(&server, "POST", "/api/sessions", Some(body)).await;
            let error = match answer {
                Ok(created) => created["promptError"].as_str().map(|m| (true, ApiError::local(m))),
                Err(error) => Some((false, error)),
            };
            if error.as_ref().is_none_or(|(created, _)| *created) {
                let _ = this.update(cx, |this, cx| {
                    this.edit_session(&id, |s| { s.draft = false; s.last_activity_at = Some(now_ms()); }, cx);
                    this.save_drafts();
                });
            }
            thread.update(cx, |thread, cx| {
                if error.is_some() {
                    thread.data.drop_local_user();
                    thread.data.turn_active = false;
                    thread.set_phase(Phase::Idle, cx);
                    cx.notify();
                } else {
                    thread.created(cx);
                }
            });
            match error {
                Some((_, error)) => Err(error),
                None => Ok(()),
            }
        })
    }

    /// Change a started thread's settings, or a draft's row. What a started thread is given waits for
    /// its next turn, so it is drawn as waiting at once and the server's answer settles it.
    pub fn configure(&mut self, id: &str, patch: Value, cx: &mut Context<Self>) {
        let Some(session) = self.session(id).cloned() else { return };
        let rescoped = patch.get("agentId").is_some() || patch.get("profileId").is_some();
        if session.draft {
            self.edit_session(
                id,
                |s| {
                    let mut row = serde_json::to_value(&*s).unwrap_or_default();
                    if rescoped {
                        row["configChoices"] = json!({});
                        row["modeId"] = Value::Null;
                        row["helperModels"] = json!([]);
                    }
                    for (key, value) in patch.as_object().into_iter().flatten() {
                        if key == "pick" {
                            if let Some(mode) = value["modeId"].as_str() {
                                row["modeId"] = json!(mode);
                            }
                            for (option, choice) in value["options"].as_object().into_iter().flatten() {
                                row["configChoices"][option] = choice.clone();
                            }
                        } else {
                            row[key] = value.clone();
                        }
                    }
                    *s = read(&row);
                    for (key, name) in [("personaId", "persona"), ("model", "model")] {
                        let Some(value) = patch.get(key) else { continue };
                        s.hand_picked.retain(|p| p != name);
                        if key == "personaId" || value.as_str().is_some_and(|v| !v.is_empty()) {
                            s.hand_picked.push(name.into());
                        }
                    }
                },
                cx,
            );
            let choices = self.session(id).map(|s| s.config_choices.clone()).unwrap_or_default();
            return self.remember_for_project(&session.project_id, &patch, rescoped, Some(json!(choices)), cx);
        }
        self.remember_for_project(&session.project_id, &patch, false, None, cx);
        let staged = self.thread(id, cx).and_then(|t| t.read(cx).data.staged.clone()).unwrap_or(json!({}));
        let mut body = patch.clone();
        let mut next = staged.clone();
        if let Some(pick) = patch.get("pick") {
            if pick["modeId"].is_string() {
                next["modeId"] = pick["modeId"].clone();
            }
            for (option, choice) in pick["options"].as_object().into_iter().flatten() {
                next["options"][option] = choice.clone();
            }
        } else {
            // The whole of these three goes every time, and as it is drawn: the row alone would take
            // back what is already waiting.
            for (key, value) in [("profileId", &session.profile_id), ("model", &session.model), ("effort", &session.effort)] {
                if body.get(key).is_none() {
                    body[key] = staged[key].as_str().map_or_else(|| json!(value), |held| json!(held));
                }
                next[key] = body[key].clone();
            }
            for (key, value) in patch.as_object().into_iter().flatten().filter(|(k, _)| *k != "personaId") {
                next[key] = value.clone();
            }
        }
        body["follow"] = json!(true);
        if let Some(ms) = crate::prefs::get(cx).config_steer_ms {
            body["steerDelayMs"] = json!(ms);
        }
        self.stage(id, "POST", "config", body, Some(next), "Couldn't change this thread's settings", cx).detach();
    }

    /// The MCP servers, skills or commands a thread carries. They are read when its agent starts.
    pub fn set_links(&mut self, id: &str, key: &'static str, ids: Vec<String>, cx: &mut Context<Self>) {
        let Some(session) = self.session(id).cloned() else { return };
        if session.draft {
            return self.configure(id, json!({key: ids}), cx);
        }
        let mut next = self.thread(id, cx).and_then(|t| t.read(cx).data.staged.clone()).unwrap_or(json!({}));
        next[key] = json!(ids);
        self.stage(id, "PATCH", "links", json!({"key": key, "ids": ids}), Some(next), "Couldn't change what this thread can use", cx).detach();
    }

    /// Take what is waiting now, or drop it.
    pub fn settle_staged(&mut self, id: &str, take: bool, cx: &mut Context<Self>) -> Task<()> {
        let (body, failure) = if take { (json!({"applyStaged": true}), "Couldn't apply that change") } else { (json!({"cancelStaged": true}), "Couldn't cancel that change") };
        self.stage(id, "POST", "config", body, (!take).then_some(Value::Null), failure, cx)
    }

    /// One change to what waits for a thread's next turn. A thread with no socket hears of it from
    /// the answer alone.
    #[allow(clippy::too_many_arguments)]
    fn stage(&mut self, id: &str, method: &str, route: &str, body: Value, foreseen: Option<Value>, failure: &'static str, cx: &mut Context<Self>) -> Task<()> {
        let Some(thread) = self.thread(id, cx) else { return Task::ready(()) };
        let held = |v: &Value| Some(v.clone()).filter(|v| v.as_object().is_some_and(|m| !m.is_empty()));
        let before = thread.read(cx).data.staged.clone();
        if let Some(next) = &foreseen {
            let next = held(next);
            thread.update(cx, |t, cx| {
                t.data.staged = next;
                cx.notify();
            });
        }
        self.stagings += 1;
        let turn = self.stagings;
        let call = self.call(method, &format!("/api/sessions/{id}/{route}"), Some(body), cx);
        let id = id.to_string();
        cx.spawn(async move |this, cx| {
            let answer = call.await;
            let _ = this.update(cx, |this, cx| {
                // A later pick has already been drawn over this one.
                let latest = this.stagings == turn;
                match answer {
                    Ok(answer) => {
                        if latest {
                            thread.update(cx, |t, cx| {
                                t.data.staged = held(&answer["staged"]);
                                t.data.staged_steer_at = answer["steerAt"].as_i64();
                                cx.notify();
                            });
                        }
                        if answer["profileId"].is_string() {
                            this.edit_session(&id, |s| spawned(s, &answer), cx);
                        }
                    }
                    Err(error) => {
                        if latest && foreseen.is_some() {
                            thread.update(cx, |t, cx| {
                                t.data.staged = before;
                                cx.notify();
                            });
                        }
                        this.failed(failure, &error, cx);
                    }
                }
            });
        })
    }

    /// The pick follows the person: the project opens its next thread on it. Only what was picked is
    /// said, so a pick made on another device meanwhile is left alone.
    fn remember_for_project(&mut self, project: &str, patch: &Value, rescoped: bool, choices: Option<Value>, cx: &mut Context<Self>) {
        let mut keep = json!({});
        for key in ["profileId", "agentId", "model", "effort", "suggestKinds", "uiGroups", "askProfiles", "helperModels", "mcpServerIds", "skillIds", "commandIds"] {
            if let Some(value) = patch.get(key) {
                keep[key] = value.clone();
            }
        }
        if let Some(persona) = patch.get("personaId") {
            keep["personaId"] = json!(persona.as_str().unwrap_or_default());
        }
        if rescoped {
            keep["modeId"] = json!("");
            keep["configChoices"] = json!({});
            keep["helperModels"] = json!([]);
        } else if let Some(choices) = choices {
            if patch["pick"]["modeId"].is_string() {
                keep["modeId"] = patch["pick"]["modeId"].clone();
            }
            if patch["pick"]["options"].is_object() {
                keep["configChoices"] = choices;
            }
        }
        if project.is_empty() || keep.as_object().is_none_or(|m| m.is_empty()) {
            return;
        }
        if let Some(row) = self.projects.iter_mut().find(|p| p.id == project) {
            let mut defaults = json!(row.defaults);
            for (key, value) in keep.as_object().into_iter().flatten() {
                defaults[key] = value.clone();
            }
            row.defaults = read(&defaults);
        }
        self.write("PATCH", &format!("/api/projects/{project}/defaults"), Some(keep), &[], "Couldn't remember this for the project", cx);
    }

    pub fn patch_session(&mut self, id: &str, patch: Value, cx: &mut Context<Self>) {
        let at = now_ms();
        let held = patch.clone();
        self.edit_session(
            id,
            move |s| {
                let stamp = |on: &Value| on.as_bool().unwrap_or(false).then_some(at);
                if let Some(title) = held["title"].as_str() {
                    s.title = title.into();
                }
                for (key, slot) in [("pinned", &mut s.pinned_at), ("hidden", &mut s.hidden_at), ("closed", &mut s.closed_at)] {
                    if let Some(on) = held.get(key) {
                        *slot = stamp(on);
                    }
                }
                if let Some(asks) = held.get("askProfiles") {
                    s.ask_profiles = read(asks);
                }
                if let Some(tags) = held.get("tags") {
                    s.tag_ids = read_list(tags);
                }
            },
            cx,
        );
        self.write("PATCH", &format!("/api/sessions/{id}"), Some(patch), &["sessions"], "Couldn't update the thread", cx);
    }

    pub fn trash(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.session(id).is_some_and(|s| s.draft) {
            return self.drop_draft(id, cx);
        }
        self.edit_session(id, |s| s.deleted_at = Some(now_ms()), cx);
        self.write("DELETE", &format!("/api/sessions/{id}"), None, &["sessions"], "Couldn't delete the thread", cx);
    }

    pub fn purge(&mut self, id: &str, cx: &mut Context<Self>) {
        self.sessions.retain(|s| s.id != id);
        self.write("DELETE", &format!("/api/sessions/{id}?purge=1"), None, &["sessions"], "Couldn't delete the thread for good", cx);
    }

    pub fn restore(&mut self, id: &str, cx: &mut Context<Self>) {
        self.edit_session(id, |s| s.deleted_at = None, cx);
        self.write("POST", &format!("/api/sessions/{id}/restore"), Some(json!({})), &["sessions"], "Couldn't restore the thread", cx);
    }

    // ---- routes ----

    /// A GET route's answer, asked for the first time it is read and again once it is stale.
    pub fn ensure(&mut self, path: &str, cx: &mut Context<Self>) -> &Query {
        let query = self.queries.entry(path.into()).or_default();
        if query.wants() {
            if let Some(server) = self.server().cloned() {
                let key = path.to_string();
                let task = cx.spawn(async move |this, cx| {
                    let result = net::api(&server, "GET", &key, None).await;
                    let _ = this.update(cx, |this, cx| {
                        let Some(query) = this.queries.get_mut(&key) else { return };
                        query.loading = false;
                        match result {
                            Ok(value) => {
                                query.value = Some(Rc::new(value));
                                query.error = None;
                            }
                            Err(error) => query.error = Some(error.to_string()),
                        }
                        cx.emit(StoreEvent::Route(key));
                        cx.notify();
                    });
                });
                let query = self.queries.entry(path.into()).or_default();
                query.loading = true;
                query.stale = false;
                query.task = Some(task);
            }
        }
        self.queries.entry(path.into()).or_default()
    }

    /// What a (profile, agent) pair offers a draft, asked once: there is no session to ask yet.
    /// `again` has the server ask the agent afresh, and keeps what is known on screen until it answers.
    pub fn probe_options(&mut self, s: &Session, again: bool, cx: &mut Context<Self>) {
        let key = crate::config::options_path(&s.profile_id, &s.agent_id);
        if self.queries.get(&key).is_some_and(|q| q.loading || !again) {
            return;
        }
        let query = self.queries.entry(key.clone()).or_default();
        (query.loading, query.error) = (true, None);
        let call = self.call("POST", &format!("/api/profiles/{}/options{}", net::encode(&s.profile_id), if again { "?refresh=1" } else { "" }), Some(json!({"agentId": s.agent_id, "projectId": s.project_id})), cx);
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                let Some(query) = this.queries.get_mut(&key) else { return };
                query.loading = false;
                match result {
                    Ok(value) => query.value = Some(Rc::new(value)),
                    Err(error) => query.error = Some(error.to_string()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn peek(&self, path: &str) -> Option<&Query> {
        self.queries.get(path)
    }

    /// Draw a write before the server answers it. The refresh behind the write is what stays.
    pub fn foresee(&mut self, path: &str, edit: impl FnOnce(&mut Value), cx: &mut Context<Self>) {
        if let Some(value) = self.queries.get_mut(path).and_then(|q| q.value.as_mut()) {
            edit(Rc::make_mut(value));
            cx.emit(StoreEvent::Route(path.into()));
            cx.notify();
        }
    }

    /// Mark every cached route under these prefixes stale. The next read asks again; until it
    /// answers, the old value stays on screen.
    pub fn invalidate(&mut self, prefixes: &[&str], cx: &mut Context<Self>) {
        for (path, query) in &mut self.queries {
            if prefixes.iter().any(|p| path.starts_with(p)) {
                query.stale = true;
                query.error = None;
                cx.emit(StoreEvent::Route(path.clone()));
            }
        }
        cx.notify();
    }

    pub fn call(&self, method: &str, path: &str, body: Option<Value>, cx: &Context<Self>) -> Task<Result<Value, ApiError>> {
        let Some(server) = self.server().cloned() else { return Task::ready(Err(ApiError::local("Not connected to a server."))) };
        let (method, path) = (method.to_string(), path.to_string());
        cx.spawn(async move |_, _| net::api(&server, &method, &path, body).await)
    }

    /// A write nobody waits on: it invalidates what it changed and says when it was refused.
    /// "sessions" and "catalog" name the slices that are not cached routes.
    pub fn write(&mut self, method: &str, path: &str, body: Option<Value>, stale: &'static [&'static str], failure: &'static str, cx: &mut Context<Self>) {
        let call = self.call(method, path, body, cx);
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                if let Err(error) = &result {
                    this.failed(failure, error, cx);
                }
                if stale.contains(&"sessions") {
                    this.refresh_sessions(cx);
                }
                if stale.contains(&"catalog") {
                    this.load_catalog(cx);
                }
                this.invalidate(stale, cx);
            });
        })
        .detach();
    }

    pub fn failed(&mut self, title: &str, error: &ApiError, cx: &mut Context<Self>) {
        self.toast(Tone::Error, title, &error.to_string(), cx);
    }

    pub fn toast(&mut self, tone: Tone, title: &str, detail: &str, cx: &mut Context<Self>) {
        cx.emit(StoreEvent::Toast { tone, title: title.into(), detail: detail.into() });
    }

    pub fn announce(&mut self, id: &str, headline: &str, detail: &str, cx: &mut Context<Self>) {
        let p = crate::prefs::get(cx);
        let wanted = match headline {
            "Turn finished" => p.notify_done,
            "Turn failed" => p.notify_failed,
            _ => p.notify_needs,
        };
        let Some(session) = self.session(id).filter(|s| wanted && s.notify != Some(false)) else { return };
        let title = format!("{headline}: {}", session.title);
        cx.emit(StoreEvent::Announce { session: id.into(), title, detail: detail.into() });
    }

    // ---- /events ----

    fn follow_events(&mut self, cx: &mut Context<Self>) {
        let says = crate::perf::introduction(cx);
        let says: Vec<(&str, &str)> = says.iter().map(|(key, value)| (*key, value.as_str())).collect();
        let Some(url) = self.server().map(|s| s.socket_url("/events", &says)) else { return };
        self.events = Some(cx.spawn(async move |this, cx| {
            let mut attempt = 0u32;
            let mut opened_before = false;
            loop {
                let (handle, mut events) = net::connect(url.clone());
                loop {
                    let tick = cx.background_executor().timer(std::time::Duration::from_secs(75));
                    let event = futures::future::select(events.next(), tick).await;
                    let futures::future::Either::Left((Some(WsEvent::Text(text)), _)) = event else {
                        if matches!(event, futures::future::Either::Left((Some(WsEvent::Open), _))) {
                            handle.send("ping".into());
                            continue;
                        }
                        break;
                    };
                    let Ok(event) = serde_json::from_str::<Value>(&text) else { continue };
                    if event["ev"] == "hello" {
                        attempt = 0;
                        if opened_before {
                            let _ = this.update(cx, |this, cx| this.back(cx));
                        }
                        opened_before = true;
                    }
                    if this.update(cx, |this, cx| this.on_server_event(&event, cx)).is_err() {
                        return;
                    }
                    if event["ev"] == "pong" {
                        let tx = handle.send_later(30_000, cx);
                        tx.detach();
                    }
                }
                drop(handle);
                if this.update(cx, |this, cx| { this.statuses = None; cx.notify(); }).is_err() {
                    return;
                }
                sleep((1_000u64 << attempt.min(5)).min(30_000), cx).await;
                attempt += 1;
            }
        }));
    }

    fn back(&mut self, cx: &mut Context<Self>) {
        self.refresh_sessions(cx);
        for thread in self.threads.values().cloned().collect::<Vec<_>>() {
            thread.update(cx, |thread, cx| thread.server_is_back(cx));
        }
    }

    /// The Android app was put away, or is back. Its connections stay open and say nothing of it.
    #[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
    pub fn out_of_sight(&mut self, hidden: bool, cx: &mut Context<Self>) {
        for thread in self.threads.values() {
            thread.read(cx).out_of_sight(hidden);
        }
    }

    fn on_server_event(&mut self, event: &Value, cx: &mut Context<Self>) {
        let id = event["id"].as_str().unwrap_or_default();
        match event["ev"].as_str().unwrap_or("") {
            "hello" => {
                let rows = event["statuses"].as_object().into_iter().flatten();
                self.statuses = Some(rows.map(|(id, status)| (id.clone(), read(status))).collect());
            }
            "thread_status" => {
                let status: LiveStatus = read(&event["status"]);
                if let Some(row) = self.sessions.iter_mut().find(|s| s.id == id) {
                    row.exited = status.exited;
                    row.last_activity_at = Some(status.last_activity_at).filter(|at| *at > 0).or(row.last_activity_at);
                    if status.prompt_active {
                        row.last_turn_error = None;
                    }
                }
                if let Some(statuses) = &mut self.statuses {
                    statuses.insert(id.into(), status);
                }
            }
            "thread_gone" => {
                if let Some(statuses) = &mut self.statuses {
                    statuses.remove(id);
                }
                self.resting.retain(|(own, _)| own != id);
                if let Some(server) = self.server().map(|s| s.id.clone()) {
                    let id = id.to_string();
                    cx.spawn(async move |_, _| crate::cache::forget(&server, Some(&id)).await).detach();
                }
            }
            "invalidate" => {
                for hint in event["hints"].as_array().into_iter().flatten() {
                    match hint["key"].as_str().unwrap_or("") {
                        "sessions" => {
                            self.refresh = Some(cx.spawn(async move |this, cx| {
                                sleep(500, cx).await;
                                let _ = this.update(cx, |this, cx| this.refresh_sessions(cx));
                            }));
                        }
                        "pending" => self.invalidate(&["/api/pending"], cx),
                        "gitSummary" => self.invalidate(&["/api/sessions/git-summary"], cx),
                        "workflowRun" => self.invalidate(&["/api/sessions/"], cx),
                        "signals" => self.invalidate(&["/api/signals"], cx),
                        "notifications" => self.invalidate(&["/api/notifications"], cx),
                        "tasks" => self.invalidate(&["/api/tasks", "/api/boards", "/api/sessions/"], cx),
                        _ => {}
                    }
                }
            }
            "perf_run" if crate::prefs::get(cx).perf_tests => {
                return cx.emit(StoreEvent::Perf { run: event["runId"].as_str().unwrap_or_default().into(), tests: read_list(&event["tests"]) });
            }
            _ => return,
        }
        cx.notify();
    }
}

/// What the server says a thread runs on now.
pub fn spawned(s: &mut Session, said: &Value) {
    for (key, slot) in [("profileId", &mut s.profile_id), ("model", &mut s.model), ("effort", &mut s.effort)] {
        if let Some(value) = said[key].as_str() {
            *slot = value.into();
        }
    }
    if let Some(persona) = said.get("personaId") {
        s.persona_id = persona.as_str().map(str::to_string);
    }
    if said["suggestKinds"].is_array() {
        s.suggest_kinds = Some(read_list(&said["suggestKinds"]));
    }
    if said["uiGroups"].is_array() {
        s.ui_groups = Some(read_list(&said["uiGroups"]));
    }
    if said["helperModels"].is_array() {
        s.helper_models = read_list(&said["helperModels"]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, draft: bool) -> Session {
        Session { id: id.into(), draft, ..Default::default() }
    }

    /// The server's list is authoritative for everything but what it cannot know about.
    #[gpui_kit::test]
    fn a_refresh_keeps_drafts_and_drops_deleted_rows(cx: &mut gpui_kit::TestAppContext) {
        let store = cx.new(Store::new);
        store.update(cx, |store, _| {
            store.sessions = vec![row("draft", true), row("gone", false), row("kept", false)];
            store.take_page(0, SessionPage { sessions: vec![row("kept", false), row("new", false)], pinned: vec![row("kept", false)], total: 2, ..Default::default() });
            let ids: Vec<&str> = store.sessions.iter().map(|s| s.id.as_str()).collect();
            assert_eq!(ids, ["draft", "kept", "new"]);
        });
    }

    /// A title is drawn on one line, and a newline in it would break that line.
    #[gpui_kit::test]
    fn a_title_is_kept_on_one_line(cx: &mut gpui_kit::TestAppContext) {
        let said = "I need you to check this\nhttps://openai.com/index";
        let store = cx.new(Store::new);
        store.update(cx, |store, cx| {
            store.take_page(0, SessionPage { sessions: vec![Session { title: said.into(), ..row("a", false) }], total: 1, ..Default::default() });
            assert_eq!(store.sessions[0].title, "I need you to check this https://openai.com/index");
            store.edit_session("a", |s| s.title = "one\r\n\ntwo".into(), cx);
            assert_eq!(store.sessions[0].title, "one two");
        });
        assert_eq!(Session::title_from(said), "I need you to check this https://openai.com/index");
    }
}
