//! A browser of these pages, for an agent's DevTools. An agent drives through a client that expects a whole
//! browser: it asks which pages there are, attaches to each, opens and closes them. The engine speaks for one
//! page at a time, so the browser's half is answered here. A port of client/electron/cdp-browser.cjs.
//!
//! Nothing in here touches a page. A frame comes in, and what is to be done about it comes out.

use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::atomic::{AtomicU64, Ordering},
};

const CONTEXT: &str = "DAEDALUS-DESKTOP";

/// What the engine can be heard to say. It has no word for all of it, so each is asked for by name; a page says
/// only those of the parts an agent has switched on.
#[cfg(any(windows, test))]
pub const EVENTS: &[&str] = &[
    "Accessibility.loadComplete",
    "Accessibility.nodesUpdated",
    "Animation.animationCanceled",
    "Animation.animationCreated",
    "Animation.animationStarted",
    "Animation.animationUpdated",
    "Audits.issueAdded",
    "CSS.computedStyleUpdated",
    "CSS.fontsUpdated",
    "CSS.mediaQueryResultChanged",
    "CSS.styleSheetAdded",
    "CSS.styleSheetChanged",
    "CSS.styleSheetRemoved",
    "DOM.attributeModified",
    "DOM.attributeRemoved",
    "DOM.characterDataModified",
    "DOM.childNodeCountUpdated",
    "DOM.childNodeInserted",
    "DOM.childNodeRemoved",
    "DOM.distributedNodesUpdated",
    "DOM.documentUpdated",
    "DOM.inlineStyleInvalidated",
    "DOM.pseudoElementAdded",
    "DOM.pseudoElementRemoved",
    "DOM.setChildNodes",
    "DOM.shadowRootPopped",
    "DOM.shadowRootPushed",
    "DOM.topLayerElementsUpdated",
    "Debugger.breakpointResolved",
    "Debugger.paused",
    "Debugger.resumed",
    "Debugger.scriptFailedToParse",
    "Debugger.scriptParsed",
    "Emulation.virtualTimeBudgetExpired",
    "Fetch.authRequired",
    "Fetch.requestPaused",
    "HeapProfiler.addHeapSnapshotChunk",
    "HeapProfiler.heapStatsUpdate",
    "HeapProfiler.lastSeenObjectId",
    "HeapProfiler.reportHeapSnapshotProgress",
    "HeapProfiler.resetProfiles",
    "Input.dragIntercepted",
    "Inspector.detached",
    "Inspector.targetCrashed",
    "Inspector.targetReloadedAfterCrash",
    "Log.entryAdded",
    "Network.dataReceived",
    "Network.eventSourceMessageReceived",
    "Network.loadingFailed",
    "Network.loadingFinished",
    "Network.requestServedFromCache",
    "Network.requestWillBeSent",
    "Network.requestWillBeSentExtraInfo",
    "Network.resourceChangedPriority",
    "Network.responseReceived",
    "Network.responseReceivedEarlyHints",
    "Network.responseReceivedExtraInfo",
    "Network.webSocketClosed",
    "Network.webSocketCreated",
    "Network.webSocketFrameError",
    "Network.webSocketFrameReceived",
    "Network.webSocketFrameSent",
    "Network.webSocketHandshakeResponseReceived",
    "Network.webSocketWillSendHandshakeRequest",
    "Page.domContentEventFired",
    "Page.fileChooserOpened",
    "Page.frameAttached",
    "Page.frameDetached",
    "Page.frameNavigated",
    "Page.frameRequestedNavigation",
    "Page.frameResized",
    "Page.frameStartedLoading",
    "Page.frameStartedNavigating",
    "Page.frameStoppedLoading",
    "Page.frameSubtreeWillBeDetached",
    "Page.interstitialHidden",
    "Page.interstitialShown",
    "Page.javascriptDialogClosed",
    "Page.javascriptDialogOpening",
    "Page.lifecycleEvent",
    "Page.loadEventFired",
    "Page.navigatedWithinDocument",
    "Page.screencastFrame",
    "Page.screencastVisibilityChanged",
    "Page.windowOpen",
    "Performance.metrics",
    "PerformanceTimeline.timelineEventAdded",
    "Profiler.consoleProfileFinished",
    "Profiler.consoleProfileStarted",
    "Runtime.bindingCalled",
    "Runtime.consoleAPICalled",
    "Runtime.exceptionRevoked",
    "Runtime.exceptionThrown",
    "Runtime.executionContextCreated",
    "Runtime.executionContextDestroyed",
    "Runtime.executionContextsCleared",
    "Runtime.inspectRequested",
    "Security.visibleSecurityStateChanged",
    "ServiceWorker.workerErrorReported",
    "ServiceWorker.workerRegistrationUpdated",
    "ServiceWorker.workerVersionUpdated",
    "Tracing.bufferUsage",
    "Tracing.dataCollected",
    "Tracing.tracingComplete",
];

/// A page, as an agent is told of it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Target {
    pub id: String,
    pub title: String,
    pub url: String,
}

/// What an agent is told of the browser itself.
#[derive(Clone, Debug, Default)]
pub struct About {
    pub version: String,
    pub agent: String,
    pub size: (i64, i64),
}

/// Who asked, for the answer to go back to.
#[derive(Clone, Debug, PartialEq)]
pub struct Back {
    id: Value,
    session: Option<String>,
}

impl Back {
    fn end(&self) -> String {
        self.session.as_ref().map_or("}".into(), |s| format!(r#","sessionId":{}}}"#, json!(s)))
    }

    /// The engine's own words are passed on as they are. A picture of a page is a megabyte of them.
    pub fn done(&self, result: &str) -> String {
        let result = if result.trim().is_empty() { "{}" } else { result };
        format!(r#"{{"id":{},"result":{result}{}"#, self.id, self.end())
    }

    pub fn fail(&self, why: &str) -> String {
        format!(r#"{{"id":{},"error":{}{}"#, self.id, json!({"code": -32000, "message": why}), self.end())
    }
}

/// What is to be done about a frame, in this order.
#[derive(Debug, PartialEq)]
pub enum Do {
    Say(String),
    /// Have the page answer this.
    Ask { tab: String, method: String, params: String, back: Back },
    /// Have the page do this. Nobody waits for what it says.
    Tell { tab: String, method: &'static str, params: String },
    Create { url: String, back: Back },
    Close(String),
    Select(String),
}

/// Whether an agent may send a page there. It works for a server that may be another computer, and this one's
/// files are nobody's business there. So only what is named here goes, not all but what is named.
pub fn allowed(url: &str) -> bool {
    let plain: String = url.trim().chars().filter(|c| !c.is_control()).collect();
    plain.split_once(':').is_some_and(|(scheme, _)| ["http", "https", "about", "data", "blob"].contains(&scheme.to_ascii_lowercase().as_str()))
}

/// What the engine says when it refuses, out of the JSON it says it in.
#[cfg(any(windows, test))]
pub fn refusal(said: &str) -> Option<String> {
    let said: Value = serde_json::from_str(said).ok()?;
    said["message"].as_str().or(said["error"]["message"].as_str()).map(str::to_string)
}

/// What puts a page back as it was, for something an agent leaves behind in it: a size that is not the panel's, or
/// requests that wait for an answer nobody gives any more.
fn undone(method: &str, params: &Value) -> Option<(&'static str, Value)> {
    Some(match method {
        "Emulation.setDeviceMetricsOverride" => ("Emulation.clearDeviceMetricsOverride", json!({})),
        "Emulation.setGeolocationOverride" => ("Emulation.clearGeolocationOverride", json!({})),
        "Emulation.setCPUThrottlingRate" => ("Emulation.setCPUThrottlingRate", json!({"rate": 1})),
        "Emulation.setEmulatedMedia" => ("Emulation.setEmulatedMedia", json!({"media": "", "features": []})),
        "Emulation.setTouchEmulationEnabled" => ("Emulation.setTouchEmulationEnabled", json!({"enabled": false})),
        "Emulation.setUserAgentOverride" | "Network.setUserAgentOverride" => ("Emulation.setUserAgentOverride", json!({"userAgent": ""})),
        "Network.emulateNetworkConditions" => ("Network.emulateNetworkConditions", json!({"offline": false, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1})),
        "Page.setInterceptFileChooserDialog" if params["enabled"] == true => ("Page.setInterceptFileChooserDialog", json!({"enabled": false})),
        "Debugger.enable" => ("Debugger.disable", json!({})),
        "Fetch.enable" => ("Fetch.disable", json!({})),
        _ => return None,
    })
}

/// One agent's connection.
#[derive(Default)]
pub struct Connection {
    tabs: Vec<Target>,
    discover: bool,
    attach: bool,
    /// Which page each session of its is, and the other way round.
    sessions: HashMap<String, String>,
    by_tab: HashMap<String, String>,
    left: HashMap<(String, &'static str), Value>,
}

impl Connection {
    pub fn new(tabs: Vec<Target>) -> Self {
        Self { tabs, ..Default::default() }
    }

    fn info(&self, tab: &Target) -> Value {
        let url = if tab.url.is_empty() { "about:blank" } else { tab.url.as_str() };
        json!({"targetId": tab.id, "type": "page", "title": tab.title, "url": url, "attached": self.by_tab.contains_key(&tab.id), "canAccessOpener": false, "browserContextId": CONTEXT})
    }

    fn known(&self, id: &str) -> Option<&Target> {
        self.tabs.iter().find(|t| t.id == id)
    }

    fn attached(&mut self, tab: &Target, out: &mut Vec<String>) -> String {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        if let Some(held) = self.by_tab.get(&tab.id) {
            return held.clone();
        }
        let session = format!("S{:08X}", NEXT.fetch_add(1, Ordering::Relaxed));
        self.sessions.insert(session.clone(), tab.id.clone());
        self.by_tab.insert(tab.id.clone(), session.clone());
        out.push(json!({"method": "Target.attachedToTarget", "params": {"sessionId": session, "targetInfo": self.info(tab), "waitingForDebugger": false}}).to_string());
        session
    }

    fn detached(&mut self, tab: &str, out: &mut Vec<String>) {
        let Some(session) = self.by_tab.remove(tab) else { return };
        self.sessions.remove(&session);
        out.push(json!({"method": "Target.detachedFromTarget", "params": {"sessionId": session, "targetId": tab}}).to_string());
    }

    /// The pages are these now. What is new to this agent is said to it.
    pub fn sync(&mut self, tabs: Vec<Target>) -> Vec<String> {
        let mut out = Vec::new();
        let was = std::mem::replace(&mut self.tabs, tabs.clone());
        for gone in was.iter().filter(|w| tabs.iter().all(|t| t.id != w.id)) {
            self.detached(&gone.id, &mut out);
            self.left.retain(|(tab, _), _| *tab != gone.id);
            if self.discover {
                out.push(json!({"method": "Target.targetDestroyed", "params": {"targetId": gone.id}}).to_string());
            }
        }
        for tab in &tabs {
            let before = was.iter().find(|w| w.id == tab.id);
            if before == Some(tab) {
                continue;
            }
            if self.discover {
                let method = if before.is_some() { "Target.targetInfoChanged" } else { "Target.targetCreated" };
                out.push(json!({"method": method, "params": {"targetInfo": self.info(tab)}}).to_string());
            }
            if before.is_none() && self.attach {
                self.attached(tab, &mut out);
            }
        }
        out
    }

    /// Something a page said, for this agent if it is attached to it.
    pub fn event(&self, tab: &str, method: &str, params: &str) -> Option<String> {
        let session = self.by_tab.get(tab)?;
        let params = if params.trim().is_empty() { "{}" } else { params };
        Some(format!(r#"{{"method":{},"params":{params},"sessionId":{}}}"#, json!(method), json!(session)))
    }

    /// It is gone, and the pages are to be as a person expects them.
    pub fn leave(&mut self) -> Vec<Do> {
        self.left.drain().map(|((tab, method), params)| Do::Tell { tab, method, params: params.to_string() }).collect()
    }

    pub fn receive(&mut self, frame: &str, about: &About) -> Vec<Do> {
        let Ok(said) = serde_json::from_str::<Value>(frame) else { return Vec::new() };
        let method = said["method"].as_str().unwrap_or_default();
        let back = Back { id: said["id"].clone(), session: said["sessionId"].as_str().map(str::to_string) };
        let params = if said["params"].is_object() { said["params"].clone() } else { json!({}) };
        let Some(session) = &back.session else { return self.of_browser(method, &params, back, about) };
        match self.sessions.get(session).cloned() {
            Some(tab) => self.of_page(tab, method, params, back, about),
            None => vec![Do::Say(back.fail(&format!("No session with given id: {session}")))],
        }
    }

    fn window(about: &About) -> Value {
        json!({"left": 0, "top": 0, "width": about.size.0, "height": about.size.1, "windowState": "normal"})
    }

    fn version(about: &About) -> Value {
        json!({"protocolVersion": "1.3", "product": format!("Chrome/{}", about.version), "revision": "", "userAgent": about.agent, "jsVersion": ""})
    }

    /// Asked of one page, though some of it is the browser's to answer.
    fn of_page(&mut self, tab: String, method: &str, params: Value, back: Back, about: &About) -> Vec<Do> {
        let done = |said: Value| vec![Do::Say(back.done(&said.to_string()))];
        match method {
            // What is in a page from another site has a process of its own, and is not attached to.
            "Target.setAutoAttach" | "Runtime.runIfWaitingForDebugger" | "Browser.setContentsSize" | "Browser.setDownloadBehavior" | "Page.setDownloadBehavior" => done(json!({})),
            "Target.getTargetInfo" => {
                let info = self.known(&tab).map(|t| self.info(t)).unwrap_or_default();
                done(json!({"targetInfo": info}))
            }
            "Browser.getWindowForTarget" => done(json!({"windowId": 1, "bounds": Self::window(about)})),
            "Browser.getVersion" => done(Self::version(about)),
            "Page.bringToFront" => vec![Do::Select(tab), Do::Say(back.done("{}"))],
            "Page.close" => vec![Do::Close(tab), Do::Say(back.done("{}"))],
            "Page.navigate" if !allowed(params["url"].as_str().unwrap_or_default()) => {
                vec![Do::Say(back.fail("This browser is on a person's own computer. It opens http, https, about, data and blob addresses only."))]
            }
            "DOM.setFileInputFiles" => {
                vec![Do::Say(back.fail("This browser is on a person's own computer, which does not have the server's files, and gives none of its own. Ask the person to choose the file in the Browser panel."))]
            }
            _ if method.starts_with("Target.") || method.starts_with("Browser.") => vec![Do::Say(back.fail(&format!("'{method}' wasn't found")))],
            _ => {
                if let Some((undo, params)) = undone(method, &params) {
                    self.left.insert((tab.clone(), undo), params);
                }
                let mut all = Vec::new();
                // All agents have one line to a page. What is on already says nothing on being switched on again, and
                // the second of them would wait for good to hear what is in the page.
                let off = match method {
                    "Runtime.enable" => Some("Runtime.disable"),
                    "Debugger.enable" => Some("Debugger.disable"),
                    "CSS.enable" => Some("CSS.disable"),
                    "Log.enable" => Some("Log.disable"),
                    _ => None,
                };
                all.extend(off.map(|method| Do::Tell { tab: tab.clone(), method, params: "{}".into() }));
                all.push(Do::Ask { tab, method: method.into(), params: params.to_string(), back });
                all
            }
        }
    }

    fn of_browser(&mut self, method: &str, params: &Value, back: Back, about: &About) -> Vec<Do> {
        let mut out = Vec::new();
        let id = params["targetId"].as_str().unwrap_or_default().to_string();
        let said = match method {
            "Browser.getVersion" => Self::version(about),
            "Browser.getWindowForTarget" => json!({"windowId": 1, "bounds": Self::window(about)}),
            "Browser.getWindowBounds" => json!({"bounds": Self::window(about)}),
            "Browser.setWindowBounds" | "Browser.setDownloadBehavior" | "Target.getDevToolsTarget" => json!({}),
            "Target.getBrowserContexts" => json!({"browserContextIds": []}),
            "Target.setDiscoverTargets" => {
                self.discover = params["discover"] == true;
                if self.discover {
                    out.extend(self.tabs.iter().map(|t| json!({"method": "Target.targetCreated", "params": {"targetInfo": self.info(t)}}).to_string()));
                }
                json!({})
            }
            "Target.setAutoAttach" => {
                self.attach = params["autoAttach"] == true;
                if self.attach {
                    self.tabs.clone().iter().for_each(|t| _ = self.attached(t, &mut out));
                }
                json!({})
            }
            "Target.getTargets" => json!({"targetInfos": self.tabs.iter().map(|t| self.info(t)).collect::<Vec<_>>()}),
            "Target.getTargetInfo" => match self.known(&id) {
                Some(tab) => json!({"targetInfo": self.info(tab)}),
                None => json!({"targetInfo": {"targetId": "browser", "type": "browser", "title": "", "url": "", "attached": true, "canAccessOpener": false}}),
            },
            "Target.attachToTarget" => {
                let Some(tab) = self.known(&id).cloned() else { return vec![Do::Say(back.fail("No target with given id found"))] };
                json!({"sessionId": self.attached(&tab, &mut out)})
            }
            "Target.detachFromTarget" => {
                if let Some(tab) = params["sessionId"].as_str().and_then(|s| self.sessions.get(s)).cloned() {
                    self.detached(&tab, &mut out);
                }
                json!({})
            }
            "Target.createTarget" => {
                let url = params["url"].as_str().filter(|u| !u.is_empty()).unwrap_or("about:blank").to_string();
                if !allowed(&url) {
                    return vec![Do::Say(back.fail("This browser is on a person's own computer. It opens http, https, about, data and blob addresses only."))];
                }
                return vec![Do::Create { url, back }];
            }
            "Target.closeTarget" => {
                let there = self.known(&id).is_some();
                let answer = Do::Say(back.done(&json!({"success": there}).to_string()));
                return if there { vec![Do::Close(id), answer] } else { vec![answer] };
            }
            "Target.activateTarget" => return vec![Do::Select(id), Do::Say(back.done("{}"))],
            "Target.createBrowserContext" => return vec![Do::Say(back.fail("The browser on this computer has one context"))],
            _ => return vec![Do::Say(back.fail(&format!("'{method}' wasn't found")))],
        };
        out.push(back.done(&said.to_string()));
        out.into_iter().map(Do::Say).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn tab(id: &str, url: &str) -> Target {
        Target { id: id.into(), title: String::new(), url: url.into() }
    }

    fn said(all: &[Do]) -> Vec<Value> {
        all.iter().filter_map(|d| if let Do::Say(text) = d { Some(serde_json::from_str(text).unwrap()) } else { None }).collect()
    }

    fn ask(c: &mut Connection, frame: Value) -> Vec<Do> {
        c.receive(&frame.to_string(), &About { version: "143.0".into(), agent: "UA".into(), size: (900, 600) })
    }

    /// A connection that looks for pages and is attached to them, as every client begins, and its first session.
    fn begun(tabs: &[Target]) -> (Connection, String) {
        let mut c = Connection::new(tabs.to_vec());
        ask(&mut c, json!({"id": 1, "method": "Target.setDiscoverTargets", "params": {"discover": true}}));
        let all = said(&ask(&mut c, json!({"id": 2, "method": "Target.setAutoAttach", "params": {"autoAttach": true, "flatten": true}})));
        let session = all[0]["params"]["sessionId"].as_str().unwrap_or_default().to_string();
        (c, session)
    }

    #[test]
    fn an_agent_finds_the_pages_and_is_attached_before_it_is_answered() {
        let mut c = Connection::new(vec![tab("a", ""), tab("b", "https://b.test/")]);
        let found = said(&ask(&mut c, json!({"id": 1, "method": "Target.setDiscoverTargets", "params": {"discover": true}})));
        assert_eq!(found.iter().map(|v| v["method"].as_str().unwrap_or("answer")).collect::<Vec<_>>(), ["Target.targetCreated", "Target.targetCreated", "answer"]);
        assert_eq!(found[0]["params"]["targetInfo"]["url"], "about:blank");
        let all = said(&ask(&mut c, json!({"id": 2, "method": "Target.setAutoAttach", "params": {"autoAttach": true}})));
        assert_eq!((all[0]["method"].as_str(), all[2]["id"].as_i64()), (Some("Target.attachedToTarget"), Some(2)));
        assert_eq!(all[0]["params"]["targetInfo"]["attached"], true);
        assert_ne!(all[0]["params"]["sessionId"], all[1]["params"]["sessionId"]);
    }

    #[test]
    fn what_is_new_among_the_pages_is_said_and_nothing_twice() {
        let (mut c, session) = begun(&[tab("a", "")]);
        assert!(c.sync(vec![tab("a", "")]).is_empty());
        let read = |all: Vec<String>| all.iter().map(|t| serde_json::from_str::<Value>(t).unwrap()["method"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(read(c.sync(vec![tab("a", "https://a.test/"), tab("b", "")])), ["Target.targetInfoChanged", "Target.targetCreated", "Target.attachedToTarget"]);
        assert_eq!(read(c.sync(vec![tab("b", "")])), ["Target.detachedFromTarget", "Target.targetDestroyed"]);
        // And the session it had is gone with the page.
        let late = said(&ask(&mut c, json!({"id": 9, "method": "Runtime.evaluate", "sessionId": session})));
        assert!(late[0]["error"]["message"].as_str().unwrap().contains("No session"));
    }

    #[test]
    fn a_page_is_asked_what_is_its_own_and_the_answer_finds_its_way_back() {
        let (mut c, session) = begun(&[tab("a", "")]);
        let all = ask(&mut c, json!({"id": 7, "method": "Runtime.evaluate", "params": {"expression": "1"}, "sessionId": session}));
        let [Do::Ask { tab, method, params, back }] = &all[..] else { panic!("{all:?}") };
        assert_eq!((tab.as_str(), method.as_str(), params.as_str()), ("a", "Runtime.evaluate", r#"{"expression":"1"}"#));
        let answer: Value = serde_json::from_str(&back.done(r#"{"result":{"value":1}}"#)).unwrap();
        assert_eq!(answer, json!({"id": 7, "result": {"result": {"value": 1}}, "sessionId": session}));
        let refused: Value = serde_json::from_str(&back.fail("no \"such\" thing")).unwrap();
        assert_eq!((refused["error"]["message"].as_str(), refused["sessionId"].as_str()), (Some("no \"such\" thing"), Some(session.as_str())));
        assert_eq!(serde_json::from_str::<Value>(&back.done("")).unwrap()["result"], json!({}));
        let event: Value = serde_json::from_str(&c.event("a", "Page.loadEventFired", r#"{"timestamp":1.5}"#).unwrap()).unwrap();
        assert_eq!(event, json!({"method": "Page.loadEventFired", "params": {"timestamp": 1.5}, "sessionId": session}));
        assert!(c.event("nobody", "Page.loadEventFired", "{}").is_none());
    }

    /// The second agent on a page, or the first one back, is told of what is in it all the same.
    #[test]
    fn what_is_on_already_is_switched_off_first() {
        let (mut c, session) = begun(&[tab("a", "")]);
        let all = ask(&mut c, json!({"id": 3, "method": "Runtime.enable", "sessionId": session}));
        assert!(matches!(&all[..], [Do::Tell { method: "Runtime.disable", .. }, Do::Ask { .. }]));
        let all = ask(&mut c, json!({"id": 4, "method": "Page.enable", "sessionId": session}));
        assert!(matches!(&all[..], [Do::Ask { .. }]));
    }

    #[test]
    fn this_computers_files_are_not_an_agents() {
        for url in ["https://a.test/", "HTTP://a.test", "about:blank", "data:text/html,hi", "blob:https://a.test/1"] {
            assert!(allowed(url), "{url}");
        }
        for url in ["file:///C:/Users", " file:///etc/passwd", "FI\nLE:///c:/", "view-source:file:///c:/", "edge://settings", "javascript:1", "\\\\host\\share", "C:/Users", "", "nothing"] {
            assert!(!allowed(url), "{url}");
        }
        let (mut c, session) = begun(&[tab("a", "")]);
        let all = [
            ask(&mut c, json!({"id": 1, "method": "Page.navigate", "params": {"url": "file:///C:/"}, "sessionId": session})),
            ask(&mut c, json!({"id": 2, "method": "Target.createTarget", "params": {"url": "file:///C:/"}})),
            ask(&mut c, json!({"id": 3, "method": "DOM.setFileInputFiles", "params": {"files": ["C:/secret"]}, "sessionId": session})),
            // The engine might take this one for the whole browser.
            ask(&mut c, json!({"id": 4, "method": "Target.createTarget", "params": {"url": "file:///C:/"}, "sessionId": session})),
        ];
        for done in all {
            assert_eq!(done.len(), 1, "{done:?}");
            assert!(said(&done)[0]["error"].is_object());
        }
    }

    #[test]
    fn a_page_is_put_back_when_its_agent_goes() {
        let (mut c, session) = begun(&[tab("a", ""), tab("b", "")]);
        for (method, params) in [("Emulation.setDeviceMetricsOverride", json!({"width": 390})), ("Fetch.enable", json!({})), ("Page.setInterceptFileChooserDialog", json!({"enabled": false}))] {
            ask(&mut c, json!({"id": 1, "method": method, "params": params, "sessionId": session}));
        }
        let mut undo: Vec<_> = c.leave().into_iter().map(|d| if let Do::Tell { tab, method, .. } = d { (tab, method) } else { panic!("{d:?}") }).collect();
        undo.sort();
        assert_eq!(undo, [("a".to_string(), "Emulation.clearDeviceMetricsOverride"), ("a".to_string(), "Fetch.disable")]);
        assert!(c.leave().is_empty());
    }

    #[test]
    fn a_page_is_made_and_closed_by_the_browser() {
        let (mut c, _) = begun(&[tab("a", "")]);
        let made = ask(&mut c, json!({"id": 5, "method": "Target.createTarget", "params": {"url": "https://b.test/"}}));
        assert!(matches!(&made[..], [Do::Create { url, .. }] if url == "https://b.test/"));
        let closed = ask(&mut c, json!({"id": 6, "method": "Target.closeTarget", "params": {"targetId": "a"}}));
        assert_eq!((&closed[0], said(&closed)[0]["result"]["success"].as_bool()), (&Do::Close("a".into()), Some(true)));
        let missing = ask(&mut c, json!({"id": 7, "method": "Target.closeTarget", "params": {"targetId": "z"}}));
        assert_eq!((missing.len(), said(&missing)[0]["result"]["success"].as_bool()), (1, Some(false)));
        let version = said(&ask(&mut c, json!({"id": 8, "method": "Browser.getVersion"})));
        assert_eq!((version[0]["result"]["product"].as_str(), version[0]["result"]["userAgent"].as_str()), (Some("Chrome/143.0"), Some("UA")));
    }

    #[test]
    fn a_refusal_is_read_out_of_what_the_engine_says() {
        assert_eq!(refusal(r#"{"code":-32601,"message":"no"}"#).as_deref(), Some("no"));
        assert_eq!(refusal(r#"{"error":{"message":"no"}}"#).as_deref(), Some("no"));
        assert_eq!(refusal("what"), None);
    }

    #[test]
    fn every_event_is_asked_for_once() {
        assert!(EVENTS.is_sorted_by(|a, b| a < b));
    }
}
