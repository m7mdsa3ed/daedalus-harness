//! A project's browser on this computer: one for the project, whichever panels show it, as the server has one.
//! And what makes it the agents' as well. While it is wanted the app tells the server that it has the project's
//! browser (server/src/browser-hosts.ts), and what an agent does is sent here in place of to the server's Chrome.
//!
//! It is there for as long as a panel shows it or an agent is in it. When the app goes, the server's takes over.

use crate::{
    net::{self, WsEvent, WsHandle},
    platform::sleep,
    prefs,
    store::store,
    webview::{
        self, News,
        cdp::{Back, Connection, Do},
    },
};
use futures::StreamExt;
use gpui_kit::*;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    rc::Rc,
};

const AGAIN_MS: u64 = 2_000;
/// How long it waits, with no panel to show it, for the agent the server asked for it for.
const ASKED_MS: u64 = 20_000;

/// Whether the project's agents come here.
#[derive(Clone, Debug, PartialEq)]
pub enum Claim {
    No,
    Asking,
    Held,
    /// One of them is in the server's browser in the middle of a turn, and comes when that is over.
    Waiting,
    /// Another app said the same after this one.
    Taken,
}

/// What a panel hears of it.
pub enum Heard {
    Tabs,
    Ended(String),
    Trouble(String),
    /// A page took the keyboard by itself.
    Focused,
    Pressed(Keystroke),
}

pub struct Local {
    key: (String, String),
    pub pages: Rc<RefCell<webview::Pages>>,
    listener: Option<Task<()>>,
    /// It is up and has a page.
    ready: bool,
    /// Panels that have it, and how many of them are turned to it.
    panels: usize,
    turned: usize,
    asked: bool,
    /// The one that shows it. A page can be in one place only.
    holder: Option<EntityId>,
    pub claim: Claim,
    socket: Option<WsHandle>,
    reader: Option<Task<()>>,
    retry: Option<Task<()>>,
    clients: BTreeMap<i64, Connection>,
    tickets: HashMap<u64, (i64, Back)>,
    ticket: u64,
    /// What an agent is doing, by tab, as the server's browser says it.
    pub agents: HashMap<String, Value>,
    /// The tab one was in last.
    last: Option<String>,
}

#[derive(Default)]
struct All(HashMap<(String, String), Entity<Local>>);
impl Global for All {}

impl EventEmitter<Heard> for Local {}

fn key(project: &str, cx: &App) -> (String, String) {
    (store(cx).read(cx).server().map(|s| s.id.clone()).unwrap_or_default(), project.to_string())
}

/// Whether this device has a browser for agents, and its reader would rather have them in it.
pub fn willing(cx: &App) -> bool {
    webview::here() && prefs::get(cx).page_here
}

pub fn find(project: &str, cx: &App) -> Option<Entity<Local>> {
    cx.try_global::<All>()?.0.get(&key(project, cx)).cloned()
}

/// Whether this is a tab of the browser here, and not of the server's or of another computer.
pub fn holds(project: &str, tab: &str, cx: &App) -> bool {
    find(project, cx).is_some_and(|local| local.read(cx).pages.borrow().list().iter().any(|t| t.id == tab))
}

/// The one there is, or a new one.
pub fn open(project: &str, window: &Window, cx: &mut App) -> std::result::Result<Entity<Local>, String> {
    if let Some(held) = find(project, cx) {
        return Ok(held);
    }
    let (pages, mut events) = webview::Pages::new(project, window)?;
    let key = key(project, cx);
    let local = cx.new(|_| Local {
        key: key.clone(),
        pages: Rc::new(RefCell::new(pages)),
        listener: None,
        ready: false,
        panels: 0,
        turned: 0,
        asked: false,
        holder: None,
        claim: Claim::No,
        socket: None,
        reader: None,
        retry: None,
        clients: BTreeMap::new(),
        tickets: HashMap::new(),
        ticket: 0,
        agents: HashMap::new(),
        last: None,
    });
    local.update(cx, |this, cx| {
        this.listener = Some(cx.spawn(async move |this, cx| {
            while let Some(event) = events.next().await {
                if this.update(cx, |this, cx| this.on_page(event, cx)).is_err() {
                    return;
                }
            }
        }));
    });
    cx.default_global::<All>().0.insert(key, local.clone());
    Ok(local)
}

impl Local {
    pub fn ready(&self) -> bool {
        self.ready
    }

    // ---- who has it ----

    pub fn join(&mut self) {
        self.panels += 1;
    }

    pub fn leave(&mut self, cx: &mut Context<Self>) {
        self.panels = self.panels.saturating_sub(1);
        self.settle(cx);
    }

    /// A panel turned to it, or away.
    pub fn turn(&mut self, on: bool, cx: &mut Context<Self>) {
        self.turned = if on { self.turned + 1 } else { self.turned.saturating_sub(1) };
        if on && self.claim == Claim::Taken {
            self.claim = Claim::No;
        }
        self.settle(cx);
    }

    /// The server has an agent that wants a browser, and waits a moment for this one.
    pub fn ask(&mut self, cx: &mut Context<Self>) {
        self.asked = true;
        self.claim = if self.claim == Claim::Taken { Claim::No } else { self.claim.clone() };
        cx.spawn(async move |this, cx| {
            sleep(ASKED_MS, cx).await;
            let _ = this.update(cx, |this, cx| {
                this.asked = false;
                this.settle(cx);
            });
        })
        .detach();
        self.settle(cx);
    }

    /// The reader would rather have the agents in the server's.
    pub fn release(&mut self, cx: &mut Context<Self>) {
        self.asked = false;
        self.hang_up(cx);
        self.settle(cx);
    }

    /// Whether this panel may show it. It may when no other one does.
    pub fn takes(&mut self, who: EntityId) -> bool {
        if self.holder != Some(who) && self.elsewhere(who) {
            return false;
        }
        self.holder = Some(who);
        true
    }

    /// Another panel shows it.
    pub fn elsewhere(&self, who: EntityId) -> bool {
        self.holder.is_some_and(|held| held != who && self.pages.borrow().watching(held.as_u64()))
    }

    pub fn show_in(&mut self, who: EntityId, cx: &mut Context<Self>) {
        self.holder = Some(who);
        cx.notify();
    }

    /// Say to the server what is so now, and go when nobody is left.
    fn settle(&mut self, cx: &mut Context<Self>) {
        let wanted = self.turned > 0 || self.asked || !self.clients.is_empty();
        if self.panels == 0 && !wanted {
            self.hang_up(cx);
            let key = self.key.clone();
            cx.default_global::<All>().0.remove(&key);
            return;
        }
        if !wanted {
            self.hang_up(cx);
        } else if self.ready && self.socket.is_none() && self.retry.is_none() && self.claim != Claim::Taken {
            self.call(cx);
        }
    }

    // ---- the pages ----

    fn on_page(&mut self, event: webview::Event, cx: &mut Context<Self>) {
        let news = self.pages.borrow_mut().take(event);
        match news {
            News::Tabs => {
                self.ready = true;
                self.sync();
                self.settle(cx);
                cx.emit(Heard::Tabs);
            }
            News::Ended(reason) => {
                self.pages.borrow().unfocus(cx);
                self.hang_up(cx);
                let key = self.key.clone();
                cx.default_global::<All>().0.remove(&key);
                cx.emit(Heard::Ended(reason));
            }
            News::Trouble(said) => cx.emit(Heard::Trouble(said)),
            News::Focused => cx.emit(Heard::Focused),
            News::Pressed(stroke) => cx.emit(Heard::Pressed(stroke)),
            News::Answer(ticket, answer) => {
                if let Some((id, back)) = self.tickets.remove(&ticket) {
                    self.tell(id, answer.map_or_else(|why| back.fail(&why), |said| back.done(&said)));
                }
            }
            News::Opened(ticket, tab) => {
                if let Some((id, back)) = self.tickets.remove(&ticket) {
                    self.tell(id, tab.map_or_else(|why| back.fail(&why), |tab| back.done(&json!({"targetId": tab}).to_string())));
                }
            }
            News::Heard { tab, method, params } => {
                for (id, frame) in self.clients.iter().filter_map(|(id, c)| Some((*id, c.event(&tab, method, &params)?))).collect::<Vec<_>>() {
                    self.tell(id, frame);
                }
            }
            // The pointer looks different, or a panel stopped to show it and another one may.
            News::Looks | News::Nothing => cx.notify(),
        }
    }

    /// Tell every agent what is new among the pages.
    fn sync(&mut self) {
        let tabs = self.pages.borrow().list();
        self.agents.retain(|id, _| tabs.iter().any(|t| t.id == *id));
        let said: Vec<_> = self.clients.iter_mut().flat_map(|(id, c)| c.sync(tabs.clone()).into_iter().map(|frame| (*id, frame)).collect::<Vec<_>>()).collect();
        said.into_iter().for_each(|(id, frame)| self.tell(id, frame));
    }

    /// An agent goes to this tab. It is in front from now on, unless somebody reads another one.
    fn follow(&mut self, tab: &str) {
        let ahead = self.pages.borrow().ahead();
        if ahead.is_none_or(|(front, blank)| front != tab && (blank || Some(&front) == self.last.as_ref())) {
            self.pages.borrow_mut().pick(tab);
        }
    }

    fn act(&mut self, id: i64, all: Vec<Do>) {
        for one in all {
            match one {
                Do::Say(frame) => self.tell(id, frame),
                Do::Ask { tab, method, params, back } => {
                    let ticket = self.keep(id, back);
                    self.pages.borrow().call(&tab, &method, &params, ticket);
                }
                // Nobody waits under this number.
                Do::Tell { tab, method, params } => self.pages.borrow().call(&tab, method, &params, 0),
                Do::Create { url, back } => {
                    let ticket = self.keep(id, back);
                    self.pages.borrow_mut().create(url, ticket);
                }
                Do::Close(tab) => self.pages.borrow_mut().drop_tab(&tab),
                Do::Select(tab) => self.follow(&tab),
            }
        }
    }

    fn keep(&mut self, id: i64, back: Back) -> u64 {
        self.ticket += 1;
        self.tickets.insert(self.ticket, (id, back));
        self.ticket
    }

    // ---- the server ----

    fn tell(&self, id: i64, frame: String) {
        if let Some(socket) = &self.socket {
            socket.send(json!({"t": "cdp", "id": id, "data": frame}).to_string());
        }
    }

    fn call(&mut self, cx: &mut Context<Self>) {
        let shared = store(cx);
        let held = shared.read(cx);
        let Some(server) = held.server().filter(|s| held.has("browserNative") && s.id == self.key.0) else { return };
        let (socket, mut events) = net::connect(server.socket_url("/browser-host", &[("projectId", self.key.1.as_str())]));
        self.socket = Some(socket);
        self.claim = Claim::Asking;
        self.reader = Some(cx.spawn(async move |this, cx| {
            while let Some(event) = events.next().await {
                let ended = matches!(event, WsEvent::Closed { .. });
                if this.update(cx, |this, cx| this.on_server(event, cx)).is_err() || ended {
                    return;
                }
            }
        }));
        cx.notify();
    }

    fn on_server(&mut self, event: WsEvent, cx: &mut Context<Self>) {
        match event {
            WsEvent::Open | WsEvent::Binary(_) => {}
            WsEvent::Text(text) => {
                if let Ok(frame) = serde_json::from_str::<Value>(&text) {
                    self.on_frame(&frame, cx);
                }
            }
            WsEvent::Closed { code, .. } => {
                self.hang_up(cx);
                match code {
                    Some(4009) => self.claim = Claim::Taken,
                    // The token or the project is not good any more, and asking again does not change that.
                    Some(4001 | 4004) => {}
                    _ => {
                        self.retry = Some(cx.spawn(async move |this, cx| {
                            sleep(AGAIN_MS, cx).await;
                            let _ = this.update(cx, |this, cx| {
                                this.retry = None;
                                this.settle(cx);
                            });
                        }));
                    }
                }
                cx.notify();
            }
        }
    }

    fn on_frame(&mut self, frame: &Value, cx: &mut Context<Self>) {
        let id = frame["id"].as_i64().unwrap_or_default();
        match frame["t"].as_str().unwrap_or_default() {
            "open" => {
                self.asked = false;
                let tabs = self.pages.borrow().list();
                self.clients.insert(id, Connection::new(tabs));
                self.pages.borrow_mut().drive(true);
            }
            "cdp" => {
                let about = self.pages.borrow().about();
                let all = self.clients.get_mut(&id).map(|c| c.receive(frame["data"].as_str().unwrap_or_default(), &about));
                self.act(id, all.unwrap_or_default());
            }
            "close" => {
                self.part(id);
                self.settle(cx);
            }
            "activity" => {
                let tab = frame["tabId"].as_str().unwrap_or_default().to_string();
                if frame["activity"].is_null() {
                    self.agents.remove(&tab);
                } else {
                    self.follow(&tab);
                    self.agents.insert(tab.clone(), frame["activity"].clone());
                    self.last = Some(tab);
                }
                cx.emit(Heard::Tabs);
            }
            "claim" => {
                self.claim = if frame["state"] == "waiting" { Claim::Waiting } else { Claim::Held };
                cx.notify();
            }
            _ => {}
        }
    }

    /// Have the agents here now, in the middle of a turn or not.
    pub fn take(&mut self, cx: &mut Context<Self>) {
        match self.claim {
            Claim::Waiting => {
                if let Some(socket) = &self.socket {
                    socket.send(json!({"t": "take"}).to_string());
                }
            }
            Claim::Taken => {
                self.claim = Claim::No;
                self.settle(cx);
            }
            _ => {}
        }
    }

    /// An agent is gone.
    fn part(&mut self, id: i64) {
        let Some(mut gone) = self.clients.remove(&id) else { return };
        self.tickets.retain(|_, (whose, _)| *whose != id);
        let undo = gone.leave();
        self.act(id, undo);
        if self.clients.is_empty() {
            self.agents.clear();
            self.pages.borrow_mut().drive(false);
        }
    }

    fn hang_up(&mut self, cx: &mut Context<Self>) {
        (self.socket, self.reader, self.retry) = (None, None, None);
        self.claim = if self.claim == Claim::Taken { Claim::Taken } else { Claim::No };
        for id in self.clients.keys().copied().collect::<Vec<_>>() {
            self.part(id);
        }
        cx.notify();
    }
}
