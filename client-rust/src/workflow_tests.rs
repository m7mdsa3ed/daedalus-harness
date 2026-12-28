use super::*;
use crate::{prefs, thread::ThreadView, transcript};
use gpui_kit::{Bounds, Modifiers, Pixels, TestAppContext, VisualTestContext, px, size};
use serde_json::json;

fn say(d: &mut Thread, at: i64, session: Option<&str>, update: Value) {
    let mut event = json!({"ev": "update", "seq": 0, "at": at, "update": update});
    if let Some(session) = session {
        event["sessionId"] = json!(session);
    }
    d.event(&event, at, false);
}

fn spawn(n: usize, step: &str, more: Value) -> Value {
    let mut info = json!({"runId": "r", "sessionId": "t", "name": "Release", "step": step, "index": n, "total": 4});
    info.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    json!({"sessionUpdate": "subagent_spawned", "subagentSessionId": format!("s{n}"), "name": step, "task": "Do it", "capabilities": {}, "_meta": {"daedalus": {"workflow": info}}})
}

fn ended(n: usize, state: &str) -> Value {
    json!({"sessionUpdate": "subagent_state_update", "subagentSessionId": format!("s{n}"), "state": state})
}

fn call(id: &str, title: &str, status: &str) -> Value {
    json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": title, "kind": "execute", "status": status})
}

fn words(text: &str) -> Value {
    json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}})
}

fn outline() -> Value {
    json!({"plan": [{"name": "gather", "steps": ["read-code", "read-docs"]}, {"name": "Write it", "steps": ["draft", "check"]}], "titles": {"draft": "Write the draft"}})
}

/// A thread in which something goes on after its turn, or nothing does.
fn thread(background: bool) -> Thread {
    let mut d = Thread::default();
    d.background = background;
    d
}

/// One phase is done but for a step, and the other has not begun.
fn half() -> Thread {
    let mut d = thread(true);
    say(&mut d, 1_000, None, spawn(0, "read-code", outline()));
    say(&mut d, 1_000, None, spawn(1, "read-docs", outline()));
    say(&mut d, 2_000, Some("s0"), call("c1", "Look around", "completed"));
    say(&mut d, 5_000, Some("s0"), words("All of it  is\nread."));
    say(&mut d, 6_000, None, ended(0, "completed"));
    say(&mut d, 6_000, Some("s1"), call("c2", "Open the docs", "in_progress"));
    d
}

/// The same while the turn that started it is still open.
fn turning() -> Thread {
    let mut d = half();
    (d.turn_active, d.background) = (true, false);
    d
}

fn run(d: &Thread) -> Run {
    let kids = transcript::kids(d, &d.items);
    let rows = transcript::rows(d, &d.items, &Default::default());
    let steps = rows.iter().find_map(|r| if let Row::Flow(steps) = &r.row { Some(steps.clone()) } else { None }).expect("there is a run");
    read(d, &kids, &steps).expect("it can be read")
}

pub fn bare() -> Run {
    run(&half())
}

fn page(status: &str, steps: Value) -> Option<Rc<Value>> {
    Some(Rc::new(json!({"id": "r", "status": status, "steps": steps, "gates": []})))
}

fn stands_as(run: &Run) -> Vec<Standing> {
    run.steps().map(|s| s.standing).collect()
}

/// Every run in tests/workflows reads as the web client reads it (scripts/workflow-snapshot.mjs).
#[test]
fn a_run_reads_as_it_does_in_the_web_client() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/workflows");
    let mut seen = 0;
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if name.ends_with(".snapshot.json") || !name.ends_with(".json") {
            continue;
        }
        let open = |p: &std::path::Path| -> Value { serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap() };
        let (journal, expected) = (open(&path), open(&path.with_extension("snapshot.json")));
        let mut d = thread(journal["live"] == true);
        for event in journal["events"].as_array().unwrap() {
            let mut event = event.clone();
            event["ev"] = json!("update");
            d.event(&event, 0, false);
        }
        let page = &journal["page"];
        let kids = transcript::kids(&d, &d.items);
        let runs: Vec<Value> = transcript::rows(&d, &d.items, &Default::default())
            .iter()
            .filter_map(|r| if let Row::Flow(steps) = &r.row { Some(steps) } else { None })
            .map(|rows| {
                let run = read(&d, &kids, rows).unwrap();
                let phases: Vec<Value> = run
                    .phases
                    .iter()
                    .map(|phase| {
                        let steps: Vec<Value> = phase
                            .steps
                            .iter()
                            .map(|s| {
                                let state = match s.standing { Standing::Pending => "pending", Standing::Running => "running", Standing::Completed => "completed", Standing::Failed => "failed", Standing::Cancelled => "cancelled", _ => "disconnected" };
                                let said = said_of(list(page, "steps"), &s.session, &s.slug).map(|s| s["status"].clone());
                                json!({"key": s.key, "name": s.name, "state": state, "now": s.now, "result": s.result, "tokens": s.tokens, "said": said})
                            })
                            .collect();
                        json!({"name": phase.name, "steps": steps})
                    })
                    .collect();
                json!({"id": run.id, "name": run.name, "finished": finished(&d, rows), "phases": phases})
            })
            .collect();
        assert_eq!(Value::Array(runs), expected["runs"], "{name}");
        seen += 1;
    }
    assert!(seen >= 4, "only {seen} runs were found");
}

#[test]
fn what_was_planned_is_there_before_it_is_started() {
    let run = bare();
    assert_eq!(run.steps().map(|s| (s.name.as_str(), s.started)).collect::<Vec<_>>(), [("Read code", true), ("Read docs", true), ("Write the draft", false), ("Check", false)]);
    assert_eq!(run.phases.iter().enumerate().map(|(n, p)| p.label(n)).collect::<Vec<_>>(), ["Gather", "Write it"]);
    assert_eq!(run.badge(), ("Running", Mood::Live));
    assert_eq!(run.caption().as_deref(), Some("Gather \u{b7} Read docs \u{2014} Open the docs"));
    assert_eq!(run.facts()[0], "1/4 steps");
    let first = run.steps().next().unwrap();
    assert_eq!((first.took(), first.result.as_deref()), (Some(5_000), Some("All of it is read.")));
}

#[test]
fn the_runs_own_page_has_the_last_word() {
    let said = |status: &str, second: &str| page(status, json!([{"name": "read-code", "sessionId": "s0", "status": "completed"}, {"name": "read-docs", "sessionId": "s1", "status": second}, {"name": "draft", "sessionId": null, "status": "pending"}]));
    // Its end was said while this device was away.
    let over = bare().with(said("completed", "completed"));
    assert_eq!((stands_as(&over)[1], over.going, over.badge()), (Standing::Completed, false, ("Done", Mood::Good)));
    let failed = bare().with(said("failed", "failed"));
    assert_eq!((failed.badge(), failed.mood(), failed.caption().as_deref()), (("Failed", Mood::Bad), Mood::Bad, Some("Read docs failed")));
    // Let go with the turn that started it, and still at work.
    let mut d = half();
    say(&mut d, 7_000, None, ended(1, "disconnected"));
    d.background = false;
    let let_go = run(&d);
    assert!(!let_go.going);
    let held = let_go.with(said("running", "running"));
    assert_eq!((stands_as(&held)[1], held.going), (Standing::Running, true));
    // What it waited for is over with the run, and nothing goes on in one that is over.
    let cancelled = bare().with(said("cancelled", "sleeping"));
    assert_eq!((stands_as(&cancelled)[1], cancelled.badge()), (Standing::Disconnected, ("Cancelled", Mood::Quiet)));
    assert_eq!(bare().with(said("budget_exceeded", "cancelled")).badge(), ("Budget hit", Mood::Bad));
}

#[test]
fn a_run_says_what_it_waits_for() {
    let parked = |steps: Value, gates: Value| {
        let page = json!({"status": "running", "steps": steps, "gates": gates});
        bare().with(Some(Rc::new(page)))
    };
    let done = json!({"name": "read-docs", "sessionId": "s1", "status": "completed"});
    let asked = parked(json!([done, {"name": "draft", "status": "awaiting_approval"}]), json!([{"key": "g", "kind": "approval", "status": "waiting", "text": "Ship it?"}]));
    assert_eq!((asked.badge(), asked.mood()), (("Awaiting approval", Mood::Warn), Mood::Warn));
    assert_eq!(asked.caption().as_deref(), Some("Awaiting approval \u{2014} Ship it?"));
    assert_eq!(stands_as(&asked)[2], Standing::Approval);
    let asleep = parked(json!([done, {"name": "draft", "status": "sleeping"}]), json!([]));
    assert_eq!((asleep.badge(), asleep.caption().as_deref()), (("Sleeping", Mood::Wait), Some("Sleeping \u{2014} Write the draft")));
    // While something is done all the same, the line is about that.
    let both = parked(json!([{"name": "draft", "status": "retrying"}]), json!([]));
    assert_eq!((both.badge(), both.mood()), (("Running", Mood::Live), Mood::Warn));
    assert!(both.caption().unwrap().starts_with("Gather"));
    // Held, it says where it was and wants nothing.
    let mut d = half();
    say(&mut d, 7_000, None, json!({"sessionUpdate": "_daedalus/workflow_state", "runId": "r", "paused": true}));
    let held = run(&d);
    assert_eq!((held.badge(), held.mood(), held.caption().as_deref()), (("Paused", Mood::Warn), Mood::Quiet, Some("Gather \u{b7} Read docs")));
    assert!(held.held());
    assert!(!run(&d).with(page("cancelled", json!([]))).held(), "one that is over cannot be let go on");
}

#[test]
fn what_a_step_came_back_with_fits_a_line() {
    assert_eq!(summary("  Two\n\n lines "), Some("Two lines".into()));
    assert_eq!(summary("[1, 2]"), Some("2 results".into()));
    assert_eq!(summary("```json\n{\"findings\": [1], \"verdict\": \"fail\"}\n```"), Some("1 finding \u{b7} fail".into()));
    assert_eq!(summary("{\"message\": \" All\\nwell \"}"), Some("All well".into()));
    assert_eq!(summary("{\"a\": 1, \"b\": 2}"), Some("2 result fields".into()));
    assert_eq!(summary("{not json"), Some("{not json".into()));
    assert_eq!(summary(" "), None);
}

#[test]
fn only_a_slug_is_put_into_words() {
    assert_eq!(["audit-render", "step_2", "Audit it", "a--b", "", "v1.2"].map(readable), ["Audit render", "Step 2", "Audit it", "a--b", "", "v1.2"]);
}

/// The agents of a runtime's own workflow, as it tells them.
fn native(state: &str) -> Thread {
    let mut d = thread(state == "running");
    say(&mut d, 1_000, None, json!({"sessionUpdate": "tool_call", "toolCallId": "call", "title": "Workflow", "status": "completed", "rawOutput": "Workflow launched in background. Task ID: w1\nTranscript dir: /tmp/w1"}));
    say(&mut d, 1_100, None, words("Started."));
    say(&mut d, 1_200, None, json!({"sessionUpdate": "async_task_spawned", "asyncTaskId": "w1", "name": "Audit", "taskType": "workflow", "description": "audit"}));
    let agents = json!([
        {"type": "workflow_phase", "index": 1, "title": "Look"},
        {"type": "workflow_phase", "index": 2, "title": "Say"},
        {"type": "workflow_agent", "index": 1, "label": "find-bugs", "phaseIndex": 1, "state": "done", "startedAt": 1_000, "lastProgressAt": 4_000, "tokens": 1_200, "promptPreview": "Find them", "resultPreview": "Found two."},
        {"type": "workflow_agent", "index": 2, "label": "find-bugs", "phaseIndex": 1, "state": "progress", "startedAt": 1_000, "lastToolSummary": "Reading a file"},
        {"type": "workflow_agent", "index": 3, "label": "report", "phaseIndex": 9, "state": "error", "error": "No."}
    ]);
    say(&mut d, 1_300, None, json!({"sessionUpdate": "async_task_progress", "asyncTaskId": "w1", "workflowProgress": agents}));
    say(&mut d, 1_400, None, json!({"sessionUpdate": "async_task_state_update", "asyncTaskId": "w1", "state": state}));
    d
}

#[test]
fn a_run_of_the_runtimes_own_stands_where_it_was_started() {
    let d = native("running");
    let rows: Vec<Row> = transcript::rows(&d, &d.items, &Default::default()).into_iter().map(|r| r.row).collect();
    assert_eq!(rows, [Row::Flow(vec![2, 0]), Row::Item(1)]);
    let own = run(&d);
    assert_eq!(own.steps().map(|s| (s.name.as_str(), s.standing)).collect::<Vec<_>>(), [("find-bugs (1)", Standing::Completed), ("find-bugs (2)", Standing::Running), ("Report", Standing::Failed)]);
    assert_eq!(own.phases.iter().map(|p| p.steps.len()).collect::<Vec<_>>(), [2, 1]);
    assert_eq!((own.path(), own.held(), own.tokens()), (None, false, 1_200));
    let first = own.steps().next().unwrap();
    assert_eq!((first.took(), first.result.as_deref()), (Some(3_000), Some("Found two.")));
    // Stopped, nothing in it goes on, and it is not done either.
    let stopped = run(&native("stopped"));
    assert_eq!((stands_as(&stopped)[1], stopped.badge().0), (Standing::Cancelled, "Cancelled"));
}

#[test]
fn a_run_past_its_turn_is_told_from_one_of_this_turn() {
    let mut d = half();
    let rows = |d: &Thread| transcript::rows(d, &d.items, &Default::default());
    assert_eq!(past(&rows(&d), &d).len(), 1, "no turn is open");
    d.event(&json!({"ev": "turn_started", "seq": 1, "turnId": "t2", "text": "And now?", "at": 9_000}), 9_000, false);
    assert_eq!(past(&rows(&d), &d).len(), 1, "it is over this turn's first message");
    say(&mut d, 9_500, None, json!({"sessionUpdate": "subagent_spawned", "subagentSessionId": "x", "name": "a", "task": "a", "capabilities": {}, "_meta": {"daedalus": {"workflow": {"runId": "other", "name": "Other", "step": "a"}}}}));
    // One steered into it is the same turn still.
    d.event(&json!({"ev": "turn_started", "seq": 2, "turnId": "t2", "text": "Quick", "at": 9_900}), 9_900, false);
    let found = past(&rows(&d), &d);
    assert_eq!(found.iter().map(|steps| run_id(&d.items[steps[0]]).unwrap()).collect::<Vec<_>>(), ["r"]);
}

#[test]
fn what_is_said_after_a_run_is_set_off_from_it() {
    let mut d = half();
    say(&mut d, 7_000, None, words("Meanwhile."));
    let rows = |d: &Thread| transcript::rows(d, &d.items, &Default::default());
    let lines = |d: &Thread| { let rows = rows(d); (0..rows.len()).filter(|n| parted(&rows, *n, d)).collect::<Vec<_>>() };
    assert!(lines(&d).is_empty(), "it goes on");
    say(&mut d, 8_000, None, ended(1, "completed"));
    assert_eq!(lines(&d), [1]);
    // A step after it is only the next step.
    let mut d = half();
    say(&mut d, 8_000, None, ended(1, "failed"));
    say(&mut d, 9_000, None, call("next", "Go on", "completed"));
    assert!(lines(&d).is_empty());
}

fn begin(cx: &mut TestAppContext) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        prefs::pretend(Default::default(), cx);
        crate::theme::apply(None, cx);
        crate::store::init(cx);
    });
}

/// Frames until nothing moves any more.
fn settle(cx: &mut VisualTestContext) {
    for _ in 0..40 {
        cx.run_until_parked();
        std::thread::sleep(std::time::Duration::from_millis(16));
        cx.update(|window, _| window.refresh());
    }
    cx.run_until_parked();
}

fn drawn(cx: &mut VisualTestContext, name: &str) -> Option<Bounds<Pixels>> {
    cx.debug_bounds(name.to_string().leak())
}

/// A run has a card for every step in both designs and on a phone, and a press on one opens its row.
#[gpui_kit::test]
fn a_run_is_its_stages_and_a_press_opens_a_step(cx: &mut TestAppContext) {
    begin(cx);
    for (n, steps) in [prefs::Steps::Stage, prefs::Steps::Cards, prefs::Steps::Timeline].into_iter().enumerate() {
        cx.update(|cx| prefs::pretend(prefs::Prefs { steps, ..Default::default() }, cx));
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new(format!("board-{n}"), window, cx));
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                (live.data, live.loaded) = (turning(), true);
                cx.notify();
            })
        });
        for wide in [900., 390.] {
            cx.simulate_resize(size(px(wide), px(1_600.)));
            settle(cx);
            let card = drawn(cx, "card-flow-r").expect("the run is drawn");
            let tiles = ["subagent:s0", "subagent:s1", "plan:1:0", "plan:1:1"].map(|key| drawn(cx, &format!("step-{key}")).unwrap_or_else(|| panic!("{steps:?} at {wide} has no card for {key}")));
            assert!(tiles.iter().all(|t| t.left() >= card.left() && t.right() <= card.right() && t.bottom() <= card.bottom()), "{steps:?} at {wide}: {tiles:?} in {card:?}");
            // Those of a phase never lie over each other, and a phase is under the one before it.
            assert!((tiles[0].right() <= tiles[1].left() || tiles[0].bottom() <= tiles[1].top()) && tiles[2].top() > tiles[0].bottom() && tiles[2].top() > tiles[1].bottom(), "{steps:?} at {wide}: {tiles:?}");
        }
        let row = "work-subagent:s0";
        assert!(drawn(cx, row).is_none(), "nothing is picked yet");
        for shown in [true, false] {
            let tile = drawn(cx, "step-subagent:s0").unwrap();
            cx.simulate_click(tile.center(), Modifiers::default());
            settle(cx);
            assert_eq!(drawn(cx, row).is_some(), shown, "{steps:?}");
        }
        // One that nobody has started has nothing to open.
        let tile = drawn(cx, "step-plan:1:0").unwrap();
        cx.simulate_click(tile.center(), Modifiers::default());
        settle(cx);
        assert!(view.read_with(cx, |view, _| view.runs["r"].step.is_none()));
    }
}

/// What the run waited for is a card in its phase, and what there is besides opens under the stages.
#[gpui_kit::test]
fn the_foot_of_a_run_opens_what_it_kept(cx: &mut TestAppContext) {
    begin(cx);
    let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("t".into(), window, cx));
    let page = json!({"id": "r", "status": "running", "steps": [], "logs": ["one"], "gates": [{"key": "g", "kind": "timer", "status": "resolved", "text": "Cool down", "phase": "finish", "at": 7_000, "endedAt": 9_000}]});
    cx.update(|_, cx| crate::store::store(cx).update(cx, |s, cx| s.pretend("/api/sessions/t/workflows/r", page, cx)));
    view.update(cx, |view, cx| {
        view.live.update(cx, |live, cx| {
            (live.data, live.loaded) = (turning(), true);
            cx.notify();
        })
    });
    cx.simulate_resize(size(px(900.), px(1_600.)));
    settle(cx);
    let shut = drawn(cx, "card-flow-r").expect("the run is drawn");
    let waited = drawn(cx, "step-gate:g").expect("the timer has a card");
    assert!(waited.top() > drawn(cx, "step-plan:1:1").unwrap().bottom(), "its phase comes last");
    view.update(cx, |view, cx| {
        view.runs.get_mut("r").expect("it was drawn").open_logs();
        cx.notify();
    });
    settle(cx);
    assert!(drawn(cx, "card-flow-r").unwrap().size.height > shut.size.height);
    assert!(drawn(cx, "step-subagent:s0").is_some(), "the stages stay");
}

/// Past its turn the run is on the composer, folded, with what only the reader can answer under its line.
#[gpui_kit::test]
fn a_run_past_its_turn_is_on_the_composer(cx: &mut TestAppContext) {
    begin(cx);
    let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("t".into(), window, cx));
    let page = json!({"id": "r", "status": "running", "steps": [{"name": "draft", "status": "awaiting_approval"}], "gates": [{"key": "g", "kind": "approval", "status": "waiting", "text": "Ship it?", "options": ["Yes", "No"]}]});
    cx.update(|_, cx| crate::store::store(cx).update(cx, |s, cx| s.pretend("/api/sessions/t/workflows/r", page.clone(), cx)));
    view.update(cx, |view, cx| {
        view.live.update(cx, |live, cx| {
            (live.data, live.loaded) = (half(), true);
            cx.notify();
        })
    });
    for wide in [900., 390.] {
        cx.simulate_resize(size(px(wide), px(1_000.)));
        settle(cx);
        assert!(drawn(cx, "card-flow-r").is_none(), "it left its row");
        let away = drawn(cx, "away-r").expect("its row says where it went");
        let dock = drawn(cx, "dock-r").expect("it is on the composer");
        let head = drawn(cx, "dock-r-head").expect("the disclosure has its own focus target");
        assert!(away.bottom() < dock.top());
        assert!(head.left() >= dock.left() && head.right() <= dock.right(), "header fits at {wide}: {head:?} in {dock:?}");
        assert!(drawn(cx, "step-subagent:s0").is_none(), "it is a line until it is asked for");
        let piece = drawn(cx, "piece-subagent:s0").expect("its shape is on the line");
        assert!(piece.size.width > px(10.), "there is room for all of it: {piece:?}");
        cx.simulate_click(away.center(), Modifiers::default());
        settle(cx);
        let expanded = drawn(cx, "dock-r").unwrap();
        assert!(expanded.size.height > dock.size.height, "the disclosure opens its stages at {wide}");
        let head = drawn(cx, "dock-r-head").expect("the disclosure remains available");
        cx.simulate_click(head.center(), Modifiers::default());
        settle(cx);
        assert!(drawn(cx, "dock-r").unwrap().size.height < expanded.size.height, "the disclosure closes its stages at {wide}");
    }
    let away = drawn(cx, "away-r").expect("its row says where it went");
    cx.simulate_click(away.center(), Modifiers::default());
    settle(cx);
    let tile = drawn(cx, "step-subagent:s0").expect("its steps are in it");
    let open = drawn(cx, "dock-r").unwrap();
    assert!(tile.top() > open.top() && tile.bottom() < open.bottom());
    // The composer's list of runs leads to it here too.
    view.update(cx, |view, cx| {
        view.open.insert("dock-r".into(), false);
        view.jump("flow-r", cx);
        assert_eq!(view.open.get("dock-r"), Some(&true));
    });
    // It goes back to its row when it is over, and is led to there.
    let over = json!({"id": "r", "status": "completed", "steps": [], "gates": []});
    cx.update(|_, cx| crate::store::store(cx).update(cx, |s, cx| s.pretend("/api/sessions/t/workflows/r", over, cx)));
    settle(cx);
    assert!(drawn(cx, "card-flow-r").is_some() && drawn(cx, "dock-r").is_none());
    view.update(cx, |view, cx| {
        view.open.insert("flow-r".into(), false);
        view.jump("flow-r", cx);
        assert_eq!(view.open.get("flow-r"), Some(&true));
    });
}
