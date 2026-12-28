//! A workflow run as one card: on the page where it was started, and on the composer while it works on past
//! that turn. Folded it is a line with a piece for each step, and opened it is its stages (`stages`).
//! A port of `RunRow` in client/src/components/workflow-run.tsx.

use super::{Mood, Run, Standing, Step, Told};
use crate::{
    fold::{Item, Kind},
    i, motion,
    panes::{handed, part},
    prefs,
    steps::{self, GAP, LINE, MARK, PAD, State, TITLE},
    store::store,
    theme::{Colors, colors, px},
    thread::ThreadView,
    ui::{self, Dim, Glyph, col, icon, key, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::{Value, json};
use std::{cell::Cell, collections::HashMap, rc::Rc};

/// How a run is looked at, and what of it is kept from one draw to the next.
#[derive(Default)]
pub struct Lens {
    /// What is open at the foot of the card.
    side: Option<Side>,
    /// The step that is open in its stage.
    pub(super) step: Option<String>,
    /// It is drawn on the composer, and its row only says so.
    pub(super) docked: bool,
    /// What the server was told and has not answered yet.
    pub(super) sending: Option<String>,
    /// The run as the thread had it, and by what that is known to be so still.
    read: Option<(u64, Run)>,
    /// What the thread knew of it when its own page was last asked for.
    said: Option<(bool, bool, usize)>,
    /// How wide the room in the card was when it was last drawn.
    wide: Rc<Cell<f32>>,
    /// When each thing in it was first seen, which is when it began to come in.
    pub(super) seen: HashMap<String, i64>,
}

/// What a run has besides its steps, which the foot of its card opens.
#[derive(Clone, Copy, PartialEq)]
enum Side {
    Gates,
    State,
    Logs,
}

/// Which run the server is told something about, and where.
#[derive(Clone)]
pub(super) struct Reach {
    id: String,
    path: String,
}

#[cfg(test)]
impl Lens {
    pub(super) fn open_logs(&mut self) {
        self.side = Some(Side::Logs);
    }
}

impl Run {
    pub(super) fn reach(&self) -> Option<Reach> {
        self.path().map(|path| Reach { id: self.id.clone(), path })
    }
}

fn dock(run: &str) -> String {
    format!("dock-{run}")
}

/// A word in its colour, with a mark before it.
pub(super) fn tag(says: &'static str, tone: Hsla, ground: Hsla, lead: Option<AnyElement>) -> Div {
    row().flex_shrink_0().h(px(20.)).px(px(8.)).gap(px(6.)).rounded_full().bg(ground).text_color(tone).text_size(px(12.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).children(lead).child(says)
}

fn badge(run: &Run, c: &Colors) -> Div {
    let (says, mood) = run.badge();
    let tone = if mood == Mood::Good { c.muted_fg } else { mood.ink(c) };
    let beat = (run.going && !run.paused).then(|| ui::beat(SharedString::from(format!("{}-beat", run.id)), 6., tone).into_any_element());
    tag(says, tone, if matches!(mood, Mood::Quiet | Mood::Good) { c.lift } else { tone.opacity(0.1) }, beat)
}

/// The colour of a piece: what is done is grey, and what has not begun only a trace.
fn piece(step: &Step, c: &Colors) -> Hsla {
    if step.standing == Standing::Completed { c.muted_fg.opacity(0.7) } else { step.standing.fill(c) }
}

/// The shape of a run: a piece for each step, with more room where a phase begins. They get narrower before
/// the line gives up.
fn pieces(run: &Run, c: &Colors) -> Div {
    let mut all: Vec<Div> = Vec::new();
    for phase in &run.phases {
        for (n, step) in phase.steps.iter().enumerate() {
            let light = step.standing.works().then(|| super::stages::light(c.background.opacity(0.5), 1_800, 0.8));
            let bar = div().relative().w_full().h(px(4.)).rounded_full().bg(piece(step, c)).overflow_hidden().children(light);
            let apart = n == 0 && !all.is_empty();
            all.push(div().debug_selector(|| format!("piece-{}", step.key)).w(px(13.)).flex_shrink_1().min_w(px(3.)).when(apart, |d| d.ml(px(4.))).child(bar));
        }
    }
    row().min_w_0().flex_shrink_1().h(px(LINE)).gap(px(2.)).children(all)
}

/// The steps of a run over the whole width of its dock. Each fills as it starts, and has a light on it while it
/// is at work.
fn track(run: &Run, c: &Colors, window: &mut Window, cx: &mut App) -> Div {
    let mut all: Vec<Div> = Vec::new();
    for phase in &run.phases {
        for (n, step) in phase.steps.iter().enumerate() {
            let begun = step.standing != Standing::Pending;
            let part = motion::follow(SharedString::from(format!("{}-fill-{}-{}", run.id, step.slug, step.name)), if begun { 1. } else { 0. }, motion::Feel(0.6, 1.), window, cx).clamp(0., 1.);
            let light = step.standing.works().then(|| super::stages::light(c.background.opacity(0.6), 1_500, 0.7));
            let filled = div().relative().h_full().w(relative(part)).rounded_full().overflow_hidden().bg(piece(step, c)).children(light);
            let apart = n == 0 && !all.is_empty();
            all.push(div().debug_selector(|| format!("piece-{}", step.key)).flex_1().min_w(px(3.)).h(px(2.)).rounded_full().bg(c.foreground.opacity(0.1)).when(apart, |d| d.ml(px(5.))).child(filled));
        }
    }
    row().w_full().min_w_0().gap(px(3.)).children(all)
}

/// How long something took. While it goes on its clock counts in whole seconds: milliseconds are only a blur.
pub(super) fn timed(ms: i64, going: bool) -> String {
    if going { crate::composer::activity::clock(ms) } else { ui::elapsed(ms) }
}

/// What a runtime tells of an agent it keeps to itself.
fn told(id: &str, told: &Told, failed: bool, window: &mut Window, cx: &mut App) -> AnyElement {
    let c = colors(cx);
    let brief = told.brief.as_deref().map(|text| handed::asked(id, "Brief", text, window, cx));
    let report = told.report.as_deref().map(|text| part(if failed { "Error" } else { "Report" }, if failed { c.destructive } else { c.muted_fg }, handed::report(id, text, failed, window, cx)));
    col().w_full().gap(px(12.)).children(brief).children(report).into_any_element()
}

impl ThreadView {
    /// The run these rows are of, as it stands now. The thread is read again only once it has moved, and the
    /// run's own page when the thread has something new to say of it.
    fn run_of(&mut self, rows: &[usize], cx: &mut Context<Self>) -> Option<Run> {
        let live = self.live.clone();
        let d = &live.read(cx).data;
        let id = super::run_id(d.items.get(*rows.first()?)?)?.to_string();
        let now = super::stamp(d, &self.kids, rows);
        let lens = self.runs.entry(id).or_default();
        let run = match &lens.read {
            Some((then, run)) if *then == now => run.clone(),
            _ => {
                let run = super::read(d, &self.kids, rows)?;
                lens.read = Some((now, run.clone()));
                run
            }
        };
        let path = run.path();
        let said = (run.going, run.paused, run.started);
        if let Some(path) = path.clone().filter(|_| lens.said.replace(said).is_some_and(|was| was != said)) {
            cx.defer(move |cx| store(cx).update(cx, |s, cx| s.invalidate(&[&path], cx)));
        }
        let page = path.and_then(|path| crate::pages::fetch(&path, cx));
        Some(run.with(page))
    }

    /// A workflow run where it was started.
    pub fn run_row(&mut self, rows: &[usize], id: &str, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(run) = self.run_of(rows, cx) else { return Empty.into_any_element() };
        let c = colors(cx);
        if self.runs.get(&run.id).is_some_and(|lens| lens.docked) {
            return self.run_away(&run, &c, cx);
        }
        // One that goes on when it is first seen is open, and from then on it is as the reader leaves it.
        if run.going && self.live.read(cx).loaded && !self.open.contains_key(id) {
            self.open.insert(id.into(), true);
        }
        let default = prefs::get(cx).show_tool_details;
        let open = self.is_open(id, default);
        let mood = run.mood();
        let tone = if run.paused || matches!(mood, Mood::Quiet | Mood::Good) { c.muted_fg } else { mood.ink(&c) };
        let mut step = steps::Step::new(id, i!("workflow"), tone, run.name.clone());
        step.state = match mood {
            _ if run.paused => State::Held,
            Mood::Bad => State::Failed,
            Mood::Quiet | Mood::Good => State::Done,
            // Of all it can wait for, only this is the reader's.
            Mood::Warn if run.headline() == Some(Standing::Approval) => State::Waiting,
            _ => State::Running,
        };
        (step.signed, step.open) = (true, default);
        step.tags = vec![badge(&run, &c).into_any_element()];
        if !open {
            step.tags.push(pieces(&run, &c).into_any_element());
            // A folded run still shows what only the reader can answer.
            step.peek = self.run_asks(&run, &c, cx).map(|asks| div().w_full().pl(px(TITLE)).pr(px(PAD)).pb(px(PAD)).child(asks).into_any_element());
        }
        // A phone has no room for a sentence beside the name, so all that is read there stands under it.
        if ui::narrow() {
            step = step.caption(Some(run.facts().into_iter().chain(run.caption()).collect::<Vec<_>>().join(" \u{b7} ")));
        } else {
            step.now = run.caption();
            // Opened, its own head says them larger.
            step.figures = run.facts().into_iter().filter(|_| !open).map(|f| div().child(f).into_any_element()).collect();
        }
        step.control = self.run_keys(&run, cx);
        let name = run.id.clone();
        let step = step.detail(true, move |this, window, cx| this.run_body(&run, window, cx));
        let card = self.step(step, window, cx);
        motion::shared(("run", &name), "row", card).within(1.).into_any_element()
    }

    /// The line a run leaves in its row while it is on the composer. It is the way to it.
    fn run_away(&self, run: &Run, c: &Colors, cx: &mut Context<Self>) -> AnyElement {
        let to = dock(&run.id);
        let name = HighlightStyle { color: Some(c.foreground), font_weight: Some(FontWeight::MEDIUM), ..Default::default() };
        let words = StyledText::new(format!("{} is on the composer while it works past this turn", run.name)).with_highlights([(0..run.name.len(), name)]);
        let hover = c.hover;
        let line = row()
            .id(SharedString::from(format!("away-{}", run.id)))
            .debug_selector(|| format!("away-{}", run.id))
            .role(Role::Button)
            .w_full()
            .min_h(px(34.))
            .px(px(PAD))
            .gap(px(GAP))
            .rounded(px(9.))
            .border_1()
            .border_dashed()
            .border_color(c.border)
            .text_size(px(12.))
            .line_height(px(20.))
            .text_color(c.muted_fg)
            .cursor_pointer()
            .hover(move |s| s.bg(hover))
            .child(row().flex_shrink_0().size(px(MARK)).justify_center().child(icon(i!("arrow-down"), 14., c.muted_fg)))
            .child(div().min_w_0().truncate().child(words))
            .map(|d| steps::stop(d, self, &format!("flow-{}", run.id), true, c, cx))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open.insert(to.clone(), true);
                cx.notify();
            }));
        steps::design(cx).beside(line.into_any_element(), self.among.joined, false, false, c)
    }

    /// Open the run of this row on the composer, when that is where it is.
    pub fn run_docked(&mut self, row: &str) -> bool {
        let Some(run) = row.strip_prefix("flow-").filter(|run| self.runs.get(*run).is_some_and(|lens| lens.docked)) else { return false };
        self.open.insert(dock(run), true);
        true
    }

    /// Hold a run or let it go on, and stop it.
    fn run_keys(&self, run: &Run, cx: &mut Context<Self>) -> Option<AnyElement> {
        let reach = run.reach().filter(|_| run.held())?;
        let sending = self.runs.get(&run.id).and_then(|lens| lens.sending.clone());
        let busy = |what: &str| sending.as_deref() == Some(what);
        let (what, glyph, tip, failure) = if run.paused {
            ("resume", i!("play"), "Resume the workflow", "Couldn't resume the workflow")
        } else {
            ("pause", i!("pause"), "Pause the workflow after the steps in flight", "Couldn't pause the workflow")
        };
        let (own, this) = (reach.clone(), cx.entity().downgrade());
        let hold = key(SharedString::from(format!("{}-{what}", run.id)), glyph, tip).dim(Dim::Xs).busy(busy(what)).on_click(cx.listener(move |this, _, _, cx| this.run_tell(&own, what, what.into(), json!({}), failure, cx)));
        let stop = key(SharedString::from(format!("{}-stop", run.id)), i!("square"), "Stop the workflow").dim(Dim::Xs).busy(busy("cancel")).on_click(move |_, window, cx| {
            let (this, reach) = (this.clone(), reach.clone());
            crate::sidebar::confirm("Stop this workflow?", "The steps that are running are interrupted, and the ones that have not started never do.", "Stop", window, cx, move |_, cx| {
                let _ = this.update(cx, |this, cx| this.run_tell(&reach, "cancel", "cancel".into(), json!({}), "Couldn't stop the workflow", cx));
            })
        });
        Some(row().gap(px(2.)).child(hold).child(stop).into_any_element())
    }

    /// Tell the server something about a run. What came of it is on the run's own page, so that is read again,
    /// refused or not. `button` is what was pressed, which is busy until then.
    pub(super) fn run_tell(&mut self, run: &Reach, what: &str, button: String, body: Value, failure: &'static str, cx: &mut Context<Self>) {
        self.runs.entry(run.id.clone()).or_default().sending = Some(button);
        cx.notify();
        let Reach { id, path } = run.clone();
        let call = store(cx).update(cx, |s, cx| s.call("POST", &format!("{path}/{what}"), Some(body), cx));
        cx.spawn(async move |this, cx| {
            let result = call.await;
            let _ = this.update(cx, |this, cx| {
                if let Some(lens) = this.runs.get_mut(&id) {
                    lens.sending = None;
                }
                store(cx).update(cx, |s, cx| {
                    if let Err(error) = &result {
                        s.failed(failure, error, cx);
                    }
                    s.invalidate(&[&path], cx);
                });
                cx.notify();
            });
        })
        .detach();
    }

    /// Open a step in the stages of its run, or put it away again.
    pub(super) fn run_pick(&mut self, run: &str, step: &str, cx: &mut Context<Self>) {
        if let Some(lens) = self.runs.get_mut(run) {
            // Steps that nobody has started have nothing to show.
            if lens.read.as_ref().is_some_and(|(_, run)| run.steps().any(|s| s.started && s.key == step)) {
                lens.seen.remove(&format!("work-{step}"));
                lens.step = Some(step.to_string()).filter(|step| lens.step.as_ref() != Some(step));
                // Whoever picks a step wants to read it, so it does not have to be opened as well.
                self.open.entry(step.into()).or_insert(true);
            }
        }
        self.list.pause_following_tail();
        cx.notify();
    }

    /// Have this step open in the stages of its run, for a reader who was sent to it from elsewhere.
    pub fn run_show(&mut self, rows: &[usize], step: &str, cx: &App) {
        let items = &self.live.read(cx).data.items;
        let of = rows.iter().filter_map(|n| items.get(*n)).find(|item| item.id == step).and_then(super::run_id);
        if let Some(run) = of.map(str::to_string) {
            self.runs.entry(run).or_default().step = Some(step.into());
        }
    }

    /// The row of a step, named as the run names it and standing as the run says.
    fn run_item(&self, step: &Step, cx: &App) -> Option<Item> {
        let mut item = self.live.read(cx).data.items.get(step.at?)?.clone();
        if let Kind::Subagent(s) = &mut item.kind {
            // The card it is in names the run and stops it, so here it is a worker like any other.
            (s.name, s.workflow, s.can_cancel) = (step.name.clone(), None, false);
            let state = match step.standing {
                Standing::Running => "running",
                Standing::Completed => "completed",
                Standing::Failed => "failed",
                Standing::Cancelled => "cancelled",
                _ => return Some(item),
            };
            s.state = state.into();
        }
        Some(item)
    }

    /// What a step was asked, did and said. What it opens in names it already.
    pub(super) fn run_work(&mut self, step: &Step, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if let Some(item) = self.run_item(step, cx) {
            return div().mx(px(-PAD)).child(self.work_of(&item, window, cx)).into_any_element();
        }
        step.told.as_ref().map_or_else(|| Empty.into_any_element(), |own| told(&step.key, own, step.standing == Standing::Failed, window, cx))
    }

    /// What an open run shows: what it waits for and what it may spend, its stages, and at the foot what there is
    /// besides, one of which can be open.
    fn run_body(&mut self, run: &Run, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let lens = self.runs.entry(run.id.clone()).or_default();
        let (side, wide) = (lens.side, lens.wide.clone());
        let room = if wide.get() > 0. { wide.get() } else if ui::narrow() { 300. } else { 640. };
        let mut sides: Vec<(Side, Glyph, String)> = Vec::new();
        if let Some(count) = super::gates::over(run) {
            sides.push((Side::Gates, i!("check"), ui::plural(count, "resolved gate")));
        }
        if super::gates::keeps(run) {
            sides.push((Side::State, i!("braces"), "State & artifacts".into()));
        }
        if let Some(count) = super::gates::said(run) {
            sides.push((Side::Logs, i!("scroll-text"), format!("Logs ({count})")));
        }
        let side = side.filter(|side| sides.iter().any(|(own, ..)| own == side));
        let measure = canvas(
            move |bounds, window, _| {
                let now = f32::from(bounds.size.width) / crate::theme::scale();
                if (wide.get() - now).abs() > 0.5 {
                    wide.set(now);
                    window.request_animation_frame();
                }
            },
            |_, _, _, _| {},
        );
        let gates = self.run_gates(run, &c, cx);
        let budgets = super::gates::budgets(run, room, &c, window, cx);
        let steps = self.run_steps(run, room, window, cx);
        let foot = (!sides.is_empty()).then(|| self.run_foot(&run.id, sides, side, cx));
        let shown = side.map(|side| match side {
            Side::Gates => super::gates::resolved(run, &c),
            Side::State => super::gates::kept(run, &c),
            Side::Logs => super::gates::logs(run, &c),
        });
        col().relative().w_full().min_w_0().gap(px(10.)).child(measure.absolute().inset_0()).children(gates).children(budgets).child(steps).children(foot).children(shown).into_any_element()
    }

    /// A key for each thing there is besides the steps. The one that is open closes with the same press.
    fn run_foot(&self, run: &str, sides: Vec<(Side, Glyph, String)>, on: Option<Side>, cx: &mut Context<Self>) -> Div {
        let keys: Vec<ui::Button> = sides
            .into_iter()
            .map(|(side, glyph, label)| {
                let (id, run, here) = (SharedString::from(format!("{run}-side-{}", side as usize)), run.to_string(), on == Some(side));
                ui::button(id, label).glyph(glyph).look(if here { ui::Look::Secondary } else { ui::Look::Ghost }).dim(Dim::Xs).on_click(cx.listener(move |this, _, _, cx| {
                    this.runs.entry(run.clone()).or_default().side = Some(side).filter(|_| !here);
                    this.list.pause_following_tail();
                    cx.notify();
                }))
            })
            .collect();
        row().w_full().flex_wrap().gap(px(4.)).children(keys)
    }

    /// The runs that work on past the turn that started them, over the box. Each is a capsule until it is asked
    /// for, and its row says where it went.
    pub fn run_docks(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let past = {
            let d = &self.live.read(cx).data;
            if d.background { super::past(&self.rows, d) } else { Vec::new() }
        };
        for lens in self.runs.values_mut() {
            lens.docked = false;
        }
        let mut docks: Vec<AnyElement> = Vec::new();
        for steps in past {
            let Some(run) = self.run_of(&steps, cx).filter(|run| run.going && run.reach().is_some()) else { continue };
            if let Some(lens) = self.runs.get_mut(&run.id) {
                lens.docked = true;
            }
            docks.push(self.run_dock(&run, window, cx));
        }
        // What stands on the box itself has air over it already.
        let d = &self.live.read(cx).data;
        let apart = if d.queue.is_empty() && d.shells.is_empty() { 0. } else { -16. };
        let all = (!docks.is_empty()).then(|| col().gap(px(8.)).pt(px(24.)).pb(px(8.)).children(docks).into_any_element());
        let shown = all.is_some();
        ui::springy("run-docks", all, window, cx).when(shown, |d| d.mb(px(apart)))
    }

    fn run_dock(&mut self, run: &Run, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let id = dock(&run.id);
        let open = self.is_open(&id, false);
        let toggle = id.clone();
        let tone = if run.paused { c.muted_fg } else { run.mood().ink(&c) };
        let turned = motion::follow(SharedString::from(format!("{id}-turn")), if open { 1. } else { 0. }, steps::DEAL, window, cx).clamp(0., 1.);
        let (done, all) = (run.done(), run.total());
        let part = motion::follow(SharedString::from(format!("{id}-part")), done as f32 / all.max(1) as f32, motion::GLIDE, window, cx).clamp(0., 1.);
        const RING: f32 = 30.;
        let ring = div()
            .relative()
            .flex_shrink_0()
            .size(px(RING))
            .child(motion::ring(1., RING, 2., c.foreground.opacity(0.1)).absolute().inset_0())
            .child(motion::ring(part, RING, 2., tone).absolute().inset_0())
            .child(row().absolute().inset_0().justify_center().text_size(px(11.)).font_weight(FontWeight::MEDIUM).child(done.to_string()));
        let now = run.caption().unwrap_or_else(|| if run.paused { "Paused".into() } else { "Working".into() });
        // The ring and the light say that it runs, so only something else is worth a word.
        let word = (run.paused || run.mood() != Mood::Live).then(|| badge(run, &c));
        let words = col()
            .flex_1()
            .min_w_0()
            .gap(px(2.))
            .child(row().min_w_0().gap(px(8.)).child(div().min_w_0().line_clamp(2).text_ellipsis().text_size(px(14.)).line_height(px(19.)).font_weight(FontWeight::MEDIUM).child(run.name.clone())).children(word))
            .child(div().w_full().min_w_0().line_clamp(2).text_ellipsis().text_size(px(12.5)).line_height(px(17.)).text_color(c.muted_fg).child(motion::saying(SharedString::from(format!("{id}-now")), now, 17., window, cx)));
        let clock = run.took().map(|ms| motion::rolling(SharedString::from(format!("{id}-clock")), &timed(ms, run.going), 16., window, cx));
        let figures = row().flex_shrink_0().gap(px(8.)).text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(format!("{done}/{all}")).children(clock);
        let chevron = icon(i!("chevron-up"), 14., c.muted_fg).with_transformation(Transformation::rotate(percentage(turned * 0.5)));
        let keys = self.run_keys(run, cx);
        let controls = row().flex_shrink_0().items_center().gap(px(4.)).children(keys);
        let narrow = ui::narrow();
        let hover = c.hover;
        let head_id = format!("{id}-head");
        let expand = crate::chips::press::stop(row().id(SharedString::from(head_id.clone())).debug_selector(move || head_id.clone()), &c)
            .role(Role::Button)
            .aria_label(format!("{}, {} of {} steps, {}", run.name, done, all, if open { "expanded" } else { "collapsed" }))
            .aria_expanded(open)
            .flex_1()
            .min_w_0()
            .items_center()
            .gap(px(12.))
            .cursor_pointer()
            .hover(move |s| s.bg(hover))
            .child(ring)
            .child(words)
            .child(chevron)
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open.insert(toggle.clone(), !open);
                cx.notify();
            }));
        let (beside, under) = if narrow { (None, Some((figures, controls))) } else { (Some((figures, controls)), None) };
        let line = col()
            .w_full()
            .px(px(14.))
            .pt(px(10.))
            .pb(px(9.))
            .gap(px(8.))
            .child(row().w_full().min_w_0().items_center().gap(px(12.)).child(expand).when_some(beside, |d, (figures, controls)| d.child(figures).child(controls)))
            .when_some(under, |d, (figures, controls)| d.child(row().w_full().pl(px(RING + 12.)).justify_between().gap(px(8.)).child(figures).child(controls)))
            .child(track(run, &c, window, cx));
        let body = (open || turned > 0.004).then(|| {
            // What it holds is drawn as in any step, and this is drawn outside of all of them.
            let was = (std::mem::replace(&mut self.inside, true), self.side.take(), std::mem::take(&mut self.among));
            let body = self.run_body(run, window, cx);
            (self.inside, self.side, self.among) = was;
            let most = (f32::from(window.viewport_size().height) / crate::theme::scale() * 0.6).min(480.);
            let body = div().id(SharedString::from(format!("{id}-body"))).max_h(px(most)).overflow_y_scroll().border_t_1().border_color(c.rim).px(px(12.)).py(px(10.)).child(body);
            ui::opened((cx.entity_id(), &id, "body"), turned, body.into_any_element())
        });
        // Asked for or not, what only the reader can answer is there to be answered.
        let asks = if open { None } else { self.run_asks(run, &c, cx) }.map(|asks| div().w_full().px(px(8.)).pb(px(8.)).child(asks));
        // Only what is close to it: the box it grows in cuts off a wide one.
        let shadow = ui::shadow_card(&c);
        let panel = col().debug_selector(|| id.clone()).w_full().rounded(px(14.)).bg(c.popover).border_1().border_color(c.rim).overflow_hidden().shadow(shadow).child(line).children(asks).children(body);
        motion::shared(("run", &run.id), "dock", panel).within(1.).aloft().into_any_element()
    }
}
