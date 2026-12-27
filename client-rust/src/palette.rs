//! Ctrl K: every thread, project, place and command, found by a few letters.

use crate::theme::px;
use crate::{
    coming, dock,
    i,
    prefs::{self, Steps, ThemeChoice},
    route::Route,
    store::store,
    theme::colors,
    ui::{self, Glyph, col, icon, row},
};
use crate::{motion::{Glider, Ground}, ui::Input};
use gpui_kit::{
    component::input::{self, InputEvent, InputState},
    prelude::FluentBuilder as _,
    *,
};

#[derive(Clone)]
enum Act {
    Go(Route),
    Ask,
    NewThread(String),
    Theme(ThemeChoice),
    Steps(Steps),
    Run(fn() -> Box<dyn Action>),
    Refresh,
    Arrange(dock::Preset),
    KeepLayout,
    UseLayout(String),
}

#[derive(Clone)]
struct Entry {
    section: &'static str,
    glyph: Glyph,
    label: String,
    detail: String,
    act: Act,
    /// The project whose logo stands where the sign would.
    project: Option<String>,
}

/// How well a needle fits: a run at the start beats a run at a word, beats letters in order.
pub fn score(needle: &str, hay: &str) -> Option<i32> {
    if needle.is_empty() {
        return Some(0);
    }
    let hay = hay.to_lowercase();
    let mut total = 0;
    for word in needle.to_lowercase().split_whitespace() {
        total += if hay.starts_with(word) {
            100
        } else if hay.split(|c: char| !c.is_alphanumeric()).any(|w| w.starts_with(word)) {
            60
        } else if hay.contains(word) {
            40
        } else {
            let mut rest = hay.chars();
            if !word.chars().all(|c| rest.any(|h| h == c)) || word.len() < 3 {
                return None;
            }
            5
        };
    }
    Some(total)
}

pub enum PaletteEvent {
    Close,
}
impl EventEmitter<PaletteEvent> for Palette {}

pub struct Palette {
    input: Entity<InputState>,
    selected: usize,
    found: Vec<Entry>,
    scroll: ScrollHandle,
    glider: Glider,
    /// What the messages were last searched for. It trails the typing.
    deep: String,
    /// What was said in the threads is still being looked through.
    asking: bool,
    later: Option<Task<()>>,
}

impl Palette {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("Search threads, projects and commands, or ask something new"));
        cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::Change => {
                this.selected = 0;
                this.search(cx);
            }
            InputEvent::PressEnter { secondary, .. } => this.run(this.selected, *secondary, window, cx),
            _ => {}
        })
        .detach();
        let mut this = Self { input, selected: 0, found: Vec::new(), scroll: ScrollHandle::new(), glider: Glider::default(), deep: String::new(), asking: false, later: None };
        cx.observe(&store(cx), |this, _, cx| this.search(cx)).detach();
        this.search(cx);
        this
    }

    pub fn focus(&self, window: &mut Window, cx: &mut App) {
        self.input.update(cx, |i, cx| i.focus(window, cx));
    }

    fn search(&mut self, cx: &mut Context<Self>) {
        let needle = self.input.read(cx).value().trim().to_string();
        let shared = store(cx);
        let s = shared.read(cx);
        let entry = |section, glyph, label: &str, detail: String, act| Entry { section, glyph, label: label.into(), detail, act, project: None };
        let mut threads: Vec<&crate::wire::Session> = s.sessions.iter().filter(|s| s.is_listed() && s.deleted_at.is_none() && s.closed_at.is_none()).collect();
        threads.sort_by_key(|s| std::cmp::Reverse(s.activity_at()));
        let mut all: Vec<Entry> = threads
            .into_iter()
            .map(|t| entry("Threads", i!("daedalus"), &t.title, format!("{} \u{b7} {}", s.project(&t.project_id).map_or("Other", |p| &p.name), ui::time::age(t.activity_at())), Act::Go(Route::Thread(t.id.clone()))))
            .collect();
        let mut said = Vec::new();
        self.asking = needle.chars().count() >= 3;
        if self.asking && needle == self.deep {
            let path = format!("/api/search?q={}", crate::net::encode(&needle));
            let answer = crate::pages::fetch(&path, cx);
            self.asking = answer.is_none() && crate::pages::failed(&path, cx).is_none();
            for hit in answer.iter().flat_map(|v| v["results"].as_array().cloned().unwrap_or_default()).take(8) {
                let text = |k: &str| hit[k].as_str().unwrap_or_default().to_string();
                // The matched words come wrapped in marks no font draws, among markdown nobody needs here.
                let plain: String = text("snippet").chars().filter(|c| (!c.is_control() || c.is_whitespace()) && !('\u{e000}'..='\u{f8ff}').contains(c) && !matches!(c, '*' | '`' | '#')).collect();
                let snippet: String = plain.split_whitespace().collect::<Vec<_>>().join(" ");
                said.push(entry("Messages", i!("message-square"), &snippet, text("title"), Act::Go(Route::Thread(text("sessionId")))));
            }
        }
        for p in &s.projects {
            all.push(Entry { project: Some(p.id.clone()), ..entry("Projects", i!("folder"), &p.name, p.cwd.clone(), Act::Go(Route::Project(p.id.clone()))) });
            all.push(entry("Projects", i!("message-square-plus"), &format!("New thread in {}", p.name), String::new(), Act::NewThread(p.id.clone())));
        }
        for (glyph, label, route) in [
            (i!("square-kanban"), "Tasks", Route::Board(None)),
            (i!("radio-tower"), "Signals", Route::Signals(None)),
            (i!("network"), "Thread graph", Route::Graph),
            (i!("bell"), "Inbox", Route::Inbox),
        ] {
            all.push(entry("Go to", glyph, label, String::new(), Act::Go(route)));
        }
        for (id, label, detail) in crate::settings::sections() {
            all.push(entry("Settings", i!("settings"), label, (*detail).into(), Act::Go(Route::Settings((*id).into()))));
        }
        for shortcut in crate::keys::ACTIONS {
            let chord = crate::keys::chord_of(shortcut, cx);
            all.push(entry("Commands", i!("command"), shortcut.label, if chord.is_empty() { String::new() } else { ui::chord(&chord) }, Act::Run(shortcut.make)));
        }
        for (glyph, label, act) in [
            (i!("sun"), "Use the light theme", Act::Theme(ThemeChoice::Light)),
            (i!("moon"), "Use the dark theme", Act::Theme(ThemeChoice::Dark)),
            (i!("monitor"), "Follow the system theme", Act::Theme(ThemeChoice::System)),
            (i!("gallery-vertical-end"), "Draw steps as one strip", Act::Steps(Steps::Stage)),
            (i!("rows-2"), "Draw steps as cards", Act::Steps(Steps::Cards)),
            (i!("git-commit-horizontal"), "Draw steps on a timeline", Act::Steps(Steps::Timeline)),
            (i!("refresh-cw"), "Refresh the thread list", Act::Refresh),
        ] {
            all.push(entry("Commands", glyph, label, String::new(), act));
        }
        if !ui::narrow() {
            for (preset, label, glyph) in dock::presets() {
                all.push(entry("Workspace", glyph, &format!("Arrange: {label}"), String::new(), Act::Arrange(preset)));
            }
        }
        all.push(entry("Workspace", i!("save"), "Save this layout\u{2026}", String::new(), Act::KeepLayout));
        for name in dock::layouts() {
            all.push(entry("Workspace", i!("layout-grid"), &format!("Layout: {name}"), "Opens and closes panels to match".into(), Act::UseLayout(name.clone())));
        }
        let mut found: Vec<(i32, Entry)> = all.into_iter().filter_map(|e| Some((score(&needle, &format!("{} {}", e.label, e.detail))?, e))).collect();
        if needle.is_empty() {
            let mut shown = 0;
            found.retain(|(_, e)| {
                shown += usize::from(e.section == "Threads");
                (e.section == "Threads" && shown <= 8) || e.section == "Go to"
            });
        } else {
            found.sort_by_key(|(n, _)| std::cmp::Reverse(*n));
            found.truncate(40);
            // Kept in their sections, each where its best match put it.
            let order: Vec<&'static str> = found.iter().fold(Vec::new(), |mut o, (_, e)| { if !o.contains(&e.section) { o.push(e.section) } o });
            found.sort_by_key(|(_, e)| order.iter().position(|s| *s == e.section));
        }
        self.found = found.into_iter().map(|(_, e)| e).chain(said).collect();
        if needle != self.deep {
            self.later = Some(cx.spawn(async move |this, cx| {
                crate::platform::sleep(220, cx).await;
                let _ = this.update(cx, |this, cx| {
                    this.deep = this.input.read(cx).value().trim().to_string();
                    this.search(cx);
                });
            }));
        }
        if !needle.is_empty() {
            self.found.push(entry("Ask", i!("sparkles"), &format!("Start a thread: {needle}"), String::new(), Act::Ask));
        }
        cx.notify();
    }

    fn run(&mut self, index: usize, fresh: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(entry) = self.found.get(index).cloned() else { return };
        cx.emit(PaletteEvent::Close);
        let text = self.input.read(cx).value().trim().to_string();
        cx.defer_in(window, move |_, window, cx| match entry.act {
            Act::Go(route) => dock::pick(route, fresh, window, cx),
            Act::NewThread(project) => crate::sidebar::start_thread(Some(&project), window, cx),
            Act::Ask => {
                let Some(id) = store(cx).update(cx, |s, cx| s.new_draft(None, cx)) else { return };
                dock::navigate(Route::Thread(id.clone()), true, window, cx);
                let sent = store(cx).update(cx, |s, cx| s.send(&id, text, Vec::new(), false, cx));
                cx.spawn(async move |_, cx| {
                    if let Err(error) = sent.await {
                        cx.update(|cx| store(cx).update(cx, |s, cx| s.failed("Couldn't start this thread", &error, cx)));
                    }
                })
                .detach();
            }
            Act::Arrange(preset) => dock::soon(window, cx, move |d, window, cx| d.arrange(preset, window, cx)),
            Act::KeepLayout => crate::tabs::keep_layout(window, cx),
            Act::UseLayout(name) => dock::soon(window, cx, move |d, window, cx| d.use_layout(&name, window, cx)),
            Act::Theme(theme) => prefs::update(cx, |p| p.theme = theme),
            Act::Steps(steps) => prefs::update(cx, |p| p.steps = steps),
            Act::Run(make) => window.dispatch_action(make(), cx),
            Act::Refresh => store(cx).update(cx, |s, cx| s.refresh_sessions(cx)),
        });
    }

    fn step(&mut self, by: isize, cx: &mut Context<Self>) {
        if !self.found.is_empty() {
            self.selected = (self.selected as isize + by).rem_euclid(self.found.len() as isize) as usize;
            self.scroll.scroll_to_item(self.selected);
            cx.notify();
        }
    }
}

impl Render for Palette {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let mut last = "";
        let glider = self.glider.clone();
        let heading = |words: &'static str, first: bool| div().px(px(12.)).pt(px(if first { 6. } else { 12. })).pb(px(5.)).text_size(px(11.5)).font_weight(FontWeight::MEDIUM).text_color(c.muted_fg).child(words);
        let rows: Vec<AnyElement> = self
            .found
            .iter()
            .enumerate()
            .map(|(n, e)| {
                let head = (e.section != last).then_some(e.section);
                last = e.section;
                let on = n == self.selected;
                // The messages stand over the last line, which is there for whatever is typed.
                let asking = self.asking && e.section == "Ask";
                col()
                    .flex_shrink_0()
                    .when(asking, |d| d.child(heading("Messages", n == 0)).children(coming::names("message-coming", 3, px(38.), &c)))
                    .when_some(head, |d, h| d.child(heading(h, n == 0 && !asking)))
                    .child(
                        row()
                            .id(("entry", n))
                            .role(Role::ListBoxOption)
                            .aria_label(e.label.clone())
                            .aria_selected(on)
                            .relative()
                            .h(px(38.))
                            .px(px(12.))
                            .gap(px(11.))
                            .cursor_pointer()
                            .when(on, |d| d.child(glider.mark(n)))
                            .on_mouse_move(cx.listener(move |this, _: &MouseMoveEvent, _, cx| {
                                if this.selected != n {
                                    this.selected = n;
                                    cx.notify();
                                }
                            }))
                            .child(match &e.project {
                                Some(id) => ui::project_face(id, 16., cx),
                                None => icon(e.glyph, 16., if on { c.tint } else { c.muted_fg }).into_any_element(),
                            })
                            .child(div().flex_1().truncate().text_size(px(14.)).child(e.label.clone()))
                            .child(div().max_w(px(260.)).truncate().text_size(px(12.)).text_color(c.muted_fg).child(e.detail.clone()))
                            .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| this.run(n, e.modifiers().secondary(cx), window, cx))),
                    )
                    .into_any_element()
            })
            .collect();
        let hint = |keys: &str, says: &'static str| row().gap(px(6.)).child(ui::kbd(ui::chord(keys), &c)).child(says);
        col()
            .id("palette")
            .w_full()
            .capture_action(cx.listener(|this, _: &input::MoveUp, _, cx| this.step(-1, cx)))
            .capture_action(cx.listener(|this, _: &input::MoveDown, _, cx| this.step(1, cx)))
            .capture_action(cx.listener(|_, _: &input::Escape, _, cx| cx.emit(PaletteEvent::Close)))
            .child(row().px(px(18.)).h(px(54.)).gap(px(10.)).border_b_1().border_color(c.border).child(icon(i!("search"), 17., c.tint)).child(div().flex_1().text_size(px(16.)).child(Input::new(&self.input).appearance(false))))
            .child(
                div()
                    .relative()
                    .overflow_hidden()
                    .child(glider.ground(Ground::new(c.lift, 11.)))
                    .child(div().id("palette-list").track_scroll(&self.scroll).flex().flex_col().max_h(px(430.)).overflow_y_scroll().p(px(7.)).children(rows)),
            )
            .child(
                row().h(px(38.)).px(px(18.)).gap(px(16.)).border_t_1().border_color(c.border).bg(c.well).text_size(px(12.)).text_color(c.muted_fg)
                    .child(hint("enter", "open"))
                    .child(hint("secondary-enter", "in a new tab"))
                    .child(div().flex_1())
                    .child(hint("escape", "close")),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_prefix_beats_a_word_beats_scattered_letters() {
        let s = |hay| score("set", hay).unwrap();
        assert!(s("Settings") > s("My settings"));
        assert!(s("My settings") > s("offset"));
        assert!(s("offset") > s("some text"));
        assert_eq!(score("xyz", "Settings"), None);
        assert_eq!(score("", "anything"), Some(0));
    }
}
