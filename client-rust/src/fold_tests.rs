use super::*;

/// Every journal in tests/journals folds to what the TypeScript reducer folded it to.
#[test]
fn folds_as_the_web_client_does() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/journals");
    let mut seen = 0;
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if name.ends_with(".snapshot.json") || !name.ends_with(".json") {
            continue;
        }
        let read = |p: &std::path::Path| -> Value { serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap() };
        let journal = read(&path);
        let expected = read(&path.with_extension("snapshot.json"));
        let mut thread = Thread::default();
        for event in journal["events"].as_array().unwrap() {
            let mut event = event.clone();
            event["ev"] = json!("update");
            thread.event(&event, 0, false);
        }
        if journal["settle"] == true {
            thread.settle_tools();
        }
        let actual = thread.snapshot();
        let (a, b) = (actual.as_array().unwrap(), expected.as_array().unwrap());
        for (i, (a, b)) in a.iter().zip(b).enumerate() {
            assert_eq!(a, b, "{name}: row {i}");
        }
        assert_eq!(a.len(), b.len(), "{name}: rows");
        seen += 1;
    }
    assert!(seen >= 5, "only {seen} journals were found");
}

/// A thread that is held from some point on, with the pages before it put above it, is the thread that is read
/// whole, wherever it is cut.
#[test]
fn a_thread_read_in_parts_is_the_thread() {
    let update = |update: Value| json!({"ev": "update", "update": update});
    let says = |tag: &str, text: &str| update(json!({"sessionUpdate": tag, "content": {"type": "text", "text": text}}));
    let call = |id: &str| update(json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": format!("Run {id}"), "kind": "execute", "status": "in_progress", "_meta": {"a": {"b": 1}}}));
    let ends = |id: &str| update(json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed", "content": [{"type": "content"}], "_meta": {"a": {"c": 2}}}));
    let asks = |turn: &str, text: &str| json!({"ev": "turn_started", "turnId": turn, "text": text});
    let over = |turn: &str, tokens: i64| json!({"ev": "turn_ended", "turnId": turn, "durationMs": tokens * 10, "toolDurationMs": tokens, "usage": {"totalTokens": tokens, "inputTokens": tokens, "outputTokens": 0}});
    let mut log = vec![
        asks("t1", "First"), says("agent_thought_chunk", "Hm"), call("a"), call("b"), says("agent_message_chunk", "On "), ends("a"), says("agent_message_chunk", "it"), ends("b"), over("t1", 10),
        asks("t2", "Second"), call("c"), says("agent_thought_chunk", "Wait"), says("agent_message_chunk", "Still "), ends("c"), says("agent_message_chunk", "there"), over("t2", 5),
    ];
    for (n, event) in log.iter_mut().enumerate() {
        (event["seq"], event["at"]) = (json!(n), json!(100 + n));
    }
    let id = |event: &Value| event["update"]["toolCallId"].as_str().map(str::to_string);
    let is = |event: &Value, tag: &str| event["update"]["sessionUpdate"] == tag;
    // What the server says of what came before a cut: the message being answered, and how what is owed began.
    let head = |from: usize, to: usize| {
        let open = log[..from].iter().rev().find(|e| e["ev"] == "turn_started" || e["ev"] == "turn_ended").filter(|e| e["ev"] == "turn_started");
        let owed: Vec<_> = log[from..to].iter().filter(|e| is(e, "tool_call_update")).filter_map(id).collect();
        open.into_iter().chain(log[..from].iter().filter(|e| is(e, "tool_call") && id(e).is_some_and(|id| owed.contains(&id)))).cloned().collect::<Vec<_>>()
    };
    let frames = |from: usize, to: usize| json!([{"ev": "replay", "events": log[from..to]}]);
    let turns: Vec<Value> = log.iter().filter(|e| e["ev"] == "turn_started").map(|e| json!({"turnId": e["turnId"], "seq": e["seq"], "text": e["text"]})).collect();
    let took = |t: &Thread| t.part.as_ref().map_or(0, |p| p.duration_ms) + t.turn_facts.values().filter_map(|f| f.duration_ms).sum::<i64>();

    let end = log.len();
    let mut whole = Thread::default();
    whole.event(&frames(0, end)[0], 0, true);
    for cut in 1..end {
        for earlier in 0..cut {
            let mut before = Thread::default();
            before.event(&frames(0, cut)[0], 0, true);
            let spent: i64 = before.turn_facts.values().filter_map(|f| f.duration_ms).sum();
            let mut t = Thread::default();
            t.begin(&json!({"from": cut, "turns": turns, "window": {"head": head(cut, end), "usage": before.usage, "durationMs": spent, "toolDurationMs": spent / 10}}), 0);
            t.event(&frames(cut, end)[0], 0, true);
            assert_eq!((t.begins_at(), t.requests(), took(&t)), (cut as i64, 2, 150), "from {cut}");
            for (from, to) in [(earlier, cut), (0, earlier)] {
                if from == to {
                    continue;
                }
                t.join(&json!({"from": from, "head": head(from, to), "frames": frames(from, to)}), 0);
                assert_eq!((t.begins_at(), t.requests(), took(&t)), (from as i64, 2, 150), "from {cut}, then {from}");
            }
            assert_eq!(t.snapshot(), whole.snapshot(), "cut at {cut} and {earlier}");
            assert_eq!((&t.usage, &t.turn_facts, t.part.is_none()), (&whole.usage, &whole.turn_facts, true));
            assert!(t.items.iter().all(|i| !i.borrowed));
            let names: std::collections::HashSet<_> = t.items.iter().map(|i| &i.id).collect();
            assert_eq!(names.len(), t.items.len(), "two rows of one name");
        }
    }
}

fn turn(thread: &mut Thread, id: &str, body: &str) {
    thread.event(&json!({"ev": "turn_started", "seq": 1, "turnId": id, "text": body, "at": 5}), 5, false);
}

#[test]
fn a_local_echo_becomes_the_turn_it_opened() {
    let mut thread = Thread::default();
    thread.push_user("hi", 1, None, true, Vec::new());
    turn(&mut thread, "t1", "hi");
    assert_eq!(thread.items.len(), 1);
    assert!(thread.turn_active);
    // Said again by a resume that overlaps, it is still one message.
    turn(&mut thread, "t1", "hi");
    assert_eq!(thread.items.len(), 1);
}

#[test]
fn a_steer_is_a_message_of_its_own_in_the_turn_it_joined() {
    let mut thread = Thread::default();
    // The one who sent it drew the first message itself, and is only told about the second.
    thread.push_user("hi", 1, None, true, Vec::new());
    thread.tag_user_turn("t1");
    turn(&mut thread, "t1", "and the tests too");
    let said = |t: &Thread| t.items.iter().map(|i| match &i.kind { Kind::Text { text, turn_id, .. } => format!("{}:{text}", turn_id.as_deref().unwrap_or("-")), _ => "?".into() }).collect::<Vec<_>>();
    assert_eq!(said(&thread), ["t1:hi", "t1:and the tests too"]);
    // Read back from the journal, both are there as well, the same words twice included.
    let mut thread = Thread::default();
    let at = |n: i64, text: &str| json!({"ev": "turn_started", "seq": n, "turnId": "t1", "text": text, "at": n});
    thread.event(&json!({"ev": "replay", "events": [at(1, "go"), at(2, "go")]}), 9, true);
    assert_eq!(said(&thread), ["t1:go", "t1:go"]);
}

#[test]
fn a_replayed_turn_is_not_a_running_one() {
    let mut thread = Thread::default();
    let started = json!({"ev": "turn_started", "seq": 1, "turnId": "t1", "text": "hi", "at": 5});
    thread.event(&json!({"ev": "replay", "events": [started]}), 9, true);
    assert!(!thread.turn_active);
    thread.event(&json!({"ev": "caught_up", "cursor": 2, "promptActive": true}), 9, false);
    assert!(thread.turn_active);
}

#[test]
fn absolute_events_clear_what_they_leave_out() {
    let mut thread = Thread::default();
    thread.event(&json!({"ev": "paused", "paused": true, "reason": "error", "error": {"code": 1, "message": "no"}}), 0, false);
    assert!(thread.paused && thread.paused_by_error);
    thread.event(&json!({"ev": "caught_up", "cursor": 0, "promptActive": false}), 0, false);
    assert!(!thread.paused && thread.paused_error.is_none());
}

#[test]
fn a_held_turn_keeps_the_whole_of_its_error() {
    let held = |error: serde_json::Value| {
        let mut thread = Thread::default();
        thread.event(&json!({"ev": "paused", "paused": true, "reason": "error", "error": error}), 0, false);
        thread.paused_error.unwrap().whole()
    };
    assert_eq!(held(json!({"code": 1, "message": "too big: exp\u{2026}", "data": {"details": "too big: expected 5\nat x"}})), "too big: expected 5\nat x");
    assert_eq!(held(json!({"code": 1, "message": "no", "data": {"details": "a body"}})), "no\na body");
    assert_eq!(held(json!({"code": 1, "message": "no"})), "no");
}

/// Antigravity's frames for one MCP call: a wrapper that calls itself a command, said whole in every update.
#[test]
fn a_wrapped_mcp_call_stays_the_call_inside_it() {
    let mut thread = Thread::default();
    let frame = |tag: &str, status: &str| json!({"sessionUpdate": tag, "toolCallId": "c", "name": "call_mcp_tool", "kind": "execute", "title": "MCP Tool agent", "status": status, "rawInput": {"ServerName": "agents", "ToolName": "agent", "Arguments": {"prompt": "Look"}}});
    for (seq, (tag, status)) in [("tool_call", "in_progress"), ("tool_call_update", "pending"), ("tool_call_update", "completed")].into_iter().enumerate() {
        thread.event(&json!({"ev": "update", "seq": seq, "at": 10, "update": frame(tag, status)}), 10, false);
        let tool = thread.items[0].tool().unwrap();
        assert_eq!((tool.name.as_deref(), tool.kind.as_deref(), tool.status.as_str()), (Some("mcp__agents__agent"), Some("other"), status));
        assert_eq!(tool.raw_input, json!({"prompt": "Look"}));
    }
}

#[test]
fn an_answered_permission_stops_its_clock() {
    let mut thread = Thread::default();
    let call = json!({"sessionUpdate": "tool_call", "toolCallId": "c", "title": "x", "status": "pending"});
    thread.event(&json!({"ev": "update", "seq": 0, "at": 10, "update": call}), 10, false);
    let request = json!({"toolCall": {"toolCallId": "c"}, "options": []});
    thread.event(&json!({"ev": "permission", "requestId": "r", "request": request}), 20, false);
    assert_eq!(thread.permissions.len(), 1);
    thread.event(&json!({"ev": "request_answered", "requestId": "r"}), 70, false);
    assert!(thread.permissions.is_empty());
    assert_eq!(thread.items[0].tool().unwrap().waited_ms, 50);
}

#[test]
fn a_failed_turn_offers_its_words_back() {
    let mut thread = Thread::default();
    turn(&mut thread, "t1", "hi");
    let ended = json!({"ev": "turn_ended", "seq": 3, "turnId": "t1", "usage": null, "error": {"code": 1, "message": "The agent process ended"}, "promptText": "hi"});
    thread.event(&ended, 9, false);
    assert!(!thread.turn_active);
    let Kind::Error { title, retry_text, stopped, .. } = &thread.items.last().unwrap().kind else { panic!("no error row") };
    assert_eq!((title.as_str(), retry_text.as_deref(), *stopped), ("The agent stopped during this turn", Some("hi"), true));
}

#[test]
fn where_the_agent_is_in_a_browser_is_the_servers_last_word() {
    let mut thread = Thread::default();
    let at = |tab: &str| json!({"sessionId": "s", "projectId": "p", "tabId": tab, "on": "server", "since": 5});
    thread.event(&json!({"ev": "caught_up", "cursor": 1, "browser": at("T1")}), 9, false);
    assert_eq!(thread.browser.as_ref().map(|b| (b.tab_id.as_str(), b.on.as_str(), b.since)), Some(("T1", "server", 5)));
    // The older news of the same tab is not another beginning.
    thread.event(&json!({"ev": "browser_activity", "projectId": "p", "tabId": "T1"}), 20, false);
    assert_eq!(thread.browser.as_ref().map(|b| b.since), Some(5));
    thread.event(&json!({"ev": "browser_activity", "projectId": "p", "tabId": null}), 21, false);
    assert_eq!((thread.browser_asked, thread.browser.is_some()), (Some(21), true));
    thread.event(&json!({"ev": "caught_up", "cursor": 2}), 22, false);
    assert_eq!(thread.browser, None);
    // A server from before it was kept says only this.
    thread.event(&json!({"ev": "browser_activity", "projectId": "p", "tabId": "T3"}), 30, false);
    assert_eq!(thread.browser.as_ref().map(|b| (b.tab_id.as_str(), b.since)), Some(("T3", 30)));
}
