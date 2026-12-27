//! Steps as cards, as the web client draws them (components/step-row.tsx and "Steps are a timeline" in
//! client/src/index.css). One that stands alone is a card of one, a group is a card whose rows stand
//! flush with its header, and what a line holds comes out under it. Folded, a group shows the marks of
//! its steps, and unfolding carries each to its own line.

use super::*;

pub struct Cards;

/// Steps that are folded: a mark each, in the order they ran.
fn ribbon(marks: &[Mark], rtl: bool, c: &Colors, cx: &App) -> Div {
    let past = marks.len() - shows(marks);
    row()
        .when(rtl, |d| d.flex_row_reverse())
        .flex_shrink_0()
        .h(px(LINE))
        .gap(px(4.))
        .children(marks[..shows(marks)].iter().map(|m| motion::shared(("mark", &m.id), "ribbon", face(m.glyph, m.logo.as_deref(), m.tone, 1., cx).when(m.live, |d| d.opacity(0.6))).within(1.).aloft()))
        .when(past > 0, |d| d.child(div().pl(px(2.)).text_size(px(10.5)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(format!("+{past}"))))
}

/// The disc under a mark, which says what state its step is in. It is wider than the column.
fn disc(tone: Hsla, state: State, lit: f32, grown: f32) -> Div {
    let wide = sizes().0;
    let out = (MARK - wide) / 2.;
    let ground = div().absolute().inset(px(wide * (1. - grown.max(0.)) / 2.)).rounded_full();
    let ground = match state {
        State::Waiting if !motion::calm() => motion::round(2_000, move |t| ground.bg(tone.opacity(0.16 * (0.45 + 0.55 * (t * 2. - 1.).abs())))).into_any_element(),
        State::Running => ground.bg(tone.opacity(0.22)).into_any_element(),
        _ => ground.bg(tone.opacity(0.13 + 0.07 * lit)).into_any_element(),
    };
    // A still ring says it is running. Nothing leaves it: a page of steps is read while they run.
    let work = (state == State::Running).then(|| div().absolute().inset(px(wide * (1. - grown.max(0.)) / 2.)).rounded_full().border(px(1.5)).border_color(tone.opacity(0.6)));
    div().absolute().left(px(out)).top(px(out)).size(px(wide)).children(work).child(ground)
}

impl Design for Cards {
    fn gap(&self) -> f32 {
        8.
    }

    fn draw(&self, thread: &ThreadView, step: Step, pose: &Pose, held: Option<AnyElement>, _: &mut Window, cx: &mut Context<ThreadView>) -> AnyElement {
        let c = colors(cx);
        let Pose { among, alone, folds, open, turned, came, shown, tone, rtl, .. } = *pose;
        let (id, holds) = (step.id.clone(), step.holds);
        let part = |name: &str| SharedString::from(format!("{id}-{name}"));
        let group: SharedString = format!("step-{id}").into();
        let (active, failed) = (step.at_work(), step.state == State::Failed);
        let ink = if step.signed { c.foreground } else if failed { c.destructive } else if step.muted { c.muted_fg } else { ui::blend(c.muted_fg, c.foreground, if active && !holds { 1. } else if holds { 0. } else { turned }) };
        let side = |d: Div, far: f32, near: f32| if rtl { d.pr(px(far)).pl(px(near)) } else { d.pl(px(far)).pr(px(near)) };
        let framed = alone && step.framed;
        // Opened, a line is a card too, and one in a card stands a step further in.
        let lifted = if (holds || step.signed) && alone { 0. } else { turned };
        let edge = ui::blend(c.border.opacity(0.), c.border, if framed { 1. } else { turned });
        let glow = if step.signed { tone } else { c.primary };
        let edge = if failed { ui::blend(edge, c.destructive, 0.35 * if framed { 1. } else { turned }) } else if active && framed { ui::blend(c.border, glow, if step.signed { 0.4 } else { 0.22 }) } else { edge };
        let rule = c.foreground.opacity(0.07);

        let detail = held.map(|body| {
            let base = div().w_full().border_t_1().border_color(rule);
            let body = match (step.bare, holds) {
                _ if step.signed => side(base, TITLE, PAD).pt(px(10.)).pb(px(12.)).child(body),
                (_, true) => base.pt(px(2.)).pb(px(6.)).child(body),
                (true, _) => base.rounded_b(px(ROUND)).overflow_hidden().when(step.rows, |d| if rtl { d.pr(px(nest())) } else { d.pl(px(nest())) }).child(body),
                _ => base.p(px(PAD)).child(body),
            };
            ui::opened((cx.entity_id(), &id, "detail"), turned, body.into_any_element())
        });
        let title = match step.words {
            Words::Said(text) => titled(&id, text, None),
            Words::Counted(lead, tallies) => div().truncate().child(counted(&lead, &tallies, &c)).into_any_element(),
        };
        // A group's header has its chevron where a step has its mark. On any other line the chevron stands
        // in for the mark while it is pointed at or open. A group in a group has it at its end, and so has
        // one that keeps its mark.
        let (heads, ends) = (holds && alone, holds && !alone || step.signed);
        let chevron = |tone: Hsla| {
            let turn = if rtl { 1. - turned * 0.25 } else { turned * 0.25 };
            row().size(px(MARK)).justify_center().child(icon(if rtl { i!("chevron-left") } else { i!("chevron-right") }, sizes().1, tone).with_transformation(Transformation::rotate(percentage(turn))))
        };
        let mark = div().debug_selector(|| format!("mark-{id}")).relative().flex_shrink_0().size(px(MARK)).my(px((LINE - MARK) / 2.)).map(|d| {
            // One out of the header is its full size already.
            let grown = if among.flies { came } else { came.min(1. - among.hidden) };
            if heads {
                let works = active && turned < 0.5;
                return d.when(works, |d| d.child(disc(c.primary, State::Running, 0., grown))).child(chevron(if active { c.primary } else { c.muted_fg }));
            }
            if among.piled {
                return d;
            }
            let swaps = folds && !ends;
            let glyph = motion::shared(("mark", &id), "line", face(step.glyph, step.logo.as_deref(), tone, grown, cx)).within(1.).aloft();
            d.child(disc(tone, step.state, turned, grown))
                .child(div().when(swaps, |d| d.opacity(1. - turned).when(turned < 0.02, |d| d.group_hover(group.clone(), |s| s.opacity(0.)))).child(glyph))
                .when(swaps, |d| d.child(div().absolute().inset_0().opacity(turned).group_hover(group.clone(), |s| s.opacity(1.)).child(chevron(c.muted_fg))))
        });
        let words = row()
            .when(rtl, |d| d.flex_row_reverse())
            .min_w_0()
            .h(px(LINE))
            .gap(px(8.))
            .child(
                div()
                    .min_w_0()
                    .when(step.now.is_some(), |d| d.flex_shrink_0().max_w(relative(0.55)))
                    .debug_selector(|| format!("title-{id}"))
                    .text_size(title_size())
                    .line_height(px(LINE))
                    .text_color(ink)
                    .when(heads || step.signed, |d| d.font_weight(FontWeight::MEDIUM))
                    .when(step.mono, |d| d.font_family(MONO))
                    .when(!failed && !step.muted, |d| d.group_hover(group.clone(), |s| s.text_color(c.foreground)))
                    .child(title),
            )
            .children(step.tags)
            .children(step.server.as_deref().map(|name| server_chip(name, &c)))
            .children(step.file.as_deref().map(|path| thread.file_chip(&id, path, rtl, c.muted, &c, cx)))
            .children(step.now.map(|now| {
                let line = div().flex_1().min_w_0().when(rtl, |d| d.text_right()).truncate().text_size(px(12.)).text_color(c.muted_fg);
                if step.signed && active { line.child(ui::shimmer(part("now"), now, c.muted_fg)) } else { line.child(now) }
            }))
            .when(holds && !open && !step.marks.is_empty(), |d| d.child(ribbon(&step.marks, rtl, &c, cx)));
        let toggle = id.clone();
        let pointed = c.foreground.opacity(0.04);
        // Closed, a card is all header, so the pointer tints the whole of it.
        let whole = framed && !open && !failed && step.peek.is_none();
        let head = div()
            .id(part("line"))
            .role(gpui_kit::Role::Button)
            .when(folds, |d| d.aria_expanded(open))
            .group(group.clone())
            .flex()
            .when(rtl, |d| d.flex_row_reverse())
            .items_start()
            .w_full()
            .px(px(PAD))
            .py(px(4.))
            .gap(px(GAP))
            .rounded(px(ROUND))
            .map(|d| stop(d, thread, &id, folds, &c, cx))
            .when(folds, |d| d.cursor_pointer().when(!whole, |d| d.hover(|s| s.bg(pointed))).on_click(cx.listener(move |this, _, _, cx| this.toggle(&toggle, !open, cx))))
            .child(mark)
            .child(
                col().flex_1().min_w_0().child(words).children(step.caption.map(|caption| captioned(&id, &caption, rtl, &c)))
                // The words come out from behind the mark.
                .when(shown < 1., |d| { let gone = px((1. - shown) * 10.); d.relative().opacity(shown).map(|d| if rtl { d.left(gone) } else { d.right(gone) }) }),
            )
            .children(step.beside.map(|beside| row().min_w_0().max_w(relative(0.5)).h(px(LINE)).child(beside).opacity(shown)))
            .when(!step.figures.is_empty(), |d| d.child(dotted(step.figures, rtl, &c).opacity(shown)))
            .children(step.control.map(|control| row().flex_shrink_0().h(px(LINE)).child(control).opacity(shown)))
            .when(ends, |d| d.child(row().flex_shrink_0().h(px(LINE)).child(chevron(c.muted_fg))));
        let ground = if framed { c.card } else if lifted > 0.004 { ui::blend(c.card.opacity(0.), crate::theme::mix(c.card, if alone { 100. } else { 97. }, c.foreground), lifted) } else { c.card.opacity(0.) };
        let ground = if failed && !framed { ui::blend(ground, c.destructive.opacity(0.04), 1. - lifted) } else { ground };
        let mut depth: Vec<BoxShadow> = Vec::new();
        if active && framed {
            depth.push(BoxShadow::new(px(0.), px(0.), glow.opacity(0.06)).spread_radius(px(4.)));
        }
        if lifted > 0.004 && alone {
            depth.extend(ui::shadow_card(&c).into_iter().map(|mut s| { s.color = s.color.opacity(lifted); s }));
        }
        let line = div()
            .id(part("card"))
            .debug_selector(|| format!("card-{id}"))
            .relative()
            .rounded(px(ROUND))
            .border_1()
            .border_color(edge)
            .bg(ground)
            .shadow(depth)
            .when(!alone, |d| d.mx(px((PAD - 1.) * lifted)).my(px(4. * lifted)))
            .when(whole && folds, |d| d.hover(|s| s.bg(crate::theme::mix(c.card, 96., c.foreground))))
            .child(head)
            .children(step.below.map(|below| side(div().w_full().pt(px(2.)).pb(px(8.)), TITLE, PAD).child(below).opacity(shown)))
            .children(detail)
            .children(step.peek);
        // A line in a card has the card's own columns: its edge is there only to be drawn when it opens.
        if alone { div().w_full().child(line).into_any_element() } else { div().mx(px(-1. * (1. - lifted))).my(px(-1. * (1. - lifted))).child(line).into_any_element() }
    }
}
