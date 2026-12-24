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
