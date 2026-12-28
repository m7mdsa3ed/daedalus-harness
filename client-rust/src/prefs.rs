//! How this device draws and behaves. The reader's property, never the conversation's.

use crate::platform::{load_json, save_json};
use gpui_kit::{App, Global};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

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

/// What the tabs of a strip are put in groups by.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Filing {
    #[default]
    Project,
    Agent,
    Kind,
}

/// What a bay of the thread graph is.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Bays {
    #[default]
    Project,
    Agent,
    Model,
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
    Effect { Smoke, Orbit, Aurora, Spectrum, Embers, Sonar, Comet, Halo, Tide, Stars, Rain, Shimmer, Pulse, Gemini, None }
    /// Where that is drawn: on the box, on the page, or both.
    Scope { Composer, Screen, Both }
    /// How far it goes on the page: along its foot, or over all of it behind the conversation.
    Reach { Foot, Whole }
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
    /// How the steps of a thread look and move (`steps::Design`).
    Steps { Stage, Cards, Timeline }
    /// A thread in a list: its name alone, or with how it is doing and what it is under it.
    Rows { Line, Double }
}

choices! {
    RailSize { Normal, Small, Large }
    RailShape { Square, Circle }
    /// What a mark on the rail says of its threads without being pointed at.
    RailStatus { All, Needs, None }
}

/// How the project rail looks.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RailLook {
    pub size: RailSize,
    pub marks: RailShape,
    pub status: RailStatus,
    /// Each project's name under its mark.
    pub names: bool,
    /// A step darker than the sidebar, or the same with a line between them.
    pub deep: bool,
}
impl Default for RailLook {
    fn default() -> Self {
        Self { size: RailSize::Normal, marks: RailShape::Square, status: RailStatus::All, names: false, deep: true }
    }
}

/// How a thread's row looks, in the thread list and in the lists of tabs (`thread_row`).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RowLook {
    pub rows: Rows,
    /// The rest is for two lines: whether the mark stands on a tile, and what the second one names.
    pub tile: bool,
    pub project: bool,
    pub model: bool,
}
impl Default for RowLook {
    fn default() -> Self {
        Self { rows: Rows::Line, tile: true, project: true, model: true }
    }
}
impl RowLook {
    pub fn double(&self) -> bool {
        self.rows == Rows::Double
    }

    /// What the panel of tabs wears, which has two lines whatever the thread list has: what was set for them
    /// while they are on, and all of it while nobody can see those settings.
    pub fn panel(self) -> Self {
        if self.double() { self } else { Self { rows: Rows::Double, ..Self::default() } }
    }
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
    pub reach: Reach,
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
            reach: Reach::Foot,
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
    /// Only these are soft enough to be read over.
    pub fn spreads(&self) -> bool {
        matches!(self.effect, Effect::Smoke | Effect::Aurora | Effect::Gemini)
    }
    /// It is on the page, and on all of it.
    pub fn fills(&self) -> bool {
        self.reach == Reach::Whole && self.on_screen() && self.spreads()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Prefs {
    pub theme: ThemeChoice,
    /// "default", a built-in's id or a saved theme's.
    pub color_theme: String,
    /// The parts of the look that were set on this device; the others are the theme's (`look`). Nothing,
    /// for preferences kept before themes had a look.
    pub chosen: Option<BTreeSet<crate::look::Part>>,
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
    pub graph_bays: Bays,
    /// The bays that are folded, by their cards.
    pub graph_folded: Vec<String>,
    pub row_look: RowLook,
    pub sidebar_ages: bool,
    /// The project's mark beside the agent's on each thread's row.
    pub sidebar_projects: bool,
    pub sidebar_places: bool,
    pub sidebar_subs: Subs,
    /// A column of projects beside the sidebar, and the one picked there on each server.
    pub project_rail: bool,
    pub rail_scope: BTreeMap<String, String>,
    pub rail_look: RailLook,
    /// The mark that says a row was started by the one over it, and how long ago it moved.
    pub sub_marks: bool,
    pub sub_ages: bool,
    /// What is folded in the list, by row, where that is not how it comes.
    pub folds: BTreeMap<String, bool>,
    pub enter_sends: bool,
    /// What Send does into a running turn: steer it, or wait in the queue.
    pub busy_steers: bool,
    pub steer_undo_ms: u64,
    /// A recording of the screen: what a second of it may take, its frames a second, and whether it has sound.
    pub screen_bits: u32,
    pub screen_fps: u32,
    pub screen_audio: bool,
    /// The same for the Android app, where the sound is the microphone's.
    pub screen_mic: bool,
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
    #[serde(deserialize_with = "known")]
    pub steps: Steps,
    /// Kept since there is a stage. Before that, cards were what everybody had (`settled`).
    pub staged: bool,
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
    /// In the Android app, such a one fills the screen of a locked phone, and so does a signal's that asks for it.
    pub notify_urgent: bool,
    /// What an agent asks is in the notification too, and so on the lock screen.
    pub notify_details: bool,
    /// One in the window is heard, or felt, as well as seen.
    pub notify_sound: bool,
    pub notify_buzz: bool,
    pub show_costs: bool,
    /// The marks of a conversation's turns down its edge.
    pub turn_rail: bool,
    /// The message that is being answered stays at the top once it is scrolled past.
    pub stick_message: bool,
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
    /// The project's mark beside the agent's on a thread's tab, while tabs have marks at all.
    pub tab_projects: bool,
    /// Each strip's tabs are filed into groups, as they open and move, by what `tabs_by` says.
    pub group_tabs: bool,
    pub tabs_by: Filing,
    /// Hues that were picked for a group and have no name, the last one first.
    pub tab_hues: Vec<u16>,
    pub browser_auto_open: bool,
    pub page_fit: crate::browser_input::Fit,
    /// Kept since a page fills its panel. Before that, 16:9 was what everybody had (`settled`).
    pub page_filled: bool,
    /// The Browser panel is this computer's own browser, where it has one. Off, it is the server's.
    pub page_here: bool,
    pub composer: ComposerLook,
    pub assistant_gesture: Gesture,
    pub assistant_sensitivity: Sensitivity,
    /// A key to talk to the assistant, over a phone's page.
    pub assistant_button: bool,
    /// What was said to it is sent at a pause.
    pub assistant_pauses: bool,
}

impl Prefs {
    /// Let the theme have a part of the look back.
    pub fn follow(&mut self, part: crate::look::Part) {
        if let Some(chosen) = &mut self.chosen {
            chosen.remove(&part);
        }
    }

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
            chosen: None,
            text_size: 100,
            compact: true,
            chat_width: 748,
            floating: false,
            sidebar_open: true,
            sidebar_width: 256.,
            sidebar_sort: Sort::Recent,
            sidebar_filter: Filter::All,
            sidebar_group: GroupBy::Date,
            graph_bays: Bays::Project,
            graph_folded: Vec::new(),
            row_look: RowLook::default(),
            sidebar_ages: true,
            sidebar_projects: false,
            sidebar_places: true,
            sidebar_subs: Subs::All,
            project_rail: false,
            rail_scope: BTreeMap::new(),
            rail_look: RailLook::default(),
            sub_marks: true,
            sub_ages: true,
            folds: BTreeMap::new(),
            enter_sends: true,
            busy_steers: false,
            steer_undo_ms: 5_000,
            screen_bits: 600_000,
            screen_fps: 15,
            screen_audio: true,
            screen_mic: false,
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
            steps: Steps::Stage,
            staged: false,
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
            notify_urgent: true,
            notify_details: true,
            notify_sound: false,
            notify_buzz: false,
            show_costs: true,
            turn_rail: true,
            stick_message: true,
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
            tab_projects: false,
            group_tabs: false,
            tabs_by: Filing::Project,
            tab_hues: Vec::new(),
            browser_auto_open: true,
            page_fit: Default::default(),
            page_filled: false,
            page_here: true,
            composer: Default::default(),
            assistant_gesture: Gesture::Off,
            assistant_sensitivity: Sensitivity::Normal,
            assistant_button: false,
            assistant_pauses: true,
        }
    }
}

/// A choice that may be gone by now is the default again. Without this one such name would lose all that is
/// kept on the device.
fn known<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned + Default>(from: D) -> Result<T, D::Error> {
    Ok(serde_json::from_value(serde_json::Value::deserialize(from)?).unwrap_or_default())
}

const KEY: &str = "daedalus.prefs";

impl Prefs {
    /// What tabs are kept in groups by, when they are.
    pub fn filing(&self) -> Option<Filing> {
        self.group_tabs.then_some(self.tabs_by)
    }
}

/// Observed by what is made out of them.
pub struct Held {
    prefs: Prefs,
    /// What the theme that is on says beside its colours.
    base: Value,
}
impl Global for Held {}

impl Held {
    fn of(mut prefs: Prefs, base: Value) -> Self {
        crate::look::wear(&mut prefs, &base);
        Self { prefs, base }
    }
}

pub fn init(cx: &mut App) {
    let prefs = settled(load_json(KEY).unwrap_or_default(), crate::platform::coarse());
    let base = crate::theme::base_of(&prefs.color_theme);
    cx.set_global(Held::of(prefs, base));
}

/// Blur used to be off on a phone, and keeping any setting kept that too, so what an older version
/// kept there is not a choice. One made from now on is kept with `phone_blur`, and stays. Cards were kept
/// the same way, and `staged` does it for them; whoever has the timeline picked it.
fn settled(mut prefs: Prefs, phone: bool) -> Prefs {
    if !prefs.staged {
        if prefs.steps == Steps::Cards {
            prefs.steps = Steps::Stage;
        }
        prefs.staged = true;
    }
    if !prefs.page_filled {
        if prefs.page_fit == crate::browser_input::Fit::Ratio {
            prefs.page_fit = crate::browser_input::Fit::Fill;
        }
        prefs.page_filled = true;
    }
    if phone && !prefs.phone_blur {
        prefs.blur = true;
        prefs.phone_blur = true;
    }
    prefs
}

/// Preferences for a test, which are neither read from this device nor kept on it.
#[cfg(test)]
pub fn pretend(prefs: Prefs, cx: &mut App) {
    cx.set_global(Held::of(prefs, Value::Null));
}

pub fn get(cx: &App) -> &Prefs {
    &cx.global::<Held>().prefs
}

/// The saved themes on this device are not what they were, so the one that is on is read again.
pub fn reworn(cx: &mut App) {
    let prefs = get(cx).clone();
    let base = crate::theme::base_of(&prefs.color_theme);
    cx.set_global(Held::of(prefs, base));
    crate::theme::apply(None, cx);
}

pub fn update(cx: &mut App, edit: impl FnOnce(&mut Prefs)) {
    let mut next = get(cx).clone();
    edit(&mut next);
    let held = cx.global::<Held>();
    crate::look::mark(&mut next, &held.prefs);
    let base = if next.color_theme == held.prefs.color_theme { held.base.clone() } else { crate::theme::base_of(&next.color_theme) };
    let Held { prefs: next, base } = Held::of(next, base);
    if next == *get(cx) {
        return;
    }
    save_json(KEY, &next);
    let now = get(cx);
    let look = |p: &Prefs| (p.theme, p.color_theme.clone(), p.text_size, p.compact, p.chat_width);
    let theme = look(&next) != look(now);
    let told = |p: &Prefs| (p.notify, p.notify_done, p.notify_failed, p.notify_needs, p.notify_urgent, p.notify_details);
    let notices = told(&next) != told(now);
    let (calm, wraps) = (next.calm_motion, next.wrap_code);
    // The window's frame hears of the sidebar by itself (`Shell::new`), and no page shows it. Drawing every
    // one of them again would hold up the first step of its movement.
    let sidebar = Prefs { sidebar_open: next.sidebar_open, ..now.clone() } == next;
    cx.set_global(Held { prefs: next, base });
    crate::motion::set_calm(calm, cx);
    crate::ui::set_wraps(wraps);
    if theme {
        crate::theme::apply(None, cx);
    }
    if notices {
        crate::push::sync(cx);
    }
    if !sidebar {
        cx.refresh_windows();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_was_kept_before_the_box_had_a_look_still_reads() {
        let p: Prefs = serde_json::from_str(r#"{"chatWidth": 920, "composer": {"strip": true, "effect": "aurora"}}"#).unwrap();
        assert_eq!((p.chat_width, p.composer.strip, p.composer.effect, p.composer.strip_joined), (920, true, Effect::Aurora, true));
        assert_eq!(serde_json::from_str::<Prefs>("{}").unwrap(), Prefs::default());
        // A design that is gone takes nothing else with it.
        let gone: Prefs = serde_json::from_str(r#"{"chatWidth": 920, "steps": "deck", "staged": true}"#).unwrap();
        assert_eq!((gone.chat_width, gone.steps), (920, Steps::Stage));
        // Cards that were only the default become the stage once. A timeline was picked, and so are cards from then on.
        let steps = |text: &str| settled(serde_json::from_str(text).unwrap(), false).steps;
        assert_eq!(["{}", r#"{"steps": "cards"}"#, r#"{"steps": "timeline"}"#, r#"{"steps": "cards", "staged": true}"#].map(steps), [Steps::Stage, Steps::Stage, Steps::Timeline, Steps::Cards]);
    }

    #[test]
    fn the_panel_of_tabs_has_two_lines_whatever_the_threads_have() {
        let look = |text: &str| serde_json::from_str::<Prefs>(text).unwrap().row_look;
        assert!(!look("{}").double() && look("{}").panel().double());
        let own = look(r#"{"rowLook": {"rows": "double", "model": false}}"#);
        assert!(own.double() && own.tile && !own.model && own.panel() == own);
        // What was set for two lines is not in sight with one, so it does not count there.
        assert!(look(r#"{"rowLook": {"rows": "line", "model": false}}"#).panel().model);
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
    fn a_page_fills_its_panel_until_another_shape_is_picked() {
        use crate::browser_input::Fit;
        let fit = |text: &str| settled(serde_json::from_str(text).unwrap(), false).page_fit;
        assert_eq!(["{}", r#"{"pageFit": "ratio"}"#, r#"{"pageFit": "free"}"#, r#"{"pageFit": "ratio", "pageFilled": true}"#].map(fit), [Fit::Fill, Fit::Fill, Fit::Free, Fit::Ratio]);
    }

    #[test]
    fn tabs_that_were_kept_by_project_still_are() {
        let filing = |text: &str| serde_json::from_str::<Prefs>(text).unwrap().filing();
        assert_eq!(["{}", r#"{"groupTabs": true}"#, r#"{"groupTabs": true, "tabsBy": "agent"}"#, r#"{"tabsBy": "kind"}"#].map(filing), [None, Some(Filing::Project), Some(Filing::Agent), None]);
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
        let fills = |effect, scope, reach| ComposerLook { effect, scope, reach, ..Default::default() }.fills();
        assert!(fills(Effect::Smoke, Scope::Screen, Reach::Whole) && fills(Effect::Aurora, Scope::Both, Reach::Whole));
        assert!(!fills(Effect::Smoke, Scope::Composer, Reach::Whole) && !fills(Effect::Smoke, Scope::Screen, Reach::Foot));
        assert!(fills(Effect::Gemini, Scope::Screen, Reach::Whole) && !fills(Effect::Tide, Scope::Screen, Reach::Whole));
    }
}
