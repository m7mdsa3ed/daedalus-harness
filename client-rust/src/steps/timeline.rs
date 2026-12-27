//! Steps as beads on one line, which the work itself draws. While a turn runs the line ends in the dot
//! that says what the agent is doing. A step that begins pushes that dot down and swells out of the line
//! where it was. At work a bead is filled and its title is
//! lit; done, a ring closes round it and it goes quiet. A folded group is a bead with a number, and its
//! steps lie behind its words like coins, which the pointer spreads.
//!
//! The beads begin where the words of the page do (`outset`), and the line about the turn with them. The
//! steps of a group branch off its line, a level further in, with their beads under its title. The line
//! stops at what is said, and at a step that is read from the other side.

use super::*;
use crate::theme::mix;
use std::f32::consts::PI;

pub struct Timeline;

/// How thick the line is, and the air it leaves round a bead.
const THICK: f32 = 2.;
const AIR: f32 = 2.5;
/// Where the middle of a bead is, from the top of its row.
const MIDDLE: f32 = 4. + LINE / 2.;
/// The room under a step that has another after it.
const UNDER: f32 = 4.;
/// How round the ground of a group is, and of what a step shows.
const BEND: f32 = 12.;
/// How far a row of a group stands in from the ground they share.
const EDGE: f32 = 4.;
/// A bead filling as its step begins, and emptying after it.
const FILL: Feel = Feel(0.28, 1.);

/// From where to where the line goes in a box this tall: down to the bead, and on from it.
fn parts(tall: f32, clear: f32, above: f32, below: f32) -> [(f32, f32); 2] {
    let (over, under) = ((MIDDLE - clear).clamp(0., tall), (MIDDLE + clear).clamp(0., tall));
    [(0., over * above), (under, under + (tall - under) * below)]
}

/// A piece of the line, laid under whatever it goes by.
#[derive(Clone, Copy)]
struct Strand {
    /// How much there is of what comes down to the bead, and of what goes on from it.
    above: f32,
    below: f32,
    /// How far it keeps from the middle of the bead. With no bead there it goes straight through.
    clear: f32,
    /// Its colour near the bead.
    tone: Hsla,
    /// Nothing comes after it, so it thins out.
    ends: bool,
    /// It goes past steps that are not shown.
    skips: bool,
    rtl: bool,
}

impl Strand {
    /// Past something that is no step.
    fn past(rtl: bool, c: &Colors) -> Self {
        Self { above: 1., below: 1., clear: 0., tone: c.tint, ends: false, skips: false, rtl }
    }

    fn draw(self, c: &Colors) -> impl IntoElement + use<> {
        let rest = c.foreground.opacity(if c.dark { 0.17 } else { 0.13 });
        canvas(|_, _, _| {}, move |bounds, _, window, _| self.paint(bounds, rest, window)).absolute().inset_0()
    }

    fn paint(&self, b: Bounds<Pixels>, rest: Hsla, window: &mut Window) {
        let scale = crate::theme::scale();
        let tall = f32::from(b.size.height) / scale;
        let middle = px(PAD + MARK / 2.);
        let left = (if self.rtl { b.right() - middle } else { b.left() + middle }) - px(THICK / 2.);
        let mut piece = |from: f32, to: f32, a: Hsla, z: Hsla| {
            let bounds = Bounds::new(point(left, b.top() + px(from)), size(px(THICK), px(to - from)));
            window.paint_quad(fill(bounds, linear_gradient(180., linear_color_stop(a, 0.), linear_color_stop(z, 1.))));
        };
        if self.skips {
            // A point for each of a few, whatever their number.
            let mut at = 3.;
            while at + THICK <= tall {
                piece(at, at + THICK, rest, rest);
                at += THICK * 3.;
            }
            return;
        }
        let near = if self.clear > 0. { self.tone.opacity(0.5) } else { rest };
        let last = if self.ends { rest.opacity(0.) } else { rest };
        let [over, under] = parts(tall, self.clear, self.above, self.below);
        for ((from, to), a, z) in [(over, rest, near), (under, near, last)] {
            if to - from < 0.5 {
                continue;
            }
            piece(from, to, a, z);
        }
    }
}

/// What leads from the line of a group to the bead of one of its steps.
fn branch(rtl: bool, seen: f32, c: &Colors) -> impl IntoElement + use<> {
    let tone = c.foreground.opacity(if c.dark { 0.17 } else { 0.13 } * seen);
    let (from, long) = (PAD + (MARK + THICK) / 2., nest() - (sizes().0 + THICK) / 2. - AIR);
    canvas(|_, _, _| {}, move |b, _, window, _| {
        // A row that is still making its room has no bead to lead to yet.
        if b.size.height < px(MIDDLE) {
            return;
        }
        let left = if rtl { b.right() - px(from + long) } else { b.left() + px(from) };
        window.paint_quad(fill(Bounds::new(point(left, b.top() + px(MIDDLE - THICK / 2.)), size(px(long), px(THICK))), tone));
    })
    .absolute()
    .inset_0()
}

/// How far its bead has swollen. It starts once the row has made the room for it, and goes a little past
/// its size as it lands.
fn swell(pose: &Pose) -> f32 {
    ((pose.came - 0.35) / 0.65).max(0.) * (1. - pose.among.hidden)
}

/// A round ground in the middle of the marks' column, this wide.
fn round(wide: f32) -> Div {
    let out = px((MARK - wide) / 2.);
    div().absolute().left(out).top(out).size(px(wide)).rounded_full()
}

/// What a step is on the line. It swells as it comes, is filled for as long as `lit`, hops when it went
/// well and shakes when it did not.
fn bead(step: &Step, pose: &Pose, lit: f32, c: &Colors, window: &mut Window, cx: &mut App) -> Div {
    let Pose { among, came, turned, since, tone, .. } = *pose;
    let (wide, swell) = (sizes().0, swell(pose));
    // A logo has colours of its own, which a full ground would swallow.
    let full = if step.logo.is_some() { 0. } else { lit * swell.min(1.) };
    // Halfway the sign and its ground would be one colour, so the sign changes over at once.
    let ink = ui::blend(tone, c.background, motion::smooth((full - 0.3) / 0.2));
    let well = step.state == State::Done && since < 0.99;
    let hop = if well { 0.18 * (PI * (since * 1.6).min(1.)).sin() } else { 0. };
    let shake = if step.state == State::Failed { 3. * (1. - since) * (since * 5. * PI).sin() } else { 0. };
    let sign = if step.count > 0 {
        let said = if step.count > 99 { "99+".to_string() } else { step.count.to_string() };
        let small = if step.count > 99 { 8. } else { 10.5 };
        row().size(px(MARK)).justify_center().text_size(px(small)).font_weight(FontWeight::SEMIBOLD).text_color(ink).opacity(swell.min(1.)).child(motion::rolling(SharedString::from(format!("{}-count", step.id)), &said, MARK, window, cx)).into_any_element()
    } else {
        // One that flies here out of a folded group is its full size all the way.
        let grown = (if among.flies { came } else { swell }) * (1. + hop);
        motion::shared(("mark", &step.id), "line", face(step.glyph, step.logo.as_deref(), ink, grown, cx)).within(1.).aloft().into_any_element()
    };
    div()
        .relative()
        .left(px(shake))
        .size(px(MARK))
        .child(round(wide * swell).bg(ui::blend(tone.opacity(0.13 + 0.07 * turned), tone, full)))
        .when(well, |d| {
            let far = wide + 4. + 6. * since;
            let out = px((MARK - far) / 2.);
            d.child(motion::ring(motion::smooth(since / 0.6), far, 1.5, c.success.opacity(1. - motion::smooth((since - 0.45) / 0.55))).absolute().left(out).top(out))
        })
        .child(sign)
}

/// The steps of a folded group, each a coin with its edge under the next. `fan` spreads them.
fn coins(marks: &[Mark], fan: f32, rtl: bool, c: &Colors, cx: &App) -> Div {
    let past = marks.len() - shows(marks);
    // As far as they can lie on each other with every sign whole.
    let over = px(-3. + 5. * fan);
    row()
        .when(rtl, |d| d.flex_row_reverse())
        .flex_shrink_0()
        .h(px(LINE))
        .children(marks[..shows(marks)].iter().enumerate().map(|(n, m)| {
            let mark = motion::shared(("mark", &m.id), "ribbon", face(m.glyph, m.logo.as_deref(), m.tone, 1., cx).when(m.live, |d| d.opacity(0.6))).within(1.).aloft();
            row()
                .justify_center()
                .flex_shrink_0()
                .size(px(21.))
                .rounded_full()
                // Solid, because what lies under it is another one.
                .bg(mix(c.background, 86., m.tone))
                .border(px(1.5))
                .border_color(c.background)
                .when(n > 0, |d| if rtl { d.mr(over) } else { d.ml(over) })
                .child(mark)
        }))
        .when(past > 0, |d| d.child(div().px(px(4.)).text_size(px(10.5)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(format!("+{past}"))))
}

impl Design for Timeline {
    fn gap(&self) -> f32 {
        UNDER
    }

    fn pace(&self) -> f32 {
        0.6
    }

    fn most(&self) -> usize {
        24
    }

    fn outset(&self) -> f32 {
        // The line round a card, the room before a bead, and what the bead has over its column.
        1. + PAD - (sizes().0 - MARK) / 2.
    }

    fn nested(&self, row: AnyElement, at: Nested, rtl: bool, c: &Colors) -> AnyElement {
        let rail = at.reached.then(|| Strand { below: if at.passed { 1. } else { 0. }, ..Strand::past(rtl, c) }.draw(c));
        let branch = (at.reached && at.step).then(|| branch(rtl, at.seen, c));
        div().relative().w_full().children(rail).children(branch).child(div().w_full().map(|d| if rtl { d.pr(px(nest())) } else { d.pl(px(nest())) }).child(row)).into_any_element()
    }

    fn draw(&self, thread: &ThreadView, step: Step, pose: &Pose, held: Option<AnyElement>, window: &mut Window, cx: &mut Context<ThreadView>) -> AnyElement {
        let c = colors(cx);
        let Pose { among, alone, folds, open, turned, shown, tone, rtl, .. } = *pose;
        let (id, holds, joined) = (step.id.clone(), step.holds, among.joined);
        let part = |name: &str| SharedString::from(format!("{id}-{name}"));
        let group: SharedString = format!("step-{id}").into();
        let failed = step.state == State::Failed;
        let lit = motion::follow(part("lit"), if step.at_work() { 1. } else { 0. }, FILL, window, cx).clamp(0., 1.);
        // The line draws back into the last bead when nothing comes after it any more.
        let goes_on = motion::follow(part("on"), if joined.below { 1. } else { 0. }, motion::GLIDE, window, cx).clamp(0., 1.);
        // Rows that stand under it are on a ground with it: all of a group's, or the one it is on now.
        let peeks = motion::follow(part("peeks"), if step.peek.is_some() { 1. } else { 0. }, motion::GLIDE, window, cx).clamp(0., 1.);
        let gathers = holds || step.peek.is_some();
        let rests = if holds { turned.max(peeks) } else { peeks };
        let edge = if alone { 0. } else { EDGE };

        let strand = Strand {
            above: if joined.above { 1. } else { 0. },
            below: goes_on.max(if gathers { rests } else { turned }),
            // The bead pushes the line apart as it swells. One that is in the header over it is not there.
            clear: if among.piled { 0. } else { (sizes().0 / 2. + AIR) * swell(pose) },
            tone,
            ends: !joined.below && !(gathers && rests > 0.),
            skips: false,
            rtl,
        };
        let mark = bead(&step, pose, lit, &c, window, cx);
        let mark = div().debug_selector(|| format!("mark-{id}")).flex_shrink_0().size(px(MARK)).my(px((LINE - MARK) / 2.)).when(!among.piled, |d| d.child(mark));

        let name = step.spoken();
        let bright = if holds { 0.6 * lit.max(turned) } else { lit.max(turned) };
        let ink = if step.signed { c.foreground } else if failed { c.destructive } else if step.muted { c.muted_fg } else { ui::blend(c.muted_fg, c.foreground, bright) };
        let title = match step.words {
            Words::Said(text) => titled(&id, text, (step.state == State::Running).then_some(motion::lit)),
            Words::Counted(lead, tallies) => div().truncate().child(counted(&lead, &tallies, &c)).into_any_element(),
        };
        let hot = (holds && !step.marks.is_empty()).then(|| window.use_keyed_state(part("hot"), cx, |_, _| false));
        let spread = hot.as_ref().is_some_and(|hot| *hot.read(cx));
        let fan = if hot.is_some() { motion::follow(part("fan"), if spread { 1. } else { 0. }, motion::MORPH, window, cx) } else { 0. };
        // What it is on now makes way for the next thing.
        let (told, now) = (step.now.is_some(), step.now.map(|now| motion::saying(part("now"), now, LINE, window, cx).min_w_0().truncate().text_size(px(12.)).text_color(c.muted_fg)));
        // The pointer brings it out. A phone has none, and has room for it only where there is most to open.
        let chevron = (folds && (holds || turned > 0.01 || !ui::narrow())).then(|| {
            let turn = if rtl { 1. - turned * 0.25 } else { turned * 0.25 };
            let seen = turned.max(ui::resting() * 0.55);
            row().flex_shrink_0().size(px(14.)).justify_center().opacity(seen).group_hover(group.clone(), |s| s.opacity(1.)).child(icon(if rtl { i!("chevron-left") } else { i!("chevron-right") }, 13., c.muted_fg).with_transformation(Transformation::rotate(percentage(turn))))
        });
        let words = row()
            .when(rtl, |d| d.flex_row_reverse())
            .min_w_0()
            .h(px(LINE))
            .gap(px(8.))
            .child(
                div()
                    .min_w_0()
                    .when(told, |d| d.flex_shrink_0().max_w(relative(0.55)))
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
            .children(now)
            .when(holds && !open && !step.marks.is_empty(), |d| d.child(coins(&step.marks, fan, rtl, &c, cx)))
            .children(chevron);
        let words = col().flex_1().min_w_0().child(words).children(step.caption.map(|caption| captioned(&id, &caption, rtl, &c)));
        // They are uncovered from the bead on.
        let words = if shown < 1. { motion::wiped(shown, rtl, words.opacity((shown * 1.5).min(1.))).into_any_element() } else { words.into_any_element() };

        let head = div()
            .id(part("line"))
            .role(if folds { gpui_kit::Role::Button } else { gpui_kit::Role::Group })
            .aria_label(name)
            .group(group.clone())
            .relative()
            .flex()
            .when(rtl, |d| d.flex_row_reverse())
            .items_start()
            .mx(px(edge))
            .px(px(PAD - edge))
            .py(px(4.))
            .gap(px(GAP))
            .rounded(px(BEND - edge))
            .map(|d| pressable(d, thread, &id, pose, &c, cx))
            .when_some(hot, |d, hot| {
                d.on_hover(move |on, _, cx| {
                    hot.update(cx, |hot, cx| {
                        *hot = *on;
                        cx.notify();
                    })
                })
            })
            .child(mark)
            .child(words)
            .children(step.beside.map(|beside| row().min_w_0().max_w(relative(0.5)).h(px(LINE)).child(beside).opacity(shown)))
            .when(!step.figures.is_empty(), |d| d.child(dotted(step.figures, rtl, &c).opacity(shown)))
            .children(step.control.map(|control| row().flex_shrink_0().h(px(LINE)).child(control).opacity(shown)));

        // What stands under a title starts where it does. A phone has no room to leave at the other side.
        let inset = |d: Div| {
            let near = px(if ui::narrow() { edge } else { PAD });
            if rtl { d.pr(px(TITLE)).pl(near) } else { d.pl(px(TITLE)).pr(near) }
        };
        let below = step.below.map(|below| inset(div().w_full().pt(px(2.)).pb(px(8.))).child(below).opacity(shown));
        let detail = held.map(|body| {
            let body = if holds {
                div().w_full().child(body)
            } else if step.bare {
                // A pane has this ground too, but not these corners. On it the chips of a row would not be seen.
                inset(div().w_full().pt(px(2.)).pb(px(10.))).child(div().w_full().p(px(4.)).rounded(px(BEND)).bg(if step.rows { c.well } else { c.muted }).when(!alone, |d| d.border_1().border_color(c.rim)).child(body))
            } else {
                inset(div().w_full().pt(px(2.)).pb(px(12.))).child(body)
            };
            ui::opened((cx.entity_id(), &id, "detail"), turned, body.into_any_element())
        });

        let peek = step.peek.map(|peek| {
            // The line goes through the air under it too.
            let foot = joined.below.then(|| div().absolute().bottom_0().left_0().right_0().h(px(PEEKED)).child(Strand::past(rtl, &c).draw(&c)));
            div().relative().children(foot).child(peek)
        });

        let ground = (rests > 0.004).then(|| div().absolute().top_0().bottom(px(edge / 2.)).left(px(edge)).right(px(edge)).rounded(px(BEND)).bg(c.well.opacity(rests)));
        let line = div().id(part("card")).debug_selector(|| format!("card-{id}")).relative().children(ground);
        let line = if gathers {
            // The rows under it have pieces of the line of their own, so its own ends with its header.
            let under = if alone { UNDER * rests } else { UNDER };
            line.child(div().relative().pb(px(under)).child(strand.draw(&c)).child(head)).children(below).children(detail).children(peek)
        } else {
            line.when(!alone, |d| d.pb(px(UNDER))).child(strand.draw(&c)).child(head).children(below).children(detail)
        };
        // A card has a line round it, and its columns start inside that. The beads begin where the words do.
        if alone { div().w_full().child(div().mx(px(-self.outset())).px(px(1.)).child(line)).into_any_element() } else { line.into_any_element() }
    }

    fn beside(&self, what: AnyElement, by: Joined, skips: bool, rtl: bool, c: &Colors) -> AnyElement {
        if !by.below {
            return what;
        }
        div().relative().w_full().child(Strand { skips, ..Strand::past(rtl, c) }.draw(c)).child(what).into_any_element()
    }

    fn joint(&self, at: Joint, _: Joined, rtl: bool, c: &Colors) -> Option<AnyElement> {
        let past = Strand::past(rtl, c);
        let place = div().absolute().left(px(1. - self.outset())).right(px(1. - self.outset()));
        Some(match at {
            Joint::Foot(tall) => place.bottom_0().h(px(tall)).child(past.draw(c)),
            // A dot is there, or a sign that is larger and no bead either.
            Joint::Status => place.top_0().h(px(MIDDLE * 2.)).child(Strand { below: 0., clear: 9., ..past }.draw(c)),
        }.into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn the_line_is_whole_but_for_its_beads() {
        assert_eq!(parts(36., 0., 1., 1.), [(0., 16.), (16., 36.)]);
        assert_eq!(parts(36., 12.5, 1., 1.), [(0., 3.5), (28.5, 36.)]);
        // Half of what goes on is drawn back into the bead, not away from it.
        assert_eq!(parts(48.5, 12.5, 0., 0.5), [(0., 0.), (28.5, 38.5)]);
        assert!(parts(8., 12.5, 1., 1.).iter().all(|(from, to)| from <= to && *to <= 8.));
    }
}
