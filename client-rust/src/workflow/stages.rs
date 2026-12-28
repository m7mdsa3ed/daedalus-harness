//! The steps of a run as stages: how far all of it is at the head, then a rail with a stop for each phase, and
//! at each stop a card for every step and for what the run waited for there. Only what
//! goes on, waits or went wrong has a colour. A press on a step opens what it was asked, did and said under its cards.

use super::{Run, Standing, Step, card::timed, gates, list, readable};
use crate::{
    float::{self, Contextual as _},
    motion,
    platform::now_ms,
    route::Route,
    store::store,
    theme::{Colors, colors, px},
    thread::ThreadView,
    tools,
    ui::{self, Glyph, col, icon, row},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use serde_json::Value;

/// Keep task cards readable before adding another column; their title and live activity both carry meaning.
const TWO: f32 = 560.;
const THREE: f32 = 980.;
/// How large a stop on the rail is.
const STOP: f32 = 18.;
const RING: f32 = 30.;

/// A light that goes along what it lies on, over and over: `part` of it long, once in `ms`. The window moves
/// it by itself, so nothing is drawn again for it.
pub(super) fn light(tone: Hsla, ms: i64, part: f32) -> impl IntoElement {
    passing(tone, ms, part, false)
}

/// The same, or down it.
fn passing(tone: Hsla, ms: i64, part: f32, down: bool) -> impl IntoElement {
    canvas(|_, _, _| {}, move |bounds, _, window, cx| {
        if motion::calm() {
            return;
        }
        window.paint_moving(motion::EVERY, move |window| {
            // Nobody can see this one. What moves is only ever painted near where it first was.
            window.paint_quad(fill(bounds, tone.opacity(0.004)));
            let long = if down { bounds.size.height } else { bounds.size.width };
            let half = long * part * 0.5;
            let at = (long + half * 2.) * (now_ms().rem_euclid(ms) as f32 / ms as f32) - half * 2.;
            window.with_content_mask(Some(ContentMask { bounds }), |window| {
                for (from, a, z) in [(at, 0., 1.), (at + half, 1., 0.)] {
                    let piece = if down { Bounds::new(point(bounds.left(), bounds.top() + from), size(bounds.size.width, half)) } else { Bounds::new(point(bounds.left() + from, bounds.top()), size(half, bounds.size.height)) };
                    window.paint_quad(fill(piece, linear_gradient(if down { 180. } else { 90. }, linear_color_stop(tone.opacity(a), 0.), linear_color_stop(tone.opacity(z), 1.))));
                }
            });
        }, cx);
    })
    .absolute()
    .inset_0()
}

/// The quiet line under a step's name: what holds it up, what it is on, or what it came back with.
fn says(step: &Step) -> Option<String> {
    let text = match step.standing {
        held if held.held() => return Some(held.word().to_lowercase()),
        Standing::Running => step.now.as_ref(),
        Standing::Completed | Standing::Failed => step.result.as_ref(),
        _ => None,
    };
    // It is one line however much there is of it, and all of that would be measured for it.
    text.map(|t| tools::clip(t, 200))
}

/// A card: a step, or something the run waited for.
struct Line<'a> {
    key: String,
    glyph: Glyph,
    standing: Standing,
    name: String,
    words: Option<String>,
    span: Option<(i64, i64)>,
    figure: Option<String>,
    step: Option<&'a Step>,
}

fn of_step(step: &Step) -> Line<'_> {
    let figure = step.took().filter(|ms| *ms >= 1_000).map(|ms| timed(ms, step.standing.works()));
    Line { key: step.key.clone(), glyph: step.standing.glyph(), standing: step.standing, name: step.name.clone(), words: says(step), span: step.span(), figure, step: Some(step) }
}

/// A gate the server says the time of. Of one from an older server only the foot of the card tells.
fn of_gate<'a>(gate: &Value, going: bool) -> Option<Line<'a>> {
    let at = gate["at"].as_i64()?;
    let waits = going && gates::waits(gate);
    let (glyph, held) = gates::face(gate);
    let standing = if waits { held } else if gate["status"] == "resolved" { Standing::Completed } else { Standing::Cancelled };
    let end = gate["endedAt"].as_i64().unwrap_or_else(|| if waits { now_ms() } else { at }).max(at);
    let figure = if waits { gate["fireAt"].as_i64().map(|to| gates::remaining(to - now_ms())) } else { Some(end - at).filter(|ms| *ms >= 1_000).map(|ms| timed(ms, false)) };
    let words = if waits { held.word().to_lowercase() } else if gates::waits(gate) { "never came".into() } else { gates::outcome(gate) };
    Some(Line { key: format!("gate:{}", gate["key"].as_str().unwrap_or_default()), glyph, standing, name: gates::title(gate), words: Some(words), span: Some((at, end)), figure, step: None })
}

/// The lines under the phase each belongs to, in the order they began. A phase with nothing in it is only
/// there while something may still come.
fn groups(run: &Run) -> Vec<(Option<String>, Vec<Line<'_>>)> {
    let mut out: Vec<(Option<&str>, Vec<Line>)> = run.phases.iter().map(|p| (p.name.as_deref(), p.steps.iter().map(of_step).collect())).collect();
    for gate in run.page().map(|page| list(page, "gates")).unwrap_or_default() {
        let Some(line) = of_gate(gate, run.going) else { continue };
        let phase = gate["phase"].as_str();
        match out.iter().position(|(name, _)| *name == phase) {
            Some(n) => out[n].1.push(line),
            None => out.push((phase, vec![line])),
        }
    }
    let several = out.len() > 1;
    out.into_iter()
        .enumerate()
        .filter(|(_, (_, lines))| run.going || !lines.is_empty())
        .map(|(n, (name, mut lines))| {
            lines.sort_by_key(|line| line.span.map_or(i64::MAX, |span| span.0));
            (name.map(readable).or_else(|| several.then(|| if n == 0 { "Before the phases".into() } else { "Outside the phases".into() })), lines)
        })
        .collect()
}

/// The colour of how something stands. What is done is grey, so that what is not is seen.
pub(super) fn hue(standing: Standing, c: &Colors) -> Hsla {
    if standing == Standing::Completed { c.muted_fg } else { standing.ink(c) }
}

/// How a phase stands, by what is in it: what went wrong speaks for it, then what holds it up, then any work.
fn stands(lines: &[Line]) -> Standing {
    let first = |is: fn(Standing) -> bool| lines.iter().map(|l| l.standing).find(|s| is(*s));
    let left = lines.iter().any(|l| l.standing == Standing::Pending);
    first(|s| s == Standing::Failed)
        .or_else(|| first(Standing::held))
        .or_else(|| first(Standing::works))
        .unwrap_or(if lines.is_empty() || left { Standing::Pending } else { Standing::Completed })
}

/// All of the run in one look: how much of it is done as a ring, and in words what it is at.
fn head(run: &Run, groups: &[(Option<String>, Vec<Line>)], c: &Colors, window: &mut Window, cx: &mut App) -> Div {
    let (word, mood) = run.badge();
    let tone = if run.paused || word == "Done" { c.muted_fg } else { mood.ink(c) };
    let (done, all) = (run.done(), run.total());
    let part = motion::follow(SharedString::from(format!("{}-done", run.id)), done as f32 / all.max(1) as f32, motion::GLIDE, window, cx).clamp(0., 1.);
    let at = groups.iter().find(|(_, lines)| lines.iter().any(|l| l.standing.works() || l.standing.held())).and_then(|(name, _)| name.clone());
    let took = run.took().map(|ms| timed(ms, run.going));
    let title = match (word, at, &took) {
        ("Running", Some(phase), _) => phase,
        ("Running", None, _) => "Working".into(),
        ("Done", _, Some(took)) => format!("Finished in {took}"),
        ("Done", ..) => "Finished".into(),
        _ => word.into(),
    };
    let facts = [Some(format!("{done} of {}", ui::plural(all, "step"))), took.filter(|_| word != "Done"), Some(run.tokens()).filter(|n| *n > 0).map(|n| format!("{} tokens", ui::tokens(n)))];
    let facts = facts.into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ");
    let ring = div()
        .relative()
        .flex_shrink_0()
        .size(px(RING))
        .child(motion::ring(1., RING, 2.5, c.foreground.opacity(0.1)).absolute().inset_0())
        .child(motion::ring(part, RING, 2.5, tone).absolute().inset_0())
        .child(row().absolute().inset_0().justify_center().text_size(px(11.)).font_weight(FontWeight::MEDIUM).child(done.to_string()));
    row()
        .w_full()
        .min_w_0()
        .gap(px(10.))
        .child(ring)
        .child(
            col()
                .flex_1()
                .min_w_0()
                .child(div().truncate().text_size(px(13.5)).line_height(px(18.)).font_weight(FontWeight::MEDIUM).child(motion::saying(SharedString::from(format!("{}-title", run.id)), title, 18., window, cx)))
                .child(div().truncate().text_size(px(12.)).line_height(px(16.)).text_color(c.muted_fg).child(facts)),
        )
}

/// The stop of a phase on the rail.
fn stop(standing: Standing, n: usize, c: &Colors) -> Div {
    let tone = hue(standing, c);
    let disc = row().flex_shrink_0().size(px(STOP)).justify_center().rounded_full().text_size(px(10.5)).font_weight(FontWeight::MEDIUM);
    match standing {
        Standing::Pending => disc.border_1().border_color(c.border).text_color(c.muted_fg).child((n + 1).to_string()),
        Standing::Completed => disc.bg(c.foreground.opacity(0.08)).child(icon(standing.glyph(), 11., tone)),
        _ => disc.border_1().border_color(tone).text_color(tone).child((n + 1).to_string()),
    }
}

impl ThreadView {
    /// How far something of a run has come in, `nth` in a row of them. That it was there is kept with the run, so
    /// it does not come again when the page is scrolled back to it.
    fn run_come(&mut self, run: &str, what: String, nth: usize, ms: f32, window: &mut Window) -> f32 {
        if motion::calm() {
            return 1.;
        }
        let since = *self.runs.entry(run.into()).or_default().seen.entry(what).or_insert_with(now_ms);
        let t = ((now_ms() - since) as f32 - nth.min(6) as f32 * 40.) / ms;
        if t < 1. {
            window.request_animation_frame();
        }
        ui::ease_out(t.clamp(0., 1.))
    }

    /// The head of a run and its phases, one stop after another.
    pub(super) fn run_steps(&mut self, run: &Run, room: f32, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let groups = groups(run);
        if groups.iter().all(|(_, lines)| lines.is_empty()) {
            return div().text_size(px(13.)).text_color(c.muted_fg).child(if run.going { "Starting..." } else { "No steps ran" }).into_any_element();
        }
        let picked = self.runs.get(&run.id).and_then(|lens| lens.step.clone());
        let railed = groups.iter().any(|(name, _)| name.is_some());
        let room = if railed { room - STOP - 10. } else { room };
        let most = if room >= THREE { 3 } else if room >= TWO { 2 } else { 1 };
        let states: Vec<Standing> = groups.iter().map(|(_, lines)| stands(lines)).collect();
        let mut stages: Vec<Div> = Vec::new();
        let mut nth = 0;
        for (n, (name, lines)) in groups.iter().enumerate() {
            let on = |line: &Line| line.step.is_some() && picked.as_ref() == Some(&line.key);
            let mut cards: Vec<AnyElement> = Vec::new();
            for line in lines {
                cards.push(self.run_card(run, line, on(line), nth, &c, window, cx));
                nth += 1;
            }
            let cards = (!cards.is_empty()).then(|| div().w_full().grid().grid_cols(most.min(cards.len()) as u16).gap(px(6.)).children(cards));
            let opened = lines.iter().find(|line| on(line)).and_then(|line| line.step);
            let work = opened.map(|step| {
                let (key, tone) = (step.key.clone(), hue(step.standing, &c));
                let title = row().gap(px(8.)).pb(px(8.)).child(div().size(px(6.)).rounded_full().bg(tone)).child(div().min_w_0().truncate().text_size(px(13.)).font_weight(FontWeight::MEDIUM).child(step.name.clone()));
                let panel = div().debug_selector(move || format!("work-{key}")).w_full().min_w_0().p(px(10.)).rounded(px(10.)).bg(c.well).child(title).child(self.run_work(step, window, cx));
                let come = self.run_come(&run.id, format!("work-{}", step.key), 0, 340., window);
                ui::opened((cx.entity_id(), &step.key, "work"), come, panel.into_any_element())
            });
            let body = col().w_full().min_w_0().gap(px(6.)).children(cards).children(work);
            if !railed {
                stages.push(body);
                continue;
            }
            let last = n + 1 == groups.len();
            let own = states[n];
            // The rail fills once its phase is over. While work goes on a light runs down it.
            let over = !matches!(own, Standing::Pending) && !own.works() && !own.held();
            let full = motion::arrive(SharedString::from(format!("{}-rail-{n}", run.id)), 0., if over { 1. } else { 0. }, motion::Feel(0.7, 1.), window, cx).clamp(0., 1.);
            let filled = div().absolute().top_0().left_0().w_full().h(relative(full)).bg(c.muted_fg.opacity(0.5));
            let runs = own.works().then(|| passing(own.ink(&c), 1_600, 0.7, true));
            let rail = (!last).then(|| div().relative().my(px(3.)).w(px(1.)).flex_1().overflow_hidden().bg(c.border).child(filled).children(runs));
            let span = lines.iter().filter_map(|l| l.span).reduce(|a, b| (a.0.min(b.0), a.1.max(b.1))).map(|(from, to)| to - from).filter(|ms| *ms >= 1_000);
            let title = row()
                .min_h(px(STOP))
                .gap(px(8.))
                .child(div().min_w_0().truncate().text_size(px(13.)).font_weight(FontWeight::MEDIUM).when(own == Standing::Pending, |d| d.text_color(c.muted_fg)).children(name.clone()))
                .child(div().flex_1())
                .children(span.map(|ms| div().flex_shrink_0().text_size(px(12.)).text_color(c.muted_fg).child(timed(ms, own.works() || own.held()))));
            stages.push(
                div()
                    .flex()
                    .w_full()
                    .min_w_0()
                    .gap(px(10.))
                    .child(col().flex_shrink_0().w(px(STOP)).items_center().child(stop(own, n, &c)).children(rail))
                    .child(col().flex_1().min_w_0().gap(px(4.)).when(!last, |d| d.pb(px(10.))).child(title).child(body)),
            );
        }
        // On the composer the line over it says all of that.
        let head = (!self.runs.get(&run.id).is_some_and(|lens| lens.docked)).then(|| head(run, &groups, &c, window, cx));
        col().w_full().min_w_0().gap(px(12.)).children(head).child(col().w_full().min_w_0().children(stages)).into_any_element()
    }

    /// A step, or something that was waited for, as a small card.
    #[allow(clippy::too_many_arguments)]
    fn run_card(&mut self, run: &Run, line: &Line, on: bool, nth: usize, c: &Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let part = |what: &str| SharedString::from(format!("{}-{}-{what}", run.id, line.key));
        let come = self.run_come(&run.id, line.key.clone(), nth, 300., window);
        let standing = line.standing;
        let tone = hue(standing, c);
        let waits = standing == Standing::Pending;
        let mark = if standing.works() { ui::beat(part("beat"), 6., tone).into_any_element() } else { motion::turning(part("mark"), line.glyph, 13., tone, window, cx).into_any_element() };
        let words = line.words.clone().unwrap_or_else(|| standing.word().into());
        let words = if standing == Standing::Running { ui::shimmer(part("on"), words, c.muted_fg).into_any_element() } else { div().truncate().child(words).into_any_element() };
        let name = line.key.clone();
        let running = standing.works();
        let card = row()
            .id(part("card"))
            .debug_selector(move || format!("step-{name}"))
            .relative()
            .overflow_hidden()
            .items_start()
            .w_full()
            .min_w_0()
            .px(px(12.))
            .py(px(9.))
            .gap(px(9.))
            .rounded(px(10.))
            .border_1()
            .border_color(if on { tone.opacity(0.48) } else if standing == Standing::Failed { tone.opacity(0.4) } else if running { tone.opacity(0.28) } else { c.foreground.opacity(0.08) })
            .opacity(come)
            .top(px((1. - come) * 8.))
            .child(row().flex_shrink_0().size(px(16.)).mt(px(2.)).justify_center().child(mark))
            .child(
                col()
                    .flex_1()
                    .min_w_0()
                    .gap(px(2.))
                    .child(
                        row()
                            .items_start()
                            .gap(px(8.))
                            .child(div().flex_1().min_w_0().line_clamp(2).text_ellipsis().text_size(px(13.5)).line_height(px(19.)).font_weight(if running { FontWeight::MEDIUM } else { FontWeight::NORMAL }).when(waits, |d| d.text_color(c.muted_fg)).child(line.name.clone()))
                            .children(line.figure.clone().map(|text| div().flex_shrink_0().pt(px(2.)).text_size(px(12.)).text_color(c.muted_fg).child(text))),
                    )
                    .child(div().w_full().min_w_0().line_clamp(2).text_ellipsis().text_size(px(12.)).line_height(px(17.)).text_color(if standing == Standing::Failed { tone } else { c.muted_fg }).child(words)),
            )
            // A faint light goes over it once whenever it comes to stand otherwise.
            .children(motion::sweep(part("shine"), &standing, c.foreground.opacity(0.07), window, cx));
        if waits {
            return card.border_dashed().into_any_element();
        }
        let card = card.bg(if running { tone.opacity(0.045) } else { c.foreground.opacity(0.025) });
        let Some(step) = line.step.filter(|s| s.started) else { return card.into_any_element() };
        let (id, own, label, thread, over) = (run.id.clone(), step.key.clone(), step.name.clone(), step.session.clone(), c.foreground.opacity(0.055));
        card.role(Role::Button)
            .aria_label(format!("{}, {}", step.name, standing.word().to_lowercase()))
            .aria_expanded(on)
            .cursor_pointer()
            .hover(move |s| s.bg(over))
            .context(move |menu, _, cx| {
                let menu = menu.item(float::copies("Copy name", label.clone()));
                if store(cx).read(cx).session(&thread).is_some() { float::opens(menu, Route::Thread(thread.clone())) } else { menu }
            })
            .map(|d| crate::steps::reach(d, c))
            .on_click(cx.listener(move |this, _, _, cx| this.run_pick(&id, &own, cx)))
            .into_any_element()
    }
}
