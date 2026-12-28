//! Every shortcut there is, over the page: what each does and the keys it answers to now. They are changed in the
//! settings, which this leads to.

use crate::{
    dock, float, i, keys, platform,
    route::Route,
    theme::{colors, px},
    ui::{self, Input, Look, button, col, icon, row},
};
use gpui_kit::{
    component::input::{self, InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};

const NAME: &str = "shortcuts";
/// How far an arrow moves it.
const LINE: f32 = 56.;

/// Bring it out, or put it away.
pub fn toggle(window: &mut Window, cx: &mut App) {
    if float::shows(NAME) {
        return float::close(window, cx);
    }
    let view = cx.new(|cx| Shortcuts::new(window, cx));
    let input = view.read(cx).input.clone();
    float::view(NAME, None, 860., view.into(), window, cx);
    // A finger would be given a keyboard over half of what it asked for.
    if !platform::coarse() {
        input.update(cx, |i, cx| i.focus(window, cx));
    }
}

struct Shortcuts {
    input: Entity<InputState>,
    scroll: ScrollHandle,
}

/// One section: its name, and each of its keys with what they do.
#[derive(Debug, PartialEq)]
struct Part {
    name: &'static str,
    lines: Vec<(String, &'static str)>,
}

/// Whether every word that was typed is said on a line, by what it does, its keys or the section it is in.
fn found(typed: &str, section: &str, keys: &str, does: &str) -> bool {
    let said = format!("{does} {keys} {section}").to_lowercase();
    typed.to_lowercase().split_whitespace().all(|word| said.contains(word))
}

/// The sections with what is left of them for what was typed. The keys are written as this machine writes them.
fn parts(typed: &str, cx: &App) -> Vec<Part> {
    let own = keys::SECTIONS.iter().map(|(name, _)| (*name, keys::ACTIONS.iter().filter(|s| s.section == *name).map(|s| (keys::chord_of(s, cx), s.label)).collect::<Vec<_>>()));
    let fixed = keys::LISTED.iter().map(|(name, _, list)| (*name, list.iter().map(|(chord, does)| (chord.to_string(), *does)).collect::<Vec<_>>()));
    own.chain(fixed)
        .map(|(name, lines)| Part {
            name,
            lines: lines.into_iter().map(|(chord, does)| (if chord.is_empty() { chord } else { ui::chord(&chord) }, does)).filter(|(keys, does)| found(typed, name, keys, does)).collect(),
        })
        .filter(|part| !part.lines.is_empty())
        .collect()
}

/// Which parts stand in which column: each goes to the one that is the shortest so far.
fn dealt(tall: &[usize], columns: usize) -> Vec<Vec<usize>> {
    let mut out = vec![(0, Vec::new()); columns.max(1)];
    for (n, tall) in tall.iter().enumerate() {
        if let Some(column) = out.iter_mut().min_by_key(|c| c.0) {
            // The name of a part and the air round it take about as much as two lines.
            column.0 += tall + 2;
            column.1.push(n);
        }
    }
    out.into_iter().map(|c| c.1).collect()
}

impl Shortcuts {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("Find a shortcut by what it does or by its keys"));
        cx.subscribe(&input, |this, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.scroll.set_offset(Point::default());
                cx.notify();
            }
        })
        .detach();
        Self { input, scroll: ScrollHandle::new() }
    }

    /// Down by this much, or up by less than nothing.
    fn roll(&self, by: Pixels, cx: &mut Context<Self>) {
        let at = self.scroll.offset();
        self.scroll.set_offset(point(at.x, (at.y - by).clamp(-self.scroll.max_offset().y, Pixels::ZERO)));
        cx.stop_propagation();
        cx.notify();
    }

    /// Nearly all of what is seen of it, so the last line that was read is still there.
    fn page(&self) -> Pixels {
        self.scroll.bounds().size.height * 0.85
    }
}

impl Render for Shortcuts {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let typed = self.input.read(cx).value().trim().to_string();
        let parts = parts(&typed, cx);
        let none = parts.is_empty();
        let columns = dealt(&parts.iter().map(|p| p.lines.len()).collect::<Vec<_>>(), if ui::narrow() { 1 } else { 2 });
        let part = |part: &Part| {
            col()
                .w_full()
                .child(div().px(px(10.)).pb(px(6.)).text_size(px(12.)).line_height(px(16.)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(part.name))
                .children(part.lines.iter().map(|(keys, does)| {
                    let keys = if keys.is_empty() { div().text_size(px(12.)).text_color(c.muted_fg).child("None") } else { ui::kbd(keys.clone(), &c) };
                    row().w_full().min_h(px(30.)).px(px(10.)).gap(px(12.)).child(div().flex_1().min_w_0().text_size(px(13.5)).line_height(px(19.)).child(*does)).child(keys.flex_shrink_0())
                }))
        };
        let tall = (f32::from(platform::room(window).height) * 0.62).min(600. * crate::theme::scale());
        col()
            .id("shortcuts")
            .role(Role::Dialog)
            .aria_label("Keyboard shortcuts")
            .w_full()
            // The caret stays in the box, and these go through what is under it.
            .capture_action(cx.listener(|this, _: &input::MoveUp, _, cx| this.roll(-px(LINE), cx)))
            .capture_action(cx.listener(|this, _: &input::MoveDown, _, cx| this.roll(px(LINE), cx)))
            .capture_action(cx.listener(|this, _: &input::MovePageUp, _, cx| this.roll(-this.page(), cx)))
            .capture_action(cx.listener(|this, _: &input::MovePageDown, _, cx| this.roll(this.page(), cx)))
            .capture_action(cx.listener(|_, _: &input::Escape, window, cx| {
                cx.stop_propagation();
                window.defer(cx, float::close);
            }))
            // The same from the key under them, which has no caret.
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, _, cx| match e.keystroke.key.as_str() {
                _ if e.keystroke.modifiers.modified() => {}
                "up" => this.roll(-px(LINE), cx),
                "down" => this.roll(px(LINE), cx),
                "pageup" => this.roll(-this.page(), cx),
                "pagedown" => this.roll(this.page(), cx),
                _ => {}
            }))
            .child(row().px(px(18.)).h(px(54.)).gap(px(10.)).border_b_1().border_color(c.border).child(icon(i!("keyboard"), 17., c.tint)).child(div().flex_1().min_w_0().text_size(px(15.)).child(Input::new(&self.input).appearance(false))))
            .child(
                div()
                    .id("shortcuts-list")
                    .track_scroll(&self.scroll)
                    .w_full()
                    .max_h(gpui_kit::px(tall))
                    .overflow_y_scroll()
                    .px(px(10.))
                    .py(px(16.))
                    .child(row().w_full().items_start().gap(px(16.)).children(columns.into_iter().map(|own| col().flex_1().min_w_0().gap(px(20.)).children(own.into_iter().map(|n| part(&parts[n]))))))
                    .when(none, |d| d.child(div().px(px(10.)).py(px(12.)).text_size(px(13.)).text_color(c.muted_fg).child("Nothing by that name"))),
            )
            .child(
                row().h(px(46.)).px(px(12.)).gap(px(8.)).justify_end().border_t_1().border_color(c.border).bg(c.well).child(button("shortcuts-change", "Change the keys").look(Look::Outline).glyph(i!("settings")).on_click(|_, window, cx| {
                    float::close(window, cx);
                    dock::navigate(Route::Settings("keyboard".into()), false, window, cx);
                })),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_shortcut_is_found_by_what_it_does_its_keys_or_its_section() {
        let line = |typed| found(typed, "Tabs", "Ctrl W", "Close tab");
        assert!(line("") && line("close") && line("ctrl w") && line("tabs CLOSE"));
        assert!(!line("close thread"));
    }

    #[test]
    fn the_columns_come_out_about_as_long() {
        assert_eq!(dealt(&[10, 4, 3, 1], 2), [vec![0], vec![1, 2, 3]]);
        assert_eq!(dealt(&[3, 9], 1), [vec![0, 1]]);
        assert!(dealt(&[], 2).iter().all(Vec::is_empty));
    }

    #[gpui_kit::test]
    fn every_shortcut_is_on_it_with_the_keys_it_has_now(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            crate::prefs::init(cx);
            let all = parts("", cx);
            assert_eq!(all.len(), keys::SECTIONS.len() + keys::LISTED.len());
            for shortcut in keys::ACTIONS {
                let part = all.iter().find(|p| p.name == shortcut.section).unwrap();
                let chord = keys::chord_of(shortcut, cx);
                assert!(part.lines.contains(&(ui::chord(&chord), shortcut.label)), "{}", shortcut.label);
            }
            assert_eq!(parts("reopen", cx).iter().map(|p| p.name).collect::<Vec<_>>(), ["Tabs"]);
        });
    }

    #[gpui_kit::test]
    fn it_comes_and_goes_with_the_same_key(cx: &mut gpui_kit::TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            crate::prefs::init(cx);
            crate::theme::apply(None, cx);
            crate::store::init(cx);
            float::init(cx);
        });
        let cx = cx.add_empty_window();
        cx.update(toggle);
        assert!(float::shows(NAME));
        cx.update(toggle);
        assert!(!float::shows(NAME));
    }
}
