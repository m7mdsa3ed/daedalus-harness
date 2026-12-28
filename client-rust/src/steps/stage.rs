//! A turn as a chapter. What was asked opens it, and all the work under that is one strip that turns into
//! whatever the agent is on: its sign becomes the next sign, its words make way for the next words, and a
//! track at its foot grows a piece for each step. It has the clock of the turn too, so the line about the
//! turn folds away while it is there. When the work is over the track goes, the counts move up into the
//! title and the strip is one quiet line. Opened, it deals its steps out under its title.
//!
//! The strip's own edge begins where the words of the page do, so nothing here goes out past them.

use super::*;
use crate::theme::mix;

pub struct Stage;

/// How round the strip is, and what lies in it.
const BEND: f32 = 14.;
const INNER: f32 = 10.;
/// How tall the track is, and the air under it.
const TRACK: f32 = 3.;
const FOOT: f32 = 9.;
/// The pieces a track has at most. The ones before them are over long since.
const PIECES: usize = 40;

/// One piece of the track: whose it is, its colour, whether it is at work and how much of its room it has.
struct Piece {
    tone: Hsla,
    live: bool,
    grown: f32,
}

fn track(pieces: Vec<Piece>, rtl: bool) -> Div {
    let whole = pieces.iter().map(|p| p.grown).sum::<f32>().max(0.01);
    row()
        .when(rtl, |d| d.flex_row_reverse())
        .relative()
        .w_full()
        .h(px(TRACK))
        .children(pieces.into_iter().map(|p| div().h_full().px(px(1.)).w(relative(p.grown / whole)).child(div().size_full().rounded_full().bg(p.tone.opacity(if p.live { 0.9 } else { 0.42 })))))
}

/// What a group did, as a sign and a number for each kind: no phone is too narrow for that, and none of it
/// is said twice. They are the same ones over the title and in it, so they go from one to the other.
fn counts(id: &str, tallies: &[Tally], slot: &'static str, rtl: bool, c: &Colors) -> Div {
    row().when(rtl, |d| d.flex_row_reverse()).flex_shrink_0().gap(px(if ui::narrow() { 9. } else { 12. })).children(tallies.iter().take(if ui::narrow() { 4 } else { 6 }).map(|t| {
        let said = if ui::narrow() { t.count.to_string() } else { format!("{} {}", t.count, t.nouns()) };
        let one = row().when(rtl, |d| d.flex_row_reverse()).gap(px(4.)).text_size(px(12.)).text_color(c.muted_fg).child(icon(kind_glyph(&t.kind), 12.5, c.kind(&t.kind))).child(said);
        motion::shared(("count", id, &t.verb, &t.kind), slot, one).within(1.).aloft()
    }))
}

/// What stands on the face of a group while it is folded, or of a step.
pub(super) struct Front {
    pub title: AnyElement,
    /// What it has done, under what it is on.
    pub under: Option<AnyElement>,
    pub sign: AnyElement,
}

/// `gathers` is for a group on the page: what it is on now is its title, what it has done goes under that,
/// and its sign turns into the next one. Over, the sign says how it went.
pub(super) fn front(step: &Step, pose: &Pose, came: f32, gathers: bool, window: &mut Window, cx: &mut Context<ThreadView>) -> Front {
    let c = colors(cx);
    let Pose { among, tone, rtl, .. } = *pose;
    let (id, holds) = (&step.id, step.holds);
    let part = |name: &str| SharedString::from(format!("{id}-{name}"));
    let (working, failed) = (step.at_work(), step.state == State::Failed);
    let telling = holds && step.now.is_some();
    let under = if gathers { motion::follow(part("under"), if telling { 1. } else { 0. }, motion::GLIDE, window, cx) } else { 0. };
    let under = (under > 0.01).then(|| {
        // Its room closes behind the counts, which are in the title by then.
        let line = row().w_full().h(px(20.)).when(rtl, |d| d.flex_row_reverse()).when(telling, |d| if let Words::Counted(_, tallies) = &step.words { d.child(counts(id, tallies, "under", rtl, &c)) } else { d });
        motion::opening((cx.entity_id(), id, "under"), under, line).into_any_element()
    });
    let told = motion::since(part("told"), &telling, motion::GLIDE, window, cx).clamp(0., 1.);
    let title = match (&step.now, &step.words) {
        (Some(now), _) if holds => motion::lit_softly(motion::saying(part("now"), now.clone(), LINE, window, cx).truncate()).into_any_element(),
        (_, Words::Said(text)) => titled(id, text.clone(), (step.state == State::Running).then_some(motion::lit_softly)),
        (_, Words::Counted(lead, tallies)) if gathers => {
            let words = lead.clone().or_else(|| (step.count > 0).then(|| ui::plural(step.count, "step")));
            row()
                .when(rtl, |d| d.flex_row_reverse())
                .h(px(LINE))
                .min_w_0()
                .gap(px(10.))
                .children(words.map(|words| div().min_w_0().truncate().opacity(told).child(words)))
                .child(counts(id, tallies, "title", rtl, &c))
                .into_any_element()
        }
        (_, Words::Counted(lead, tallies)) => div().truncate().child(counted(lead, tallies, &c)).into_any_element(),
    };
    let sign = if holds {
        let glyph = match step.marks.iter().rev().find(|m| m.live).or(step.marks.last()) {
            Some(mark) if working => mark.glyph,
            _ if working => step.glyph,
            _ if failed => i!("x"),
            _ => i!("check"),
        };
        row().size(px(MARK)).justify_center().child(motion::turning(part("sign"), glyph, sizes().1, tone, window, cx)).into_any_element()
    } else {
        let grown = came.min(1. - among.hidden);
        motion::shared(("mark", id), "line", face(step.glyph, step.logo.as_deref(), tone, grown, cx)).within(1.).aloft().into_any_element()
    };
    Front { title, under, sign }
}

impl Design for Stage {
    fn gap(&self) -> f32 {
        8.
    }

    fn pace(&self) -> f32 {
        0.6
    }

    fn most(&self) -> usize {
        24
    }

    fn chapters(&self) -> bool {
        true
    }

    fn draw(&self, thread: &ThreadView, step: Step, pose: &Pose, held: Option<AnyElement>, window: &mut Window, cx: &mut Context<ThreadView>) -> AnyElement {
        let c = colors(cx);
        let Pose { among, alone, folds, turned, since, rtl, .. } = *pose;
        // A strip made for a step that was here already takes its place, and only its words change.
        let (came, shown) = if among.stays && alone { (1., 1.) } else { (pose.came, pose.shown) };
        let (id, holds) = (step.id.clone(), step.holds);
        let part = |name: &str| SharedString::from(format!("{id}-{name}"));
        let group: SharedString = format!("step-{id}").into();
        let (working, failed) = (step.at_work(), step.state == State::Failed);
        let strip = alone && step.framed;
        let to = if working { 1. } else { 0. };
        let from = if thread.arrivals.is_new(&id) { 0. } else { to };
        let busy = motion::arrive(part("busy"), from, to, motion::GLIDE, window, cx).clamp(0., 1.);
        let name = step.spoken();

        // At work it has the colour of the step it is on, and eases into the next one's.
        let on = step.marks.iter().rev().find(|m| m.live).or(step.marks.last()).filter(|_| holds && strip && working);
        let tone = motion::tinting(part("tone"), on.map_or(pose.tone, |m| m.tone), window, cx);
        let pose = &Pose { tone, ..*pose };
        let ink = if step.signed { c.foreground } else if failed { c.destructive } else if step.muted { c.muted_fg } else { ui::blend(c.muted_fg, c.foreground, busy.max(turned).max(if holds && strip { 0.6 } else { 0. })) };
        let Front { title, under, sign } = front(&step, pose, came, strip && holds, window, cx);
        let wide = sizes().0;
        let shake = if failed { 3. * (1. - since) * (since * 5. * std::f32::consts::PI).sin() } else { 0. };
        let out = px((MARK - wide) / 2.);
        let mark = div().debug_selector(|| format!("mark-{id}")).flex_shrink_0().size(px(MARK)).my(px((LINE - MARK) / 2.)).child(
            div()
                .relative()
                .left(px(shake))
                .size(px(MARK))
                // Only the strip's sign has a ground. The steps in it are lines of a list.
                .when(strip, |d| d.child(div().absolute().left(out).top(out).size(px(wide)).rounded(px(7.)).bg(tone.opacity(0.12 + 0.1 * busy))))
                .child(sign),
        );

        let chevron = folds.then(|| turner(pose, if holds { 1. } else { turned.max(ui::resting() * 0.55) }, &group, &c));
        // On any other line than a group's it stands beside the title.
        let beside = step.now.as_ref().filter(|_| !holds).map(|now| motion::saying(part("now"), now.clone(), LINE, window, cx).min_w_0().truncate().text_size(px(12.)).text_color(c.muted_fg));
        let words = row()
            .when(rtl, |d| d.flex_row_reverse())
            .min_w_0()
            .h(px(LINE))
            .gap(px(8.))
            .child(
                div()
                    .min_w_0()
                    .when(beside.is_some(), |d| d.flex_shrink_0().max_w(relative(0.55)))
                    .debug_selector(|| format!("title-{id}"))
                    .text_size(title_size())
                    .line_height(px(LINE))
                    .text_color(ink)
                    .when(holds || step.signed, |d| d.font_weight(FontWeight::MEDIUM))
                    .when(step.mono, |d| d.font_family(MONO))
                    .when(!failed && !step.muted, |d| d.group_hover(group.clone(), |s| s.text_color(c.foreground)))
                    .child(title),
            )
            .children(step.tags)
            .children(step.server.as_deref().map(|name| server_chip(name, &c)))
            .children(step.file.as_deref().map(|path| thread.file_chip(&id, path, rtl, c.lift, &c, cx)))
            .children(beside);
        let gone = px((1. - shown) * 14.);
        let words = col()
            .flex_1()
            .min_w_0()
            .relative()
            .opacity(shown)
            .map(|d| if rtl { d.left(gone) } else { d.left(-gone) })
            .child(words)
            .children(under)
            .children(step.caption.map(|caption| captioned(&id, &caption, rtl, &c)));

        let bend = if strip { BEND } else { INNER };
        let head = div()
            .id(part("line"))
            .role(if folds { gpui_kit::Role::Button } else { gpui_kit::Role::Group })
            .aria_label(name)
            .group(group.clone())
            .flex()
            .when(rtl, |d| d.flex_row_reverse())
            .items_start()
            .w_full()
            .px(px(PAD))
            .py(px(if strip { 7. } else { 3. }))
            .gap(px(GAP))
            .rounded(px(bend))
            .map(|d| pressable(d, thread, &id, pose, &c, cx))
            .child(mark)
            .child(words)
            .children(step.beside.map(|beside| row().min_w_0().max_w(relative(0.5)).h(px(LINE)).child(beside).opacity(shown)))
            .when(!step.figures.is_empty(), |d| d.child(dotted(step.figures, rtl, &c).opacity(shown)))
            .children(step.control.map(|control| row().flex_shrink_0().h(px(LINE)).child(control).opacity(shown)))
            .children(chevron);

        // One step has a track of one piece, so the strip it becomes part of is as tall as it was.
        let seen = busy * (1. - turned);
        let track = (strip && !step.signed && seen > 0.01).then(|| {
            let past = step.marks.len().saturating_sub(PIECES);
            let mut pieces: Vec<Piece> = step.marks[past..].iter().map(|m| {
                let from = if thread.arrivals.is_new(&m.id) { 0. } else { 1. };
                Piece { tone: m.tone, live: m.live, grown: motion::arrive(SharedString::from(format!("{id}-piece-{}", m.id)), from, 1., motion::MORPH, window, cx).max(0.) }
            }).collect();
            if pieces.is_empty() {
                pieces.push(Piece { tone, live: working, grown: 1. });
            }
            div().w_full().h(px((TRACK + FOOT) * seen)).overflow_hidden().px(px(PAD)).opacity(seen).child(track(pieces, rtl))
        });

        let inset = |d: Div| {
            let near = px(PAD);
            if rtl { d.pr(px(TITLE)).pl(near) } else { d.pl(px(TITLE)).pr(near) }
        };
        let below = step.below.map(|below| inset(div().w_full().pt(px(2.)).pb(px(8.))).child(below).opacity(shown));
        let detail = held.map(|body| {
            let body = if holds {
                div().w_full().pb(px(6.)).child(body)
            } else if step.bare {
                inset(div().w_full().pt(px(2.)).pb(px(10.))).child(div().w_full().rounded(px(INNER)).overflow_hidden().when(!step.rows, |d| d.bg(c.background)).child(body))
            } else {
                inset(div().w_full().pt(px(2.)).pb(px(12.))).child(body)
            };
            ui::opened((cx.entity_id(), &id, "detail"), turned, body.into_any_element())
        });

        let hue = if failed { c.destructive } else { tone };
        let ground = if strip {
            let lively = mix(c.background, if c.dark { 88. } else { 94. }, hue);
            // Solid, as the other is: a see-through white on its way to a solid colour is a grey flash.
            let still = mix(c.background, 100. * (1. - c.well.a), c.foreground);
            ui::blend(still, lively, if failed { 1. } else { busy })
        } else if holds {
            c.foreground.opacity(0.)
        } else {
            c.foreground.opacity(0.035 * turned)
        };
        let line = div()
            .id(part("card"))
            .debug_selector(|| format!("card-{id}"))
            .relative()
            .w_full()
            .rounded(px(bend))
            .bg(ground)
            // A line round it, so that its columns are those of a card.
            .when(strip, |d| d.border_1().border_color(hue.opacity(0.22 * busy)))
            .when(alone && !strip, |d| d.px(px(1.)))
            .child(head)
            .children(track)
            .children(below)
            .children(detail)
            .children(step.peek);
        div().w_full().child(line).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    /// Everything done between two things said is one strip, which is folded while it works. Opened, its
    /// steps stand a level further in.
    #[gpui_kit::test]
    fn the_work_of_a_turn_is_one_strip(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            prefs::pretend(prefs::Prefs { steps: prefs::Steps::Stage, ..Default::default() }, cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
        });
        let (view, cx) = cx.add_window_view(|window, cx| ThreadView::new("stage".into(), window, cx));
        view.update(cx, |view, cx| {
            view.live.update(cx, |live, cx| {
                for (n, (id, kind, status)) in [("a", "read", "completed"), ("b", "search", "completed"), ("c", "execute", "in_progress")].into_iter().enumerate() {
                    let at = 1 + n as i64 * 5_000;
                    let update = serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": format!("Step {id}"), "kind": kind, "status": status});
                    live.data.event(&serde_json::json!({"ev": "update", "seq": 0, "at": at, "update": update}), at, false);
                }
                live.data.turn_active = true;
                cx.notify();
            });
        });
        for wide in [900., 390.] {
            cx.simulate_resize(size(gpui_kit::px(wide), gpui_kit::px(1_200.)));
            for _ in 0..3 {
                cx.run_until_parked();
                cx.update(|window, _| window.refresh());
            }
            cx.run_until_parked();
            let strip = cx.debug_bounds("card-run-a").expect("the strip is drawn");
            let words = (gpui_kit::px(wide).min(crate::theme::chat_width()) - px(32.)).max(Pixels::ZERO);
            assert!((strip.size.width - words).abs() < gpui_kit::px(1.), "{wide}: {strip:?}");
            assert!(cx.debug_bounds("status-title").is_none(), "{wide}: the strip says what the turn is on");
            assert!(["mark-a", "mark-b", "mark-c"].iter().all(|m| cx.debug_bounds(m).is_none()), "{wide}: it is folded");
        }
        view.update(cx, |view, cx| view.toggle("run-a", true, cx));
        for _ in 0..70 {
            std::thread::sleep(std::time::Duration::from_millis(16));
            view.update(cx, |_, cx| cx.notify());
            cx.run_until_parked();
        }
        let mut at = |name: &'static str| cx.debug_bounds(name).unwrap_or_else(|| panic!("{name} is not drawn"));
        let head = at("mark-run-a").center().x;
        // The first two were made side by side, so they are one line of it.
        for mark in ["mark-batch-a", "mark-c"] {
            assert_eq!(at(mark).center().x, head + px(nest()));
        }
        assert!(at("card-c").bottom() <= at("card-run-a").bottom());
    }
}
