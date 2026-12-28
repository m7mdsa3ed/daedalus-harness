//! Performance tests: asked for by the server, played here on sample threads, and answered with one
//! report at the end. Only a device whose owner turned them on is asked (`Prefs::perf_tests`), and all
//! it can be asked for is one of the scripts below. Nothing of the sample is ever sent or kept.
//!
//! The page of a test stands where the dock does, so the sidebar and the palette are the real ones.
//! The screen's beat is followed as `frames` does it: every one of them is counted, whether or not the
//! app had something new to draw.

use crate::theme::px;
use crate::{
    composer,
    dock::Dock,
    groups,
    live::{LiveHandle, LiveThread, Phase},
    platform::{self, now_ms},
    prefs,
    store::{Tone, store},
    theme::colors,
    thread::ThreadView,
    thread_dock::ThreadDock,
    transcript::Row,
    ui::{self, Look, button, row},
};
use gpui_kit::*;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use web_time::Instant;

static RUNNING: AtomicBool = AtomicBool::new(false);

pub fn running() -> bool {
    RUNNING.load(Ordering::Relaxed)
}

const DEVICE: &str = "daedalus.device";
/// Time to settle, and to learn how often this screen asks for a frame.
const FIRST: f32 = 2.;
const BETWEEN: f32 = 0.8;
const SLOW: f32 = 700.;
const FAST: f32 = 7_000.;
const CHUNKS: f32 = 40.;
const LETTERS: f32 = 12.;

/// What this device says of itself on `/events`, or nothing when its owner did not ask for it.
pub fn introduction(cx: &App) -> Vec<(&'static str, String)> {
    // A window popped out of the page is the same device.
    if !prefs::get(cx).perf_tests || platform::popped() {
        return Vec::new();
    }
    let id = platform::storage_get(DEVICE).unwrap_or_else(|| {
        let id = platform::new_id();
        platform::storage_set(DEVICE, Some(&id));
        id
    });
    #[cfg(target_family = "wasm")]
    let name = "Web app".to_string();
    #[cfg(target_os = "android")]
    let name = "Android app".to_string();
    #[cfg(not(any(target_family = "wasm", target_os = "android")))]
    let name = {
        // A second copy with a folder of its own stands beside the installed one (`windows.sh --perf`).
        let copy = if std::env::var_os("DAEDALUS_CLIENT_DIR").is_some() { "test build" } else { "app" };
        format!("Desktop {copy} ({})", std::env::consts::OS)
    };
    let build = if cfg!(debug_assertions) { "debug" } else { "release" };
    vec![("perf", "1".into()), ("device", id), ("name", name), ("build", build.into()), ("version", env!("CARGO_PKG_VERSION").into())]
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Test {
    Scroll,
    Stream,
    Panels,
    Switch,
    Type,
    Split,
}

/// How many threads stand side by side, and how long each has gone on.
const PANES: usize = 3;
const LONG: usize = 60;

impl Test {
    const ALL: [Self; 6] = [Self::Scroll, Self::Stream, Self::Panels, Self::Switch, Self::Type, Self::Split];

    fn name(self) -> &'static str {
        match self {
            Self::Scroll => "scroll",
            Self::Stream => "stream",
            Self::Panels => "panels",
            Self::Switch => "switch",
            Self::Type => "type",
            Self::Split => "split",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Scroll => "Scrolling",
            Self::Stream => "Streaming an answer",
            Self::Panels => "Opening panels",
            Self::Switch => "Switching threads",
            Self::Type => "Typing",
            Self::Split => "Threads side by side",
        }
    }

    /// Its parts, each measured by itself, and how many seconds each takes.
    fn script(self) -> &'static [(&'static str, f32)] {
        match self {
            Self::Scroll => &[("open", 1.), ("slow up", 3.), ("fast up", 3.), ("fast down", 3.), ("to the end", 1.)],
            Self::Stream => &[("answer", 8.)],
            Self::Panels => &[("sidebar", 4.), ("palette", 4.)],
            Self::Switch => &[("threads", 4.)],
            Self::Type => &[("message", 5.)],
            // Turns that run with only their clocks moving, words into one and into all, one pane scrolled while
            // the others write, the sidebar opened and closed, and news of the app.
            Self::Split => &[("at work", 6.), ("one writing", 6.), ("all writing", 6.), ("scroll beside", 4.), ("fling beside", 4.), ("sidebar", 4.), ("app news", 5.)],
        }
    }
}

/// From one of the screen's beats to the next, and what was drawn between them.
#[derive(Clone, Copy, Debug, Default)]
struct Sample {
    interval: f32,
    draw: f32,
    present: f32,
    drawn: bool,
}

struct Part {
    test: Test,
    name: &'static str,
    seconds: f32,
    samples: Vec<Sample>,
}

/// To two places, which is finer than any clock here.
fn round(v: f32) -> f64 {
    (v as f64 * 100.).round() / 100.
}

fn at(sorted: &[f32], part: f32) -> f32 {
    sorted.get(((sorted.len() as f32 * part).ceil() as usize).saturating_sub(1)).copied().unwrap_or(0.)
}

fn sorted(times: impl Iterator<Item = f32>) -> Vec<f32> {
    let mut times: Vec<f32> = times.collect();
    times.sort_by(f32::total_cmp);
    times
}

fn spread(times: impl Iterator<Item = f32>) -> Value {
    let t = sorted(times);
    json!({"p50": round(at(&t, 0.5)), "p95": round(at(&t, 0.95)), "p99": round(at(&t, 0.99)), "max": round(at(&t, 1.))})
}

/// The screen's own period. A screen may slow down while nothing moves, and a busy app may never keep
/// up with it, so it is the shorter of what it did at rest and at work.
fn period(quiet: &[f32], parts: &[Part]) -> f32 {
    let rest = at(&sorted(quiet.iter().copied()), 0.5);
    let work = at(&sorted(parts.iter().flat_map(|p| p.samples.iter().map(|s| s.interval))), 0.5);
    [rest, work].into_iter().filter(|p| *p > 0.).fold(f32::MAX, f32::min)
}

fn missed(samples: &[Sample], period: f32) -> usize {
    samples.iter().map(|s| ((s.interval / period).round() as usize).saturating_sub(1)).sum()
}

fn told(part: &Part, period: f32) -> Value {
    let lost = missed(&part.samples, period);
    let frames = part.samples.len() + lost;
    let drawn = || part.samples.iter().filter(|s| s.drawn);
    let mut clock = 0.;
    let mut worst: Vec<(f32, Sample)> = part.samples.iter().map(|s| { let from = clock; clock += s.interval; (from, *s) }).collect();
    worst.sort_by(|a, b| b.1.interval.total_cmp(&a.1.interval));
    json!({
        "name": part.name,
        "seconds": round(part.seconds),
        "frames": frames,
        "missed": lost,
        "missedPct": round(if frames == 0 { 0. } else { lost as f32 * 100. / frames as f32 }),
        "drawn": drawn().count(),
        "interval": spread(part.samples.iter().map(|s| s.interval)),
        "draw": spread(drawn().map(|s| s.draw)),
        "present": spread(drawn().map(|s| s.present)),
        "worst": worst.iter().take(5).map(|(from, s)| json!({"atMs": round(*from), "interval": round(s.interval), "draw": round(s.draw), "present": round(s.present)})).collect::<Vec<_>>(),
    })
}

fn summary(parts: &[Part], period: f32) -> Vec<Value> {
    let mut out: Vec<(Test, Vec<Value>)> = Vec::new();
    for part in parts {
        match out.last_mut().filter(|(test, _)| *test == part.test) {
            Some((_, phases)) => phases.push(told(part, period)),
            None => out.push((part.test, vec![told(part, period)])),
        }
    }
    out.into_iter().map(|(test, phases)| json!({"test": test.name(), "phases": phases})).collect()
}

const ANSWER: &str = "The reconnect was booked twice, once by the watchdog and once by the close handler, so a phone that came back from sleep opened two sockets. **Only the first one is kept now**, and the second returns early.\n\n- `attach` closes what it replaces before it opens anything\n- the ladder starts again only after `caught_up`\n- a close with a code that ends the thread is said once\n\n```rust\nfn dropped(&mut self, code: Option<u16>) {\n    if self.ladder.is_some() {\n        return;\n    }\n    self.schedule(code);\n}\n```\n\n| Case | Before | After |\n| --- | --- | --- |\n| Sleep and wake | 2 sockets | 1 socket |\n| Server restart | 2 sockets | 1 socket |\n\nNothing else about the order changed, and a thread that is only read still opens no socket at all.\n\n";
const TYPED: &str = "Please look at why the list jumps when a long answer ends and the next one starts right away. ";

/// A conversation of this many turns, with the steps and the prose one usually has.
fn events(turns: usize, now: i64) -> Vec<Value> {
    let mut out = Vec::new();
    for n in 0..turns {
        let (turn, at) = (format!("turn-{n}"), now - (turns - n) as i64 * 60_000);
        let update = |update: Value| json!({"ev": "update", "at": at, "update": update});
        let tool = |id: &str, kind: &str, title: String, input: Value, content: Value| {
            update(json!({"sessionUpdate": "tool_call", "toolCallId": format!("{turn}-{id}"), "title": title, "kind": kind, "status": "completed", "rawInput": input, "content": content}))
        };
        let words = |text: String| json!([{"type": "content", "content": {"type": "text", "text": text}}]);
        out.push(json!({"ev": "turn_started", "turnId": turn, "text": format!("Step {n}: the socket opens twice after the phone wakes. Find out why, and fix it."), "at": at}));
        out.push(tool("read", "read", format!("Read src/live_{n}.rs"), json!({"path": format!("src/live_{n}.rs")}), words("fn attach() {}\n".repeat(12))));
        out.push(tool("run", "execute", "cargo test live".into(), json!({"command": "cargo test live"}), words("test live::attach ... ok\n".repeat(8))));
        out.push(tool("edit", "edit", format!("Edit src/live_{n}.rs"), json!({"path": format!("src/live_{n}.rs")}), json!([{"type": "diff", "path": format!("src/live_{n}.rs"), "oldText": "self.schedule(code);\n", "newText": "if self.ladder.is_none() {\n    self.schedule(code);\n}\n"}])));
        out.push(update(json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": ANSWER}})));
        out.push(json!({"ev": "turn_ended", "turnId": turn, "usage": null, "at": at + 30_000}));
    }
    out
}

/// A file's worth of code, which a long answer now and then holds.
const CODE: &str = "fn attach(&mut self, code: Option<u16>) -> Result<(), Error> {\n    let Some(socket) = self.socket.take() else {\n        return Ok(());\n    };\n    for frame in self.queue.drain(..).filter(|frame| frame.seq > self.cursor) {\n        socket.send(frame.encode()?)?;\n    }\n    self.socket = Some(socket);\n    Ok(())\n}\n";

/// The same conversation as it gets in real use: every answer ends in a long block of code.
fn heavy(events: Vec<Value>) -> Vec<Value> {
    let code = json!({"ev": "update", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": format!("```rust\n{}```\n", CODE.repeat(4))}}});
    events.into_iter().flat_map(|event| if event["ev"] == "turn_ended" { vec![code.clone(), event] } else { vec![event] }).collect()
}

/// Every step of a page and every group of them, open.
fn open_all(page: &Entity<ThreadView>, cx: &mut Context<Lab>) {
    fn within(group: &groups::Group, ids: &mut Vec<String>) {
        ids.push(group.id.clone());
        for part in &group.parts {
            if let groups::Part::Group(inner) = part {
                within(inner, ids);
            }
        }
    }
    page.update(cx, |page, cx| {
        let mut ids: Vec<String> = page.live.read(cx).data.items.iter().map(|item| item.id.clone()).collect();
        for key in &page.rows {
            if let Row::Group(group) = &key.row {
                within(group, &mut ids);
            }
        }
        page.open.extend(ids.into_iter().map(|id| (id, true)));
        page.list.remeasure();
        cx.notify();
    });
}

pub enum LabEvent {
    Started,
    /// Put the sidebar the other way than it was, or back.
    Sidebar { turned: bool },
    Palette(bool),
    Ended,
}

struct Run {
    id: String,
    tests: Vec<Test>,
    test: usize,
    /// None while the test's page is made ready.
    step: Option<usize>,
    since: Instant,
    beat: Option<Instant>,
    quiet: Vec<f32>,
    samples: Vec<Sample>,
    parts: Vec<Part>,
    lives: Vec<LiveHandle>,
    pages: Vec<Entity<ThreadView>>,
    front: usize,
    /// The dock of the test that stands threads side by side.
    dock: Option<Entity<Dock>>,
    /// How often the sidebar was turned in this step.
    turned: usize,
    /// How many pieces of this step were played.
    played: usize,
    _watchdog: Task<()>,
}

/// Words that came into a sample thread.
fn write(live: &LiveHandle, text: &str, cx: &mut Context<Lab>) {
    live.update(cx, |live, cx| {
        let now = now_ms();
        live.data.event(&json!({"ev": "update", "at": now, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}}), now, false);
        cx.notify();
    });
}

#[derive(Default)]
pub struct Lab {
    run: Option<Run>,
}

impl EventEmitter<LabEvent> for Lab {}

impl Lab {
    pub fn start(&mut self, id: String, tests: &[String], window: &mut Window, cx: &mut Context<Self>) {
        if self.run.is_some() {
            return;
        }
        let tests: Vec<Test> = tests.iter().filter_map(|name| Test::ALL.into_iter().find(|t| t.name() == name)).collect();
        let seconds: f32 = tests.iter().flat_map(|t| t.script()).map(|(_, s)| s).sum();
        // A page nobody sees is given no frames at all, and then nothing here moves.
        let wait = (seconds * 2_000.) as u64 + 20_000;
        let watchdog = cx.spawn_in(window, async move |this, cx| {
            platform::sleep(wait, cx).await;
            let _ = this.update_in(cx, |this, window, cx| this.end("failed", Some("The screen stopped asking for frames. The app may be in the background."), window, cx));
        });
        RUNNING.store(true, Ordering::Relaxed);
        self.run = Some(Run { id, tests, test: 0, step: None, since: Instant::now(), beat: None, quiet: Vec::new(), samples: Vec::new(), parts: Vec::new(), lives: Vec::new(), pages: Vec::new(), front: 0, dock: None, turned: 0, played: 0, _watchdog: watchdog });
        cx.emit(LabEvent::Started);
        self.prepare(window, cx);
        cx.on_next_frame(window, Self::beat);
        cx.notify();
    }

    fn sample(n: usize, turns: usize, long: bool, cx: &mut Context<Self>) -> LiveHandle {
        let shared = store(cx).downgrade();
        cx.new(|_| {
            let mut live = LiveThread::alone(format!("performance-test-{n}"), shared);
            let now = now_ms();
            let events = events(turns, now);
            let events = if long { heavy(events) } else { events };
            live.data.event(&json!({"ev": "replay", "events": events}), now, true);
            live.loaded = true;
            live.phase = Phase::Read;
            live
        })
    }

    fn page(live: &LiveHandle, window: &mut Window, cx: &mut Context<Self>) -> Entity<ThreadView> {
        let (id, live) = (live.read(cx).id.clone(), live.clone());
        cx.new(|cx| ThreadView::over(id, live, window, cx))
    }

    /// The threads of the test that is next. Opening the long one is part of its test.
    fn prepare(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(test) = self.run.as_ref().and_then(|r| r.tests.get(r.test).copied()) else { return };
        let turns: &[usize] = match test {
            Test::Scroll => &[80],
            Test::Stream => &[4],
            Test::Switch => &[20, 20],
            Test::Panels | Test::Type => &[20],
            Test::Split => &[LONG; PANES],
        };
        let lives: Vec<LiveHandle> = turns.iter().enumerate().map(|(n, turns)| Self::sample(n, *turns, test == Test::Split, cx)).collect();
        let pages: Vec<_> = if test == Test::Scroll { Vec::new() } else { lives.iter().map(|live| Self::page(live, window, cx)).collect() };
        let dock = (test == Test::Split).then(|| {
            let docked = pages.iter().map(|page| {
                open_all(page, cx);
                let (id, page) = (page.read(cx).id.clone(), page.clone());
                let panels = cx.new(|cx| ThreadDock::over(id.clone(), page, window, cx));
                (id, AnyView::from(panels))
            });
            let docked: Vec<_> = docked.collect();
            cx.new(|cx| Dock::staged(docked, window, cx))
        });
        // A page takes the caret as it opens. Only the typing is about one.
        if test != Test::Type {
            window.blur(cx);
        }
        if let Some(run) = &mut self.run {
            (run.lives, run.pages, run.dock, run.front) = (lives, pages, dock, 0);
        }
        cx.notify();
    }

    fn beat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(run) = &mut self.run else { return };
        let now = Instant::now();
        let ms = |d: Duration| d.as_secs_f32() * 1000.;
        let frames = window.take_frames();
        let interval = run.beat.replace(now).map(|last| ms(now - last));
        if let Some(interval) = interval {
            match run.step {
                Some(_) => run.samples.push(Sample { interval, draw: frames.iter().map(|f| ms(f.0)).sum(), present: frames.iter().map(|f| ms(f.1)).sum(), drawn: !frames.is_empty() }),
                None => run.quiet.push(interval),
            }
        }
        // After a frame that took long, the movement goes on from where it was instead of leaping.
        self.play((interval.unwrap_or(0.) / 1000.).min(0.1), window, cx);
        if self.run.is_some() {
            cx.on_next_frame(window, Self::beat);
        }
    }

    fn play(&mut self, passed: f32, window: &mut Window, cx: &mut Context<Self>) {
        let Some(run) = &mut self.run else { return };
        let t = run.since.elapsed().as_secs_f32();
        let Some(test) = run.tests.get(run.test).copied() else { return self.end("done", None, window, cx) };
        let step = match run.step {
            None if t < if run.test == 0 { FIRST } else { BETWEEN } => return,
            None => {
                // Not sooner: the count over the page has only now let go of it.
                window.watch_frames(true);
                0
            }
            Some(step) if t < test.script()[step].1 => return self.act(test, step, t, passed, window, cx),
            Some(step) => {
                let samples = std::mem::take(&mut run.samples);
                run.parts.push(Part { test, name: test.script()[step].0, seconds: t, samples });
                step + 1
            }
        };
        (run.since, run.played, run.turned) = (Instant::now(), 0, 0);
        if step < test.script().len() {
            run.step = Some(step);
            return self.begin(test, step, window, cx);
        }
        (run.step, run.test) = (None, run.test + 1);
        self.tidy();
        self.prepare(window, cx);
    }

    fn begin(&mut self, test: Test, step: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(run) = &mut self.run else { return };
        match (test, step) {
            (Test::Scroll, 0) => {
                run.pages = run.lives.iter().map(|live| Self::page(live, window, cx)).collect();
                window.blur(cx);
                cx.notify();
            }
            (Test::Scroll, 4) => {
                if let Some(page) = run.pages.first() {
                    page.update(cx, |page, cx| page.to_end(cx));
                }
            }
            (Test::Scroll, _) => {
                if let Some(page) = run.pages.first() {
                    page.read(cx).list.set_follow_mode(FollowMode::Normal);
                }
            }
            (Test::Stream, _) => {
                if let Some(live) = run.lives.first() {
                    live.update(cx, |live, cx| {
                        live.phase = Phase::Live;
                        let now = now_ms();
                        live.data.event(&json!({"ev": "turn_started", "turnId": "streamed", "text": "And what does that change on a phone?", "at": now}), now, false);
                        cx.notify();
                    });
                }
            }
            (Test::Split, 3) => {
                if let Some(page) = run.pages.first() {
                    page.read(cx).list.set_follow_mode(FollowMode::Normal);
                }
            }
            (Test::Split, 0) => {
                for live in &run.lives {
                    live.update(cx, |live, cx| {
                        live.phase = Phase::Live;
                        let now = now_ms();
                        live.data.event(&json!({"ev": "turn_started", "turnId": "beside", "text": "And what does that change beside other threads?", "at": now}), now, false);
                        live.data.event(&json!({"ev": "update", "at": now, "update": {"sessionUpdate": "tool_call", "toolCallId": "beside-run", "title": "cargo test", "kind": "execute", "status": "in_progress", "rawInput": {"command": "cargo test"}}}), now, false);
                        cx.notify();
                    });
                }
            }
            _ => {}
        }
    }

    /// One frame of a step: `t` seconds into it, `passed` of them since the last.
    fn act(&mut self, test: Test, step: usize, t: f32, passed: f32, window: &mut Window, cx: &mut Context<Self>) {
        let Some(run) = &mut self.run else { return };
        // How many times something that happens this often has happened, and which are new.
        let due = |every: f32| (t / every) as usize;
        match test {
            Test::Scroll => {
                let speed = match step { 1 => -SLOW, 2 => -FAST, 3 => FAST, _ => return };
                if let Some(page) = run.pages.first() {
                    page.update(cx, |page, cx| {
                        page.list.scroll_by(gpui_kit::px(speed * passed));
                        cx.notify();
                    });
                }
            }
            Test::Stream => {
                let due = due(1. / CHUNKS);
                let Some(live) = run.lives.first().filter(|_| due > run.played) else { return };
                let text: String = ANSWER.chars().cycle().skip(run.played * 12 % ANSWER.chars().count()).take((due - run.played) * 12).collect();
                run.played = due;
                write(live, &text, cx);
            }
            Test::Panels => {
                let due = due(0.6);
                if due > run.played {
                    run.played = due;
                    let on = due % 2 == 1;
                    cx.emit(if step == 0 { LabEvent::Sidebar { turned: on } } else { LabEvent::Palette(on) });
                }
            }
            Test::Switch => {
                let due = due(0.5);
                if due > run.played {
                    run.played = due;
                    run.front = due % run.pages.len().max(1);
                    cx.notify();
                }
            }
            Test::Type => {
                let due = due(1. / LETTERS);
                let Some(page) = run.pages.first().cloned().filter(|_| due > run.played) else { return };
                let text: String = TYPED.chars().cycle().skip(run.played % TYPED.len()).take(due - run.played).collect();
                run.played = due;
                let input = page.read(cx).composer.read(cx).input.clone();
                input.update(cx, |input, cx| input.replace(text, window, cx));
            }
            Test::Split => {
                // Who writes: one thread, all of them, or those beside the one that is scrolled.
                let writers = match step { 1 => 0..1, 2 | 5 => 0..PANES, 3 | 4 => 1..PANES, _ => 0..0 };
                let chunks = due(1. / CHUNKS);
                if !writers.is_empty() && chunks > run.played {
                    let text: String = ANSWER.chars().cycle().skip(run.played * 12 % ANSWER.chars().count()).take((chunks - run.played) * 12).collect();
                    run.played = chunks;
                    for live in &run.lives[writers] {
                        write(live, &text, cx);
                    }
                }
                let speed = match step { 3 => -SLOW, 4 if t < 2. => -FAST, 4 => FAST, _ => 0. };
                if let Some(page) = run.pages.first().filter(|_| speed != 0.) {
                    page.update(cx, |page, cx| {
                        page.list.scroll_by(gpui_kit::px(speed * passed));
                        cx.notify();
                    });
                }
                let turns = due(0.6);
                if step == 5 && turns > run.turned {
                    run.turned = turns;
                    cx.emit(LabEvent::Sidebar { turned: turns % 2 == 1 });
                }
                // What a thread elsewhere that starts or ends a turn sets off: the app says it has changed.
                let news = due(0.25);
                if step == 6 && news > run.played {
                    run.played = news;
                    store(cx).update(cx, |_, cx| cx.notify());
                }
            }
        }
    }

    /// What was typed was kept as a draft is, and nobody will come back to it.
    fn tidy(&self) {
        for n in 0..PANES {
            composer::drop_draft(&format!("performance-test-{n}"));
        }
    }

    fn end(&mut self, status: &'static str, error: Option<&'static str>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(run) = self.run.take() else { return };
        window.watch_frames(false);
        window.blur(cx);
        RUNNING.store(false, Ordering::Relaxed);
        self.tidy();
        let period = period(&run.quiet, &run.parts);
        let p = prefs::get(cx);
        let view = window.viewport_size();
        #[cfg_attr(not(target_os = "android"), allow(unused_mut))]
        let mut settings = json!({
            "width": round(view.width.into()), "height": round(view.height.into()), "scale": round(window.scale_factor()),
            "touch": platform::coarse(), "blur": p.blur, "calmMotion": p.calm_motion, "textSize": p.text_size,
            // Many a tool that is no screen reader asks for this, and what is out of sight is drawn too then.
            "screenReader": window.is_a11y_active(),
        });
        #[cfg(target_os = "android")]
        if let Some((app, screen)) = crate::web::phone() {
            settings["phoneAppHz"] = json!(round(app));
            settings["phoneScreenHz"] = json!(round(screen));
        }
        let mut report = json!({"status": status, "settings": settings, "tests": summary(&run.parts, period)});
        if let Some(error) = error {
            report["error"] = json!(error);
        }
        if period < f32::MAX {
            report["screenHz"] = json!(round(1000. / period));
        }
        let call = store(cx).update(cx, |s, cx| s.call("POST", &format!("/api/perf/runs/{}/report", run.id), Some(report), cx));
        cx.spawn(async move |_, cx| {
            let sent = call.await;
            cx.update(|cx| {
                store(cx).update(cx, |s, cx| match sent {
                    Ok(_) if status == "done" => s.toast(Tone::Success, "Performance test finished", "The report was sent.", cx),
                    Ok(_) => s.toast(Tone::Info, "Performance test stopped", error.unwrap_or_default(), cx),
                    Err(error) => s.failed("Couldn't send the performance report", &error, cx),
                })
            });
        })
        .detach();
        cx.emit(LabEvent::Ended);
        cx.notify();
    }
}

impl Render for Lab {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let base = div().relative().size_full().bg(c.background);
        let Some(run) = &self.run else { return base };
        let label = run.tests.get(run.test).map_or("Finishing", |t| t.label());
        let page = match &run.dock {
            Some(dock) => Some(dock.clone().into_any_element()),
            None => run.pages.get(run.front).map(|page| page.clone().into_any_element()),
        };
        base.children(page)
            // The sample is there to be looked at: what is pressed on it goes nowhere.
            .child(div().absolute().inset_0().occlude())
            .child(
                row().absolute().top(px(10.)).left_0().w_full().justify_center().child(
                    row()
                        .h(px(36.))
                        .pl(px(14.))
                        .pr(px(6.))
                        .gap(px(10.))
                        .rounded_full()
                        .border_1()
                        .border_color(c.border)
                        .bg(c.popover)
                        .shadow(ui::shadow_float(&c))
                        .text_size(px(13.))
                        .child(format!("Performance test: {label}"))
                        .child(button("perf-stop", "Stop").look(Look::Outline).dim(ui::Dim::Xs).on_click(cx.listener(|this, _, window, cx| this.end("stopped", None, window, cx)))),
                ),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn part(intervals: &[f32]) -> Part {
        Part { test: Test::Scroll, name: "fast up", seconds: 1., samples: intervals.iter().map(|i| Sample { interval: *i, draw: i / 2., present: 1., drawn: *i > 9. }).collect() }
    }

    #[test]
    fn a_long_frame_is_as_many_misses_as_it_covers() {
        let part = part(&[8.3, 8.4, 25., 8.2, 16.6]);
        assert_eq!(missed(&part.samples, 8.33), 3);
        let said = told(&part, 8.33);
        assert_eq!((&said["frames"], &said["missed"], &said["drawn"]), (&json!(8), &json!(3), &json!(2)));
        assert_eq!((&said["interval"]["max"], &said["draw"]["max"]), (&json!(25.), &json!(12.5)));
        assert_eq!(said["worst"][0], json!({"atMs": 16.7, "interval": 25., "draw": 12.5, "present": 1.}));
        // Early after late is a frame's jitter and no miss.
        assert_eq!(missed(&self::part(&[11., 5.6, 8.3]).samples, 8.33), 0);
    }

    #[test]
    fn the_screens_period_is_what_it_did_at_its_fastest() {
        // A phone that rests at 60 and scrolls at 120, and an app that never keeps up with 120.
        assert_eq!(period(&[16.6; 9], &[part(&[8.3; 9])]), 8.3);
        assert_eq!(period(&[8.3; 9], &[part(&[16.6; 9])]), 8.3);
        assert_eq!(period(&[], &[]), f32::MAX);
        assert_eq!(told(&part(&[]), f32::MAX)["missedPct"], json!(0.));
    }

    #[test]
    fn parts_of_one_test_are_told_together() {
        let said = summary(&[part(&[8.]), part(&[8.]), Part { test: Test::Type, ..part(&[8.]) }], 8.);
        assert_eq!(said.iter().map(|t| (t["test"].as_str().unwrap(), t["phases"].as_array().unwrap().len())).collect::<Vec<_>>(), [("scroll", 2), ("type", 1)]);
    }

    /// The server names the tests, so read its list rather than trust a comment.
    #[test]
    fn the_tests_are_the_ones_the_server_names() {
        let source = include_str!("../../server/src/perf-tests.ts");
        let line = source.lines().find(|l| l.starts_with("export const PERF_TESTS = ")).unwrap();
        let named: Vec<&str> = line.split('"').skip(1).step_by(2).collect();
        assert_eq!(named, Test::ALL.map(Test::name));
    }

    #[test]
    fn the_sample_is_a_finished_conversation() {
        let mut thread = crate::fold::Thread::default();
        thread.event(&json!({"ev": "replay", "events": events(3, 1_000_000)}), 1_000_000, true);
        assert_eq!(thread.items.len(), 3 * 5);
        assert!(!thread.turn_active && ANSWER.is_ascii() && TYPED.is_ascii());
    }
}
