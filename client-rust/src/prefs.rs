//! How this device draws and behaves. The reader's property, never the conversation's.

use crate::platform::{load_json, save_json};
use gpui_kit::{App, Global};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeChoice {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sort {
    #[default]
    Recent,
    Created,
    Title,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Filter {
    #[default]
    All,
    Unread,
    Running,
    Waiting,
    Closed,
    Hidden,
    Trash,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GroupBy {
    #[default]
    Date,
    Project,
    Tag,
}

/// The motion of a phone that opens the assistant.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Gesture {
    #[default]
    Off,
    Shake,
    Twist,
}

/// How little of it is enough.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sensitivity {
    Gentle,
    #[default]
    Normal,
    Firm,
}

/// What pressing a place does to the tabs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Opening {
    /// Asked each time, for a thread no tab shows yet.
    #[default]
    Ask,
    /// The tab in front, unless another already shows it.
    Switch,
    NewTab,
    /// The tab in front, whatever the others show.
    Replace,
}

/// Which of the threads other threads started stand under them.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Subs {
    All,
    Active,
    Hidden,
}

macro_rules! choices {
    ($($(#[$note:meta])* $name:ident { $first:ident $(, $more:ident)* })*) => { $(
        $(#[$note])*
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(rename_all = "lowercase")]
        pub enum $name { #[default] $first $(, $more)* }
    )* };
}

choices! {
    Density { Default, Compact, Roomy }
    Corner { Theme, Square, Round }
    SendLabel { Auto, Always, Never }
    Elevation { Raised, Flat, Lifted }
    Align { Split, Start, End }
    /// What the box wears while a turn runs.
    Effect { Smoke, Orbit, Aurora, Spectrum, Embers, Sonar, Comet, Halo, Tide, Stars, Rain, Shimmer, Pulse, None }
    /// Where that is drawn: on the box, along the foot of the page, or both.
    Scope { Composer, Screen, Both }
    Pace { Normal, Slow, Fast }
    Strength { Normal, Soft, Strong }
    /// The effect's own colours, only the accent, or every colour a chart has.
    Hues { Own, Accent, Many }
    /// How the box is put together. Each has settings of its own.
    Layout { Card, Strip, Line, Page, Terminal, Dock, Desk }
    /// Where a line's settings and readings stand.
    Detail { Below, Above, Typing }
    /// What says where a page's words begin.
    Rule { Top, Side, None }
    Sign { Angle, Dollar, Percent }
}

/// What every layout can be asked, though not every one is.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Frame {
    pub density: Density,
    pub corner: Corner,
    pub divider: bool,
    pub tools_end: bool,
    pub send_label: SendLabel,
    pub elevation: Elevation,
    pub accent: bool,
}

/// One row: what adds to the message, the words, and Send.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LineLook {
    pub frame: Frame,
    pub detail: Detail,
}
impl Default for LineLook {
    fn default() -> Self {
        Self { frame: Frame { corner: Corner::Round, send_label: SendLabel::Never, ..Default::default() }, detail: Detail::Below }
    }
}

/// No box at all: the words on the page, and a rule.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PageLook {
    pub frame: Frame,
    pub rule: Rule,
    pub large: bool,
    /// The controls are only there while they can be wanted.
    pub quiet: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TerminalLook {
    pub frame: Frame,
    pub sign: Sign,
    pub bar_top: bool,
    pub mono: bool,
}
impl Default for TerminalLook {
    fn default() -> Self {
        Self { frame: Frame::default(), sign: Sign::Angle, bar_top: false, mono: true }
    }
}

/// The words in one piece, and the controls in others beside it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DockLook {
    pub frame: Frame,
    pub over: bool,
    /// One bar instead of a capsule for each.
    pub joined: bool,
    pub apart: bool,
}

/// The words on one side, and everything about them in a column on the other.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeskLook {
    pub frame: Frame,
    pub side_left: bool,
    pub side_wide: bool,
    pub names: bool,
}
impl Default for DeskLook {
    fn default() -> Self {
        Self { frame: Frame::default(), side_left: false, side_wide: false, names: true }
    }
}

/// How the box that is written in is laid out. Card and Strip are the web client's, with its options
/// and defaults; the others are only here.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ComposerLook {
    /// Nothing, for a device that last chose when there were two: then `strip` says which.
    pub layout: Option<Layout>,
    pub strip: bool,
    #[serde(flatten)]
    pub card: Frame,
    /// The strip's own, which start out as the card's.
    pub strip_frame: Option<Frame>,
    pub line: LineLook,
    pub page: PageLook,
    pub terminal: TerminalLook,
    pub dock: DockLook,
    pub desk: DeskLook,
    pub strip_below: bool,
    pub strip_joined: bool,
    pub strip_labels: bool,
    pub strip_align: Align,
    pub effect: Effect,
    pub scope: Scope,
    pub pace: Pace,
    pub strength: Strength,
    pub hues: Hues,
}

impl Default for ComposerLook {
    fn default() -> Self {
        Self {
            layout: None,
            strip: false,
            card: Frame::default(),
            strip_frame: None,
            line: LineLook::default(),
            page: PageLook::default(),
            terminal: TerminalLook::default(),
            dock: DockLook::default(),
            desk: DeskLook::default(),
            strip_below: false,
            strip_joined: true,
            strip_labels: true,
            strip_align: Align::Split,
            effect: Effect::Smoke,
            scope: Scope::Composer,
            pace: Pace::Normal,
            strength: Strength::Normal,
            hues: Hues::Own,
        }
    }
}

impl ComposerLook {
    pub fn layout(&self) -> Layout {
        self.layout.unwrap_or(if self.strip { Layout::Strip } else { Layout::Card })
    }
    /// The settings of the layout that is on.
    pub fn frame(&self) -> Frame {
        match self.layout() {
            Layout::Card => self.card,
            Layout::Strip => self.strip_frame.unwrap_or(self.card),
            Layout::Line => self.line.frame,
            Layout::Page => self.page.frame,
            Layout::Terminal => self.terminal.frame,
            Layout::Dock => self.dock.frame,
            Layout::Desk => self.desk.frame,
        }
    }
    pub fn frame_mut(&mut self) -> &mut Frame {
        match self.layout() {
            Layout::Card => {
                // Until the strip has its own it follows the card, and one is not to change the other.
                self.strip_frame.get_or_insert(self.card);
                &mut self.card
            }
            Layout::Strip => self.strip_frame.get_or_insert(self.card),
            Layout::Line => &mut self.line.frame,
            Layout::Page => &mut self.page.frame,
            Layout::Terminal => &mut self.terminal.frame,
            Layout::Dock => &mut self.dock.frame,
            Layout::Desk => &mut self.desk.frame,
        }
    }
    /// Some are shapes of the box itself, so they are never anywhere else.
    pub fn roams(&self) -> bool {
        !matches!(self.effect, Effect::Orbit | Effect::Sonar | Effect::Comet | Effect::Halo | Effect::None)
    }
    pub fn on_screen(&self) -> bool {
        self.scope != Scope::Composer && self.roams()
    }
    pub fn on_box(&self) -> bool {
        self.effect != Effect::None && !(self.scope == Scope::Screen && self.roams())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Prefs {
    pub theme: ThemeChoice,
    /// "default", a built-in's id or a saved theme's.
    pub color_theme: String,
    /// Hundredths: 100 is the size it was drawn at.
    pub text_size: u32,
    pub compact: bool,
    pub chat_width: u32,
    /// The page floats on the window as a card, instead of meeting the sidebar and the tabs at a line.
    pub floating: bool,
    pub sidebar_open: bool,
    pub sidebar_width: f32,
    pub sidebar_sort: Sort,
    pub sidebar_filter: Filter,
    pub sidebar_group: GroupBy,
    pub sidebar_ages: bool,
    pub sidebar_places: bool,
    pub sidebar_subs: Subs,
    /// The mark that says a row was started by the one over it, and how long ago it moved.
    pub sub_marks: bool,
    pub sub_ages: bool,
    /// What is folded in the list, by row, where that is not how it comes.
    pub folds: BTreeMap<String, bool>,
    pub enter_sends: bool,
    /// What Send does into a running turn: steer it, or wait in the queue.
    pub busy_steers: bool,
    pub steer_undo_ms: u64,
    /// How long a changed setting waits before a running turn takes it; none for Apply now alone.
    pub config_steer_ms: Option<u64>,
    /// Each queued message is its head and one line of its words.
    pub queue_collapsed: bool,
    /// What waits over the box is one line, and the messages are behind it.
    pub queue_hidden: bool,
    /// Reasoning is open while it is being written.
    pub show_thinking: bool,
    /// Reasoning is drawn as a step, so it can stand in a group; or as a block.
    pub thought_step: bool,
    /// How many lines of it stand under its clock: none, one or three.
    pub thought_peek: u32,
    pub thought_full: bool,
    pub group_similar: bool,
    pub group_tools: bool,
    pub group_notes: bool,
    pub open_running_group: bool,
    pub parallel_groups: bool,
    pub batch_burst: i64,
    /// The work is put away and what was said is left.
    pub answers_only: bool,
    pub show_tool_command: bool,
    pub show_tool_details: bool,
    pub show_raw: bool,
    /// The sites a web step used, as icons under it or beside its title.
    pub show_sources: bool,
    pub sources_beside: bool,
    pub split_diffs: bool,
    pub wrap_code: bool,
    /// The page keeps to the newest line while a turn writes.
    pub follow_stream: bool,
    pub expand_edits: bool,
    pub show_timestamps: bool,
    pub calm_motion: bool,
    /// What stands behind a bar or a panel goes out of focus. It is drawn again in every frame, which a
    /// phone feels, so it can be turned off.
    pub blur: bool,
    /// Whether `blur` was kept since it came on by itself on a phone. See `settled`.
    pub phone_blur: bool,
    /// How often the window is drawn and what a frame costs, written over it.
    pub frame_times: bool,
    /// Where that stands once it has been moved, from the window's corner.
    pub frame_place: Option<(f32, f32)>,
    /// An agent may play performance tests on this device (`perf`).
    pub perf_tests: bool,
    pub notify: bool,
    pub notify_done: bool,
    pub notify_failed: bool,
    pub notify_needs: bool,
    pub show_costs: bool,
    /// The marks of a conversation's turns down its edge.
    pub turn_rail: bool,
    pub show_config_notices: bool,
    pub show_suggestions: bool,
    /// The details panel stands beside every thread, or beside none.
    pub details: bool,
    /// On a phone the panel is the whole page, so it is only ever asked for, never left open.
    #[serde(skip)]
    pub details_sheet: bool,
    /// The space the thread list keeps to; empty for all of them.
    pub space: String,
    pub sidebar_tag: String,
    /// Shortcuts the reader has given other keys, by id.
    pub keys: BTreeMap<String, String>,
    pub opening: Opening,
    /// Say when a tab that was already open came forward.
    pub switch_hint: bool,
    pub hide_tabs: bool,
    /// The second line of every tab.
    pub tab_details: bool,
    pub tab_marks: bool,
    pub browser_auto_open: bool,
    pub page_fit: crate::browser_input::Fit,
    pub composer: ComposerLook,
    pub assistant_gesture: Gesture,
    pub assistant_sensitivity: Sensitivity,
    /// A key to talk to the assistant, over a phone's page.
    pub assistant_button: bool,
    /// What was said to it is sent at a pause.
    pub assistant_pauses: bool,
}

impl Prefs {
    pub fn shows_details(&self) -> bool {
        if crate::ui::narrow() { self.details_sheet } else { self.details }
    }

    pub fn turn_details(&mut self, on: bool) {
        *(if crate::ui::narrow() { &mut self.details_sheet } else { &mut self.details }) = on;
    }
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            theme: ThemeChoice::System,
            color_theme: "default".into(),
            text_size: 100,
            compact: true,
            chat_width: 748,
            floating: false,
            sidebar_open: true,
            sidebar_width: 256.,
            sidebar_sort: Sort::Recent,
            sidebar_filter: Filter::All,
            sidebar_group: GroupBy::Date,
            sidebar_ages: true,
            sidebar_places: true,
            sidebar_subs: Subs::All,
            sub_marks: true,
            sub_ages: true,
            folds: BTreeMap::new(),
            enter_sends: true,
            busy_steers: false,
            steer_undo_ms: 5_000,
            config_steer_ms: Some(5_000),
            queue_collapsed: true,
            queue_hidden: false,
            show_thinking: true,
            thought_step: true,
            thought_peek: 0,
            thought_full: false,
            group_similar: true,
            group_tools: false,
            group_notes: false,
            open_running_group: true,
            parallel_groups: true,
            batch_burst: 250,
            answers_only: false,
            show_tool_command: true,
            show_tool_details: false,
            show_raw: false,
            show_sources: true,
            sources_beside: false,
            split_diffs: false,
            wrap_code: false,
            follow_stream: true,
            expand_edits: false,
            show_timestamps: true,
            calm_motion: false,
            blur: true,
            phone_blur: false,
            frame_times: false,
            frame_place: None,
            perf_tests: false,
            notify: true,
            notify_done: true,
            notify_failed: true,
            notify_needs: true,
            show_costs: true,
            turn_rail: true,
            show_config_notices: true,
            show_suggestions: true,
            details: false,
            details_sheet: false,
            space: String::new(),
            sidebar_tag: String::new(),
            keys: BTreeMap::new(),
            opening: Opening::Ask,
            switch_hint: true,
            hide_tabs: false,
            tab_details: false,
            tab_marks: true,
            browser_auto_open: true,
            page_fit: Default::default(),
            composer: Default::default(),
            assistant_gesture: Gesture::Off,
            assistant_sensitivity: Sensitivity::Normal,
            assistant_button: false,
            assistant_pauses: true,
        }
    }
}

const KEY: &str = "daedalus.prefs";

/// Observed by what is made out of them.
pub struct Held(Prefs);
impl Global for Held {}

pub fn init(cx: &mut App) {
    cx.set_global(Held(settled(load_json(KEY).unwrap_or_default(), crate::platform::coarse())));
}

/// Blur used to be off on a phone, and keeping any setting kept that too, so what an older version
/// kept there is not a choice. One made from now on is kept with `phone_blur`, and stays.
fn settled(mut prefs: Prefs, phone: bool) -> Prefs {
    if phone && !prefs.phone_blur {
        prefs.blur = true;
        prefs.phone_blur = true;
    }
    prefs
}

/// Preferences for a test, which are neither read from this device nor kept on it.
#[cfg(test)]
pub fn pretend(prefs: Prefs, cx: &mut App) {
    cx.set_global(Held(prefs));
}

pub fn get(cx: &App) -> &Prefs {
    &cx.global::<Held>().0
}

pub fn update(cx: &mut App, edit: impl FnOnce(&mut Prefs)) {
    let mut next = get(cx).clone();
    edit(&mut next);
    if next == *get(cx) {
        return;
    }
    save_json(KEY, &next);
    let now = get(cx);
    let look = |p: &Prefs| (p.theme, p.color_theme.clone(), p.text_size, p.compact, p.chat_width);
    let theme = look(&next) != look(now);
    let told = |p: &Prefs| (p.notify, p.notify_done, p.notify_failed, p.notify_needs);
    let notices = told(&next) != told(now);
    let (calm, wraps) = (next.calm_motion, next.wrap_code);
    cx.set_global(Held(next));
    crate::motion::set_calm(calm);
    crate::ui::set_wraps(wraps);
    if theme {
        crate::theme::apply(None, cx);
    }
    if notices {
        crate::push::sync(cx);
    }
    cx.refresh_windows();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_was_kept_before_the_box_had_a_look_still_reads() {
        let p: Prefs = serde_json::from_str(r#"{"chatWidth": 920, "composer": {"strip": true, "effect": "aurora"}}"#).unwrap();
        assert_eq!((p.chat_width, p.composer.strip, p.composer.effect, p.composer.strip_joined), (920, true, Effect::Aurora, true));
        assert_eq!(serde_json::from_str::<Prefs>("{}").unwrap(), Prefs::default());
    }

    #[test]
    fn blur_comes_on_once_on_a_phone_and_can_be_turned_off() {
        let read = |text: &str, phone| settled(serde_json::from_str(text).unwrap(), phone);
        assert!(read("{}", true).blur && read("{}", false).blur);
        assert!(!read(r#"{"blur": false}"#, false).blur);
        let mut p = read(r#"{"blur": false}"#, true);
        assert!(p.blur);
        p.blur = false;
        assert!(!read(&serde_json::to_string(&p).unwrap(), true).blur);
    }

    #[test]
    fn each_layout_keeps_settings_of_its_own() {
        // What was kept when there were two layouts, sharing one set.
        let mut p: Prefs = serde_json::from_str(r#"{"composer": {"strip": true, "density": "roomy", "accent": true}}"#).unwrap();
        assert_eq!((p.composer.layout(), p.composer.frame().density), (Layout::Strip, Density::Roomy));
        p.composer.layout = Some(Layout::Card);
        p.composer.frame_mut().density = Density::Compact;
        p.composer.layout = Some(Layout::Line);
        p.composer.frame_mut().corner = Corner::Square;
        let mut back: Prefs = serde_json::from_str(&serde_json::to_string(&p).unwrap()).unwrap();
        assert_eq!(back, p);
        let mut on = |layout| { back.composer.layout = Some(layout); back.composer.frame() };
        assert_eq!((on(Layout::Strip).density, on(Layout::Strip).accent), (Density::Roomy, true));
        assert_eq!((on(Layout::Card).density, on(Layout::Card).corner), (Density::Compact, Corner::Theme));
        assert_eq!((on(Layout::Line).corner, on(Layout::Desk).corner), (Corner::Square, Corner::Theme));
    }

    #[test]
    fn an_effect_is_drawn_where_it_can_be() {
        let look = |effect, scope| { let l = ComposerLook { effect, scope, ..Default::default() }; (l.on_box(), l.on_screen()) };
        assert_eq!(look(Effect::Smoke, Scope::Screen), (false, true));
        assert_eq!(look(Effect::Orbit, Scope::Screen), (true, false));
        assert_eq!(look(Effect::Embers, Scope::Both), (true, true));
        assert_eq!(look(Effect::None, Scope::Both), (false, false));
    }
}
